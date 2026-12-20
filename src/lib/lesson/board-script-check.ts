/**
 * Lesson explainer — whole-document checks on a Board Script
 * (allmd/LESSON_EXPLAINER_PLAN.md §4 "Validation limits").
 *
 * The zod schema checks each value's shape. These checks need the whole
 * script: ids, marks, targets, concept-check wiring, how much fits on the
 * board, and whether every formula renders in the player's own KaTeX build.
 * So "passes here" means "plays in the player".
 *
 * Two profiles: `lesson` for a full lesson, `fragment` for a live answer or
 * a script still being written (no scene-count or length rules).
 */

import { compileExpression } from '@/lib/grapher/expression';

import { renderBoardMath, spanProblem } from './board-math';
import {
  DIAGRAM_PARTS,
  LAYOUT_REGIONS,
  RESERVED_OPS,
  boardScriptSchema,
  countSentences,
  hasForeignMarkup,
  isFigureOp,
  mainScenes,
  parseSay,
  type BoardOp,
  type BoardScript,
  type ElementOp,
  type Scene,
} from './board-script';
import { REGION_BUDGETS, mathTooWide, opRegion, sceneRegionUse } from './layout-budget';
import { buildSceneTimeline, orderedOps } from './timeline';

export type ScriptIssue = {
  level: 'error' | 'warning';
  code: string;
  /** Where: "scenes.s3.beats.s3b1.ops.eq1" style, built from ids. */
  path: string;
  message: string;
};

export type CheckProfile = 'lesson' | 'fragment';

export const MAX_SPOKEN_CHARS = 240;
export const MAX_SENTENCES = 2;
export const MAIN_SCENES_MIN = 6;
/** Sixteen scenes of about two minutes is a 30-minute lesson, the longest the pipeline writes. */
export const MAIN_SCENES_MAX = 16;
export const SCENE_MIN_MS = 60_000;
export const SCENE_MAX_MS = 150_000;
/**
 * The longest lesson, by estimate. A lesson's length and a student's place in it
 * are stored up to 60 minutes (LESSON_MAX_POSITION_MS); the gap is room for a
 * voice that reads slower than the estimate.
 */
export const LESSON_MAX_MS = 50 * 60_000;

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const value of values) (seen.has(value) ? twice : seen).add(value);
  return [...twice];
}

