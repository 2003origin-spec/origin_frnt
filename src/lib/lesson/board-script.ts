/**
 * Lesson explainer — the Board Script v1 contract
 * (allmd/LESSON_EXPLAINER_PLAN.md §4).
 *
 * One JSON document describes a lesson: scenes, beats (one or two spoken
 * sentences) and the board operations each beat triggers. Hand-written
 * lessons, generated lessons and live answers all use this shape.
 *
 * This zod schema is the single source of truth. The JSON Schema generated
 * from it is committed at src/lib/lesson/schema/board-script.v1.schema.json
 * for the Python pipeline; tests/lessons/board-script-schema.test.ts pins the
 * two together. Nothing here has defaults or transforms, so the parsed value
 * is the same JSON that was read. The only import is zod, so server code,
 * client code and scripts can all share this file.
 *
 * The schema checks shape. Rules that need the whole document (ids, marks,
 * targets, budgets) live in board-script-check.ts.
 */

import { z } from 'zod';

export const BOARD_SCRIPT_VERSION = 1;

/**
 * Size limits. They are sanity limits, not teaching rules: the teaching rules
 * (scene count, scene length, sentences per beat) live in board-script-check.ts.
 * A 150-second scene of short beats needs about 16 beats, and a 30-minute
 * lesson needs about 16 scenes plus their remediation scenes.
 */
export const MAX_SCENES = 48;
export const MAX_BEATS_PER_SCENE = 24;
/** Authors are told eight; the rest is room for the ops mending adds (board-script-fix.ts). */
export const MAX_OPS_PER_BEAT = 16;
export const MAX_CLAIMS_PER_BEAT = 6;
/** The longest `say`, mark tags included. The spoken length has its own, shorter limit. */
export const MAX_SAY_CHARS = 480;

/** Local coordinate box every `draw` shape and diagram template uses (4:3). */
export const FIGURE_WIDTH = 1000;
export const FIGURE_HEIGHT = 750;

/** Scene, beat and element ids. They become DOM ids, so the alphabet is small. */
export const idSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,31}$/u,
    'Use a lowercase letter, then letters, digits or _ (32 at most).'
  );

/** A `<mark name="m1"/>` anchor inside `say`. */
export const markNameSchema = z.string().regex(/^m[1-9][0-9]?$/u, 'Marks are m1 to m99.');

/** When an op fires inside its beat: at the start, at a mark, or at a fraction of the beat. */
export const atSchema = z.union([z.literal('start'), markNameSchema, z.number().min(0).max(1)]);

export const REGIONS = ['title', 'main', 'side', 'figure'] as const;
export const regionSchema = z.enum(REGIONS);
export type Region = z.infer<typeof regionSchema>;

export const LAYOUTS = ['full', 'two-column', 'board-plus-figure'] as const;
export const layoutSchema = z.enum(LAYOUTS);
export type Layout = z.infer<typeof layoutSchema>;

/** The regions each layout has. An op may only name one of these. */
export const LAYOUT_REGIONS: Record<Layout, readonly Region[]> = {
  full: ['title', 'main'],
  'two-column': ['title', 'main', 'side'],
  'board-plus-figure': ['title', 'main', 'figure'],
};

export const INK_COLORS = ['ink', 'accent', 'warn', 'good', 'muted'] as const;
export const colorSchema = z.enum(INK_COLORS);
export type InkColor = z.infer<typeof colorSchema>;

const pointSchema = z
  .object({ x: z.number().min(0).max(FIGURE_WIDTH), y: z.number().min(0).max(FIGURE_HEIGHT) })
  .strict();

// ─── Ops that put something on the board ────────────────────────────────────

export const WRITE_STYLES = ['title', 'heading', 'body', 'bullet', 'note', 'answer'] as const;

const writeOpSchema = z
  .object({
    op: z.literal('write'),
    id: idSchema,
    at: atSchema,
    region: regionSchema.optional(),
    text: z.string().min(1).max(200),
    style: z.enum(WRITE_STYLES).optional(),
    color: colorSchema.optional(),
  })
  .strict();

const mathOpSchema = z
  .object({
    op: z.literal('math'),
    id: idSchema,
    at: atSchema,
    region: regionSchema.optional(),
    /** LaTeX without delimiters. mhchem (\ce, \pu) is available. */
    latex: z.string().min(1).max(400),
    /** Display (own line, the default) or inline size. */
    display: z.boolean().optional(),
    color: colorSchema.optional(),
  })
  .strict();

const chemOpSchema = z
  .object({
    op: z.literal('chem'),
    id: idSchema,
    at: atSchema,
    region: regionSchema.optional(),
    smiles: z.string().min(1).max(200),
    label: z.string().max(60).optional(),
    /** Filled in at compile time: the structure as sanitised SVG. */
    svg: z.string().max(60_000).optional(),
  })
  .strict();

const drawShapeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('line'),
      from: pointSchema,
      to: pointSchema,
      dashed: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('arrow'),
      from: pointSchema,
      to: pointSchema,
      label: z.string().max(24).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('arc'),
      center: pointSchema,
      radius: z.number().min(10).max(500),
      start_deg: z.number().min(-360).max(360),
      end_deg: z.number().min(-360).max(360),
    })
    .strict(),
  z
    .object({ kind: z.literal('circle'), center: pointSchema, radius: z.number().min(4).max(375) })
    .strict(),
  z.object({ kind: z.literal('polygon'), points: z.array(pointSchema).min(3).max(12) }).strict(),
  z.object({ kind: z.literal('label'), at: pointSchema, text: z.string().min(1).max(24) }).strict(),
]);
export type DrawShape = z.infer<typeof drawShapeSchema>;

const drawOpSchema = z
  .object({
    op: z.literal('draw'),
    id: idSchema,
    at: atSchema,
    shape: drawShapeSchema,
    color: colorSchema.optional(),
  })
  .strict();

// Diagram templates: the script gives parameters, never paths.

const projectileDiagramSchema = z
  .object({
    op: z.literal('diagram'),
    id: idSchema,
    at: atSchema,
    template: z.literal('projectile'),
    params: z
      .object({
        /** Launch speed in m/s (only its label and the proportions use it). */
        u: z.number().min(1).max(200),
        theta_deg: z.number().min(10).max(80),
        show_components: z.boolean().optional(),
        show_trajectory: z.boolean().optional(),
        show_max_height: z.boolean().optional(),
        show_range: z.boolean().optional(),
      })
      .strict(),
  })
  .strict();

const inclineDiagramSchema = z
  .object({
    op: z.literal('diagram'),
    id: idSchema,
    at: atSchema,
    template: z.literal('incline'),
    params: z
      .object({
        angle_deg: z.number().min(10).max(60),
        show_weight: z.boolean().optional(),
        show_components: z.boolean().optional(),
        show_normal: z.boolean().optional(),
        show_friction: z.boolean().optional(),
        mass_label: z.string().max(12).optional(),
      })
      .strict(),
  })
  .strict();

const freeBodyDiagramSchema = z
  .object({
    op: z.literal('diagram'),
    id: idSchema,
    at: atSchema,
    template: z.literal('free_body'),
    params: z
      .object({
        body: z.enum(['box', 'dot']).optional(),
        forces: z
          .array(
            z
              .object({
                /** Also the part name a highlight can point at. */
                key: idSchema,
                label: z.string().min(1).max(12),
                /** 0 is to the right, 90 is up. */
                angle_deg: z.number().min(0).max(360),
                /** Relative arrow length. */
                size: z.number().min(1).max(3),
                color: colorSchema.optional(),
              })
              .strict()
          )
          .min(1)
          .max(6),
      })
      .strict(),
  })
  .strict();

const diagramOpSchema = z.discriminatedUnion('template', [
  projectileDiagramSchema,
  inclineDiagramSchema,
  freeBodyDiagramSchema,
]);
export type DiagramOp = z.infer<typeof diagramOpSchema>;
export type DiagramTemplate = DiagramOp['template'];

/**
 * The parts of each template a highlight may point at with `part`. A
 * free-body diagram's parts are its force keys.
 */
export const DIAGRAM_PARTS: Record<Exclude<DiagramTemplate, 'free_body'>, readonly string[]> = {
  projectile: ['u', 'ux', 'uy', 'angle', 'trajectory', 'max_height', 'range'],
  incline: [
    'slope',
    'block',
    'angle',
    'weight',
    'weight_parallel',
    'weight_normal',
    'normal',
    'friction',
  ],
};

const plotOpSchema = z
  .object({
    op: z.literal('plot'),
    id: idSchema,
    at: atSchema,
    /** Right-hand side of y = f(x), in the Grapher's expression syntax. */
    expr: z.string().min(1).max(120),
    x_min: z.number(),
    x_max: z.number(),
    y_min: z.number().optional(),
    y_max: z.number().optional(),
    x_label: z.string().max(16).optional(),
    y_label: z.string().max(16).optional(),
    color: colorSchema.optional(),
  })
  .strict();

const imageOpSchema = z
  .object({
    op: z.literal('image'),
    id: idSchema,
    at: atSchema,
    region: regionSchema.optional(),
    /** An asset the server resolves to a link. Never a URL. */
    asset_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u),
    alt: z.string().min(1).max(160),
  })
  .strict();

// ─── Ops that change what is already there ──────────────────────────────────

