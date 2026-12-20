/**
 * Lesson explainer — the Board Script contract (src/lib/lesson/board-script.ts,
 * board-script-check.ts, board-math.ts, layout-budget.ts): the committed JSON
 * Schema matches the zod schema, the fixture lesson is clean, and each
 * whole-document rule refuses what it should.
 * allmd/LESSON_EXPLAINER_PLAN.md §4, §13.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { renderBoardMath, spanProblem, wrapSpans } from '../../src/lib/lesson/board-math';
import {
  boardScriptSchema,
  countSentences,
  hasForeignMarkup,
  mainScenes,
  parseSay,
  type BoardScript,
  type Scene,
} from '../../src/lib/lesson/board-script';
import { checkBoardScript, parseBoardScript } from '../../src/lib/lesson/board-script-check';
import { latexVisibleLength, sceneRegionUse } from '../../src/lib/lesson/layout-budget';
import {
  BOARD_SCRIPT_SCHEMA_FILE,
  boardScriptJsonSchemaText,
} from '../../src/lib/lesson/schema/generate';

const SCHEMA_DIR = join(process.cwd(), 'src', 'lib', 'lesson', 'schema');
const fixture = (): unknown =>
  JSON.parse(readFileSync(join(SCHEMA_DIR, 'fixtures', 'projectile-two-motions.en.json'), 'utf8'));

/** A small valid fragment to break one rule at a time. */
function fragment(scene: Partial<Scene> = {}): BoardScript {
  return {
    schema_version: 1,
    lesson_id: 't',
    version: 1,
    title: 'Test',
    class_level: 11,
    subject: 'physics',
    syllabus_key: 'c11.physics.motion-in-a-plane',
    bank_chapters: [],
    concepts: [],
    exam_tags: [],
    lang: 'en-IN',
    scenes: [
      {
        id: 's1',
        kind: 'concept',
        layout: 'full',
        beats: [
          {
            id: 'b1',
            say: "Here is a formula. <mark name='m1'/>Look at the second term.",
            ops: [
              { op: 'math', id: 'eq1', at: 'start', latex: 'v = u + a t' },
              { op: 'highlight', at: 'm1', target: 'eq1', style: 'circle', span: 'a t' },
            ],
          },
        ],
        ...scene,
      },
    ],
  };
}

const codes = (script: BoardScript, profile: 'lesson' | 'fragment' = 'fragment') =>
  checkBoardScript(script, profile)
    .filter((issue) => issue.level === 'error')
    .map((issue) => issue.code);

test('the committed JSON Schema is the one the zod schema generates', () => {
  const committed = readFileSync(join(SCHEMA_DIR, BOARD_SCRIPT_SCHEMA_FILE), 'utf8');
  assert.equal(
    committed,
    boardScriptJsonSchemaText(),
    'run: npx tsx scripts/lesson-schema.ts --write'
  );
});

test('the fixture lesson passes as a full lesson with no warnings', () => {
  const parsed = parseBoardScript(fixture(), 'lesson');
  assert.equal(parsed.ok, true, parsed.ok ? '' : JSON.stringify(parsed.issues, null, 2));
  if (!parsed.ok) return;
  assert.deepEqual(parsed.warnings, []);
  assert.equal(mainScenes(parsed.script).length, 6);
  assert.deepEqual(
    parsed.script.scenes.filter((s) => s.kind === 'remediation').map((s) => s.id),
    ['s2r']
  );
});

test('the schema refuses unknown keys, bad ids and coordinates in a write op', () => {
  const base = fragment();
  const beat = base.scenes[0].beats[0];
  const bad = (ops: unknown[]) =>
    boardScriptSchema.safeParse({
      ...base,
      scenes: [{ ...base.scenes[0], beats: [{ ...beat, ops }] }],
    }).success;
  assert.equal(bad([{ op: 'write', id: 'w1', at: 'start', text: 'hi', x: 10 }]), false);
  assert.equal(bad([{ op: 'write', id: 'W1', at: 'start', text: 'hi' }]), false);
  assert.equal(bad([{ op: 'write', id: 'w1', at: 'm0', text: 'hi' }]), false);
  assert.equal(bad([{ op: 'write', id: 'w1', at: 1.5, text: 'hi' }]), false);
  assert.equal(
    bad([{ op: 'image', id: 'i1', at: 'start', asset_id: 'https://x.test/a.png', alt: 'a' }]),
    false
  );
  assert.equal(bad([{ op: 'write', id: 'w1', at: 0.5, text: 'hi' }]), true);
});

test('a reserved op is refused with a clear message', () => {
  const script = fragment() as unknown as { scenes: Array<{ beats: Array<{ ops: unknown[] }> }> };
  script.scenes[0].beats[0].ops.push({ op: 'sim', id: 'sim1', at: 'start' });
  const parsed = parseBoardScript(script, 'fragment');
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.issues[0].code, 'op_reserved');
});