function checkScene(
  scene: Scene,
  script: BoardScript,
  profile: CheckProfile,
  issues: ScriptIssue[]
): void {
  const at = `scenes.${scene.id}`;
  const error = (code: string, path: string, message: string) =>
    issues.push({ level: 'error', code, path, message });
  const warn = (code: string, path: string, message: string) =>
    issues.push({ level: 'warning', code, path, message });
  const regions = LAYOUT_REGIONS[scene.layout];
  const budgets = REGION_BUDGETS[scene.layout];

  // What is on the board as the scene plays, to check targets in firing order.
  const live = new Map<string, ElementOp>();
  const everMade = new Set<string>();

  for (const beat of scene.beats) {
    const beatPath = `${at}.beats.${beat.id}`;
    const said = parseSay(beat.say);

    if (hasForeignMarkup(beat.say)) {
      error('say_markup', beatPath, 'Narration may hold only text and <mark name="m1"/> anchors.');
    }
    for (const name of duplicates(said.marks.map((m) => m.name))) {
      error('mark_repeated', beatPath, `Mark ${name} is used twice in this beat.`);
    }
    if (!said.text) error('say_empty', beatPath, 'This beat has nothing to say.');
    if (said.text.length > MAX_SPOKEN_CHARS) {
      error(
        'say_long',
        beatPath,
        `Narration is ${said.text.length} characters; the limit is ${MAX_SPOKEN_CHARS}.`
      );
    }
    const sentences = countSentences(said.text);
    if (sentences > MAX_SENTENCES) {
      error(
        'say_sentences',
        beatPath,
        `A beat holds at most ${MAX_SENTENCES} sentences; this one has ${sentences}.`
      );
    }

    for (const op of beat.ops) {
      if (
        typeof op.at === 'string' &&
        op.at !== 'start' &&
        !said.marks.some((m) => m.name === op.at)
      ) {
        error(
          'mark_missing',
          `${beatPath}.ops.${'id' in op ? op.id : op.op}`,
          `Mark ${op.at} is not in this beat's narration.`
        );
      }
    }

    for (const op of orderedOps(beat)) {
      const opPath = `${beatPath}.ops.${'id' in op ? op.id : op.op}`;
      checkOp(op, scene, opPath, error, warn);

      if (op.op === 'erase') {
        if (!live.has(op.target))
          error(
            'target_missing',
            opPath,
            `Nothing called "${op.target}" is on the board to erase.`
          );
        live.delete(op.target);
        continue;
      }
      if (op.op === 'clear') {
        for (const [id, made] of [...live])
          if (!op.region || opRegion(made) === op.region) live.delete(id);
        continue;
      }
      if (op.op === 'highlight') {
        const target = live.get(op.target);
        if (!target) {
          error(
            'target_missing',
            opPath,
            `Highlight points at "${op.target}", which is not on the board yet.`
          );
          continue;
        }
        if (op.span) {
          if (target.op !== 'math') {
            error('span_target', opPath, '`span` needs a formula as its target.');
          } else {
            const problem = spanProblem(target.latex, op.span);
            if (problem === 'not_found')
              error('span_missing', opPath, `"${op.span}" is not in the formula "${op.target}".`);
            if (problem === 'ambiguous')
              error(
                'span_ambiguous',
                opPath,
                `"${op.span}" occurs more than once in "${op.target}".`
              );
            if (problem === 'unbalanced')
              error('span_braces', opPath, `"${op.span}" has unpaired braces.`);
            if (problem === 'command')
              error(
                'span_command',
                opPath,
                `"${op.span}" starts or ends inside a command name of "${op.target}". Name whole symbols.`
              );
          }
        }
        if (op.part) {
          if (target.op !== 'diagram') {
            error('part_target', opPath, '`part` needs a diagram as its target.');
          } else {
            const parts =
              target.template === 'free_body'
                ? target.params.forces.map((f) => f.key)
                : DIAGRAM_PARTS[target.template];
            if (!parts.includes(op.part)) {
              error(
                'part_unknown',
                opPath,
                `The ${target.template} diagram has no part "${op.part}". Parts: ${parts.join(', ')}.`
              );
            }
          }
        }
        continue;
      }
      if (op.op === 'pause') continue;

      // An element op.
      const region = opRegion(op);
      if (!regions.includes(region)) {
        error(
          'region_layout',
          opPath,
          isFigureOp(op)
            ? `Diagrams, plots and drawings need the "board-plus-figure" layout; this scene is "${scene.layout}".`
            : `The "${scene.layout}" layout has no "${region}" region.`
        );
      }
      if (!isFigureOp(op) && region === 'figure') {
        error(
          'region_figure',
          opPath,
          'Only diagrams, plots and drawings go in the figure region.'
        );
      }
      if (op.op === 'write' && op.style === 'title' && region !== 'title') {
        error('title_region', opPath, 'A title is written in the title region.');
      }
      if (everMade.has(op.id) && !live.has(op.id)) {
        warn('id_reused', opPath, `"${op.id}" was erased earlier in this scene and is used again.`);
      }
      if (op.op === 'math') {
        const budget = budgets[region];
        if (budget && op.display !== false && mathTooWide(op, budget)) {
          warn(
            'math_wide',
            opPath,
            'This formula is probably wider than its region. Split it or use the full layout.'
          );
        }
      }
      everMade.add(op.id);
      live.set(op.id, op);
    }

    for (const claim of beat.claims ?? []) {
      if (claim.shown_in && !everMade.has(claim.shown_in)) {
        error(
          'claim_shown_in',
          `${beatPath}.claims.${claim.id}`,
          `"${claim.shown_in}" is not an element of this scene.`
        );
      }
    }
  }

  const made = scene.beats.flatMap((beat) => beat.ops.flatMap((op) => ('id' in op ? [op.id] : [])));
  const firstUse = new Set<string>();
  for (const id of made) {
    // Re-writing an id replaces the element, which is allowed; the same id
    // on two different kinds of element is almost always a slip.
    const kinds = new Set(
      scene.beats.flatMap((b) => b.ops.filter((o) => 'id' in o && o.id === id).map((o) => o.op))
    );
    if (kinds.size > 1 && !firstUse.has(id)) {
      error(
        'id_clash',
        `${at}.ops.${id}`,
        `"${id}" names more than one kind of element in this scene.`
      );
    }
    firstUse.add(id);
  }

  for (const [region, use] of Object.entries(sceneRegionUse(scene))) {
    if (!use) continue;
    const needs = Math.ceil(use.peak * 10) / 10;
    if (use.peak > use.limit + 1e-9) {
      // Past what the board can show even with its type shrunk as far as it goes.
      error(
        'region_overflow',
        `${at}.regions.${region}`,
        `The ${region} region shows ${use.limit} lines at most; this scene needs about ${needs}. Erase or clear something, or split the scene.`
      );
    } else if (use.peak > use.budget + 1e-9) {
      // It fits, in smaller type: the reviewer should know, the author need not be stopped.
      warn(
        'region_tight',
        `${at}.regions.${region}`,
        `The ${region} region holds ${use.budget} lines at full size; this scene needs about ${needs}, so its type shrinks to fit.`
      );
    }
  }

  const gate = scene.gate;
  if (gate) {
    const gatePath = `${at}.gate`;
    if (scene.kind === 'remediation')
      error(
        'gate_in_remediation',
        gatePath,
        'A remediation scene cannot have its own concept check.'
      );
    if (gate.type === 'mcq' && gate.answer >= gate.options.length) {
      error('gate_answer', gatePath, 'The answer index is past the last option.');
    }
    if (gate.type === 'mcq' && duplicates(gate.options.map((o) => o.trim().toLowerCase())).length) {
      error('gate_options', gatePath, 'Two options read the same.');
    }
    for (const id of gate.on_wrong) {
      const target = script.scenes.find((s) => s.id === id);
      if (!target)
        error('on_wrong_missing', gatePath, `on_wrong names "${id}", which is not a scene.`);
      else if (target.kind !== 'remediation')
        error('on_wrong_kind', gatePath, `"${id}" must be a remediation scene.`);
    }
  }

  if (profile === 'lesson' && scene.kind !== 'remediation') {
    const durationMs = buildSceneTimeline(scene).durationMs;
    if (durationMs < SCENE_MIN_MS || durationMs > SCENE_MAX_MS) {
      warn(
        'scene_length',
        at,
        `This scene is about ${Math.round(durationMs / 1000)} s by estimate; aim for ${SCENE_MIN_MS / 1000} to ${SCENE_MAX_MS / 1000} s. The voiced length is what counts.`
      );
    }
  }
}

