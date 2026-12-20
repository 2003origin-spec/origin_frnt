/**
 * Lesson explainer — mending a Board Script a model wrote
 * (allmd/LESSON_EXPLAINER_PLAN.md §17 "Generation that does not fail").
 *
 * A model's script is usually nearly right: a key the schema does not know, a
 * mark that is not in the narration, a highlight of something already erased,
 * a board two lines too full. Sending each slip back to the model costs a
 * minute and often trades it for a different slip, and a slip nobody fixes
 * fails the whole job. This module puts them right by rule.
 *
 *   fixBoardScript(input)                    everything that can be put right
 *                                            without taking content out
 *   fixBoardScript(input, { force: true })   then, for whatever still fails a
 *                                            check, take the failing part out
 *
 * Every change comes back as a note with a level: `tidy` (nobody watching the
 * lesson could tell), `changed` (it plays a little differently: the board was
 * cleared to make room, a long beat became two) or `removed` (content was
 * taken out, so a teacher must look). The pipeline turns `removed` notes into
 * flags, which block approval.
 *
 * Three promises, pinned by tests/lessons/board-script-fix.test.ts:
 *   - a script with nothing to mend comes back equal to the input, with no notes;
 *   - mending a mended script changes nothing more;
 *   - with `force`, the result passes the checks, unless a scene has nothing
 *     left to play (the caller must write that scene again).
 *
 * Works on untyped JSON and never throws on any input. Server and tests only:
 * it renders every formula with KaTeX.
 */

import { compileExpression } from '@/lib/grapher/expression';

import { renderBoardMath, spanProblem } from './board-math';
import {
  DIAGRAM_PARTS,
  FIGURE_HEIGHT,
  FIGURE_WIDTH,
  INK_COLORS,
  LAYOUTS,
  LAYOUT_REGIONS,
  MAX_BEATS_PER_SCENE,
  MAX_CLAIMS_PER_BEAT,
  MAX_OPS_PER_BEAT,
  REGIONS,
  RESERVED_OPS,
  SCENE_KINDS,
  WRITE_STYLES,
  countSentences,
  parseSay,
  sentenceEnds,
  type BoardOp,
  type Layout,
  type Region,
} from './board-script';
import {
  MAX_SENTENCES,
  MAX_SPOKEN_CHARS,
  parseBoardScript,
  type CheckProfile,
  type ScriptIssue,
} from './board-script-check';
import { REGION_BUDGETS, opLines, regionLimit, type RegionBudget } from './layout-budget';

export type FixLevel = 'tidy' | 'changed' | 'removed';

export type FixNote = {
  level: FixLevel;
  code: string;
  sceneId: string | null;
  beatId: string | null;
  message: string;
};

export type FixOptions = {
  profile?: CheckProfile;
  /** Take out whatever still fails a check after the lossless fixes. */
  force?: boolean;
};

export type FixResult = { script: unknown; notes: FixNote[] };

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ID = /^[a-z][a-z0-9_]{0,31}$/u;
const ELEMENT_OPS = ['write', 'math', 'chem', 'draw', 'diagram', 'plot', 'image'] as const;
const FIGURE_OPS = ['draw', 'diagram', 'plot'] as const;
const isElement = (op: Json): boolean => (ELEMENT_OPS as readonly unknown[]).includes(op.op);
const isFigure = (op: Json): boolean => (FIGURE_OPS as readonly unknown[]).includes(op.op);

const SCENE_KEYS = ['id', 'kind', 'title', 'layout', 'beats', 'gate'];
const BEAT_KEYS = ['id', 'say', 'ops', 'claims'];
const CLAIM_KEYS = ['id', 'expr', 'given', 'result', 'tolerance', 'shown_in'];
const OP_KEYS: Record<string, readonly string[]> = {
  write: ['op', 'id', 'at', 'region', 'text', 'style', 'color'],
  math: ['op', 'id', 'at', 'region', 'latex', 'display', 'color'],
  chem: ['op', 'id', 'at', 'region', 'smiles', 'label', 'svg'],
  draw: ['op', 'id', 'at', 'shape', 'color'],
  diagram: ['op', 'id', 'at', 'template', 'params'],
  plot: ['op', 'id', 'at', 'expr', 'x_min', 'x_max', 'y_min', 'y_max', 'x_label', 'y_label', 'color'],
  image: ['op', 'id', 'at', 'region', 'asset_id', 'alt'],
  highlight: ['op', 'at', 'target', 'style', 'color', 'span', 'part'],
  erase: ['op', 'at', 'target'],
  clear: ['op', 'at', 'region'],
  pause: ['op', 'at', 'ms'],
};
/** Names a model reaches for that mean one of ours. */
const OP_NAMES: Record<string, string> = {
  text: 'write',
  equation: 'math',
  formula: 'math',
  latex: 'math',
  wait: 'pause',
  remove: 'erase',
  delete: 'erase',
  wipe: 'clear',
};
const COLOR_NAMES: Record<string, string> = {
  black: 'ink',
  white: 'ink',
  default: 'ink',
  blue: 'accent',
  primary: 'accent',
  red: 'warn',
  orange: 'warn',
  warning: 'warn',
  green: 'good',
  success: 'good',
  gray: 'muted',
  grey: 'muted',
};
const LAYOUT_NAMES: Record<string, Layout> = {
  full: 'full',
  single: 'full',
  'two-column': 'two-column',
  two_column: 'two-column',
  twocolumn: 'two-column',
  'two-columns': 'two-column',
  columns: 'two-column',
  'board-plus-figure': 'board-plus-figure',
  board_plus_figure: 'board-plus-figure',
  boardplusfigure: 'board-plus-figure',
  figure: 'board-plus-figure',
};
const HIGHLIGHT_STYLES: Record<string, string> = {
  circle: 'circle',
  ellipse: 'circle',
  oval: 'circle',
  underline: 'underline',
  line: 'underline',
  box: 'box',
  rectangle: 'box',
  rect: 'box',
};

// ─── Small helpers ──────────────────────────────────────────────────────────

function keepKeys(value: Json, allowed: readonly string[]): string[] {
  const dropped: string[] = [];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      delete value[key];
      dropped.push(key);
    }
  }
  return dropped;
}

/** An optional field sent as null means "left out". (A gate's ogcode_question_id may be null.) */
function dropNulls(value: Json, keep: readonly string[] = []): void {
  for (const key of Object.keys(value)) {
    if (value[key] === null && !keep.includes(key)) delete value[key];
  }
}

const GREEK: Record<string, string> = {
  α: 'alpha', β: 'beta', γ: 'gamma', δ: 'delta', Δ: 'Delta', ε: 'epsilon', θ: 'theta', λ: 'lambda',
  μ: 'mu', ν: 'nu', π: 'pi', ρ: 'rho', σ: 'sigma', τ: 'tau', φ: 'phi', ω: 'omega', Ω: 'Omega',
};

/** A value as an id: lowercase letters, digits and _, starting with a letter. Null when nothing is left. */
function cleanId(value: unknown, lead = 'e'): string | null {
  const raw = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof raw !== 'string') return null;
  if (ID.test(raw)) return raw;
  let id = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
  if (!id) return null;
  if (!/^[a-z]/u.test(id)) id = `${lead}${id}`;
  return id.slice(0, 32);
}

