'use client';

/**
 * Lesson explainer — painting reveals without re-rendering
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1).
 *
 * The frame loop calls the board's `paint(t)` about 60 times a second. Each
 * element on the board registers a painter here; a painter reads how far its
 * reveal has got at `t` and writes that straight onto its own DOM node (a
 * clip-path for writing, a dash offset for strokes). React is not involved,
 * so a sweep costs a style write, not a render.
 *
 * A painter returns where the pen tip is while it is writing, or null.
 */

import { createContext, useContext, useLayoutEffect, useRef } from 'react';

export type PenPoint = { x: number; y: number };
export type Painter = (tMs: number) => PenPoint | null;

export type PaintRegistry = {
  register: (key: string, painter: Painter) => () => void;
  /** Current clock time, for an element that mounts while the lesson is paused. */
  now: () => number;
  reducedMotion: boolean;
};

export const PaintContext = createContext<PaintRegistry | null>(null);

/** Register a painter for as long as the element is on the board. */
export function usePainter(key: string, painter: Painter): void {
  const registry = useContext(PaintContext);
  const latest = useRef(painter);
  useLayoutEffect(() => {
    latest.current = painter;
  });
  useLayoutEffect(() => {
    if (!registry) return;
    const off = registry.register(key, (t) => latest.current(t));
    // Paint once now, so an element that appears while paused is not left hidden.
    latest.current(registry.now());
    return off;
  }, [registry, key]);
}

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Lines of text in a block, from its height and line height. */
export function countLines(node: HTMLElement): number {
  const lineHeight = Number.parseFloat(getComputedStyle(node).lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return 1;
  return Math.max(1, Math.round(node.offsetHeight / lineHeight));
}

/**
 * Reveal a block as if it were being written: whole lines above, part of the
 * current line, nothing below. Returns the pen position on the sweep edge.
 */
export function sweepBlock(node: HTMLElement, progress: number, lines: number): PenPoint | null {
  if (progress >= 1) {
    if (node.style.clipPath) node.style.clipPath = '';
    return null;
  }
  if (progress <= 0) {
    node.style.clipPath = 'inset(0 100% 100% 0)';
    return null;
  }
  const scaled = progress * lines;
  const line = Math.min(lines - 1, Math.floor(scaled));
  const across = scaled - line;
  const top = (line / lines) * 100;
  const bottom = ((line + 1) / lines) * 100;
  const x = across * 100;
  // The margins let overhanging strokes (j, f, a fraction bar) show.
  node.style.clipPath = `polygon(-4% -20%, 104% -20%, 104% ${top}%, ${x}% ${top}%, ${x}% ${bottom}%, -4% ${bottom}%)`;
  const rect = node.getBoundingClientRect();
  return {
    x: rect.left + rect.width * across,
    y: rect.top + rect.height * ((line + 0.78) / lines),
  };
}

/**
 * Stage the parts of a drawing. Each animated node carries `data-s` (when its
 * turn starts, 0 to 1), `data-w` (how long it lasts) and `data-kind`:
 * "stroke" nodes are drawn along their length, "fade" nodes fade in.
 */
export function paintStaged(root: Element, progress: number): void {
  const nodes = root.querySelectorAll<SVGElement>('[data-kind]');
  for (const node of nodes) {
    const start = Number(node.dataset.s ?? 0);
    const width = Number(node.dataset.w ?? 1) || 1;
    const local = clamp01((progress - start) / width);
    if (node.dataset.kind === 'stroke') {
      node.style.strokeDasharray = local >= 1 ? '' : '1';
      node.style.strokeDashoffset = local >= 1 ? '' : String(1 - local);
    } else {
      node.style.opacity = local >= 1 ? '' : String(local);
    }
  }
}