test('parseSay strips marks and keeps their positions', () => {
  const said = parseSay('Throw a ball. <mark name=\'m1\'/>Split it. <mark name="m2" />Done.');
  assert.equal(said.text, 'Throw a ball. Split it. Done.');
  assert.deepEqual(said.marks, [
    { name: 'm1', index: 14 },
    { name: 'm2', index: 24 },
  ]);
  assert.equal(hasForeignMarkup("Plain <mark name='m1'/>text"), false);
  assert.equal(hasForeignMarkup("A <break time='1s'/> pause"), true);
  assert.equal(hasForeignMarkup('x < y'), true);
});

test('countSentences ignores decimals and counts an unfinished last sentence', () => {
  assert.equal(countSentences('It is 17.3 m/s.'), 1);
  assert.equal(countSentences('One. Two? Three!'), 3);
  assert.equal(countSentences('One. And a half'), 2);
  assert.equal(countSentences(''), 0);
});

test('a clean fragment has no errors', () => {
  assert.deepEqual(codes(fragment()), []);
});

test('marks, narration length and sentence count are checked per beat', () => {
  const withSay = (say: string) =>
    fragment({
      beats: [{ id: 'b1', say, ops: [{ op: 'write', id: 'w1', at: 'm1', text: 'hi' }] }],
    });
  assert.deepEqual(codes(withSay('No mark here.')), ['mark_missing']);
  assert.deepEqual(codes(withSay("<mark name='m1'/>One. Two. Three.")), ['say_sentences']);
  assert.deepEqual(codes(withSay(`<mark name='m1'/>${'long '.repeat(60)}`)), ['say_long']);
  assert.deepEqual(codes(withSay("<mark name='m1'/>Bold <b>move</b>.")), ['say_markup']);
  assert.deepEqual(codes(withSay("<mark name='m1'/>Twice <mark name='m1'/>here.")), [
    'mark_repeated',
  ]);
});

test('a highlight must point at something already on the board', () => {
  const early = fragment({
    beats: [
      {
        id: 'b1',
        say: "First the circle. <mark name='m1'/>Then the formula.",
        ops: [
          { op: 'highlight', at: 'start', target: 'eq1', style: 'circle' },
          { op: 'math', id: 'eq1', at: 'm1', latex: 'v = u' },
        ],
      },
    ],
  });
  assert.deepEqual(codes(early), ['target_missing']);

  const erased = fragment({
    beats: [
      {
        id: 'b1',
        say: 'Write, erase, circle.',
        ops: [
          { op: 'math', id: 'eq1', at: 'start', latex: 'v = u' },
          { op: 'erase', at: 0.5, target: 'eq1' },
          { op: 'highlight', at: 0.9, target: 'eq1', style: 'circle' },
        ],
      },
    ],
  });
  assert.deepEqual(codes(erased), ['target_missing']);
});

test('a span must occur exactly once, with paired braces, in a formula', () => {
  const spanned = (latex: string, span: string) =>
    fragment({
      beats: [
        {
          id: 'b1',
          say: 'Look here.',
          ops: [
            { op: 'math', id: 'eq1', at: 'start', latex },
            { op: 'highlight', at: 0.5, target: 'eq1', style: 'box', span },
          ],
        },
      ],
    });
  assert.deepEqual(codes(spanned('x + x', 'x')), ['span_ambiguous']);
  assert.deepEqual(codes(spanned('x + y', 'z')), ['span_missing']);
  assert.deepEqual(codes(spanned('\\frac{a}{b}', '{a}{')), ['span_braces']);
  assert.deepEqual(codes(spanned('\\frac{a}{b}', '\\frac{a}{b}')), []);
});

test('regions follow the layout, and figures need the figure layout', () => {
  const diagram = fragment({
    beats: [
      {
        id: 'b1',
        say: 'A slope.',
        ops: [
          { op: 'diagram', id: 'fig', at: 'start', template: 'incline', params: { angle_deg: 30 } },
        ],
      },
    ],
  });
  assert.deepEqual(codes(diagram), ['region_layout']);
  assert.deepEqual(
    codes({ ...diagram, scenes: [{ ...diagram.scenes[0], layout: 'board-plus-figure' }] }),
    []
  );

  const side = fragment({
    beats: [
      {
        id: 'b1',
        say: 'Side note.',
        ops: [{ op: 'write', id: 'w1', at: 'start', region: 'side', text: 'hi' }],
      },
    ],
  });
  assert.deepEqual(codes(side), ['region_layout']);
});