const highlightOpSchema = z
  .object({
    op: z.literal('highlight'),
    at: atSchema,
    target: idSchema,
    style: z.enum(['circle', 'underline', 'box']),
    color: colorSchema.optional(),
    /** For a `math` target: a LaTeX substring that occurs exactly once in it. */
    span: z.string().min(1).max(120).optional(),
    /** For a `diagram` target: one of its named parts. An id, because it is used to find the part on the page. */
    part: idSchema.optional(),
  })
  .strict();

const eraseOpSchema = z.object({ op: z.literal('erase'), at: atSchema, target: idSchema }).strict();

const clearOpSchema = z
  .object({ op: z.literal('clear'), at: atSchema, region: regionSchema.optional() })
  .strict();

/** Extra silence after the beat's narration. */
const pauseOpSchema = z
  .object({ op: z.literal('pause'), at: atSchema, ms: z.number().int().min(100).max(3000) })
  .strict();

export const opSchema = z.discriminatedUnion('op', [
  writeOpSchema,
  mathOpSchema,
  chemOpSchema,
  drawOpSchema,
  diagramOpSchema,
  plotOpSchema,
  imageOpSchema,
  highlightOpSchema,
  eraseOpSchema,
  clearOpSchema,
  pauseOpSchema,
]);
export type BoardOp = z.infer<typeof opSchema>;
export type OpName = BoardOp['op'];

/** Op names kept for later versions; a script that uses one is refused. */
export const RESERVED_OPS = ['sim', 'move'] as const;

/** Ops that create an element with an id. */
export type ElementOp = Extract<BoardOp, { id: string }>;
export type HighlightOp = Extract<BoardOp, { op: 'highlight' }>;

export function isElementOp(op: BoardOp): op is ElementOp {
  return 'id' in op;
}

/** Ops drawn inside the figure region's shared 1000 × 750 box. */
export function isFigureOp(
  op: BoardOp
): op is Extract<BoardOp, { op: 'draw' | 'diagram' | 'plot' }> {
  return op.op === 'draw' || op.op === 'diagram' || op.op === 'plot';
}

// ─── Beats, concept checks, scenes ──────────────────────────────────────────

/**
 * A numeric step the verifier can re-compute: `expr` evaluated with `given`
 * must equal `result`, units included.
 */
export const claimSchema = z
  .object({
    id: idSchema,
    /** For example "u * sin(theta)". */
    expr: z.string().min(1).max(200),
    /** Symbol → value with unit, for example { "u": "20 m/s", "theta": "30 deg" }. */
    given: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,15}$/u), z.string().min(1).max(40)),
    /** Value with unit, for example "10 m/s". */
    result: z.string().min(1).max(40),
    /** Relative tolerance; the verifier's default applies when missing. */
    tolerance: z.number().min(0).max(0.1).optional(),
    /** The element that shows this result on the board. */
    shown_in: idSchema.optional(),
  })
  .strict();
export type Claim = z.infer<typeof claimSchema>;

export const beatSchema = z
  .object({
    id: idSchema,
    /** One or two sentences of narration. Plain text plus <mark name="m1"/> anchors. */
    say: z.string().min(1).max(MAX_SAY_CHARS),
    ops: z.array(opSchema).max(MAX_OPS_PER_BEAT),
    claims: z.array(claimSchema).max(MAX_CLAIMS_PER_BEAT).optional(),
  })
  .strict();
export type Beat = z.infer<typeof beatSchema>;

const gateBase = {
  prompt: z.string().min(1).max(240),
  /** One line shown after the answer. */
  explain: z.string().min(1).max(240),
  /** Remediation scenes played after the first wrong answer. */
  on_wrong: z.array(idSchema).max(2),
  ogcode_question_id: z.string().max(64).nullable().optional(),
};

const mcqGateSchema = z
  .object({
    type: z.literal('mcq'),
    ...gateBase,
    options: z.array(z.string().min(1).max(120)).min(2).max(5),
    /** Index into `options`. */
    answer: z.number().int().min(0).max(4),
  })
  .strict();

const numericGateSchema = z
  .object({
    type: z.literal('numeric'),
    ...gateBase,
    answer_value: z.number(),
    /** Absolute tolerance on the number. */
    tolerance: z.number().min(0),
    /** Shown next to the input; the prompt must state it too. */
    unit: z.string().max(16),
  })
  .strict();

export const gateSchema = z.discriminatedUnion('type', [mcqGateSchema, numericGateSchema]);
export type Gate = z.infer<typeof gateSchema>;

export const SCENE_KINDS = [
  'hook',
  'concept',
  'example',
  'check',
  'summary',
  'remediation',
  'answer',
] as const;

