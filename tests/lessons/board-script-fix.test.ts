/**
 * Lesson explainer — mending a model's Board Script (src/lib/lesson/board-script-fix.ts).
 *
 * Three promises: a sound script comes back untouched; mending twice changes
 * nothing more; and with `force` the result passes the checks. Each rule is
 * tested on its own, then a seeded run breaks the fixture lesson at random,
 * several ways at once, and checks the promises hold.
 * allmd/LESSON_EXPLAINER_PLAN.md §17.
 *
 * LESSON_FIX_FUZZ=5000 runs a longer soak than the default.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseSay } from '../../src/lib/lesson/board-script';
import { parseBoardScript } from '../../src/lib/lesson/board-script-check';
import {
  fixBoardScript,
  plainMath,
  restoreEscapes,
  scenesWithErrors,
  tidySay,
  unDoubleEscape,
  type FixNote,
} from '../../src/lib/lesson/board-script-fix';
import { sceneRegionUse } from '../../src/lib/lesson/layout-budget';

type Json = Record<string, unknown>;
type AnyBeat = { id: unknown; say: unknown; ops: Json[]; claims?: Json[] };
type AnyScene = {
  id: string;
  kind: string;
  layout: string;
  title?: unknown;
  beats: AnyBeat[];
  gate?: Json;
};
type AnyScript = Json & { scenes: AnyScene[] };

const FIXTURE = readFileSync(
  join(process.cwd(), 'src', 'lib', 'lesson', 'schema', 'fixtures', 'projectile-two-motions.en.json'),
  'utf8'
);
const fixture = (): AnyScript => JSON.parse(FIXTURE) as AnyScript;

/** A small valid fragment: one scene, to break one rule at a time. */
function fragment(scene: Partial<AnyScene> = {}, more: AnyScene[] = []): AnyScript {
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
            id: 's1b1',
            say: "Here is a formula. <mark name='m1'/>Look at the second term.",
            ops: [
              { op: 'math', id: 'eq1', at: 'start', latex: 'v = u + a t' },
              { op: 'highlight', at: 'm1', target: 'eq1', style: 'circle', span: 'a t' },
            ],
          },
        ],
        ...scene,
      },
      ...more,
    ],
  };
}

const errors = (script: unknown, profile: 'lesson' | 'fragment' = 'fragment') => {
  const parsed = parseBoardScript(script, profile);
  return parsed.ok
    ? []
    : parsed.issues
        .filter((issue) => issue.level === 'error')
        .map((issue) => `${issue.code} ${issue.path}`);
};

/** Mend without force and expect a clean script. */
function mended(input: unknown, profile: 'lesson' | 'fragment' = 'fragment') {
  const out = fixBoardScript(input, { profile });
  assert.deepEqual(errors(out.script, profile), [], JSON.stringify(out.notes, null, 1));
  // Mending again changes nothing.
  const again = fixBoardScript(out.script, { profile });
  assert.deepEqual(again.script, out.script);
  assert.deepEqual(again.notes, []);
  return { script: out.script as AnyScript, notes: out.notes };
}

const levels = (notes: FixNote[]) => [...new Set(notes.map((note) => note.level))].sort();
const codes = (notes: FixNote[]) => [...new Set(notes.map((note) => note.code))].sort();

// ─── The three promises on sound input ──────────────────────────────────────

test('a sound script comes back equal to the input, with no notes, forced or not', () => {
  for (const profile of ['lesson', 'fragment'] as const) {
    for (const force of [false, true]) {
      const input = fixture();
      const out = fixBoardScript(input, { profile, force });
      assert.equal(JSON.stringify(out.script), JSON.stringify(input), 'same content, same key order');
      assert.deepEqual(out.notes, []);
      assert.notEqual(out.script, input, 'a new value, never the input itself');
    }
  }
  const small = fragment();
  assert.deepEqual(fixBoardScript(small, { profile: 'fragment' }), { script: small, notes: [] });
});

test('input that is not a script is handed back as it is, and nothing throws', () => {
  for (const input of [null, undefined, 7, 'x', [], {}, { scenes: 'no' }, { scenes: [null, 3, 'x', []] }]) {
    const out = fixBoardScript(input, { force: true });
    assert.deepEqual(out.script, input);
  }
  // Scenes that are objects but hold nonsense do not throw either.
  const junk = {
    scenes: [
      { beats: [null, { ops: [1, 'x', null, { op: 7 }], say: {} }], gate: 'yes' },
      { beats: 'none' },
    ],
  };
  assert.doesNotThrow(() => fixBoardScript(junk, { force: true }));
});

// ─── Shape ──────────────────────────────────────────────────────────────────

test('fields Board Script does not have are removed at every level', () => {
  const script = fragment();
  const scene = script.scenes[0] as unknown as Json;
  scene.goal = 'what this scene teaches';
  (script.scenes[0].beats[0] as unknown as Json).note = 'an aside';
  script.scenes[0].beats[0].ops[0].x = 10;
  script.scenes[0].beats[0].ops[1].reason = 'emphasis';
  const out = mended(script);
  assert.deepEqual(out.script, fragment());
  assert.deepEqual(levels(out.notes), ['tidy']);
});

test('names a model reaches for become ours: op, layout, kind, colour, highlight style', () => {
  const script = fragment({
    kind: 'Intro',
    layout: 'two_column',
    beats: [
      {
        id: 's1b1',
        say: 'Text and a formula.',
        ops: [
          { op: 'text', id: 'w1', at: 'start', text: 'Hello', color: 'red' },
          { op: 'equation', id: 'eq1', at: 'start', latex: 'a = b', display: 'false', region: 'side' },
          { op: 'highlight', at: 'start', target: 'eq1', style: 'rectangle', color: 'chartreuse' },
          { op: 'wait', at: 'start', ms: '4500' },
        ],
      },
    ],
  });
  const out = mended(script);
  const scene = out.script.scenes[0];
  assert.equal(scene.kind, 'concept');
  assert.equal(scene.layout, 'two-column');
  assert.deepEqual(scene.beats[0].ops, [
    { op: 'write', id: 'w1', at: 'start', text: 'Hello', color: 'warn' },
    { op: 'math', id: 'eq1', at: 'start', latex: 'a = b', display: false, region: 'side' },
    { op: 'highlight', at: 'start', target: 'eq1', style: 'box' },
    { op: 'pause', at: 'start', ms: 3000 },
  ]);
});