/** `stem` + the first number that makes an id nobody has taken. */
function freshId(stem: string, taken: Set<string>): string {
  const base = (cleanId(stem) ?? 'x').slice(0, 26);
  for (let n = 1; ; n += 1) {
    const id = `${base}${n}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function asBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1) return true;
  if (value === 'false' || value === 0) return false;
  return null;
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/**
 * A text field of at most `max` characters. One that is already right is
 * returned as it is, so a sound script is never rewritten; anything else is
 * read as text, trimmed and shortened. Null when there is no text at all.
 */
function field(value: unknown, max: number): string | null {
  if (typeof value === 'string' && value.length >= 1 && value.length <= max) return value;
  const text = asText(value)?.trim() ?? '';
  return text ? clip(text, max) : null;
}

/** Shorten to `max` characters at a word, with an ellipsis. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Cut a long text into pieces of at most `max` characters, at words. */
function chunkText(text: string, max: number): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const cut = rest.slice(0, max);
    const space = cut.lastIndexOf(' ');
    const end = space > max * 0.5 ? space : max;
    pieces.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

// ─── Narration ──────────────────────────────────────────────────────────────

const CANON_MARK = /^<mark\s+name=(?:"|')(m[1-9][0-9]?)(?:"|')\s*\/>$/u;
/** A tag that is plainly meant as a mark: <mark name=m1>, <mark name="1"/>, <m1/>, <mark m1/>. */
const LOOSE_MARK =
  /^<\s*(?:mark\b[^<>]*?\bm?\s*([0-9]{1,3})\b[^<>]*|m\s*([0-9]{1,3})\s*\/?\s*)>$/iu;
/**
 * Markup in narration: a mark in any spelling, a closing tag, or a tag whose
 * attributes all have values (<b>, <break time="300ms"/>). "x < 5 and y > 2"
 * is not a tag; its signs are spelled out instead.
 */
const TAG_ATTRIBUTE = String.raw`\s+[A-Za-z_:][-A-Za-z0-9_:.]*\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>=/]+)`;
const ANY_TAG = new RegExp(
  String.raw`<\s*(?:\/\s*[A-Za-z][A-Za-z0-9-]*|mark\b[^<>]{0,40}|m\s*[0-9]{1,3}|[A-Za-z][A-Za-z0-9-]*(?:${TAG_ATTRIBUTE})*)\s*\/?\s*>`,
  'giu'
);

/**
 * Narration with only well-formed, unrepeated marks and no other markup.
 * Returns the input itself when there is nothing to mend.
 */
export function tidySay(say: string): string {
  const seen = new Set<string>();
  let dirty = false;
  const kept: string[] = [];
  let out = say.replace(ANY_TAG, (tag) => {
    const canon = CANON_MARK.exec(tag);
    const loose = canon ? null : LOOSE_MARK.exec(tag);
    let name: string | null = canon ? canon[1] : null;
    if (loose) {
      const n = Number(loose[1] ?? loose[2]);
      name = n >= 1 && n <= 99 ? `m${n}` : null;
    }
    if (!name || seen.has(name)) {
      dirty = true;
      // A closing </mark>, any other tag, a mark out of range, or a mark used twice.
      return ' ';
    }
    seen.add(name);
    if (!canon) dirty = true;
    kept.push(canon ? tag : `<mark name="${name}"/>`);
    return `\u0000${kept.length - 1}\u0000`;
  });
  if (/[<>]/u.test(out)) {
    dirty = true;
    out = out
      .replace(/<=/gu, ' less than or equal to ')
      .replace(/>=/gu, ' greater than or equal to ')
      .replace(/[-=]>/gu, ' gives ')
      .replace(/</gu, ' less than ')
      .replace(/>/gu, ' greater than ');
  }
  if (!dirty) return say;
  return out
    .replace(/\s+/gu, ' ')
    .replace(/ ([.,;:!?])/gu, '$1')
    .replace(/\u0000([0-9]+)\u0000/gu, (_, index: string) => kept[Number(index)])
    .trim();
}

type Piece = { start: number; end: number };

/** A spoken text as its sentences, the way countSentences counts them. */
function sentencePieces(text: string): Piece[] {
  const pieces: Piece[] = [];
  let from = 0;
  for (const end of sentenceEnds(text)) {
    pieces.push({ start: from, end });
    from = end;
  }
  if (text.slice(from).trim()) pieces.push({ start: from, end: text.length });
  return pieces;
}

/** One over-long sentence as pieces of at most `max` characters, cut at a clause or a word. */
function cutLong(text: string, piece: Piece, max: number): Piece[] {
  const out: Piece[] = [];
  let start = piece.start;
  while (text.slice(start, piece.end).trim().length > max) {
    // Leading spaces are trimmed later, so measure from the first letter.
    while (start < piece.end && /\s/u.test(text[start])) start += 1;
    const window = text.slice(start, start + max);
    let cut = -1;
    for (const mark of [', ', '; ', ': ', ' — ', ' - ', ' and ', ' but ', ' so ', ' because ']) {
      const at = window.lastIndexOf(mark);
      const end = at === -1 ? -1 : at + (mark.startsWith(' ') ? 0 : mark.length - 1);
      if (end > max * 0.35 && end > cut) cut = end;
    }
    if (cut === -1) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = max;
    out.push({ start, end: start + cut });
    start += cut;
  }
  if (text.slice(start, piece.end).trim()) out.push({ start, end: piece.end });
  return out;
}

/** A spoken text as runs that each fit one beat: at most two sentences and MAX_SPOKEN_CHARS. */
function beatRuns(text: string): Piece[] {
  const pieces = sentencePieces(text).flatMap((piece) => cutLong(text, piece, MAX_SPOKEN_CHARS));
  const fits = (start: number, end: number) => {
    const said = text.slice(start, end).trim();
    return said.length <= MAX_SPOKEN_CHARS && countSentences(said) <= MAX_SENTENCES;
  };
  const runs: Piece[] = [];
  for (const piece of pieces) {
    const last = runs[runs.length - 1];
    if (last && fits(last.start, piece.end)) last.end = piece.end;
    else runs.push({ ...piece });
  }
  return runs;
}

// ─── Formulas ───────────────────────────────────────────────────────────────

/**
 * LaTeX commands that begin with a letter JSON treats as an escape. A model
 * that writes "\theta" with one backslash inside JSON sends a tab and "heta".
 */
const ESCAPED_COMMANDS: Record<string, readonly string[]> = {
  '\t': [
    'heta', 'imes', 'ext', 'an', 'au', 'frac', 'o', 'riangle', 'herefore', 'extbf', 'extit',
    'ilde', 'ag', 'op', 'anh', 'hinspace',
  ],
  '\n': ['u', 'eq', 'abla', 'e', 'ot', 'i', 'otin', 'ewline', 'eg', 'ear', 'earrow', 'leq', 'geq'],
  '\r': ['ho', 'ight', 'ightarrow', 'm', 'angle', 'Rightarrow', 'ceil', 'floor'],
  '\b': [
    'eta', 'ar', 'egin', 'oxed', 'inom', 'ig', 'igg', 'ullet', 'ecause', 'oldsymbol', 'f', 'mod',
    'ot', 'ackslash', 'm',
  ],
  '\f': ['rac', 'orall', 'lat', 'rown'],
};
const ESCAPE_LETTER: Record<string, string> = { '\t': 't', '\n': 'n', '\r': 'r', '\b': 'b', '\f': 'f' };

/**
 * Put back a backslash a JSON escape swallowed ("<tab>heta" → "\theta").
 * A backspace, form feed or carriage return never belongs in a formula. A tab
 * or a newline can (a formula written over several lines), so a short tail
 * ("u", "e", "an") is restored only when it follows a symbol directly, as in
 * "h<newline>u"; a line that merely starts with the variable u is left alone.
 */
export function restoreEscapes(latex: string): string {
  if (!/[\t\n\r\b\f]/u.test(latex)) return latex;
  return latex.replace(
    /([\t\n\r\b\f])([A-Za-z]+)/gu,
    (whole, control: string, word: string, offset: number) => {
      if (!ESCAPED_COMMANDS[control].includes(word)) return whole;
      if ((control === '\t' || control === '\n') && word.length < 3) {
        const before = latex[offset - 1];
        if (before === undefined || /[\s\\]/u.test(before)) return whole;
      }
      return `\\${ESCAPE_LETTER[control]}${word}`;
    }
  );
}

/** Commands whose doubled backslash ("\\frac") is the tell-tale of a formula escaped twice. */
const COMMON_COMMANDS = new Set([
  'frac', 'dfrac', 'tfrac', 'sqrt', 'times', 'cdot', 'div', 'pm', 'approx', 'neq', 'leq', 'geq',
  'theta', 'alpha', 'beta', 'gamma', 'delta', 'Delta', 'epsilon', 'lambda', 'mu', 'pi', 'rho',
  'sigma', 'tau', 'phi', 'omega', 'Omega', 'text', 'mathrm', 'mathbf', 'vec', 'hat', 'bar',
  'left', 'right', 'sin', 'cos', 'tan', 'log', 'ln', 'int', 'sum', 'circ', 'rightarrow',
  'Rightarrow', 'quad', 'infty', 'partial', 'nabla', 'ce', 'pu', 'begin', 'end', 'boxed',
  'overline', 'underline', 'propto', 'implies', 'therefore',
]);

/**
 * A formula that was escaped twice ("\\frac{a}{b}") draws without an error:
 * a line break, then the letters "frac". When every backslash run is doubled
 * and at least one is a doubled command, halve them all.
 */
export function unDoubleEscape(latex: string): string {
  const runs = latex.match(/\\+/gu) ?? [];
  if (!runs.length || runs.some((run) => run.length % 2 === 1)) return latex;
  const doubled = [...latex.matchAll(/(?<!\\)\\\\([A-Za-z]+)/gu)].some((m) => COMMON_COMMANDS.has(m[1]));
  if (!doubled) return latex;
  return latex.replace(/\\+/gu, (run) => '\\'.repeat(run.length / 2));
}

/** The formula inside $…$, $$…$$, \(…\) or \[…\]; the input itself when it has none. */
function stripDelimiters(latex: string): string {
  const trimmed = latex.trim();
  for (const [open, close] of [
    ['$$', '$$'],
    ['\\[', '\\]'],
    ['\\(', '\\)'],
    ['$', '$'],
  ] as const) {
    if (trimmed.length > open.length + close.length && trimmed.startsWith(open) && trimmed.endsWith(close)) {
      const inner = trimmed.slice(open.length, trimmed.length - close.length);
      // "$a$ and $b$" is two formulas, not one wrapped in dollars.
      if (!inner.includes('$') && inner.trim()) return inner.trim();
    }
  }
  return latex;
}

const MACROS: Array<[RegExp, string]> = [
  [/\\degree\b/gu, '^\\circ'],
  [/\\textdegree\b/gu, '^\\circ'],
  [/\\celsius\b/gu, '^\\circ\\mathrm{C}'],
  [/\\ohm\b/gu, '\\Omega'],
  [/\\micro\b/gu, '\\mu'],
  [/\\SI\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gu, '$1\\,\\mathrm{$2}'],
  [/\\(?:unit|si)\s*\{/gu, '\\,\\mathrm{'],
  [/\\bold\b/gu, '\\mathbf'],
  [/\\label\s*\{[^{}]*\}/gu, ''],
  [/\\(?:nonumber|notag)\b/gu, ''],
  [/\\eqref\s*\{[^{}]*\}/gu, ''],
];

function balanceBraces(latex: string): string {
  let depth = 0;
  let out = '';
  for (let i = 0; i < latex.length; i += 1) {
    const ch = latex[i];
    if (ch === '\\') {
      out += ch + (latex[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      if (depth === 0) continue; // A closing brace with nothing to close.
      depth -= 1;
    }
    out += ch;
  }
  return out + '}'.repeat(depth);
}

/** The rows of a formula that is one environment of rows, or null. */
function environmentRows(latex: string): { open: string; close: string; rows: string[] } | null {
  const match = /^\s*(\\begin\{([a-zA-Z]+\*?)\})([\s\S]*)(\\end\{\2\})\s*$/u.exec(latex);
  if (!match) return null;
  const rows = match[3].split(/\\\\(?:\[[^\]]*\])?/u).map((row) => row.trim());
  while (rows.length && !rows[rows.length - 1]) rows.pop();
  return rows.length > 1 ? { open: match[1], close: match[4], rows } : null;
}

const renders = (latex: string, display: boolean) =>
  renderBoardMath(latex, { display, strict: true }).ok;

/**
 * A formula KaTeX can draw, from one it cannot, by the usual slips: delimiters
 * left on, a brace missing, a package macro, alignment with no environment, a
 * doubled backslash. Null when none of them is the trouble.
 */
function mendLatex(latex: string, display: boolean): string | null {
  const tries: string[] = [];
  let current = latex;
  const step = (next: string) => {
    if (next !== current) {
      current = next;
      tries.push(next);
    }
  };
  step(MACROS.reduce((text, [from, to]) => text.replace(from, to), current));
  step(balanceBraces(current));
  if (!/(?<!\\)\\begin\{/u.test(current) && /(?<!\\)&|\\\\/u.test(current)) {
    tries.push(`\\begin{aligned}${current}\\end{aligned}`);
  }
  step(current.replace(/(?<!\\)#/gu, '\\#'));
  step(current.replace(/(?<!\\)\$/gu, ''));
  // "\text{v_x}": an underscore is not allowed in text.
  step(current.replace(/\\text\s*\{([^{}]*)\}/gu, (_, inner: string) => `\\text{${inner.replace(/(?<!\\)[_^]/gu, ' ')}}`));
  for (const candidate of tries) if (renders(candidate, display)) return candidate;
  return null;
}

/** A formula as plain text, for the rare one that cannot be drawn at all. */
export function plainMath(latex: string): string {
  let out = latex;
  for (let i = 0; i < 4; i += 1) {
    out = out
      .replace(/\\d?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gu, '($1)/($2)')
      .replace(/\\sqrt\s*\{([^{}]*)\}/gu, '√($1)')
      .replace(/\\(?:text|mathrm|mathbf|mathit|vec|hat|bar|ce|pu)\s*\{([^{}]*)\}/gu, '$1');
  }
  const symbols: Record<string, string> = {
    times: '×', cdot: '·', div: '÷', pm: '±', approx: '≈', neq: '≠', leq: '≤', geq: '≥',
    le: '≤', ge: '≥', rightarrow: '→', to: '→', Rightarrow: '⇒', infty: '∞', degree: '°',
    circ: '°', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ', epsilon: 'ε',
    theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ',
    omega: 'ω', Omega: 'Ω', propto: '∝', sum: 'Σ', int: '∫', partial: '∂',
  };
  return out
    .replace(/\\begin\{[^{}]*\}|\\end\{[^{}]*\}|\\left|\\right|\\displaystyle/gu, ' ')
    .replace(/\\\\/gu, '; ')
    .replace(/\\([A-Za-z]+)/gu, (_, name: string) => symbols[name] ?? name)
    .replace(/\\[,;!: ]/gu, ' ')
    .replace(/[{}&\\]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

// ─── The mender ─────────────────────────────────────────────────────────────

type Fired = { op: Json; when: number; index: number };

class Mender {
  readonly notes: FixNote[] = [];
  private readonly noted = new Set<string>();
  /** Beat and claim ids met so far in this pass (they are unique across the lesson). */
  private beatIds = new Set<string>();
  private claimIds = new Set<string>();
  /** Every beat and claim id the script holds, so a new id never takes one a later scene uses. */
  private allBeatIds = new Set<string>();
  private allClaimIds = new Set<string>();

  constructor(private readonly profile: CheckProfile) {}

  note(level: FixLevel, code: string, message: string, sceneId: unknown, beatId: unknown = null) {
    const entry: FixNote = {
      level,
      code,
      sceneId: typeof sceneId === 'string' && ID.test(sceneId) ? sceneId : null,
      beatId: typeof beatId === 'string' && ID.test(beatId) ? beatId : null,
      message: message.slice(0, 400),
    };
    const key = `${entry.level}|${entry.code}|${entry.sceneId}|${entry.beatId}|${entry.message}`;
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.notes.push(entry);
  }

  /** One pass of every lossless fix. Safe to run again after a forced change. */
  run(script: Json): void {
    this.beatIds = new Set();
    this.claimIds = new Set();
    this.allBeatIds = new Set();
    this.allClaimIds = new Set();
    const scenes = script.scenes as unknown[];
    const remediation = new Set<string>();
    this.sceneIds(scenes);
    for (const scene of scenes) {
      if (!isObject(scene)) continue;
      this.shape(scene);
      if (scene.kind === 'remediation' && typeof scene.id === 'string') remediation.add(scene.id);
      for (const beat of scene.beats as Json[]) {
        const beatId = cleanId(beat.id, 'b');
        if (beatId) this.allBeatIds.add(beatId);
        for (const claim of Array.isArray(beat.claims) ? (beat.claims as Json[]) : []) {
          const claimId = cleanId(claim.id, 'c');
          if (claimId) this.allClaimIds.add(claimId);
        }
      }
    }
    for (const scene of scenes) {
      if (!isObject(scene) || !Array.isArray(scene.beats)) continue;
      this.narration(scene);
      this.ids(scene);
      this.layout(scene);
      this.formulas(scene);
      this.plots(scene);
      this.flow(scene);
      if (this.space(scene)) this.flow(scene);
      this.gate(scene, remediation);
    }
  }

  // ── Shape: keys, types, names ────────────────────────────────────────────

  /** Scene ids valid and unique; a concept check that named a renamed scene follows it. */
  private sceneIds(scenes: unknown[]): void {
    const all = new Set<string>();
    for (const scene of scenes) {
      const id = isObject(scene) ? cleanId(scene.id, 's') : null;
      if (id) all.add(id);
    }
    const seen = new Set<string>();
    const moved = new Map<unknown, string>();
    for (const scene of scenes) {
      if (!isObject(scene)) continue;
      const id = cleanId(scene.id, 's');
      if (id && !seen.has(id)) {
        if (scene.id !== id) {
          moved.set(scene.id, id);
          scene.id = id;
        }
        seen.add(id);
        continue;
      }
      const fresh = freshId(id ? `${id}_` : 's', all);
      this.note('tidy', 'scene_renamed', id ? `Two scenes were called "${id}"; one is now "${fresh}".` : `A scene had no usable id; it is now "${fresh}".`, fresh);
      scene.id = fresh;
      seen.add(fresh);
    }
    if (!moved.size) return;
    for (const scene of scenes) {
      const gate = isObject(scene) ? scene.gate : null;
      if (!isObject(gate) || !Array.isArray(gate.on_wrong)) continue;
      gate.on_wrong = gate.on_wrong.map((id) => moved.get(id) ?? id);
    }
  }

  private shape(scene: Json): void {
    const sid = scene.id;
    dropNulls(scene);
    const dropped = keepKeys(scene, SCENE_KEYS);
    if (dropped.length)
      this.note('tidy', 'keys_removed', `Removed fields Board Script does not have: ${dropped.join(', ')}.`, sid);

    const kind = typeof scene.kind === 'string' ? scene.kind.trim().toLowerCase() : '';
    const allowed = (SCENE_KINDS as readonly string[]).includes(kind) && !(this.profile === 'lesson' && kind === 'answer');
    if (scene.kind !== kind || !allowed) {
      scene.kind = allowed ? kind : 'concept';
      this.note('tidy', 'scene_kind', `Scene kind set to "${String(scene.kind)}".`, sid);
    }

    if (scene.title !== undefined && !(typeof scene.title === 'string' && scene.title.length <= 80)) {
      const title = field(scene.title, 80);
      if (title === null) delete scene.title;
      else scene.title = title;
    }

    const layout = typeof scene.layout === 'string' ? LAYOUT_NAMES[scene.layout.trim().toLowerCase()] : undefined;
    if (layout === undefined || scene.layout !== layout) {
      scene.layout = layout ?? 'full';
      this.note('tidy', 'layout', `Layout set to "${String(scene.layout)}".`, sid);
    }

    const beats = Array.isArray(scene.beats) ? scene.beats.filter(isObject) : [];
    if (!Array.isArray(scene.beats) || beats.length !== scene.beats.length) scene.beats = beats;

    const taken = new Set<string>();
    for (const beat of beats) {
      for (const op of Array.isArray(beat.ops) ? beat.ops : []) {
        const id = isObject(op) ? cleanId(op.id) : null;
        if (id) taken.add(id);
      }
    }

    for (const beat of beats) {
      dropNulls(beat);
      const extra = keepKeys(beat, BEAT_KEYS);
      if (extra.length)
        this.note('tidy', 'keys_removed', `Removed fields Board Script does not have: ${extra.join(', ')}.`, sid, beat.id);
      if (typeof beat.say !== 'string') beat.say = asText(beat.say) ?? '';
      const ops: Json[] = [];
      for (const raw of Array.isArray(beat.ops) ? beat.ops : []) ops.push(...this.op(raw, scene, beat, taken));
      beat.ops = ops;
      if (beat.claims !== undefined) {
        if (!Array.isArray(beat.claims)) delete beat.claims;
        else {
          const claims = beat.claims.filter((claim) => this.claim(claim, scene, beat));
          if (claims.length !== beat.claims.length) beat.claims = claims;
        }
      }
    }

    if (scene.gate !== undefined && !this.gateShape(scene)) {
      delete scene.gate;
      this.note('removed', 'gate_removed', 'The concept check was not usable and was taken out.', sid);
    }
  }

  /** One op as zero, one or (a very long text) several ops in Board Script's shape. */
  private op(raw: unknown, scene: Json, beat: Json, taken: Set<string>): Json[] {
    if (!isObject(raw)) return [];
    const op = raw;
    const sid = scene.id;
    dropNulls(op);
    if (isObject(op.shape)) dropNulls(op.shape);
    if (isObject(op.params)) dropNulls(op.params);
    const drop = (level: FixLevel, why: string): Json[] => {
      this.note(level, 'op_removed', why, sid, beat.id);
      return [];
    };
    const named = typeof op.op === 'string' ? op.op.trim().toLowerCase() : '';
    const name = OP_NAMES[named] ?? named;
    if ((RESERVED_OPS as readonly string[]).includes(name))
      return drop('changed', `The "${name}" op is not part of Board Script v1 and was left out.`);
    const keys = OP_KEYS[name];
    if (!keys) return drop('changed', `An op of unknown kind "${String(op.op).slice(0, 30)}" was left out.`);
    if (op.op !== name) op.op = name;
    const extra = keepKeys(op, keys);
    if (extra.length)
      this.note('tidy', 'keys_removed', `Removed fields a "${name}" op does not have: ${extra.join(', ')}.`, sid, beat.id);

    if (op.color !== undefined) {
      const color = typeof op.color === 'string' ? op.color.trim().toLowerCase() : '';
      const known = (INK_COLORS as readonly string[]).includes(color) ? color : COLOR_NAMES[color];
      if (!known) delete op.color;
      else if (op.color !== known) op.color = known;
    }
    if (op.region !== undefined && !(REGIONS as readonly unknown[]).includes(op.region)) delete op.region;
    if (isFigure(op)) delete op.region;

    if ('id' in op || isElement(op)) {
      const id = cleanId(op.id);
      if (isElement(op) && !id) op.id = freshId(`${cleanId(beat.id, 'b') ?? 'b'}e`, taken);
      else if (id && op.id !== id) op.id = id;
    }

    switch (name) {
      case 'write': {
        const text = typeof op.text === 'string' && op.text.length >= 1 ? op.text : (asText(op.text)?.trim() ?? '');
        if (!text) return drop('tidy', 'A write with no text was left out.');
        if (op.style !== undefined && !(WRITE_STYLES as readonly unknown[]).includes(op.style)) delete op.style;
        if (text.length <= 200) {
          if (op.text !== text) op.text = text;
          return [op];
        }
        // Longer than a write may be: the same text as several writes.
        this.note('changed', 'write_split', 'A very long piece of board text was split into shorter pieces.', sid, beat.id);
        return chunkText(text, 200).map((piece, index) => ({
          ...op,
          id: index === 0 ? op.id : freshId(`${String(op.id)}_`, taken),
          text: piece,
        }));
      }
      case 'math': {
        const given = typeof op.latex === 'string' ? op.latex : '';
        let latex = stripDelimiters(restoreEscapes(given));
        const halved = unDoubleEscape(latex);
        if (halved !== latex && renders(halved, op.display !== false)) latex = halved;
        if (!latex.trim()) return drop('tidy', 'A formula with no LaTeX was left out.');
        if (op.latex !== latex) {
          op.latex = latex;
          this.note('tidy', 'latex_tidied', 'Tidied a formula (delimiters, or backslashes lost or doubled in transit).', sid, beat.id);
        }
        if (op.display !== undefined) {
          const display = asBoolean(op.display);
          if (display === null) delete op.display;
          else if (op.display !== display) op.display = display;
        }
        return [op];
      }
      case 'chem': {
        const smiles = typeof op.smiles === 'string' ? op.smiles : '';
        if (!smiles || smiles.length > 200) return drop('removed', 'A structure with no usable SMILES was left out.');
        if (op.label !== undefined && !(typeof op.label === 'string' && op.label.length <= 60)) {
          const label = field(op.label, 60);
          if (label === null) delete op.label;
          else op.label = label;
        }
        if (op.svg !== undefined && (typeof op.svg !== 'string' || op.svg.length > 60_000)) delete op.svg;
        return [op];
      }
      case 'draw':
        return this.shapeOf(op) ? [op] : drop('removed', 'A drawing with no usable shape was left out.');
      case 'diagram':
        return this.diagram(op) ? [op] : drop('removed', 'A diagram that names no known template was left out.');
      case 'plot': {
        const written = typeof op.expr === 'string' ? op.expr : '';
        // "y = 10*x": the plot wants the right-hand side alone. "x**2" is x^2. And "9e9" would be
        // read as 9 times e times 9, so a number in that form is spelled out.
        const expr = (/^\s*(?:y|f\s*\(\s*x\s*\))\s*=/iu.test(written) ? written.replace(/^[^=]*=\s*/u, '').trim() : written)
          .replace(/\*\*/gu, '^')
          .replace(/(?<![A-Za-z_.0-9])([0-9]+(?:\.[0-9]+)?)[eE]([+-]?[0-9]+)(?![A-Za-z_.0-9])/gu, '($1*10^($2))')
          .replace(/²/gu, '^2')
          .replace(/³/gu, '^3')
          .replace(/[×·]/gu, '*')
          .replace(/π/gu, 'pi');
        if (!expr || expr.length > 120) return drop('removed', 'A plot with no usable expression was left out.');
        if (op.expr !== expr) op.expr = expr;
        for (const key of ['x_min', 'x_max', 'y_min', 'y_max']) {
          if (op[key] === undefined) continue;
          const value = asNumber(op[key]);
          if (value === null) delete op[key];
          else if (op[key] !== value) op[key] = value;
        }
        for (const key of ['x_label', 'y_label']) {
          if (op[key] === undefined || (typeof op[key] === 'string' && (op[key] as string).length <= 16)) continue;
          const label = field(op[key], 16);
          if (label === null) delete op[key];
          else op[key] = label;
        }
        if (typeof op.x_min !== 'number' || typeof op.x_max !== 'number')
          return drop('removed', 'A plot with no x range was left out.');
        return [op];
      }
      case 'image': {
        const alt = field(op.alt, 160);
        if (typeof op.asset_id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(op.asset_id) || alt === null)
          return drop('removed', 'An image that names no stored asset was left out.');
        if (op.alt !== alt) op.alt = alt;
        return [op];
      }
      case 'highlight': {
        const target = cleanId(op.target);
        if (!target) return drop('tidy', 'A highlight that points at nothing was left out.');
        if (op.target !== target) op.target = target;
        const style = typeof op.style === 'string' ? HIGHLIGHT_STYLES[op.style.trim().toLowerCase()] : undefined;
        if (style === undefined || op.style !== style) op.style = style ?? 'underline';
        if (op.span !== undefined) {
          const span = typeof op.span === 'string' ? unDoubleEscape(restoreEscapes(op.span)) : '';
          if (!span || span.length > 120) delete op.span;
          else if (op.span !== span) op.span = span;
        }
        if (op.part !== undefined) {
          const part = cleanId(op.part);
          if (!part) delete op.part;
          else if (op.part !== part) op.part = part;
        }
        return [op];
      }
      case 'erase': {
        const target = cleanId(op.target);
        if (!target) return drop('tidy', 'An erase that names nothing was left out.');
        if (op.target !== target) op.target = target;
        return [op];
      }
      case 'pause': {
        const ms = asNumber(op.ms);
        if (ms === null) return drop('tidy', 'A pause with no length was left out.');
        const whole = Math.round(clamp(ms, 100, 3000));
        if (op.ms !== whole) op.ms = whole;
        return [op];
      }
      default:
        return [op];
    }
  }

  private point(value: unknown): Json | null {
    if (!isObject(value)) return null;
    const x = asNumber(value.x);
    const y = asNumber(value.y);
    if (x === null || y === null) return null;
    const fixed = { x: clamp(x, 0, FIGURE_WIDTH), y: clamp(y, 0, FIGURE_HEIGHT) };
    if (value.x === fixed.x && value.y === fixed.y && Object.keys(value).length === 2) return value;
    return fixed;
  }

  private shapeOf(op: Json): boolean {
    const shape = op.shape;
    if (!isObject(shape) || typeof shape.kind !== 'string') return false;
    const setPoint = (key: string): boolean => {
      const point = this.point(shape[key]);
      if (!point) return false;
      if (shape[key] !== point) shape[key] = point;
      return true;
    };
    const setNumber = (key: string, low: number, high: number): boolean => {
      const value = asNumber(shape[key]);
      if (value === null) return false;
      const fixed = clamp(value, low, high);
      if (shape[key] !== fixed) shape[key] = fixed;
      return true;
    };
    switch (shape.kind) {
      case 'line':
        keepKeys(shape, ['kind', 'from', 'to', 'dashed']);
        if (shape.dashed !== undefined && typeof shape.dashed !== 'boolean') {
          const dashed = asBoolean(shape.dashed);
          if (dashed === null) delete shape.dashed;
          else shape.dashed = dashed;
        }
        return setPoint('from') && setPoint('to');
      case 'arrow':
        keepKeys(shape, ['kind', 'from', 'to', 'label']);
        if (shape.label !== undefined && !(typeof shape.label === 'string' && shape.label.length <= 24)) {
          const label = field(shape.label, 24);
          if (label === null) delete shape.label;
          else shape.label = label;
        }
        return setPoint('from') && setPoint('to');
      case 'arc':
        keepKeys(shape, ['kind', 'center', 'radius', 'start_deg', 'end_deg']);
        return setPoint('center') && setNumber('radius', 10, 500) && setNumber('start_deg', -360, 360) && setNumber('end_deg', -360, 360);
      case 'circle':
        keepKeys(shape, ['kind', 'center', 'radius']);
        return setPoint('center') && setNumber('radius', 4, 375);
      case 'polygon': {
        keepKeys(shape, ['kind', 'points']);
        if (!Array.isArray(shape.points)) return false;
        const points = shape.points.map((p) => this.point(p)).filter((p): p is Json => p !== null).slice(0, 12);
        if (points.length < 3) return false;
        if (points.length !== shape.points.length || points.some((p, i) => p !== (shape.points as unknown[])[i])) shape.points = points;
        return true;
      }
      case 'label': {
        keepKeys(shape, ['kind', 'at', 'text']);
        const text = field(shape.text, 24);
        if (text === null) return false;
        if (shape.text !== text) shape.text = text;
        return setPoint('at');
      }
      default:
        return false;
    }
  }

  private diagram(op: Json): boolean {
    const params = isObject(op.params) ? op.params : null;
    if (!params) return false;
    const number = (key: string, low: number, high: number, fallback: number) => {
      const value = asNumber(params[key]);
      const fixed = clamp(value ?? fallback, low, high);
      if (params[key] !== fixed) params[key] = fixed;
    };
    const flags = (keys: readonly string[]) => {
      for (const key of keys) {
        if (params[key] === undefined) continue;
        const value = asBoolean(params[key]);
        if (value === null) delete params[key];
        else if (params[key] !== value) params[key] = value;
      }
    };
    switch (op.template) {
      case 'projectile': {
        const shown = ['show_components', 'show_trajectory', 'show_max_height', 'show_range'];
        keepKeys(params, ['u', 'theta_deg', ...shown]);
        number('u', 1, 200, 20);
        number('theta_deg', 10, 80, 45);
        flags(shown);
        return true;
      }
      case 'incline': {
        const shown = ['show_weight', 'show_components', 'show_normal', 'show_friction'];
        keepKeys(params, ['angle_deg', ...shown, 'mass_label']);
        number('angle_deg', 10, 60, 30);
        flags(shown);
        if (params.mass_label !== undefined && !(typeof params.mass_label === 'string' && params.mass_label.length <= 12)) {
          const label = field(params.mass_label, 12);
          if (label === null) delete params.mass_label;
          else params.mass_label = label;
        }
        return true;
      }
      case 'free_body': {
        keepKeys(params, ['body', 'forces']);
        if (params.body !== undefined && params.body !== 'box' && params.body !== 'dot') delete params.body;
        if (!Array.isArray(params.forces)) return false;
        const keys = new Set<string>();
        const forces: Json[] = [];
        for (const raw of params.forces) {
          if (!isObject(raw) || forces.length === 6) continue;
          const label = field(raw.label, 12);
          const angle = asNumber(raw.angle_deg);
          if (label === null || angle === null) continue;
          keepKeys(raw, ['key', 'label', 'angle_deg', 'size', 'color']);
          let key = cleanId(raw.key, 'f') ?? cleanId(label, 'f') ?? 'f';
          if (keys.has(key)) key = freshId(key, keys);
          keys.add(key);
          if (raw.key !== key) raw.key = key;
          if (raw.label !== label) raw.label = label;
          const turned = angle >= 0 && angle <= 360 ? angle : ((angle % 360) + 360) % 360;
          if (raw.angle_deg !== turned) raw.angle_deg = turned;
          const size = clamp(asNumber(raw.size) ?? 2, 1, 3);
          if (raw.size !== size) raw.size = size;
          if (raw.color !== undefined) {
            const color = typeof raw.color === 'string' ? raw.color.trim().toLowerCase() : '';
            const known = (INK_COLORS as readonly string[]).includes(color) ? color : COLOR_NAMES[color];
            if (!known) delete raw.color;
            else if (raw.color !== known) raw.color = known;
          }
          forces.push(raw);
        }
        if (!forces.length) return false;
        if (forces.length !== params.forces.length) params.forces = forces;
        return true;
      }
      default:
        return false;
    }
  }

  private claim(claim: unknown, scene: Json, beat: Json): boolean {
    const lost = (why: string) => {
      this.note('removed', 'claim_removed', why, scene.id, beat.id);
      return false;
    };
    if (!isObject(claim)) return false;
    dropNulls(claim);
    keepKeys(claim, CLAIM_KEYS);
    // A symbol written in Greek ("θ") is given its name, in the expression too.
    if (isObject(claim.given) && typeof claim.expr === 'string') {
      for (const symbol of Object.keys(claim.given)) {
        if (/^[A-Za-z][A-Za-z0-9_]{0,15}$/u.test(symbol)) continue;
        const named = [...symbol].map((ch) => GREEK[ch] ?? ch).join('').replace(/[^A-Za-z0-9_]/gu, '_');
        if (!/^[A-Za-z][A-Za-z0-9_]{0,15}$/u.test(named) || named in claim.given) continue;
        claim.given[named] = claim.given[symbol];
        delete claim.given[symbol];
        claim.expr = String(claim.expr).split(symbol).join(named);
      }
    }
    const readable = (value: unknown, max: number): string | null => {
      if (typeof value === 'string' && value.length >= 1 && value.length <= max) return value;
      const text = asText(value)?.trim() ?? '';
      return text && text.length <= max ? text : null;
    };
    const expr = readable(claim.expr, 200);
    const result = readable(claim.result, 40);
    if (expr === null || result === null || !isObject(claim.given))
      return lost('A number check (claim) was not usable and was taken out; check that number by hand.');
    if (claim.expr !== expr) claim.expr = expr;
    if (claim.result !== result) claim.result = result;
    for (const [symbol, value] of Object.entries(claim.given)) {
      const text = readable(value, 40);
      if (!/^[A-Za-z][A-Za-z0-9_]{0,15}$/u.test(symbol) || text === null)
        return lost('A number check (claim) had a value the checker cannot read and was taken out; check that number by hand.');
      if (value !== text) claim.given[symbol] = text;
    }
    if (claim.tolerance !== undefined) {
      const tolerance = asNumber(claim.tolerance);
      if (tolerance === null) delete claim.tolerance;
      else if (claim.tolerance !== clamp(tolerance, 0, 0.1)) claim.tolerance = clamp(tolerance, 0, 0.1);
    }
    if (claim.shown_in !== undefined) {
      const shown = cleanId(claim.shown_in);
      if (!shown) delete claim.shown_in;
      else if (claim.shown_in !== shown) claim.shown_in = shown;
    }
    return true;
  }

  private gateShape(scene: Json): boolean {
    const gate = scene.gate;
    if (!isObject(gate)) return false;
    dropNulls(gate, ['ogcode_question_id']);
    const type = gate.type === 'mcq' || gate.type === 'numeric' ? gate.type : Array.isArray(gate.options) ? 'mcq' : asNumber(gate.answer_value) !== null ? 'numeric' : null;
    if (!type) return false;
    if (gate.type !== type) gate.type = type;
    const base = ['type', 'prompt', 'explain', 'on_wrong', 'ogcode_question_id'];
    keepKeys(gate, type === 'mcq' ? [...base, 'options', 'answer'] : [...base, 'answer_value', 'tolerance', 'unit']);

    const prompt = field(gate.prompt, 240);
    if (prompt === null) return false;
    if (gate.prompt !== prompt) gate.prompt = prompt;
    if (!Array.isArray(gate.on_wrong)) gate.on_wrong = [];
    if (gate.ogcode_question_id !== undefined && gate.ogcode_question_id !== null && (typeof gate.ogcode_question_id !== 'string' || gate.ogcode_question_id.length > 64)) {
      delete gate.ogcode_question_id;
    }

    let answerText = '';
    if (type === 'mcq') {
      if (!Array.isArray(gate.options)) return false;
      const options = gate.options.map((option) => field(option, 120)).filter((option): option is string => option !== null);
      if (options.length !== gate.options.length || options.some((o, i) => o !== (gate.options as unknown[])[i])) gate.options = options;
      let answer = asNumber(gate.answer);
      if (answer === null && typeof gate.answer === 'string') {
        const given = gate.answer.trim().toLowerCase();
        const byText = options.findIndex((option) => option.toLowerCase() === given);
        const byLetter = /^[a-e]$/u.test(given) ? given.charCodeAt(0) - 97 : -1;
        answer = byText !== -1 ? byText : byLetter !== -1 ? byLetter : null;
      }
      if (answer === null || !Number.isInteger(answer)) return false;
      if (gate.answer !== answer) gate.answer = answer;
      answerText = options[answer] ?? '';
    } else {
      const value = asNumber(gate.answer_value);
      if (value === null) return false;
      if (gate.answer_value !== value) gate.answer_value = value;
      const tolerance = asNumber(gate.tolerance);
      const fixed = tolerance === null ? Math.abs(value) * 0.02 : Math.abs(tolerance);
      if (gate.tolerance !== fixed) gate.tolerance = fixed;
      if (!(typeof gate.unit === 'string' && gate.unit.length <= 16)) gate.unit = (asText(gate.unit)?.trim() ?? '').slice(0, 16);
      answerText = `${value}${gate.unit ? ` ${String(gate.unit)}` : ''}`;
    }

    const explain = field(gate.explain, 240);
    if (explain === null) {
      if (!answerText) return false;
      gate.explain = clip(`The answer is ${answerText}.`, 240);
      this.note('changed', 'gate_explain', 'The concept check had no explanation line; a plain one was written.', scene.id);
    } else if (gate.explain !== explain) gate.explain = explain;
    return true;
  }

  // ── Narration: marks, markup, timing, beat length ────────────────────────

  private narration(scene: Json): void {
    const sid = scene.id;
    const beats = scene.beats as Json[];

    for (const beat of beats) {
      const say = tidySay(beat.say as string);
      if (say !== beat.say) {
        beat.say = say;
        this.note('tidy', 'say_tidied', 'Tidied the narration (marks or stray markup).', sid, beat.id);
      }
      this.timing(beat, sid);
    }

    // A beat with nothing to say gives its board work to a neighbour.
    for (let index = 0; index < beats.length; ) {
      const beat = beats[index];
      if (parseSay(beat.say as string).text) {
        index += 1;
        continue;
      }
      if (beats.length === 1) break; // Nothing left to play: the caller writes the scene again.
      const ops = beat.ops as Json[];
      const claims = Array.isArray(beat.claims) ? (beat.claims as unknown[]) : [];
      const next = beats[index + 1];
      const prev = beats[index - 1];
      if (next) {
        next.ops = [...ops.map((op) => ({ ...op, at: 'start' })), ...(next.ops as Json[])];
        if (claims.length) next.claims = [...claims, ...(Array.isArray(next.claims) ? (next.claims as unknown[]) : [])];
      } else {
        prev.ops = [...(prev.ops as Json[]), ...ops.map((op) => ({ ...op, at: 1 }))];
        if (claims.length) prev.claims = [...(Array.isArray(prev.claims) ? (prev.claims as unknown[]) : []), ...claims];
      }
      beats.splice(index, 1);
      this.note('tidy', 'beat_merged', 'A beat with no narration was merged into the beat next to it.', sid, (next ?? prev).id);
    }

    // A beat too long to speak in one go becomes two or three.
    for (let index = 0; index < beats.length; index += 1) {
      const beat = beats[index];
      const said = parseSay(beat.say as string);
      if (said.text.length <= MAX_SPOKEN_CHARS && countSentences(said.text) <= MAX_SENTENCES) continue;
      const runs = beatRuns(said.text);
      if (runs.length < 2 || beats.length + runs.length - 1 > MAX_BEATS_PER_SCENE) continue;
      const parts = this.splitBeat(beat, said, runs);
      beats.splice(index, 1, ...parts);
      index += parts.length - 1;
      this.note('changed', 'beat_split', `A beat longer than two sentences was split into ${parts.length} beats.`, sid, beat.id);
    }
  }

  /** Give every op a time its beat can honour: "start", a mark the narration has, or 0 to 1. */
  private timing(beat: Json, sid: unknown): void {
    const marks = new Set(parseSay(beat.say as string).marks.map((mark) => mark.name));
    let previous: unknown = 'start';
    for (const op of beat.ops as Json[]) {
      let at: unknown = op.at;
      if (typeof at === 'string') {
        const text = at.trim().toLowerCase();
        const loose = /^(?:<\s*mark[^<>]*?)?m\s*([0-9]{1,2})(?:\b[^<>]*>)?$/u.exec(text);
        if (text === 'start' || text === 'begin' || text === 'beginning') at = 'start';
        else if (text === 'end') at = 1;
        else if (text === 'middle' || text === 'mid') at = 0.5;
        else if (loose) at = `m${Number(loose[1])}`;
        else at = asNumber(text) ?? undefined;
      }
      if (typeof at === 'number') {
        if (!Number.isFinite(at)) at = undefined;
        else if (at > 1 && at <= 100) at = at / 100; // "50" meant half way.
        else at = clamp(at, 0, 1);
      }
      const known = at === 'start' || typeof at === 'number' || (typeof at === 'string' && marks.has(at));
      if (!known) {
        // A mark the narration does not have (or no time at all): fire with the op before it.
        at = previous;
        this.note('tidy', 'at_fixed', 'An op named a mark its beat does not have; it now fires with the op before it.', sid, beat.id);
      }
      if (op.at !== at) op.at = at;
      previous = at;
    }
  }

  private splitBeat(beat: Json, said: ReturnType<typeof parseSay>, runs: Piece[]): Json[] {
    const text = said.text;
    // Each run from its first letter; a mark in the gap before it belongs to it.
    const spans = runs.map((run) => {
      let start = run.start;
      while (start < run.end && /\s/u.test(text[start])) start += 1;
      let end = run.end;
      while (end > start && /\s/u.test(text[end - 1])) end -= 1;
      return { start, end };
    });
    const runOf = (position: number): number => {
      for (let i = 0; i < spans.length; i += 1) if (position < spans[i].end) return i;
      return spans.length - 1;
    };
    const says = spans.map((span, i) => {
      let out = '';
      let cursor = span.start;
      for (const mark of said.marks) {
        if (runOf(mark.index) !== i) continue;
        const at = clamp(mark.index, span.start, span.end);
        out += `${text.slice(cursor, at)}<mark name="${mark.name}"/>`;
        cursor = at;
      }
      return out + text.slice(cursor, span.end);
    });
    const markRun = new Map(said.marks.map((mark) => [mark.name, runOf(mark.index)]));
    const ops: Json[][] = spans.map(() => []);
    for (const op of beat.ops as Json[]) {
      if (op.at === 'start') ops[0].push(op);
      else if (typeof op.at === 'string') ops[markRun.get(op.at) ?? 0].push(op);
      else {
        const position = (op.at as number) * text.length;
        const i = runOf(Math.min(position, text.length - 1));
        const span = spans[i];
        const within = span.end > span.start ? clamp((position - span.start) / (span.end - span.start), 0, 1) : 0;
        ops[i].push({ ...op, at: Math.round(within * 1000) / 1000 });
      }
    }
    const stem = `${cleanId(beat.id, 'b') ?? 'b'}_`;
    return spans.map((_, i) => {
      const part: Json = { id: i === 0 ? beat.id : freshId(stem, this.allBeatIds), say: says[i], ops: ops[i] };
      if (i === spans.length - 1 && beat.claims !== undefined) part.claims = beat.claims;
      return part;
    });
  }

  // ── Ids ──────────────────────────────────────────────────────────────────

  private ids(scene: Json): void {
    const sid = cleanId(scene.id, 's') ?? 's';
    for (const beat of scene.beats as Json[]) {
      const id = cleanId(beat.id, 'b');
      if (id && !this.beatIds.has(id)) {
        if (beat.id !== id) beat.id = id;
        this.beatIds.add(id);
      } else {
        const fresh = freshId(`${sid}b`, this.allBeatIds);
        if (id) this.note('tidy', 'beat_renamed', `Two beats were called "${id}"; one is now "${fresh}".`, scene.id, fresh);
        beat.id = fresh;
        this.beatIds.add(fresh);
      }
      if (!Array.isArray(beat.claims)) continue;
      for (const claim of beat.claims as Json[]) {
        const claimId = cleanId(claim.id, 'c');
        if (claimId && !this.claimIds.has(claimId)) {
          if (claim.id !== claimId) claim.id = claimId;
          this.claimIds.add(claimId);
        } else {
          const fresh = freshId(`${String(beat.id)}c`, this.allClaimIds);
          claim.id = fresh;
          this.claimIds.add(fresh);
        }
      }
      if (beat.claims.length > MAX_CLAIMS_PER_BEAT) {
        beat.claims = beat.claims.slice(0, MAX_CLAIMS_PER_BEAT);
        this.note('removed', 'claim_removed', `A beat had more than ${MAX_CLAIMS_PER_BEAT} number checks; the extra ones were taken out. Check those numbers by hand.`, scene.id, beat.id);
      }
    }
  }

  // ── Layout and regions ───────────────────────────────────────────────────

  private layout(scene: Json): void {
    const ops = (scene.beats as Json[]).flatMap((beat) => beat.ops as Json[]);
    let layout = scene.layout as Layout;
    const wanted: Layout | null = ops.some(isFigure)
      ? 'board-plus-figure'
      : layout === 'full' && ops.some((op) => op.region === 'side')
        ? 'two-column'
        : null;
    if (wanted && wanted !== layout) {
      this.note('changed', 'layout', `The layout is now "${wanted}", which is what this scene's board uses.`, scene.id);
      scene.layout = wanted;
      layout = wanted;
    }
    const regions = LAYOUT_REGIONS[layout];
    for (const beat of scene.beats as Json[]) {
      for (const op of beat.ops as Json[]) {
        if (!isElement(op) || isFigure(op)) continue;
        if (op.region !== undefined && (op.region === 'figure' || !regions.includes(op.region as Region))) {
          delete op.region;
          this.note('tidy', 'region', 'An op named a region this layout does not have; it now goes in the main region.', scene.id, beat.id);
        }
        if (op.op === 'write' && op.style === 'title' && op.region !== undefined && op.region !== 'title') {
          op.style = 'heading';
        }
      }
    }
  }

  // ── Formulas and plots ───────────────────────────────────────────────────

  private formulas(scene: Json): void {
    for (const beat of scene.beats as Json[]) {
      for (const op of beat.ops as Json[]) {
        if (op.op !== 'math') continue;
        let latex = op.latex as string;
        // A bare % starts a comment: KaTeX would silently drop the rest of the formula.
        const escaped = latex.replace(/(?<!\\)%/gu, '\\%');
        if (escaped !== latex) {
          latex = escaped;
          op.latex = latex;
          this.note('tidy', 'latex_tidied', 'Escaped a % in a formula so the rest of it is drawn.', scene.id, beat.id);
        }
        const display = op.display !== false;
        if (renders(latex, display)) continue;
        const mended = mendLatex(latex, display);
        if (mended) {
          op.latex = mended;
          this.note('tidy', 'latex_mended', 'Mended a formula KaTeX could not draw.', scene.id, beat.id);
        } else if (!display && renders(latex, true)) {
          delete op.display;
          this.note('tidy', 'latex_mended', 'A formula that only draws at display size is now a display formula.', scene.id, beat.id);
        }
      }
    }
  }

  private plots(scene: Json): void {
    for (const beat of scene.beats as Json[]) {
      for (const op of beat.ops as Json[]) {
        if (op.op !== 'plot') continue;
        const order = (low: string, high: string) => {
          const a = op[low];
          const b = op[high];
          if (typeof a !== 'number' || typeof b !== 'number' || a < b) return;
          if (a === b) op[high] = a + 1;
          else [op[low], op[high]] = [b, a];
          this.note('tidy', 'plot_range', 'Put a plot range the right way round.', scene.id, beat.id);
        };
        order('x_min', 'x_max');
        order('y_min', 'y_max');
        const compiled = compileExpression(op.expr as string);
        // "5*t - 4.9*t^2": the curve is right, the letter is not the one the plot reads.
        if (compiled.ok && compiled.variables.length === 1 && !/(?<![A-Za-z])x(?![A-Za-z])/u.test(op.expr as string)) {
          const name = compiled.variables[0];
          const renamed = (op.expr as string).replace(new RegExp(`(?<![A-Za-z])${name}(?![A-Za-z0-9_])`, 'gu'), 'x');
          const again = compileExpression(renamed);
          if (again.ok && !again.variables.length && renamed.length <= 120) {
            op.expr = renamed;
            this.note('tidy', 'plot_expr', `A plot was written in ${name}; it is now in x.`, scene.id, beat.id);
          }
        }
      }
    }
  }

  // ── What is on the board when ────────────────────────────────────────────

  /** A beat's ops in the order they fire (ties keep the written order). */
  private fired(beat: Json): Fired[] {
    const said = parseSay(beat.say as string);
    return (beat.ops as Json[])
      .map((op, index) => {
        let when = 0;
        if (typeof op.at === 'number') when = op.at;
        else if (op.at !== 'start') {
          const mark = said.marks.find((m) => m.name === op.at);
          when = mark && said.text.length ? mark.index / said.text.length : 0;
        }
        return { op, when, index };
      })
      .sort((a, b) => a.when - b.when || a.index - b.index);
  }

  /** Targets, spans, parts and reused ids, checked in firing order. */
  private flow(scene: Json): void {
    const sid = scene.id;
    const live = new Map<string, Json>();
    const kinds = new Map<string, unknown>();
    const made = new Set<string>();
    const taken = new Set<string>();
    for (const beat of scene.beats as Json[]) for (const op of beat.ops as Json[]) if (typeof op.id === 'string') taken.add(op.id);
    /** An id that was given to a second kind of element → the id that element has now. */
    const renamed = new Map<string, string>();

    for (const beat of scene.beats as Json[]) {
      const gone = new Set<Json>();
      for (const { op } of this.fired(beat)) {
        if (isElement(op)) {
          let id = op.id as string;
          if (kinds.has(id) && kinds.get(id) !== op.op) {
            // The same id on a different kind of element: a slip. It gets its own id.
            const fresh = freshId(`${id}_`, taken);
            renamed.set(id, fresh);
            op.id = fresh;
            id = fresh;
            this.note('tidy', 'id_renamed', `Two different elements shared an id; one is now "${fresh}".`, sid, beat.id);
          } else if (renamed.has(id) && kinds.get(id) === op.op) {
            renamed.delete(id);
          }
          kinds.set(id, op.op);
          made.add(id);
          live.set(id, op);
          continue;
        }
        if (op.op === 'clear') {
          for (const [id, element] of [...live]) {
            if (!op.region || this.regionOf(element) === op.region) live.delete(id);
          }
          continue;
        }
        if (op.op !== 'highlight' && op.op !== 'erase') continue;
        const wanted = op.target as string;
        const newest = renamed.get(wanted);
        const target = newest !== undefined && live.has(newest) ? newest : wanted;
        const element = live.get(target);
        if (!element) {
          gone.add(op);
          this.note(
            'tidy',
            'target_missing',
            op.op === 'erase'
              ? `An erase of "${wanted}", which is not on the board, was left out.`
              : `A highlight of "${wanted}", which is not on the board at that moment, was left out.`,
            sid,
            beat.id
          );
          continue;
        }
        if (op.target !== target) op.target = target;
        if (op.op === 'erase') {
          live.delete(target);
          continue;
        }
        if (op.span !== undefined && (element.op !== 'math' || spanProblem(element.latex as string, op.span as string))) {
          delete op.span;
          this.note('tidy', 'span_removed', 'A highlight named part of a formula that is not there exactly once; it now marks the whole formula.', sid, beat.id);
        }
        if (op.part !== undefined) {
          const parts =
            element.op !== 'diagram'
              ? []
              : element.template === 'free_body'
                ? ((element.params as Json).forces as Json[]).map((force) => force.key)
                : (DIAGRAM_PARTS[element.template as keyof typeof DIAGRAM_PARTS] ?? []);
          if (!parts.includes(op.part as string)) {
            delete op.part;
            this.note('tidy', 'part_removed', 'A highlight named a diagram part that does not exist; it now marks the whole diagram.', sid, beat.id);
          }
        }
      }
      if (gone.size) beat.ops = (beat.ops as Json[]).filter((op) => !gone.has(op));

      if (Array.isArray(beat.claims)) {
        for (const claim of beat.claims as Json[]) {
          if (claim.shown_in === undefined) continue;
          const named = claim.shown_in as string;
          const newest = renamed.get(named);
          const shown = newest !== undefined && made.has(newest) ? newest : made.has(named) ? named : null;
          if (shown === null) delete claim.shown_in;
          else if (claim.shown_in !== shown) claim.shown_in = shown;
        }
      }
    }
  }

  private regionOf(op: Json): Region {
    if (isFigure(op)) return 'figure';
    if (typeof op.region === 'string') return op.region as Region;
    return op.op === 'write' && op.style === 'title' ? 'title' : 'main';
  }

  /**
   * Keep every region inside what the board can show. When a beat would push a
   * region past its limit, the region is cleared at the start of that beat, the
   * way a teacher wipes a full board before the next step. Returns true when
   * anything was added.
   */
  private space(scene: Json): boolean {
    const budgets = REGION_BUDGETS[scene.layout as Layout];
    const live = new Map<string, { region: Region; lines: number }>();
    const now = new Map<Region, number>();
    let changed = false;

    const drop = (id: string) => {
      const entry = live.get(id);
      if (!entry) return;
      live.delete(id);
      now.set(entry.region, Math.max(0, (now.get(entry.region) ?? 0) - entry.lines));
    };
    const wipe = (region?: Region) => {
      for (const [id, entry] of [...live]) if (!region || entry.region === region) drop(id);
    };
    const cost = (op: Json): { region: Region; budget: RegionBudget; lines: number } | null => {
      const region = this.regionOf(op);
      const budget = budgets[region];
      return budget ? { region, budget, lines: opLines(op as unknown as BoardOp, budget) } : null;
    };

    for (const beat of scene.beats as Json[]) {
      // An element too big for an empty region: a heading, bullet or boxed answer as plain text may fit.
      for (const op of beat.ops as Json[]) {
        if (op.op !== 'write' || op.style === undefined || op.style === 'body') continue;
        const priced = cost(op);
        if (!priced || priced.lines <= regionLimit(priced.region, priced.budget)) continue;
        const plain = { ...op };
        delete plain.style;
        if (plain.region === undefined && op.style === 'title') plain.region = 'title';
        const repriced = cost(plain);
        if (repriced && repriced.lines <= regionLimit(repriced.region, repriced.budget)) {
          if (op.region === undefined && op.style === 'title') op.region = 'title';
          delete op.style;
          changed = true;
          this.note('changed', 'style_plain', 'A long heading or bullet was too big for the board on its own; it is now plain text.', scene.id, beat.id);
        }
      }

      // Would the beat, played from here, spill anywhere?
      const full = new Set<Region>();
      {
        const liveCopy = new Map(live);
        const nowCopy = new Map(now);
        for (const { op } of this.fired(beat)) {
          if (op.op === 'erase') {
            const entry = liveCopy.get(op.target as string);
            if (entry) {
              liveCopy.delete(op.target as string);
              nowCopy.set(entry.region, Math.max(0, (nowCopy.get(entry.region) ?? 0) - entry.lines));
            }
          } else if (op.op === 'clear') {
            for (const [id, entry] of [...liveCopy]) {
              if (!op.region || entry.region === op.region) {
                liveCopy.delete(id);
                nowCopy.set(entry.region, Math.max(0, (nowCopy.get(entry.region) ?? 0) - entry.lines));
              }
            }
          } else if (isElement(op)) {
            const priced = cost(op);
            if (!priced) continue;
            const old = liveCopy.get(op.id as string);
            const base = (nowCopy.get(priced.region) ?? 0) - (old && old.region === priced.region ? old.lines : 0);
            if (old) {
              liveCopy.delete(op.id as string);
              nowCopy.set(old.region, Math.max(0, (nowCopy.get(old.region) ?? 0) - old.lines));
            }
            if (base + priced.lines > regionLimit(priced.region, priced.budget) + 1e-9) full.add(priced.region);
            liveCopy.set(op.id as string, { region: priced.region, lines: priced.lines });
            nowCopy.set(priced.region, (nowCopy.get(priced.region) ?? 0) + priced.lines);
          }
        }
      }
      // Play the beat. A region that would spill is cleared just before this
      // beat first writes in it, so what the beat points at earlier still has
      // its target; a beat that fills the board by itself clears again part-way.
      const before = new Map<Json, Json>();
      const cleared = new Set<Region>();
      for (const { op } of this.fired(beat)) {
        if (op.op === 'erase') drop(op.target as string);
        else if (op.op === 'clear') wipe(op.region as Region | undefined);
        else if (isElement(op)) {
          const priced = cost(op);
          if (!priced) continue;
          drop(op.id as string);
          const held = now.get(priced.region) ?? 0;
          const first = full.has(priced.region) && !cleared.has(priced.region);
          const spills = held + priced.lines > regionLimit(priced.region, priced.budget) + 1e-9;
          if (held > 0 && (first || spills)) {
            before.set(op, { op: 'clear', at: op.at, region: priced.region });
            wipe(priced.region);
            this.note(
              'changed',
              'board_cleared',
              first
                ? `The ${priced.region} region was full, so it is cleared before this beat writes in it.`
                : `This beat writes more than the ${priced.region} region can show at once, so the region is cleared part-way through.`,
              scene.id,
              beat.id
            );
          }
          cleared.add(priced.region);
          live.set(op.id as string, { region: priced.region, lines: priced.lines });
          now.set(priced.region, (now.get(priced.region) ?? 0) + priced.lines);
        }
      }
      if (before.size) {
        beat.ops = (beat.ops as Json[]).flatMap((op) => (before.has(op) ? [before.get(op) as Json, op] : [op]));
        changed = true;
      }

      // More ops than a beat may hold: the least important go first.
      const ops = beat.ops as Json[];
      if (ops.length > MAX_OPS_PER_BEAT) {
        const rank = (op: Json) => (op.op === 'pause' ? 0 : op.op === 'highlight' ? 1 : 2);
        const spare = ops.filter((op) => rank(op) < 2).sort((a, b) => rank(a) - rank(b)).slice(0, ops.length - MAX_OPS_PER_BEAT);
        if (spare.length) {
          beat.ops = ops.filter((op) => !spare.includes(op));
          changed = true;
          this.note('changed', 'op_removed', `A beat had more than ${MAX_OPS_PER_BEAT} ops; ${spare.length} highlight or pause op(s) were left out.`, scene.id, beat.id);
        }
      }
    }
    return changed;
  }

  // ── Concept checks ───────────────────────────────────────────────────────

  private gate(scene: Json, remediation: Set<string>): void {
    const gate = scene.gate;
    if (!isObject(gate)) return;
    if (scene.kind === 'remediation') {
      delete scene.gate;
      this.note('changed', 'gate_removed', 'A remediation scene cannot have its own concept check; it was taken out.', scene.id);
      return;
    }
    const wrong = (gate.on_wrong as unknown[])
      .map((id) => cleanId(id, 's'))
      .filter((id): id is string => id !== null && remediation.has(id))
      .filter((id, index, all) => all.indexOf(id) === index)
      .slice(0, 2);
    const given = gate.on_wrong as unknown[];
    if (wrong.length !== given.length || wrong.some((id, i) => id !== given[i])) {
      gate.on_wrong = wrong;
      this.note('tidy', 'on_wrong', 'The concept check now names only remediation scenes that exist.', scene.id);
    }
    if (gate.type !== 'mcq') return;
    const options = gate.options as string[];
    const firstOf = new Map<string, number>();
    const kept: string[] = [];
    const moved: number[] = [];
    options.forEach((option) => {
      const key = option.trim().toLowerCase();
      if (!firstOf.has(key)) {
        firstOf.set(key, kept.length);
        kept.push(option);
      }
      moved.push(firstOf.get(key) as number);
    });
    if (kept.length !== options.length && kept.length >= 2) {
      const answer = gate.answer as number;
      gate.options = kept;
      if (answer >= 0 && answer < moved.length) gate.answer = moved[answer];
      this.note('changed', 'gate_options', 'Two options of the concept check read the same; one was taken out.', scene.id);
    }
    if ((gate.options as string[]).length > 5) {
      // Keep the right answer among the five.
      const all = gate.options as string[];
      const answer = gate.answer as number;
      const five = all.slice(0, 5);
      if (answer >= 5 && answer < all.length) {
        five[4] = all[answer];
        gate.answer = 4;
      }
      gate.options = five;
      this.note('changed', 'gate_options', 'The concept check had more than five options; it now has five.', scene.id);
    }
  }

  // ── Force: take out what still fails ─────────────────────────────────────

  /**
   * One round of taking out what failed. Returns true when the script changed,
   * so the caller can mend and check again.
   */
  forceRound(script: Json, issues: readonly ScriptIssue[]): boolean {
    const scenes = script.scenes as unknown[];
    let changed = false;
    const sceneAt = (key: string): Json | null => {
      const byIndex = /^[0-9]+$/u.test(key) ? scenes[Number(key)] : scenes.find((s) => isObject(s) && s.id === key);
      return isObject(byIndex) ? byIndex : null;
    };
    const beatAt = (scene: Json, key: string, positional: boolean): Json | null => {
      const beats = Array.isArray(scene.beats) ? (scene.beats as unknown[]) : [];
      const found = positional ? beats[Number(key)] : beats.find((b) => isObject(b) && b.id === key);
      return isObject(found) ? found : null;
    };
    const removeGate = (scene: Json, why: string) => {
      const gate = scene.gate;
      if (gate === undefined) return;
      const wrong = isObject(gate) && Array.isArray(gate.on_wrong) ? (gate.on_wrong as unknown[]) : [];
      delete scene.gate;
      this.note('removed', 'gate_removed', why, scene.id);
      // Its remediation scenes can no longer be reached.
      const stillUsed = new Set(scenes.flatMap((s) => (isObject(s) && isObject(s.gate) && Array.isArray(s.gate.on_wrong) ? (s.gate.on_wrong as unknown[]) : [])));
      for (const id of wrong) {
        const index = scenes.findIndex((s) => isObject(s) && s.id === id && s.kind === 'remediation');
        if (index !== -1 && !stillUsed.has(id)) scenes.splice(index, 1);
      }
      changed = true;
    };

    for (const issue of issues) {
      if (issue.level !== 'error') continue;
      const path = issue.path.split('.');
      const positional = issue.code === 'schema' || issue.code === 'op_reserved';
      if (path[0] !== 'scenes' || path.length < 2) continue;
      const scene = sceneAt(path[1]);
      if (!scene) continue;
      const sid = scene.id;

      if (path[2] === 'gate' || issue.code.startsWith('gate_') || issue.code.startsWith('on_wrong')) {
        removeGate(scene, `The concept check failed a check (${issue.message}) and was taken out.`);
        continue;
      }
      if (issue.code === 'region_overflow') {
        changed = this.forceRoom(scene, path[3] as Region) || changed;
        continue;
      }
      if (path[2] === 'beats' && path[3] === undefined) {
        // The list of beats itself: too many. (None at all cannot be mended here.)
        if (Array.isArray(scene.beats) && scene.beats.length > MAX_BEATS_PER_SCENE) {
          scene.beats = scene.beats.slice(0, MAX_BEATS_PER_SCENE);
          this.note('removed', 'beats_removed', `The scene had more than ${MAX_BEATS_PER_SCENE} beats; the last ones were taken out.`, sid);
          changed = true;
        }
        continue;
      }
      if (path[2] === 'beats' && path[3] !== undefined) {
        const beat = beatAt(scene, path[3], positional);
        if (!beat) continue;
        const ops = Array.isArray(beat.ops) ? (beat.ops as Json[]) : [];
        if (path[4] === 'ops' && path[5] !== undefined) {
          const index = positional ? Number(path[5]) : ops.findIndex((op) => op.id === path[5]);
          const op = ops[index];
          if (op && issue.code === 'latex') {
            const text = plainMath(String(op.latex ?? ''));
            if (text) {
              const write: Json = { op: 'write', id: op.id, at: op.at, text: clip(text, 200) };
              if (op.region !== undefined) write.region = op.region;
              ops[index] = write;
              this.note('removed', 'formula_plain', `A formula could not be drawn and is shown as plain text ("${clip(text, 60)}"). Write it again.`, sid, beat.id);
            } else {
              ops.splice(index, 1);
              this.note('removed', 'op_removed', 'A formula could not be drawn and was taken out.', sid, beat.id);
            }
            changed = true;
          } else if (op) {
            ops.splice(index, 1);
            this.note(isElement(op) ? 'removed' : 'changed', 'op_removed', `An op failed a check (${issue.message}) and was taken out.`, sid, beat.id);
            changed = true;
          } else if (!positional) {
            // Named by kind ("highlight", "erase"): every op of that kind in the beat goes.
            const kept = ops.filter((candidate) => candidate.op !== path[5]);
            if (kept.length !== ops.length) {
              beat.ops = kept;
              this.note('changed', 'op_removed', `An op failed a check (${issue.message}) and was taken out.`, sid, beat.id);
              changed = true;
            }
          } else if (ops.length > MAX_OPS_PER_BEAT) {
            beat.ops = ops.slice(0, MAX_OPS_PER_BEAT);
            this.note('removed', 'op_removed', `A beat had more than ${MAX_OPS_PER_BEAT} ops; the last ones were taken out.`, sid, beat.id);
            changed = true;
          }
          continue;
        }
        if (path[4] === 'ops' && ops.length > MAX_OPS_PER_BEAT) {
          beat.ops = ops.slice(0, MAX_OPS_PER_BEAT);
          this.note('removed', 'op_removed', `A beat had more than ${MAX_OPS_PER_BEAT} ops; the last ones were taken out.`, sid, beat.id);
          changed = true;
          continue;
        }
        if (path[4] === 'claims' && Array.isArray(beat.claims)) {
          const claims = beat.claims as Json[];
          const index = positional ? Number(path[5]) : claims.findIndex((claim) => claim.id === path[5]);
          if (index >= 0 && index < claims.length) {
            claims.splice(index, 1);
            this.note('removed', 'claim_removed', 'A number check (claim) failed a check and was taken out; check that number by hand.', sid, beat.id);
            changed = true;
          }
          continue;
        }
        // The narration itself.
        const said = parseSay(typeof beat.say === 'string' ? beat.say : '');
        const runs = beatRuns(said.text);
        if (runs.length > 1) {
          const kept = said.text.slice(runs[0].start, runs[0].end).trim();
          const marks = new Set(parseSay(kept).marks.map((mark) => mark.name));
          beat.say = kept;
          for (const op of ops) if (typeof op.at === 'string' && op.at !== 'start' && !marks.has(op.at)) op.at = 'start';
          this.note('removed', 'say_cut', 'A beat ran past two sentences and could not be split; the rest of its narration was taken out.', sid, beat.id);
          changed = true;
        } else if (typeof beat.say === 'string' && /<mark/u.test(beat.say) && issue.code !== 'say_empty') {
          beat.say = said.text;
          for (const op of ops) if (typeof op.at === 'string' && op.at !== 'start') op.at = 'start';
          this.note('changed', 'marks_removed', "A beat's marks could not be put right; its board changes now happen as it starts.", sid, beat.id);
          changed = true;
        }
        continue;
      }
      if (path[2] === 'title' && scene.title !== undefined) {
        delete scene.title;
        changed = true;
      }
    }
    return changed;
  }

  /** A single element bigger than its whole region: cut it down to what fits. */
  private forceRoom(scene: Json, region: Region): boolean {
    const budget = REGION_BUDGETS[scene.layout as Layout]?.[region];
    if (!budget || !Array.isArray(scene.beats)) return false;
    const limit = regionLimit(region, budget);
    let changed = false;
    for (const beat of scene.beats as Json[]) {
      const ops = Array.isArray(beat.ops) ? (beat.ops as Json[]) : [];
      for (let index = ops.length - 1; index >= 0; index -= 1) {
        const op = ops[index];
        if (!isElement(op) || this.regionOf(op) !== region) continue;
        if (opLines(op as unknown as BoardOp, budget) <= limit + 1e-9) continue;
        if (op.op === 'write') {
          delete op.style;
          let text = op.text as string;
          while (text.length > 8 && opLines({ ...op, text } as unknown as BoardOp, budget) > limit) {
            text = clip(text, Math.max(8, Math.floor(text.length * 0.8)));
          }
          op.text = text;
          this.note('removed', 'text_cut', 'A piece of board text was bigger than the board and was cut short.', scene.id, beat.id);
        } else if (op.op === 'math') {
          const rows = environmentRows(op.latex as string);
          let fitted: string | null = null;
          for (let keep = rows ? rows.rows.length - 1 : 0; rows && keep >= 1 && !fitted; keep -= 1) {
            const candidate = `${rows.open}${rows.rows.slice(0, keep).join(' \\\\ ')}${rows.close}`;
            if (opLines({ ...op, latex: candidate } as unknown as BoardOp, budget) <= limit && renders(candidate, op.display !== false)) fitted = candidate;
          }
          if (fitted) {
            op.latex = fitted;
            this.note('removed', 'formula_cut', 'A worked formula had more rows than the board can show; the last rows were taken out.', scene.id, beat.id);
          } else {
            ops.splice(index, 1);
            this.note('removed', 'op_removed', 'A formula was bigger than the board and was taken out.', scene.id, beat.id);
          }
        } else {
          ops.splice(index, 1);
          this.note('removed', 'op_removed', 'An element was bigger than the board and was taken out.', scene.id, beat.id);
        }
        changed = true;
      }
    }
    return changed;
  }
}