export const sceneSchema = z
  .object({
    id: idSchema,
    /** `remediation` scenes play only after a wrong answer; `answer` is a live reply. */
    kind: z.enum(SCENE_KINDS),
    title: z.string().max(80).optional(),
    layout: layoutSchema,
    beats: z.array(beatSchema).min(1).max(MAX_BEATS_PER_SCENE),
    gate: gateSchema.optional(),
  })
  .strict();
export type Scene = z.infer<typeof sceneSchema>;

export const LESSON_LANGS = ['en-IN', 'hi-Latn'] as const;
export const LESSON_SUBJECTS = ['physics', 'chemistry', 'mathematics', 'biology'] as const;
export const EXAM_TAGS = ['JEE', 'NEET', 'CBSE'] as const;

export const boardScriptSchema = z
  .object({
    schema_version: z.literal(BOARD_SCRIPT_VERSION),
    lesson_id: z.string().min(1).max(64),
    version: z.number().int().min(1),
    title: z.string().min(1).max(120),
    class_level: z.number().int().min(9).max(12),
    subject: z.enum(LESSON_SUBJECTS),
    /** The notes syllabus key, for example "c11.physics.motion-in-a-plane". */
    syllabus_key: z.string().min(1).max(120),
    /** The exact `ogcode_questions.chapter` strings this lesson links to. */
    bank_chapters: z.array(z.string().min(1).max(160)).max(8),
    concepts: z.array(z.string().min(1).max(160)).max(16),
    exam_tags: z.array(z.enum(EXAM_TAGS)).max(3),
    lang: z.enum(LESSON_LANGS),
    scenes: z.array(sceneSchema).min(1).max(MAX_SCENES),
  })
  .strict();
export type BoardScript = z.infer<typeof boardScriptSchema>;

// ─── Narration helpers ──────────────────────────────────────────────────────

const MARK_TAG = /<mark\s+name=(?:"|')(m[1-9][0-9]?)(?:"|')\s*\/>/gu;

export type ParsedSay = {
  /** The narration with the mark tags removed and spaces tidied. */
  text: string;
  /** Each mark and the character of `text` it sits before. */
  marks: Array<{ name: string; index: number }>;
};

/** Split `say` into its spoken text and the positions of its marks. */
export function parseSay(say: string): ParsedSay {
  const marks: ParsedSay['marks'] = [];
  let text = '';
  let cursor = 0;
  for (const match of say.matchAll(MARK_TAG)) {
    text = joinSpoken(text, say.slice(cursor, match.index));
    marks.push({ name: match[1], index: text.length });
    cursor = match.index + match[0].length;
  }
  text = joinSpoken(text, say.slice(cursor)).trimEnd();
  return {
    text,
    marks: marks.map((m) => ({ name: m.name, index: Math.min(m.index, text.length) })),
  };
}

function joinSpoken(head: string, piece: string): string {
  const cleaned = piece.replace(/\s+/gu, ' ');
  if (!head) return cleaned.trimStart();
  if (head.endsWith(' ')) return head + cleaned.trimStart();
  return head + cleaned;
}

/** True when `say` holds markup other than well-formed mark tags. */
export function hasForeignMarkup(say: string): boolean {
  return /[<>]/u.test(say.replace(MARK_TAG, ''));
}

/** A full stop after one of these is part of the word, not the end of a sentence. */
const ABBREVIATION = /(?:^|[^A-Za-z])(?:e\.g|i\.e|etc|vs|approx|fig|eq|dr|mr|mrs|prof|cf|viz)$/iu;

/**
 * Where each sentence of a spoken text ends: the index just past its full
 * stop, question mark or exclamation mark. A decimal point, an abbreviation
 * ("e.g.", "Fig. 2") and a row of dots ("Wait... what?") do not end a sentence.
 */
export function sentenceEnds(text: string): number[] {
  const ends: number[] = [];
  for (const match of text.matchAll(/[.!?](?=\s+\S|\s*$)/gu)) {
    const at = match.index;
    if (match[0] === '.') {
      if (text[at - 1] === '.' || text[at + 1] === '.') continue;
      if (ABBREVIATION.test(text.slice(Math.max(0, at - 8), at)) && at + 1 < text.trimEnd().length) continue;
    }
    ends.push(at + 1);
  }
  return ends;
}

/** Sentences in a piece of narration (decimal points and "e.g." do not count). */
export function countSentences(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const ends = sentenceEnds(trimmed);
  // Words after the last full stop are one more sentence.
  return ends[ends.length - 1] === trimmed.length ? ends.length : ends.length + 1;
}

/** The scenes that play in order. Remediation scenes are reached only from a concept check. */
export function mainScenes(script: BoardScript): Scene[] {
  return script.scenes.filter((scene) => scene.kind !== 'remediation');
}

export function findScene(script: BoardScript, sceneId: string): Scene | null {
  return script.scenes.find((scene) => scene.id === sceneId) ?? null;
}