test('an op of no known kind, a reserved op and an op that is not an object are left out', () => {
  const script = fragment();
  script.scenes[0].beats[0].ops.push(
    { op: 'sim', id: 'sim1', at: 'start' },
    { op: 'teleport', at: 'start' },
    'nonsense' as unknown as Json
  );
  const out = mended(script);
  assert.equal(out.script.scenes[0].beats[0].ops.length, 2);
  assert.ok(out.notes.some((note) => note.code === 'op_removed' && note.level === 'changed'));
});

test('a very long write becomes several writes of the same text', () => {
  const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const script = fragment({
    beats: [{ id: 's1b1', say: 'A wall of text.', ops: [{ op: 'write', id: 'w1', at: 'start', text: long }] }],
  });
  const out = mended(script);
  const writes = out.script.scenes[0].beats[0].ops.filter((op) => op.op === 'write');
  assert.ok(writes.length >= 2);
  assert.equal(writes.map((op) => op.text).join(' '), long);
  assert.ok(writes.every((op) => (op.text as string).length <= 200));
  assert.equal(new Set(writes.map((op) => op.id)).size, writes.length);
});

test('figure numbers are brought into range; a shape or diagram with nothing usable is taken out', () => {
  const script = fragment({
    layout: 'board-plus-figure',
    beats: [
      {
        id: 's1b1',
        say: 'A figure.',
        ops: [
          { op: 'draw', id: 'd1', at: 'start', shape: { kind: 'line', from: { x: -20, y: 10 }, to: { x: 1200, y: 900 }, bold: true } },
          { op: 'draw', id: 'd2', at: 'start', shape: { kind: 'polygon', points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] } },
          { op: 'diagram', id: 'g1', at: 'start', template: 'projectile', params: { u: 500, theta_deg: '95', show_range: 'true', wind: 3 } },
          { op: 'diagram', id: 'g2', at: 'start', template: 'pulley', params: {} },
          { op: 'diagram', id: 'g3', at: 'start', template: 'free_body', params: { forces: [{ key: 'W', label: 'Weight of the block', angle_deg: -90, size: 9 }] } },
        ],
      },
    ],
  });
  const out = mended(script);
  const ops = out.script.scenes[0].beats[0].ops;
  assert.deepEqual(ops.map((op) => op.id), ['d1', 'g1', 'g3']);
  assert.deepEqual(ops[0].shape, { kind: 'line', from: { x: 0, y: 10 }, to: { x: 1000, y: 750 } });
  assert.deepEqual(ops[1].params, { u: 200, theta_deg: 80, show_range: true });
  const force = ((ops[2].params as Json).forces as Json[])[0];
  assert.equal(force.key, 'w');
  assert.equal(force.angle_deg, 270);
  assert.equal(force.size, 3);
  assert.ok((force.label as string).length <= 12);
  assert.ok(out.notes.some((note) => note.level === 'removed'), 'what was taken out is flagged');
});

// ─── Narration ──────────────────────────────────────────────────────────────

test('tidySay: marks in any spelling become well-formed, repeats and other markup go', () => {
  const cases: Array<[string, string]> = [
    ['Plain text.', 'Plain text.'],
    ["A <mark name='m1'/>b.", "A <mark name='m1'/>b."],
    ['A <mark name="m1">b.', 'A <mark name="m1"/>b.'],
    ['A <mark name=m2/>b <m3/> c.', 'A <mark name="m2"/>b <mark name="m3"/> c.'],
    ['A <mark name="1"/>b.', 'A <mark name="m1"/>b.'],
    ["A <mark name='m1'/>b <mark name='m1'/>c.", "A <mark name='m1'/>b c."],
    ['If x < 5 and y >= 2 then <b>bold</b>.', 'If x less than 5 and y greater than or equal to 2 then bold.'],
    ['Wait <break time="300ms"/> here.', 'Wait here.'],
    ['A <mark name="m0"/>b <mark name="m100"/>c.', 'A b c.'],
    ['Heat -> work.', 'Heat gives work.'],
  ];
  for (const [input, want] of cases) assert.equal(tidySay(input), want, input);
  // Untouched input is the same string, not a copy with tidied spaces.
  const sound = "Two  spaces <mark name='m1'/> stay.";
  assert.equal(tidySay(sound), sound);
});

test('an op that names a mark its beat does not have fires with the op before it', () => {
  const script = fragment({
    beats: [
      {
        id: 's1b1',
        say: "First. <mark name='m1'/>Second.",
        ops: [
          { op: 'write', id: 'w1', at: 'M1', text: 'one' },
          { op: 'write', id: 'w2', at: 'm7', text: 'two' },
          { op: 'write', id: 'w3', at: "<mark name='m1'/>", text: 'three' },
          { op: 'write', id: 'w4', at: 150, text: 'four' },
          { op: 'write', id: 'w5', at: 50, text: 'five' },
          { op: 'write', id: 'w6', at: 'end', text: 'six' },
          { op: 'write', id: 'w7', text: 'seven' },
        ],
      },
    ],
  });
  const out = mended(script);
  assert.deepEqual(
    out.script.scenes[0].beats[0].ops.map((op) => op.at),
    ['m1', 'm1', 'm1', 1, 0.5, 1, 1]
  );
});

test('a beat too long to speak in one go is split, and its marks and ops go with their words', () => {
  const script = fragment({
    beats: [
      {
        id: 's1b1',
        say: "One is here. <mark name='m1'/>Two is here. Three <mark name='m2'/>is here. Four is here. Five.",
        ops: [
          { op: 'write', id: 'w0', at: 'start', text: 'zero' },
          { op: 'write', id: 'w1', at: 'm1', text: 'one' },
          { op: 'write', id: 'w2', at: 'm2', text: 'two' },
          { op: 'write', id: 'w3', at: 0.99, text: 'three' },
        ],
        claims: [{ id: 'c1', expr: '1 + 1', given: {}, result: '2', shown_in: 'w3' }],
      },
    ],
  });
  const out = mended(script);
  const beats = out.script.scenes[0].beats;
  assert.equal(beats.length, 3);
  assert.equal(beats[0].id, 's1b1');
  assert.equal(new Set(beats.map((beat) => beat.id)).size, 3);
  assert.deepEqual(
    beats.map((beat) => parseSay(beat.say as string).text),
    ['One is here. Two is here.', 'Three is here. Four is here.', 'Five.']
  );
  assert.deepEqual(
    beats.map((beat) => beat.ops.map((op) => op.id)),
    [['w0', 'w1'], ['w2'], ['w3']]
  );
  assert.deepEqual(
    beats.map((beat) => parseSay(beat.say as string).marks.map((mark) => mark.name)),
    [['m1'], ['m2'], []]
  );
  assert.equal(beats[2].claims?.length, 1, 'claims stay with the last part, where everything they name exists');
  assert.ok(out.notes.some((note) => note.code === 'beat_split' && note.level === 'changed'));
});