function checkOp(
  op: BoardOp,
  scene: Scene,
  path: string,
  error: (code: string, path: string, message: string) => void,
  warn: (code: string, path: string, message: string) => void
): void {
  if (op.op === 'math') {
    const rendered = renderBoardMath(op.latex, { display: op.display !== false, strict: true });
    if (!rendered.ok)
      error(
        'latex',
        path,
        `KaTeX cannot render this formula: ${rendered.error ?? 'unknown error'}`
      );
  }
  if (op.op === 'plot') {
    if (op.x_min >= op.x_max) error('plot_range', path, 'x_min must be less than x_max.');
    if (op.y_min !== undefined && op.y_max !== undefined && op.y_min >= op.y_max) {
      error('plot_range', path, 'y_min must be less than y_max.');
    }
    const compiled = compileExpression(op.expr);
    if (!compiled.ok)
      error(
        'plot_expr',
        path,
        `The expression does not parse: ${compiled.error ?? 'unknown error'}`
      );
    else if (compiled.variables.length) {
      error(
        'plot_expr',
        path,
        `The expression uses ${compiled.variables.join(', ')}; only x is allowed.`
      );
    }
  }
  if (op.op === 'draw' && op.shape.kind === 'arc' && op.shape.start_deg === op.shape.end_deg) {
    warn('arc_empty', path, 'This arc starts and ends at the same angle.');
  }
  if (op.op === 'chem' && scene.kind === 'answer' && !op.svg) {
    // A live answer has no compile step, so the generator must attach the SVG.
    warn('chem_svg', path, "A live answer's structure needs its SVG attached.");
  }
}