const FORCE_ROUNDS = 8;

/**
 * Mend a script. Returns a new value; the input is not touched. A script with
 * nothing to mend comes back equal to the input with no notes.
 */
export function fixBoardScript(input: unknown, options: FixOptions = {}): FixResult {
  const profile = options.profile ?? 'lesson';
  if (!isObject(input) || !Array.isArray(input.scenes)) return { script: input, notes: [] };
  let script: Json;
  try {
    script = JSON.parse(JSON.stringify(input)) as Json;
  } catch {
    return { script: input, notes: [] };
  }
  const mender = new Mender(profile);
  try {
    mender.run(script);
    if (options.force) {
      for (let round = 0; round < FORCE_ROUNDS; round += 1) {
        const checked = parseBoardScript(script, profile);
        if (checked.ok || !mender.forceRound(script, checked.issues)) break;
        mender.run(script);
      }
    }
  } catch (error) {
    // Never let a mending slip cost the caller its script: hand back the input, unchanged.
    console.error('[lessons] fixBoardScript failed:', error instanceof Error ? error.message : error);
    return { script: input, notes: [] };
  }
  return { script, notes: mender.notes };
}

export const AUTHORING_MAX_ERRORS = 120;
export const AUTHORING_MAX_WARNINGS = 40;
export const AUTHORING_MAX_NOTES = 300;

