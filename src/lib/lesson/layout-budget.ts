/**
 * Lesson explainer — how much fits on the board
 * (allmd/LESSON_EXPLAINER_PLAN.md §4 "Validation limits").
 *
 * The board is a fixed 4:3 surface whose type scales with its width, so a
 * region holds the same number of lines on every screen. Each op costs some
 * lines in its region; a scene whose peak use passes the budget would spill
 * off the board, and is refused when the lesson is authored. The figure
 * region is one shared drawing box and has no line budget.
 *
 * Two limits per region. The budget is what fits at full size. The board also
 * shrinks a crowded region's type before anything spills (LessonBoard's
 * RegionBox and TitleBox), so the most a region can really show is its
 * `regionLimit`: the budget divided by the smallest type scale. A scene between
 * the two plays with smaller type, which is a warning; past the limit it would
 * spill, which is an error.
 *
 * The numbers here match the type sizes in LessonBoard.module.css. Change
 * them together.
 */

import { isFigureOp, type BoardOp, type Layout, type Region, type Scene } from './board-script';
import { orderedOps } from './timeline';

export type RegionBudget = { lines: number; charsPerLine: number };

const TITLE: RegionBudget = { lines: 1, charsPerLine: 34 };

export const REGION_BUDGETS: Record<Layout, Partial<Record<Region, RegionBudget>>> = {
  full: { title: TITLE, main: { lines: 8, charsPerLine: 42 } },
  'two-column': {
    title: TITLE,
    main: { lines: 8, charsPerLine: 20 },
    side: { lines: 8, charsPerLine: 20 },
  },
  'board-plus-figure': { title: TITLE, main: { lines: 8, charsPerLine: 20 } },
};

/** The smallest scale a crowded main or side region shrinks its type to (LessonBoard's RegionBox). */
export const REGION_FIT_MIN = 0.8;
/** The title strip shrinks further, so a long title sits on two lines of smaller type (TitleBox). */
export const TITLE_FIT_MIN = 0.7;

/**
 * The most lines a region shows once its type has shrunk as far as it goes.
 * Smaller type also fits more characters on a line, so this is on the safe side.
 */
export function regionLimit(region: Region, budget: RegionBudget): number {
  // The title strip is 9cqw high and a title line is 6.36cqw: 1.4 lines at full
  // size, and two whole lines at 70%.
  if (region === 'title') return 2;
  return budget.lines / REGION_FIT_MIN;
}

/** Where an op goes when it names no region. */
export function defaultRegion(op: BoardOp): Region {
  if (isFigureOp(op)) return 'figure';
  if (op.op === 'write' && op.style === 'title') return 'title';
  return 'main';
}

export function opRegion(op: BoardOp): Region {
  if (isFigureOp(op)) return 'figure';
  if ('region' in op && op.region) return op.region;
  return defaultRegion(op);
}

/** Rough count of the glyphs a LaTeX string prints. */
export function latexVisibleLength(latex: string): number {
  return latex
    .replace(
      /\\(?:left|right|big|Big|bigg|Bigg|displaystyle|,|;|!|quad|qquad|text|mathrm|mathbf|mathit|ce|pu)\b/gu,
      ''
    )
    .replace(/\\[A-Za-z]+/gu, 'x')
    .replace(/[{}^_&\s\\]/gu, '').length;
}

const TALL_MATH = /\\(?:d?frac|tfrac|int|sum|prod|lim|binom|sqrt\s*\{[^}]*\\frac)/u;

/** Lines an op takes in a region with the given budget. Figure ops cost nothing. */
export function opLines(op: BoardOp, budget: RegionBudget): number {
  switch (op.op) {
    case 'write': {
      const perLine = Math.max(
        8,
        op.style === 'bullet' ? budget.charsPerLine - 2 : budget.charsPerLine
      );
      // The board keeps line breaks (white-space: pre-wrap), so each written line wraps on its own.
      const wrapped = (per: number) =>
        op.text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / per)), 0);
      if (op.style === 'heading') return wrapped(Math.max(8, Math.floor(perLine * 0.85))) * 1.25;
      if (op.style === 'answer') return wrapped(Math.max(8, perLine - 2)) + 0.5;
      return wrapped(perLine);
    }
    case 'math': {
      if (op.display === false) return 1.2;
      const rows = op.latex.includes('\\begin{') ? (op.latex.match(/\\\\/gu)?.length ?? 0) + 1 : 1;
      return rows * (TALL_MATH.test(op.latex) ? 2.2 : 1.5);
    }
    case 'chem':
    case 'image':
      return 3;
    default:
      return 0;
  }
}

/**
 * True when a display formula is likely too wide for its region.
 *
 * Measured on the board: a KaTeX glyph, with the spacing round operators,
 * takes about 1.25 handwriting characters. A formula wider than its region
 * shrinks to 70% at most (LessonBoard), so the most that fits is about
 * 1 / (1.25 × 0.7) ≈ 1.1 glyphs per character of the line budget.
 */
export function mathTooWide(op: Extract<BoardOp, { op: 'math' }>, budget: RegionBudget): boolean {
  if (op.latex.includes('\\begin{')) return false;
  return latexVisibleLength(op.latex) > budget.charsPerLine * 1.1;
}

export type RegionUse = {
  /** The most lines the region holds at any moment of the scene. */
  peak: number;
  /** Lines that fit at full size. */
  budget: number;
  /** Lines that fit with the type shrunk as far as it goes; more than this spills. */
  limit: number;
};

/**
 * Peak line use of each budgeted region over the scene, following erase and
 * clear ops in the order they fire.
 */
export function sceneRegionUse(scene: Scene): Partial<Record<Region, RegionUse>> {
  const budgets = REGION_BUDGETS[scene.layout];
  const live = new Map<string, { region: Region; lines: number }>();
  const now: Partial<Record<Region, number>> = {};
  const use: Partial<Record<Region, RegionUse>> = {};
  for (const [region, budget] of Object.entries(budgets) as Array<[Region, RegionBudget]>) {
    now[region] = 0;
    use[region] = { peak: 0, budget: budget.lines, limit: regionLimit(region, budget) };
  }

  const drop = (id: string) => {
    const entry = live.get(id);
    if (!entry) return;
    live.delete(id);
    now[entry.region] = Math.max(0, (now[entry.region] ?? 0) - entry.lines);
  };

  for (const beat of scene.beats) {
    for (const op of orderedOps(beat)) {
      if (op.op === 'erase') {
        drop(op.target);
        continue;
      }
      if (op.op === 'clear') {
        for (const [id, entry] of [...live]) if (!op.region || entry.region === op.region) drop(id);
        continue;
      }
      if (!('id' in op)) continue;
      const region = opRegion(op);
      const budget = budgets[region];
      if (!budget) continue;
      const lines = opLines(op, budget);
      drop(op.id);
      live.set(op.id, { region, lines });
      now[region] = (now[region] ?? 0) + lines;
      const entry = use[region];
      if (entry) entry.peak = Math.max(entry.peak, now[region] ?? 0);
    }
  }
  return use;
}