/** Every problem in a parsed script. Errors block publishing; warnings are shown to the reviewer. */
export function checkBoardScript(
  script: BoardScript,
  profile: CheckProfile = 'lesson'
): ScriptIssue[] {
  const issues: ScriptIssue[] = [];
  const error = (code: string, path: string, message: string) =>
    issues.push({ level: 'error', code, path, message });

  for (const id of duplicates(script.scenes.map((s) => s.id))) {
    error('scene_id', `scenes.${id}`, `Two scenes are called "${id}".`);
  }
  for (const id of duplicates(script.scenes.flatMap((s) => s.beats.map((b) => b.id)))) {
    error(
      'beat_id',
      `beats.${id}`,
      `Two beats are called "${id}". Beat ids are unique across the lesson.`
    );
  }
  for (const id of duplicates(
    script.scenes.flatMap((s) => s.beats.flatMap((b) => (b.claims ?? []).map((c) => c.id)))
  )) {
    error('claim_id', `claims.${id}`, `Two claims are called "${id}".`);
  }

  for (const scene of script.scenes) checkScene(scene, script, profile, issues);

  const reached = new Set(script.scenes.flatMap((s) => s.gate?.on_wrong ?? []));
  for (const scene of script.scenes) {
    if (scene.kind === 'remediation' && !reached.has(scene.id)) {
      issues.push({
        level: 'warning',
        code: 'remediation_unused',
        path: `scenes.${scene.id}`,
        message: 'No concept check leads to this remediation scene.',
      });
    }
  }

  if (profile === 'lesson') {
    const main = mainScenes(script);
    if (main.length < MAIN_SCENES_MIN || main.length > MAIN_SCENES_MAX) {
      error(
        'scene_count',
        'scenes',
        `A lesson has ${MAIN_SCENES_MIN} to ${MAIN_SCENES_MAX} scenes in its main run; this one has ${main.length}.`
      );
    }
    if (main.some((s) => s.kind === 'answer')) {
      error('scene_kind', 'scenes', 'The "answer" kind is for live replies, not for a lesson.');
    }
    const totalMs = main.reduce((sum, scene) => sum + buildSceneTimeline(scene).durationMs, 0);
    if (totalMs > LESSON_MAX_MS) {
      error(
        'lesson_long',
        'scenes',
        `A lesson runs ${LESSON_MAX_MS / 60_000} minutes at most; this one is about ${Math.round(totalMs / 60_000)} by estimate. Shorten the longest scenes.`
      );
    }
  }

  return issues;
}

export type ParsedScript =
  | { ok: true; script: BoardScript; warnings: ScriptIssue[] }
  | { ok: false; issues: ScriptIssue[] };

/** Shape first, then the whole-document checks. */
export function parseBoardScript(input: unknown, profile: CheckProfile = 'lesson'): ParsedScript {
  const reserved = findReservedOp(input);
  if (reserved) {
    return {
      ok: false,
      issues: [
        {
          level: 'error',
          code: 'op_reserved',
          path: reserved.path,
          message: `The "${reserved.op}" op is not part of Board Script v1.`,
        },
      ],
    };
  }
  const parsed = boardScriptSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.slice(0, 50).map((issue) => ({
        level: 'error' as const,
        code: 'schema',
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    };
  }
  const issues = checkBoardScript(parsed.data, profile);
  if (issues.some((issue) => issue.level === 'error')) return { ok: false, issues };
  return { ok: true, script: parsed.data, warnings: issues };
}

/** A clearer message than the schema's "invalid discriminator" for ops kept for later. */
function findReservedOp(input: unknown): { op: string; path: string } | null {
  if (!input || typeof input !== 'object') return null;
  const scenes = (input as { scenes?: unknown }).scenes;
  if (!Array.isArray(scenes)) return null;
  for (const [s, scene] of scenes.entries()) {
    const beats = (scene as { beats?: unknown } | null)?.beats;
    if (!Array.isArray(beats)) continue;
    for (const [b, beat] of beats.entries()) {
      const ops = (beat as { ops?: unknown } | null)?.ops;
      if (!Array.isArray(ops)) continue;
      for (const [o, op] of ops.entries()) {
        const name = (op as { op?: unknown } | null)?.op;
        if (typeof name === 'string' && (RESERVED_OPS as readonly string[]).includes(name)) {
          return { op: name, path: `scenes.${s}.beats.${b}.ops.${o}` };
        }
      }
    }
  }
  return null;
}