export type AuthoringCheck = {
  ok: boolean;
  /** Errors first, counted apart from warnings, so a long lesson's warnings never crowd an error out. */
  issues: ScriptIssue[];
  /** With `fix`: the script as mended, and a note of each change. */
  script?: unknown;
  notes?: FixNote[];
};

/**
 * What the authoring worker is told about a script: mended first when it asks,
 * then checked. One function, so the worker's callback (worker-api.ts) and the
 * command-line checker (scripts/lesson-check.ts) can never answer differently.
 */
export function checkForAuthoring(
  input: unknown,
  options: { profile: CheckProfile; fix?: boolean; force?: boolean }
): AuthoringCheck {
  let script = input;
  let notes: FixNote[] = [];
  if (options.fix) {
    const fixed = fixBoardScript(script, { profile: options.profile, force: options.force === true });
    script = fixed.script;
    notes = fixed.notes;
  }
  const checked = parseBoardScript(script, options.profile);
  const all = checked.ok ? checked.warnings : checked.issues;
  const plain = ({ level, code, path, message }: ScriptIssue): ScriptIssue => ({ level, code, path, message });
  const issues = [
    ...all.filter((issue) => issue.level === 'error').slice(0, AUTHORING_MAX_ERRORS).map(plain),
    ...all.filter((issue) => issue.level !== 'error').slice(0, AUTHORING_MAX_WARNINGS).map(plain),
  ];
  return { ok: checked.ok, issues, ...(options.fix ? { script, notes: notes.slice(0, AUTHORING_MAX_NOTES) } : {}) };
}

/** The scenes whose errors nothing here could settle: they must be written again. */
export function scenesWithErrors(issues: readonly ScriptIssue[], sceneIds: readonly string[]): string[] {
  const found = new Set<string>();
  for (const issue of issues) {
    if (issue.level !== 'error') continue;
    const [head, key] = issue.path.split('.');
    if (head !== 'scenes' || key === undefined) continue;
    const id = /^[0-9]+$/u.test(key) ? sceneIds[Number(key)] : key;
    if (id && sceneIds.includes(id)) found.add(id);
  }
  return [...found];
}

export { LAYOUTS };