test('one sentence longer than a beat may be is cut at a clause', () => {
  const sentence = `${Array.from({ length: 30 }, (_, i) => `the force on charge ${i} adds up`).join(', ')}.`;
  const script = fragment({
    beats: [{ id: 's1b1', say: sentence, ops: [{ op: 'write', id: 'w1', at: 0.5, text: 'half way' }] }],
  });
  const out = mended(script);
  const beats = out.script.scenes[0].beats;
  assert.ok(beats.length >= 3);
  for (const beat of beats) assert.ok(parseSay(beat.say as string).text.length <= 240);
  assert.equal(beats.flatMap((beat) => beat.ops).length, 1, 'the op is kept, once');
});

test('a beat with nothing to say gives its board work to the beat next to it', () => {
  const script = fragment({
    beats: [
      { id: 's1b1', say: '   ', ops: [{ op: 'write', id: 'w1', at: 0.4, text: 'first' }] },
      { id: 's1b2', say: 'Now we speak.', ops: [{ op: 'write', id: 'w2', at: 'start', text: 'second' }] },
      { id: 's1b3', say: '', ops: [{ op: 'write', id: 'w3', at: 'start', text: 'third' }] },
    ],
  });
  const out = mended(script);
  const beats = out.script.scenes[0].beats;
  assert.equal(beats.length, 1);
  assert.deepEqual(
    beats[0].ops.map((op) => [op.id, op.at]),
    [['w1', 'start'], ['w2', 'start'], ['w3', 1]]
  );
});

// ─── Ids ────────────────────────────────────────────────────────────────────

test('ids are made valid and unique: beats across the lesson, claims, elements', () => {
  const second: AnyScene = {
    id: 's2',
    kind: 'concept',
    layout: 'full',
    beats: [
      {
        id: 's1b1',
        say: 'Same id as the first scene.',
        ops: [
          { op: 'write', id: 'Eq-1', at: 'start', text: 'x' },
          { op: 'highlight', at: 'start', target: 'Eq-1', style: 'box' },
        ],
        claims: [{ id: 'c1', expr: '2*2', given: {}, result: '4' }],
      },
      {
        id: 'Beat 2',
        say: 'A bad id.',
        ops: [{ op: 'write', at: 'start', text: 'no id' }],
        claims: [{ id: 'c1', expr: '3*3', given: {}, result: '9' }],
      },
      { id: 7, say: 'A number as an id.', ops: [] },
    ],
  };
  const out = mended(fragment({}, [second]));
  const all = out.script.scenes.flatMap((scene) => scene.beats.map((beat) => beat.id as string));
  assert.equal(new Set(all).size, all.length);
  assert.equal(out.script.scenes[0].beats[0].id, 's1b1', 'the first holder of an id keeps it');
  for (const id of all) assert.match(id, /^[a-z][a-z0-9_]{0,31}$/u);
  const claims = out.script.scenes[1].beats.flatMap((beat) => (beat.claims ?? []).map((claim) => claim.id));
  assert.equal(new Set(claims).size, 2);
  const ops = out.script.scenes[1].beats[0].ops;
  assert.equal(ops[0].id, 'eq_1');
  assert.equal(ops[1].target, 'eq_1', 'a reference is cleaned the same way as the id it names');
  assert.match(out.script.scenes[1].beats[1].ops[0].id as string, /^[a-z][a-z0-9_]{0,31}$/u);
});

test('a new beat id never takes one a later scene already uses', () => {
  const script = fragment(
    {
      beats: [
        { id: 's1b1', say: 'One. Two. Three.', ops: [] },
        { id: 's1b1_1', say: 'Already here.', ops: [] },
      ],
    },
    [{ id: 's2', kind: 'concept', layout: 'full', beats: [{ id: 's1b1_2', say: 'And here.', ops: [] }] }]
  );
  const out = mended(script);
  const ids = out.script.scenes.flatMap((scene) => scene.beats.map((beat) => beat.id));
  assert.deepEqual(ids, ['s1b1', 's1b1_3', 's1b1_1', 's1b1_2']);
});

test('the same id on two kinds of element: the second gets its own id and later references follow it', () => {
  const script = fragment({
    beats: [
      { id: 's1b1', say: 'A line of text.', ops: [{ op: 'write', id: 'e1', at: 'start', text: 'words' }] },
      {
        id: 's1b2',
        say: 'Then a formula with the same name.',
        ops: [
          { op: 'math', id: 'e1', at: 'start', latex: 'a = b' },
          { op: 'highlight', at: 0.5, target: 'e1', style: 'underline', span: 'b' },
        ],
        claims: [{ id: 'c1', expr: '1', given: {}, result: '1', shown_in: 'e1' }],
      },
    ],
  });
  const out = mended(script);
  const [first, second] = out.script.scenes[0].beats;
  assert.equal(first.ops[0].id, 'e1');
  const renamed = second.ops[0].id as string;
  assert.notEqual(renamed, 'e1');
  assert.equal(second.ops[1].target, renamed);
  assert.equal(second.ops[1].span, 'b', 'the span still names part of the formula');
  assert.equal(second.claims?.[0].shown_in, renamed);
});

// ─── Layout and regions ─────────────────────────────────────────────────────

test('the layout follows what the scene draws, and a region the layout lacks falls back to main', () => {
  const figure = mended(
    fragment({
      layout: 'two-column',
      beats: [
        {
          id: 's1b1',
          say: 'A plot beside notes.',
          ops: [
            { op: 'plot', id: 'p1', at: 'start', expr: 'x^2', x_min: 0, x_max: 2 },
            { op: 'write', id: 'w1', at: 'start', text: 'note', region: 'side' },
            { op: 'write', id: 'w2', at: 'start', text: 'wrong', region: 'figure' },
            { op: 'write', id: 'w3', at: 'start', text: 'A title in the wrong place', style: 'title', region: 'main' },
          ],
        },
      ],
    })
  );
  assert.equal(figure.script.scenes[0].layout, 'board-plus-figure');
  const ops = figure.script.scenes[0].beats[0].ops;
  assert.equal(ops[1].region, undefined);
  assert.equal(ops[2].region, undefined);
  assert.equal(ops[3].style, 'heading');

  const side = mended(
    fragment({
      beats: [{ id: 's1b1', say: 'Two columns.', ops: [{ op: 'write', id: 'w1', at: 'start', text: 'aside', region: 'side' }] }],
    })
  );
  assert.equal(side.script.scenes[0].layout, 'two-column');
});

