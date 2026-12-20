/**
 * Lesson explainer — what is on the board (allmd/LESSON_EXPLAINER_PLAN.md §7
 * Phase 1).
 *
 * A reducer from board state and one timeline op to the next board state.
 * The board at any moment is the scene's ops up to that moment applied in
 * order to an empty board, so seeking is a replay and never needs history.
 * Each element remembers when it appeared and how long its reveal takes; the
 * renderer turns that and the clock into a writing sweep.
 *
 * Pure: no DOM. The doubt proxy uses the same code to describe the board to
 * the model (Phase 4), which is why a client cannot invent board content.
 */

import { isElementOp, type ElementOp, type HighlightOp, type Region } from './board-script';
import { opRegion } from './layout-budget';
import { lastDueIndex, type SceneTimeline, type TimelineOp } from './timeline';

export type BoardElement = {
  id: string;
  op: ElementOp;
  region: Region;
  shownAtMs: number;
  revealMs: number;
  /**
   * The op this one replaced (same id, same kind). A diagram re-issued with
   * more parts switched on draws only the new parts.
   */
  previous?: ElementOp;
};

export type BoardHighlight = {
  /** Stable within a scene: the op's place in the timeline. */
  key: string;
  op: HighlightOp;
  shownAtMs: number;
  revealMs: number;
};

export type BoardState = {
  /** In the order they appeared; a region lays its elements out in this order. */
  elements: BoardElement[];
  highlights: BoardHighlight[];
  /** Index of the last timeline op applied, -1 on an empty board. */
  applied: number;
};

export const EMPTY_BOARD: BoardState = { elements: [], highlights: [], applied: -1 };

export function applyTimelineOp(state: BoardState, entry: TimelineOp): BoardState {
  const { op } = entry;
  const applied = entry.index;

  if (isElementOp(op)) {
    const element: BoardElement = {
      id: op.id,
      op,
      region: opRegion(op),
      shownAtMs: entry.tMs,
      revealMs: entry.revealMs,
    };
    // Writing an id again replaces the earlier element in place.
    const at = state.elements.findIndex((el) => el.id === op.id);
    const before = at === -1 ? null : state.elements[at];
    if (before && before.op.op === op.op) element.previous = before.op;
    const elements =
      at === -1
        ? [...state.elements, element]
        : state.elements.map((el, i) => (i === at ? element : el));
    return { ...state, elements, applied };
  }

  switch (op.op) {
    case 'highlight':
      if (!state.elements.some((el) => el.id === op.target)) return { ...state, applied };
      return {
        ...state,
        highlights: [
          ...state.highlights,
          { key: `h${entry.index}`, op, shownAtMs: entry.tMs, revealMs: entry.revealMs },
        ],
        applied,
      };
    case 'erase':
      return {
        elements: state.elements.filter((el) => el.id !== op.target),
        highlights: state.highlights.filter((h) => h.op.target !== op.target),
        applied,
      };
    case 'clear': {
      const elements = op.region ? state.elements.filter((el) => el.region !== op.region) : [];
      const kept = new Set(elements.map((el) => el.id));
      return {
        elements,
        highlights: state.highlights.filter((h) => kept.has(h.op.target)),
        applied,
      };
    }
    default:
      return { ...state, applied };
  }
}

/** Apply every op after `state.applied` that is due at `tMs`. Never goes backwards. */
export function advanceBoard(state: BoardState, timeline: SceneTimeline, tMs: number): BoardState {
  const due = lastDueIndex(timeline.ops, tMs);
  if (due <= state.applied) return state;
  let next = state;
  for (let i = state.applied + 1; i <= due; i += 1) next = applyTimelineOp(next, timeline.ops[i]);
  return next;
}

/** The board at `tMs`, rebuilt from an empty board (used after a seek). */
export function boardAt(timeline: SceneTimeline, tMs: number): BoardState {
  return advanceBoard(EMPTY_BOARD, timeline, tMs);
}

/** How far an element's reveal has got at `tMs`, from 0 to 1. */
export function revealProgress(
  entry: { shownAtMs: number; revealMs: number },
  tMs: number
): number {
  if (entry.revealMs <= 0) return tMs >= entry.shownAtMs ? 1 : 0;
  return Math.min(1, Math.max(0, (tMs - entry.shownAtMs) / entry.revealMs));
}

/** The element being written at `tMs` (the pen follows it), or null. */
export function writingElement(state: BoardState, tMs: number): BoardElement | null {
  for (let i = state.elements.length - 1; i >= 0; i -= 1) {
    const el = state.elements[i];
    if (tMs >= el.shownAtMs && tMs < el.shownAtMs + el.revealMs) return el;
  }
  return null;
}

/** Spans each formula needs wrapped, from every highlight in the scene. */
export function sceneMathSpans(timeline: SceneTimeline): Record<string, string[]> {
  const spans: Record<string, string[]> = {};
  for (const entry of timeline.ops) {
    if (entry.op.op !== 'highlight' || !entry.op.span) continue;
    const list = (spans[entry.op.target] ??= []);
    if (!list.includes(entry.op.span)) list.push(entry.op.span);
  }
  return spans;
}

export type BoardItemSummary = { id: string; kind: ElementOp['op']; region: Region; text: string };

/** A plain-text account of the board, for the doubt context and for screen readers. */
export function describeBoard(state: BoardState): BoardItemSummary[] {
  return state.elements.map((el) => ({
    id: el.id,
    kind: el.op.op,
    region: el.region,
    text: describeElement(el.op),
  }));
}

export function describeElement(op: ElementOp): string {
  switch (op.op) {
    case 'write':
      return op.text;
    case 'math':
      return op.latex;
    case 'chem':
      return op.label ? `${op.label} (${op.smiles})` : op.smiles;
    case 'diagram':
      return `${op.template.replace(/_/gu, ' ')} diagram`;
    case 'plot':
      return `graph of y = ${op.expr}`;
    case 'image':
      return op.alt;
    case 'draw':
      return op.shape.kind === 'label'
        ? op.shape.text
        : `${op.shape.kind}${'label' in op.shape && op.shape.label ? ` ${op.shape.label}` : ''}`;
  }
}