test('a diagram part must exist on that template', () => {
  const part = (name: string) =>
    fragment({
      layout: 'board-plus-figure',
      beats: [
        {
          id: 'b1',
          say: 'Forces on a block.',
          ops: [
            {
              op: 'diagram',
              id: 'fig',
              at: 'start',
              template: 'free_body',
              params: { forces: [{ key: 'weight', label: 'mg', angle_deg: 270, size: 2 }] },
            },
            { op: 'highlight', at: 0.5, target: 'fig', style: 'circle', part: name },
          ],
        },
      ],
    });
  assert.deepEqual(codes(part('weight')), []);
  assert.deepEqual(codes(part('normal')), ['part_unknown']);
});

test('a scene that needs more lines than its region holds is refused', () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({
    op: 'write' as const,
    id: `w${i}`,
    at: 'start' as const,
    text: `Line number ${i}`,
  }));
  const crowded = fragment({
    beats: [
      { id: 'b1', say: 'A lot of writing.', ops: lines.slice(0, 8) },
      { id: 'b2', say: 'And more.', ops: lines.slice(8) },
    ],
  });
  assert.deepEqual(codes(crowded), ['region_overflow']);
  assert.equal(sceneRegionUse(crowded.scenes[0]).main?.peak, 10);

  // Clearing first makes room.
  const cleared = fragment({
    beats: [
      { id: 'b1', say: 'A lot of writing.', ops: lines.slice(0, 8) },
      {
        id: 'b2',
        say: 'And more.',
        ops: [{ op: 'clear', at: 'start', region: 'main' }, ...lines.slice(8)],
      },
    ],
  });
  assert.deepEqual(codes(cleared), []);
});

test('a formula KaTeX cannot read is an error, and so is a plot that is not y = f(x)', () => {
  const math = fragment({
    beats: [
      {
        id: 'b1',
        say: 'Broken.',
        ops: [{ op: 'math', id: 'eq1', at: 'start', latex: '\\frac{1}{' }],
      },
    ],
  });
  assert.deepEqual(codes(math), ['latex']);

  const plot = (expr: string) =>
    fragment({
      layout: 'board-plus-figure',
      beats: [
        {
          id: 'b1',
          say: 'A graph.',
          ops: [{ op: 'plot', id: 'p1', at: 'start', expr, x_min: 0, x_max: 4 }],
        },
      ],
    });
  assert.deepEqual(codes(plot('10*x - 5*x^2')), []);
  assert.deepEqual(codes(plot('a*x')), ['plot_expr']);
});

test('concept checks are wired to real remediation scenes', () => {
  const gated = fragment({
    gate: {
      type: 'mcq',
      prompt: 'Which?',
      options: ['A', 'B'],
      answer: 2,
      explain: 'B.',
      on_wrong: ['nope'],
    },
  });
  assert.deepEqual(codes(gated).sort(), ['gate_answer', 'on_wrong_missing']);

  const script = fragment({
    gate: {
      type: 'mcq',
      prompt: 'Which?',
      options: ['A', 'B'],
      answer: 1,
      explain: 'B.',
      on_wrong: ['s2'],
    },
  });
  script.scenes.push({
    id: 's2',
    kind: 'concept',
    layout: 'full',
    beats: [{ id: 'b2', say: 'More.', ops: [] }],
  });
  assert.deepEqual(codes(script), ['on_wrong_kind']);
});

test('the lesson profile wants six to twelve main scenes; ids are unique', () => {
  assert.deepEqual(codes(fragment(), 'lesson'), ['scene_count']);
  const twice = fragment();
  twice.scenes.push({ ...twice.scenes[0] });
  assert.deepEqual(codes(twice).sort(), ['beat_id', 'scene_id']);
});

test('board maths wraps spans and trusts nothing else', () => {
  const wrapped = wrapSpans('u_x = u\\cos\\theta,\\; u_y = u\\sin\\theta', [
    'u_y = u\\sin\\theta',
    'missing',
  ]);
  assert.deepEqual(wrapped.keys, ['s0', null]);
  const ok = renderBoardMath(wrapped.latex, { display: true, strict: true });
  assert.equal(ok.ok, true);
  assert.match(ok.html, /data-bs="s0"/u);

  // Links, ids, classes and other data attributes from a script are not honoured.
  const hostile = renderBoardMath(
    '\\href{javascript:alert(1)}{x} \\htmlId{boo}{y} \\htmlData{evil=1}{z}',
    { display: false }
  );
  assert.doesNotMatch(hostile.html, /href=|id="boo"|data-evil/u);

  assert.equal(renderBoardMath('\\frac{1}{', { display: true, strict: true }).ok, false);
  assert.equal(renderBoardMath('\\ce{H2O}', { display: true, strict: true }).ok, true);
  assert.equal(spanProblem('a + a', 'a'), 'ambiguous');
  assert.equal(latexVisibleLength('u_x = 20\\cos 30^\\circ \\approx 17.3\\ \\text{m/s}'), 17);
});