// ─── Targets ────────────────────────────────────────────────────────────────

test('a highlight or erase of something not on the board is left out; a bad span or part is dropped', () => {
  const script = fragment({
    layout: 'board-plus-figure',
    beats: [
      {
        id: 's1b1',
        say: "A formula. <mark name='m1'/>Then it goes.",
        ops: [
          { op: 'highlight', at: 'start', target: 'eq1', style: 'box' },
          { op: 'math', id: 'eq1', at: 0.2, latex: 'x + x = 2x' },
          { op: 'highlight', at: 0.3, target: 'eq1', style: 'circle', span: 'x' },
          { op: 'highlight', at: 0.3, target: 'eq1', style: 'circle', span: '2x' },
          { op: 'diagram', id: 'g1', at: 0.3, template: 'incline', params: { angle_deg: 30 } },
          { op: 'highlight', at: 0.4, target: 'g1', style: 'circle', part: 'pulley' },
          { op: 'highlight', at: 0.4, target: 'g1', style: 'circle', part: 'block' },
          { op: 'erase', at: 'm1', target: 'eq1' },
          { op: 'erase', at: 'm1', target: 'eq1' },
          { op: 'highlight', at: 0.9, target: 'eq1', style: 'box' },
          { op: 'erase', at: 0.95, target: 'never_made' },
        ],
        claims: [{ id: 'c1', expr: '1', given: {}, result: '1', shown_in: 'nowhere' }],
      },
    ],
  });
  const out = mended(script);
  const beat = out.script.scenes[0].beats[0];
  assert.deepEqual(
    beat.ops.map((op) => [op.op, op.span ?? op.part ?? null]),
    [
      ['math', null],
      ['highlight', null],
      ['highlight', '2x'],
      ['diagram', null],
      ['highlight', null],
      ['highlight', 'block'],
      ['erase', null],
    ]
  );
  assert.equal(beat.claims?.[0].shown_in, undefined);
  assert.deepEqual(levels(out.notes), ['tidy']);
});

// ─── Board space ────────────────────────────────────────────────────────────

const lines = (from: number, count: number, at: unknown = 'start'): Json[] =>
  Array.from({ length: count }, (_, i) => ({
    op: 'write',
    id: `w${from + i}`,
    at,
    text: `Line number ${from + i}`,
  }));

test('a region that would spill is cleared before the beat that spills writes in it', () => {
  const script = fragment({
    beats: [
      { id: 's1b1', say: 'Six lines.', ops: lines(0, 6) },
      { id: 's1b2', say: 'Three more fit, in smaller type.', ops: lines(6, 3) },
      {
        id: 's1b3',
        say: "First we look back. <mark name='m1'/>Then four more.",
        ops: [{ op: 'highlight', at: 'start', target: 'w0', style: 'box' }, ...lines(9, 4, 'm1')],
      },
      {
        id: 's1b4',
        say: 'And the old line is gone.',
        ops: [
          { op: 'highlight', at: 'start', target: 'w1', style: 'box' },
          { op: 'highlight', at: 'start', target: 'w9', style: 'box' },
        ],
      },
    ],
  });
  assert.deepEqual(errors(script), ['region_overflow scenes.s1.regions.main']);
  const out = mended(script);
  const beats = out.script.scenes[0].beats;
  assert.equal(beats[1].ops.length, 3, 'nine lines fit with smaller type: nothing is cleared');
  assert.deepEqual(
    beats[2].ops.map((op) => op.op),
    ['highlight', 'clear', 'write', 'write', 'write', 'write']
  );
  assert.deepEqual(beats[2].ops[1], { op: 'clear', at: 'm1', region: 'main' });
  assert.deepEqual(
    beats[3].ops.map((op) => op.target),
    ['w9'],
    'a highlight of a wiped line is left out'
  );
  const use = sceneRegionUse(out.script.scenes[0] as never).main;
  assert.ok(use && use.peak <= use.limit);
  assert.ok(
    out.notes.some((note) => note.code === 'board_cleared' && note.level === 'changed' && note.beatId === 's1b3')
  );
});

test('a beat that fills the board by itself is cleared part-way through', () => {
  const script = fragment({ beats: [{ id: 's1b1', say: 'Far too much at once.', ops: lines(0, 12, 0.5) }] });
  const out = mended(script);
  const ops = out.script.scenes[0].beats[0].ops;
  assert.equal(ops.filter((op) => op.op === 'write').length, 12, 'nothing written is lost');
  assert.deepEqual(
    ops.filter((op) => op.op === 'clear'),
    [{ op: 'clear', at: 0.5, region: 'main' }]
  );
});

test('each region is cleared on its own, and a third title makes room for itself', () => {
  const side = (from: number, count: number): Json[] =>
    lines(from, count).map((op) => ({ ...op, region: 'side' }));
  const script = fragment({
    layout: 'two-column',
    beats: [
      { id: 's1b1', say: 'Both columns fill.', ops: [...lines(0, 8), ...side(20, 8)] },
      { id: 's1b2', say: 'The side takes more.', ops: side(40, 4) },
      {
        id: 's1b3',
        say: 'Three titles.',
        ops: ['One', 'Two', 'Three'].map((text, i) => ({ op: 'write', id: `t${i}`, at: 'start', text, style: 'title' })),
      },
    ],
  });
  const out = mended(script);
  const [, second, third] = out.script.scenes[0].beats;
  assert.deepEqual(second.ops[0], { op: 'clear', at: 'start', region: 'side' });
  assert.deepEqual(
    third.ops.map((op) => op.op),
    ['write', 'write', 'clear', 'write']
  );
  assert.equal(third.ops[2].region, 'title');
});

test('a long heading too big for the board on its own becomes plain text', () => {
  const text = Array.from({ length: 30 }, () => 'heading').join(' ').slice(0, 200);
  const script = fragment({
    layout: 'two-column',
    beats: [{ id: 's1b1', say: 'A huge heading.', ops: [{ op: 'write', id: 'h1', at: 'start', text, style: 'heading' }] }],
  });
  assert.deepEqual(errors(script), ['region_overflow scenes.s1.regions.main']);
  const out = mended(script);
  assert.equal(out.script.scenes[0].beats[0].ops[0].style, undefined);
  assert.equal(out.script.scenes[0].beats[0].ops[0].text, text);
});

test('a board title of up to two lines is allowed; a longer one is cut only when forced', () => {
  const title = (text: string) =>
    fragment({ beats: [{ id: 's1b1', say: 'A title.', ops: [{ op: 'write', id: 't1', at: 'start', text, style: 'title' }] }] });
  assert.deepEqual(errors(title('x'.repeat(34))), []);
  assert.deepEqual(errors(title('Coulomb’s law in vector form and the superposition principle')), []);
  const long = title(Array.from({ length: 20 }, () => 'title').join(' '));
  assert.deepEqual(errors(long), ['region_overflow scenes.s1.regions.title']);
  const forced = fixBoardScript(long, { profile: 'fragment', force: true });
  assert.deepEqual(errors(forced.script), []);
  assert.ok(forced.notes.some((note) => note.level === 'removed' && note.code === 'text_cut'));
});

// ─── Formulas and plots ─────────────────────────────────────────────────────

test('formulas: delimiters, lost and doubled backslashes, a bare %, the usual slips', () => {
  assert.equal(
    restoreEscapes('E = h\nu, \theta \times 2, \frac{a}{b}, \beta, \rho'),
    'E = h\\nu, \\theta \\times 2, \\frac{a}{b}, \\beta, \\rho'
  );
  assert.equal(restoreEscapes('a = b \\\\\nu = 5'), 'a = b \\\\\nu = 5', 'a new line that starts with u is not \\nu');
  assert.equal(unDoubleEscape('\\\\frac{a}{b} \\\\times 2'), '\\frac{a}{b} \\times 2');
  const aligned = '\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}';
  assert.equal(unDoubleEscape(aligned), aligned);
  assert.equal(unDoubleEscape('a \\\\ b'), 'a \\\\ b');

  const formula = (latex: string, display?: boolean) =>
    mended(
      fragment({
        beats: [
          {
            id: 's1b1',
            say: 'A formula.',
            ops: [{ op: 'math', id: 'eq1', at: 'start', latex, ...(display === undefined ? {} : { display }) }],
          },
        ],
      })
    ).script.scenes[0].beats[0].ops[0];
  assert.equal(formula('$v = u + at$').latex, 'v = u + at');
  assert.equal(formula('\\(v = u + at\\)').latex, 'v = u + at');
  assert.equal(formula('v = \\frac{u}{t').latex, 'v = \\frac{u}{t}');
  assert.equal(formula('T = 30\\celsius').latex, 'T = 30^\\circ\\mathrm{C}');
  assert.equal(formula('R = 5\\ohm').latex, 'R = 5\\Omega');
  assert.equal(formula('v = 5\\,\\unit{m/s}').latex, 'v = 5\\,\\,\\mathrm{m/s}');
  assert.equal(formula('\\text{v_x} = 3').latex, '\\text{v x} = 3');
  assert.equal(formula('a = b \\label{eq:one}').latex, 'a = b ');
  assert.equal(formula('a &= b \\\\ c &= d').latex, '\\begin{aligned}a &= b \\\\ c &= d\\end{aligned}');
  assert.equal(formula('\\eta = 40%').latex, '\\eta = 40\\%');
  assert.equal(formula('\\\\frac{1}{2} m v^2').latex, '\\frac{1}{2} m v^2');
  assert.equal(formula('E = h\nu').latex, 'E = h\\nu');
  const inline = formula('\\begin{align} a &= b \\end{align}', false);
  assert.equal(inline.display, undefined, 'an environment that only draws at display size');
});

test('plots: a range the wrong way round, "y =" in front, a curve written in t', () => {
  const plot = (op: Json) =>
    mended(
      fragment({
        layout: 'board-plus-figure',
        beats: [{ id: 's1b1', say: 'A plot.', ops: [{ op: 'plot', id: 'p1', at: 'start', ...op }] }],
      })
    ).script.scenes[0].beats[0].ops[0];
  assert.deepEqual(plot({ expr: 'y = 2*x', x_min: 5, x_max: 0 }), {
    op: 'plot',
    id: 'p1',
    at: 'start',
    expr: '2*x',
    x_min: 0,
    x_max: 5,
  });
  assert.equal(plot({ expr: '20*t - 5*t^2', x_min: '0', x_max: 4 }).expr, '20*x - 5*x^2');
  assert.equal(plot({ expr: 'x', x_min: 1, x_max: 1 }).x_max, 2);
});

test('plainMath gives a readable line for a formula that cannot be drawn', () => {
  assert.equal(
    plainMath('F = \\frac{k q_1 q_2}{r^2} \\times 10^{9}\\,\\text{N}'),
    'F = (k q_1 q_2)/(r^2) × 10^9 N'
  );
});

// ─── Concept checks ─────────────────────────────────────────────────────────

const remediation: AnyScene = {
  id: 's1r',
  kind: 'remediation',
  layout: 'full',
  beats: [{ id: 's1rb1', say: 'Another way to see it.', ops: [] }],
};

test('concept checks: answers in any spelling, repeated options, remediation that does not exist', () => {
  const gate = (value: Json, more: AnyScene[] = [remediation]) => mended(fragment({ gate: value }, more));
  const base = { type: 'mcq', prompt: 'Which?', explain: 'Because.', on_wrong: ['s1r'] };

  const byText = gate({ ...base, options: ['one', 'two', 'three'], answer: 'Two' });
  assert.equal(byText.script.scenes[0].gate?.answer, 1);
  const byLetter = gate({ ...base, options: ['one', 'two', 'three'], answer: 'c' });
  assert.equal(byLetter.script.scenes[0].gate?.answer, 2);

  const repeated = gate({ ...base, options: ['one', 'Two', 'two ', 'three'], answer: 3 });
  assert.deepEqual(repeated.script.scenes[0].gate?.options, ['one', 'Two', 'three']);
  assert.equal(repeated.script.scenes[0].gate?.answer, 2, 'the answer follows its option');

  const many = gate({ ...base, options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], answer: 6 });
  assert.deepEqual(many.script.scenes[0].gate?.options, ['a', 'b', 'c', 'd', 'g']);
  assert.equal(many.script.scenes[0].gate?.answer, 4);

  const wrong = gate({ ...base, options: ['one', 'two'], answer: 0, on_wrong: ['s9r', 's1r', 's1', 's1r'] });
  assert.deepEqual(wrong.script.scenes[0].gate?.on_wrong, ['s1r']);

  const numeric = gate(
    { type: 'numeric', prompt: 'How fast, in m/s?', answer_value: '20', unit: 'm/s', on_wrong: 'none' },
    []
  );
  assert.deepEqual(numeric.script.scenes[0].gate, {
    type: 'numeric',
    prompt: 'How fast, in m/s?',
    answer_value: 20,
    unit: 'm/s',
    on_wrong: [],
    tolerance: 0.4,
    explain: 'The answer is 20 m/s.',
  });

  const inRemediation = mended(
    fragment({}, [{ ...remediation, gate: { ...base, options: ['a', 'b'], answer: 0, on_wrong: [] } }])
  );
  assert.equal(inRemediation.script.scenes[1].gate, undefined);
});

test('a concept check that cannot be put right stays an error until forced; then it and its remediation go', () => {
  const script = fragment(
    { gate: { type: 'mcq', prompt: 'Which?', explain: 'Because.', options: ['one', 'two'], answer: 3, on_wrong: ['s1r'] } },
    [remediation]
  );
  const soft = fixBoardScript(script, { profile: 'fragment' });
  assert.deepEqual(errors(soft.script), ['gate_answer scenes.s1.gate']);
  const forced = fixBoardScript(script, { profile: 'fragment', force: true });
  assert.deepEqual(errors(forced.script), []);
  const out = forced.script as AnyScript;
  assert.equal(out.scenes[0].gate, undefined);
  assert.deepEqual(
    out.scenes.map((scene) => scene.id),
    ['s1'],
    'a remediation scene nothing leads to is not kept'
  );
  assert.ok(
    forced.notes.some((note) => note.level === 'removed' && note.code === 'gate_removed' && note.sceneId === 's1')
  );
});

// ─── Force ──────────────────────────────────────────────────────────────────

test('forced: a formula that cannot be drawn becomes plain text, and is flagged', () => {
  const script = fragment({
    beats: [
      {
        id: 's1b1',
        say: 'A broken formula.',
        ops: [
          { op: 'math', id: 'eq1', at: 'start', latex: 'F = \\frac{k q}{r^2} \\badmacro{x}' },
          { op: 'highlight', at: 0.5, target: 'eq1', style: 'box', span: 'k q' },
        ],
      },
    ],
  });
  assert.deepEqual(errors(fixBoardScript(script, { profile: 'fragment' }).script), [
    'latex scenes.s1.beats.s1b1.ops.eq1',
  ]);
  const forced = fixBoardScript(script, { profile: 'fragment', force: true });
  assert.deepEqual(errors(forced.script), []);
  const ops = (forced.script as AnyScript).scenes[0].beats[0].ops;
  assert.equal(ops[0].op, 'write');
  assert.equal(ops[0].id, 'eq1');
  assert.match(ops[0].text as string, /F = \(k q\)\/\(r\^2\)/u);
  assert.equal(ops[1].span, undefined, 'the highlight now marks the whole line');
  assert.ok(
    forced.notes.some((note) => note.level === 'removed' && note.code === 'formula_plain' && note.beatId === 's1b1')
  );
});

test('forced: a plot that does not parse and a worked formula with too many rows', () => {
  const rows = Array.from({ length: 9 }, (_, i) => `x_${i} &= \\frac{${i}}{2}`).join(' \\\\ ');
  const script = fragment({
    layout: 'board-plus-figure',
    beats: [
      {
        id: 's1b1',
        say: 'A plot and a long working.',
        ops: [
          { op: 'plot', id: 'p1', at: 'start', expr: '2 +* x)', x_min: 0, x_max: 1 },
          { op: 'math', id: 'eq1', at: 'start', latex: `\\begin{aligned}${rows}\\end{aligned}` },
        ],
      },
    ],
  });
  const forced = fixBoardScript(script, { profile: 'fragment', force: true });
  assert.deepEqual(errors(forced.script), []);
  const ops = (forced.script as AnyScript).scenes[0].beats[0].ops;
  assert.deepEqual(
    ops.map((op) => op.op),
    ['math']
  );
  assert.ok((ops[0].latex as string).split('\\\\').length < 9);
  assert.deepEqual(codes(forced.notes.filter((note) => note.level === 'removed')), ['formula_cut', 'op_removed']);
});

test('forced: what cannot play at all is reported, not hidden', () => {
  const silent = fragment({ beats: [{ id: 's1b1', say: '', ops: [{ op: 'write', id: 'w1', at: 'start', text: 'x' }] }] });
  const forced = fixBoardScript(silent, { profile: 'fragment', force: true });
  const parsed = parseBoardScript(forced.script, 'fragment');
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.deepEqual(scenesWithErrors(parsed.issues, ['s1']), ['s1']);

  const empty = fragment({ beats: [] });
  const emptied = parseBoardScript(fixBoardScript(empty, { profile: 'fragment', force: true }).script, 'fragment');
  assert.equal(emptied.ok, false);
  if (!emptied.ok) assert.deepEqual(scenesWithErrors(emptied.issues, ['s1']), ['s1']);
});

// ─── A seeded run: break the fixture at random, mend it ─────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = { next: () => number; int: (n: number) => number; pick: <T>(items: readonly T[]) => T };
function rngOf(seed: number): Rng {
  const next = mulberry32(seed);
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: (items) => items[int(items.length)] };
}

const real = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
/** The beats that are still objects with a list of ops (earlier mutations may have planted junk). */
const beatsOf = (scene: AnyScene): AnyBeat[] =>
  (scene.beats as unknown[]).filter((beat): beat is AnyBeat => real(beat) && Array.isArray(beat.ops));
const opsOf = (script: AnyScript): Json[] =>
  script.scenes.flatMap((scene) => beatsOf(scene).flatMap((beat) => (beat.ops as unknown[]).filter(real)));
const anyScene = (script: AnyScript, r: Rng) => r.pick(script.scenes);
const anyBeat = (script: AnyScript, r: Rng): AnyBeat =>
  r.pick(script.scenes.flatMap((scene) => beatsOf(scene)));
const anyOp = (script: AnyScript, r: Rng): Json | null => {
  const found = opsOf(script);
  return found.length ? r.pick(found) : null;
};
const opOf = (script: AnyScript, r: Rng, kinds: readonly string[]): Json | null => {
  const found = opsOf(script).filter((op) => kinds.includes(op.op as string));
  return found.length ? r.pick(found) : null;
};
const longRows = `\\begin{aligned}${Array.from({ length: 12 }, (_, i) => `a_${i} &= \\frac{1}{${i + 1}}`).join(' \\\\ ')}\\end{aligned}`;

/** Ways a model's script goes wrong. None of them leaves a scene with nothing to play. */
const MUTATIONS: Array<(script: AnyScript, r: Rng) => void> = [
  (s, r) => {
    (anyScene(s, r) as unknown as Json)[r.pick(['goal', 'notes', 'duration'])] = 'extra';
  },
  (s, r) => {
    (anyBeat(s, r) as unknown as Json)[r.pick(['note', 'duration_s', 'speaker'])] = 3;
  },
  (s, r) => {
    const op = anyOp(s, r);
    if (op) op[r.pick(['x', 'y', 'size', 'comment'])] = 12;
  },
  (s, r) => {
    const op = anyOp(s, r);
    if (op) op.at = r.pick(['m9', 'M1', "<mark name='m1'/>", 1.7, 55, -0.2, null, 'end', 'soon', undefined, 'm0', '0.5']);
  },
  (s, r) => {
    const beat = anyBeat(s, r);
    const extra = r.pick(["<mark name='m1'/>", '<mark name="m2">', '<b>bold</b>', '<break time="1s"/>', 'so x < 5', 'heat -> work', 'a >= b']);
    beat.say = `${String(beat.say)} ${extra}`;
  },
  (s, r) => {
    const beat = anyBeat(s, r);
    beat.say = Array.from({ length: 2 + r.int(5) }, () => String(beat.say)).join(' ');
  },
  (s, r) => {
    const beat = anyBeat(s, r);
    const tail = Array.from({ length: 40 }, (_, i) => `and then part ${i}`).join(', ');
    beat.say = `${String(beat.say).replace(/[.!?]\s*$/u, '')}, ${tail}.`;
  },
  (s, r) => {
    const beats = beatsOf(anyScene(s, r));
    if (beats.length > 1) r.pick(beats).say = r.pick<unknown>(['', '   ', 5]);
  },
  (s, r) => {
    anyBeat(s, r).id = r.pick<unknown>(['B-1', '', 7, 's1b1', 's2b1', null, 'a'.repeat(40)]);
  },
  (s, r) => {
    const op = opOf(s, r, ['write', 'math']);
    if (op) op.id = r.pick<unknown>(['Eq 1', 'e-1', 12, undefined, 'w1', 't1']);
  },
  (s, r) => {
    const a = opOf(s, r, ['write']);
    const b = opOf(s, r, ['math']);
    if (a && b) b.id = a.id;
  },
  (s, r) => {
    anyBeat(s, r).ops.push({
      op: 'highlight',
      at: r.pick<unknown>(['start', 0.5, 1]),
      target: r.pick(['nothing', 'eq1', 'w1', 't1']),
      style: r.pick(['circle', 'wavy', 'box']),
      span: r.pick<unknown>([undefined, 'zz', 'x']),
      part: r.pick<unknown>([undefined, 'pulley']),
    });
  },
  (s, r) => {
    anyBeat(s, r).ops.push({ op: 'erase', at: 'start', target: r.pick(['gone', 't1', 'eq1']) });
  },
  (s, r) => {
    const op = opOf(s, r, ['write', 'math']);
    if (op) op.region = r.pick<unknown>(['side', 'figure', 'title', 'main', 'left', 3]);
  },
  (s, r) => {
    const op = opOf(s, r, ['write']);
    if (op) op.style = r.pick(['title', 'heading', 'answer', 'huge', 'bullet']);
  },
  (s, r) => {
    anyBeat(s, r).ops.push(
      r.pick<Json>([
        { op: 'plot', id: 'px', at: 'start', expr: 'x^2', x_min: 0, x_max: 2 },
        { op: 'diagram', id: 'gx', at: 'start', template: 'incline', params: { angle_deg: 30 } },
        { op: 'draw', id: 'dx', at: 'start', shape: { kind: 'circle', center: { x: 500, y: 300 }, radius: 50 } },
      ])
    );
  },
  (s, r) => {
    const beat = anyBeat(s, r);
    const n = 3 + r.int(12);
    for (let i = 0; i < n; i += 1) {
      beat.ops.push({
        op: 'write',
        id: `fz${r.int(1000)}_${i}`,
        at: r.pick<unknown>(['start', 0.5, 1]),
        text: `Extra line ${i} `.repeat(1 + r.int(3)),
        region: r.pick<unknown>([undefined, undefined, 'side']),
      });
    }
  },
  (s, r) => {
    const op = opOf(s, r, ['write']);
    if (op) op.text = 'long '.repeat(20 + r.int(60));
  },
  (s, r) => {
    anyBeat(s, r).ops.push({ op: 'write', id: `tt${r.int(100)}`, at: 'start', style: 'title', text: 'A title '.repeat(2 + r.int(14)) });
  },
  (s, r) => {
    const op = opOf(s, r, ['math']);
    if (!op) return;
    const latex = String(op.latex);
    op.latex = r.pick<unknown>([
      `$${latex}$`,
      `${latex} \\frac{a}{`,
      `${latex} 30\\celsius`,
      'a &= b \\\\ c &= d',
      'E = h\nu',
      '\\\\frac{a}{b}',
      '50%',
      '\\nosuchmacro{x}',
      '',
      7,
      longRows,
    ]);
  },
  (s, r) => {
    const op = opOf(s, r, ['plot']);
    if (!op) return;
    Object.assign(
      op,
      r.pick<Json>([
        { x_min: 5, x_max: 0 },
        { expr: 'y = 2*t' },
        { expr: '2 +* x)' },
        { x_min: 'zero' },
        { y_min: 3, y_max: 3 },
        { x_label: 'a very long axis label indeed' },
      ])
    );
  },
  (s, r) => {
    const scene = s.scenes.find((candidate) => candidate.gate);
    if (!scene?.gate) return;
    Object.assign(
      scene.gate,
      r.pick<Json>([
        { answer: 9 },
        { answer: 'b' },
        { options: ['same', 'same', 'other'] },
        { on_wrong: ['s99', 's2r'] },
        { explain: undefined },
        { options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] },
        { prompt: 'p'.repeat(400) },
        { hint: 'x' },
        { options: ['only'] },
        { type: 'essay' },
        { on_wrong: 'none' },
      ])
    );
  },
  (s) => {
    const scene = s.scenes.find((candidate) => candidate.kind === 'remediation');
    if (scene) scene.gate = { type: 'mcq', prompt: 'Again?', explain: 'Yes.', options: ['a', 'b'], answer: 0, on_wrong: [] };
  },
  (s, r) => {
    const beat = s.scenes.flatMap((scene) => beatsOf(scene)).find((candidate) => Array.isArray(candidate.claims) && candidate.claims.length);
    if (!beat?.claims) return;
    Object.assign(
      beat.claims[0],
      r.pick<Json>([
        { given: { '2x': '1' } },
        { shown_in: 'nowhere' },
        { tolerance: 5 },
        { result: 12 },
        { expr: '' },
        { extra: true },
        { id: 'C 1' },
      ])
    );
  },
  (s, r) => {
    anyBeat(s, r).claims = Array.from({ length: 8 }, (_, i) => ({
      id: r.pick(['c1', `k${i}`]),
      expr: '1 + 1',
      given: {},
      result: '2',
    }));
  },
  (s, r) => {
    Object.assign(
      anyScene(s, r),
      r.pick<Json>([
        { layout: 'two_column' },
        { layout: 'wide' },
        { kind: 'intro' },
        { kind: 'answer' },
        { title: 12 },
        { title: 't'.repeat(120) },
        { layout: 'full' },
        { layout: 'board-plus-figure' },
      ])
    );
  },
  (s, r) => {
    anyBeat(s, r).ops.push(
      r.pick<unknown>([
        { op: 'sim', id: 'sm', at: 'start' },
        { op: 'teleport' },
        'text',
        null,
        4,
        { op: 'pause', at: 'start', ms: 9000 },
        { op: 'clear', at: 'start', region: 'everything' },
        { op: 'image', id: 'im', at: 'start', asset_id: 'https://x.test/a.png', alt: 'x' },
      ]) as Json
    );
  },
  (s, r) => {
    const scene = anyScene(s, r);
    const beat = beatsOf(scene)[0];
    const wanted = 26 + r.int(4);
    while (scene.beats.length < wanted) {
      scene.beats.push({ ...beat, id: `fzb${scene.id}_${scene.beats.length}`, ops: [] });
    }
  },
  (s, r) => {
    anyBeat(s, r).ops.push({
      op: 'draw',
      id: `dr${r.int(50)}`,
      at: 'start',
      shape: r.pick<Json>([
        { kind: 'line', from: { x: -5, y: 2000 }, to: { x: 10, y: 10 } },
        { kind: 'polygon', points: [{ x: 1, y: 1 }] },
        { kind: 'arc', center: { x: 1, y: 1 }, radius: 9000, start_deg: 0, end_deg: 720 },
        { kind: 'blob' },
        { kind: 'label', at: { x: 5, y: 5 }, text: 'a label that is much too long to fit' },
      ]),
    });
  },
  (s, r) => {
    const scene = anyScene(s, r);
    const odd = r.pick<unknown>([
      null,
      'beat',
      { id: 'odd', say: 'An odd beat with no ops field.' },
      { id: 'odd2', say: 'Ops is not a list.', ops: 'none' },
    ]);
    scene.beats.splice(r.int(scene.beats.length + 1), 0, odd as AnyBeat);
  },
];

/** Errors a forced mend may leave: only a scene with nothing left to play. */
function unplayable(script: AnyScript): boolean {
  return script.scenes.some(
    (scene) =>
      !Array.isArray(scene.beats) ||
      scene.beats.every((beat) => !parseSay(real(beat) && typeof beat.say === 'string' ? beat.say : '').text)
  );
}

test('a seeded run: scripts broken at random, several ways at once, always mend', () => {
  const rounds = Number(process.env.LESSON_FIX_FUZZ) || 250;
  const failures: string[] = [];
  let lossless = 0;
  let forcedOk = 0;
  let nothingToPlay = 0;
  for (let seed = 1; seed <= rounds; seed += 1) {
    const r = rngOf(seed);
    const script = fixture();
    const profile = r.pick(['lesson', 'fragment'] as const);
    const applied: number[] = [];
    for (let i = 0, n = 1 + r.int(6); i < n; i += 1) {
      const index = r.int(MUTATIONS.length);
      applied.push(index);
      MUTATIONS[index](script, r);
    }
    const label = `seed ${seed} (${profile}; mutations ${applied.join(',')})`;
    try {
      const before = JSON.stringify(script);
      const soft = fixBoardScript(script, { profile });
      assert.equal(JSON.stringify(script), before, 'the input is never touched');
      const again = fixBoardScript(soft.script, { profile });
      assert.deepEqual(again.script, soft.script, 'mending twice changes nothing more');
      assert.deepEqual(again.notes, [], 'and says nothing more');
      if (parseBoardScript(soft.script, profile).ok) lossless += 1;

      const forced = fixBoardScript(script, { profile, force: true });
      const parsed = parseBoardScript(forced.script, profile);
      if (!parsed.ok) {
        assert.ok(
          unplayable(forced.script as AnyScript),
          `still fails: ${JSON.stringify(parsed.issues.slice(0, 4))}`
        );
        nothingToPlay += 1;
      } else {
        forcedOk += 1;
        const forcedAgain = fixBoardScript(forced.script, { profile, force: true });
        assert.deepEqual(forcedAgain.script, forced.script, 'a forced mend is stable too');
        assert.deepEqual(forcedAgain.notes, []);
      }
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
  }
  assert.deepEqual(failures.slice(0, 12), [], `${failures.length} of ${rounds} runs failed`);
  if (process.env.LESSON_FIX_FUZZ) {
    console.warn(`fix soak: ${rounds} runs; ${lossless} mended with nothing taken out, ${forcedOk} valid when forced, ${nothingToPlay} had a scene with nothing to play`);
  }
  assert.ok(lossless > rounds * 0.5, `most breakage mends without taking anything out (${lossless} of ${rounds})`);
  assert.ok(nothingToPlay < rounds * 0.02, `a forced mend almost always plays (${nothingToPlay} of ${rounds} did not)`);
});
