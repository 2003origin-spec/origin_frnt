'use client';

/**
 * Lesson explainer — the board (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1).
 *
 * Draws one scene's board state: a title band, the layout's regions, the
 * shared figure, annotations and the pen. It holds no playback logic. Board
 * contents arrive as props (they change only when an op fires); the writing
 * sweep is painted from the clock through `handleRef.current.paint(t)`, with no render.
 *
 * Everything on the board is text, KaTeX or SVG the app itself drew, apart
 * from structure SVG, which is sanitised (sanitize.ts).
 */

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Pencil } from 'lucide-react';

import { splitDigits } from '@/lib/notes/note-digits';
import { renderBoardMath, wrapSpans } from '@/lib/lesson/board-math';
import { isFigureOp, type ElementOp, type Layout, type Region } from '@/lib/lesson/board-script';
import { REGION_FIT_MIN, TITLE_FIT_MIN } from '@/lib/lesson/layout-budget';
import {
  describeBoard,
  revealProgress,
  type BoardElement,
  type BoardHighlight,
  type BoardState,
} from '@/lib/lesson/board-state';
import type { BoardHandle } from '@/features/lesson/useLessonPlayer';
import { cn } from '@/lib/utils';

import { BoardFigure, colorClass } from './BoardFigure';
import {
  PaintContext,
  countLines,
  sweepBlock,
  usePainter,
  type PaintRegistry,
  type Painter,
  type PenPoint,
} from './board-paint';
import { sanitizeMathHtml, sanitizeStructureSvg } from './sanitize';
import styles from './LessonBoard.module.css';

type WriteOp = Extract<ElementOp, { op: 'write' }>;
type MathOp = Extract<ElementOp, { op: 'math' }>;
type ChemOp = Extract<ElementOp, { op: 'chem' }>;
type ImageOp = Extract<ElementOp, { op: 'image' }>;

const LAYOUT_CLASS: Record<Layout, string> = {
  full: styles.layout_full,
  'two-column': styles.layout_two_column,
  'board-plus-figure': styles.layout_board_plus_figure,
};

/** Shared by every block that is "written": a line-by-line sweep with the pen on its edge. */
function useSweep(el: BoardElement, singleLine: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const registry = useContext(PaintContext);
  const measured = useRef({ height: -1, lines: 1 });
  usePainter(`el:${el.id}`, (tMs) => {
    const node = ref.current;
    if (!node) return null;
    if (registry?.reducedMotion) return sweepBlock(node, 1, 1);
    if (!singleLine && node.offsetHeight !== measured.current.height) {
      measured.current = { height: node.offsetHeight, lines: countLines(node) };
    }
    return sweepBlock(node, revealProgress(el, tMs), singleLine ? 1 : measured.current.lines);
  });
  return ref;
}

function WriteElement({ el, op }: { el: BoardElement; op: WriteOp }) {
  const ref = useSweep(el, false);
  const style = op.style ?? 'body';
  return (
    <div
      ref={ref}
      data-el={el.id}
      className={cn(styles.el, styles.write, styles[`style_${style}`], colorClass(op.color))}
    >
      {splitDigits(op.text).map((part, index) =>
        part.digits ? (
          <span key={index} className={styles.num}>
            {part.text}
          </span>
        ) : (
          part.text
        )
      )}
    </div>
  );
}

function MathElement({
  el,
  op,
  spans,
}: {
  el: BoardElement;
  op: MathOp;
  spans: readonly string[];
}) {
  const ref = useSweep(el, true);
  const display = op.display !== false;
  const html = useMemo(() => {
    const rendered = renderBoardMath(wrapSpans(op.latex, spans).latex, { display });
    return rendered.html ? sanitizeMathHtml(rendered.html) : '';
  }, [op.latex, spans, display]);

  // A formula does not wrap. One that is wider than its region shrinks to fit
  // (to 70% at most) instead of running under the figure or off the board.
  useLayoutEffect(() => {
    const node = ref.current;
    const room = node?.parentElement?.clientWidth ?? 0;
    if (!node || !room) return;
    node.style.setProperty('--mfit', '1');
    if (node.scrollWidth > room + 1)
      node.style.setProperty('--mfit', String(Math.max(0.7, room / node.scrollWidth)));
  });

  if (!html) {
    return (
      <div ref={ref} data-el={el.id} className={cn(styles.el, styles.mathError)}>
        {op.latex}
      </div>
    );
  }
  return (
    <div
      ref={ref}
      data-el={el.id}
      className={cn(styles.el, styles.math, !display && styles.mathInline, colorClass(op.color))}
      // KaTeX output, sanitised above; the formula source never reaches the DOM as HTML.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function ChemElement({ el, op }: { el: BoardElement; op: ChemOp }) {
  const ref = useSweep(el, true);
  const svg = useMemo(() => sanitizeStructureSvg(op.svg), [op.svg]);
  return (
    <div ref={ref} data-el={el.id} className={cn(styles.el, styles.chem)}>
      {svg ? (
        <span dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <span className={styles.mathError}>{op.smiles}</span>
      )}
      {op.label && <span className={styles.chemLabel}>{op.label}</span>}
    </div>
  );
}

function ImageElement({ el, op, src }: { el: BoardElement; op: ImageOp; src: string | undefined }) {
  const ref = useSweep(el, true);
  return (
    <div ref={ref} data-el={el.id} className={cn(styles.el, styles.image)}>
      {/* A signed link from the server; next/image cannot optimise a link that expires. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {src ? <img src={src} alt={op.alt} /> : <span className={styles.chemLabel}>{op.alt}</span>}
    </div>
  );
}

function FlowElement({
  el,
  spans,
  assets,
}: {
  el: BoardElement;
  spans: readonly string[];
  assets: Record<string, string> | undefined;
}) {
  const op = el.op;
  switch (op.op) {
    case 'write':
      return <WriteElement el={el} op={op} />;
    case 'math':
      return <MathElement el={el} op={op} spans={spans} />;
    case 'chem':
      return <ChemElement el={el} op={op} />;
    case 'image':
      return <ImageElement el={el} op={op} src={assets?.[op.asset_id]} />;
    default:
      return null;
  }
}

/**
 * A region shrinks its type a little (to REGION_FIT_MIN at most) before it lets
 * anything spill. The line limits in layout-budget.ts count on this.
 */
function RegionBox({
  className,
  fitKey,
  children,
}: {
  className: string;
  fitKey: unknown;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.style.setProperty('--fit', '1');
    if (node.scrollHeight > node.clientHeight + 1) {
      node.style.setProperty(
        '--fit',
        String(Math.max(REGION_FIT_MIN, node.clientHeight / node.scrollHeight))
      );
    }
  }, [fitKey]);
  return (
    <div ref={ref} className={cn(styles.region, className)}>
      {children}
    </div>
  );
}

/**
 * The title strip. A title too long for one line shrinks (to TITLE_FIT_MIN at
 * most) and sits on two lines, instead of being cut off above and below.
 */
function TitleBox({ fitKey, children }: { fitKey: unknown; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    const inner = node?.firstElementChild;
    if (!node || !(inner instanceof HTMLElement)) return;
    // The largest size at which the title fits. Smaller type also fits more words on a
    // line, so the size is stepped down, not worked out from the first measurement. The
    // strip centres its content, so what spills is measured on the content itself.
    for (let fit = 1; ; fit = Math.round((fit - 0.05) * 100) / 100) {
      node.style.setProperty('--fit', String(Math.max(TITLE_FIT_MIN, fit)));
      if (fit <= TITLE_FIT_MIN || inner.offsetHeight <= node.clientHeight + 1) break;
    }
  }, [fitKey]);
  return (
    <div ref={ref} className={styles.titleRegion}>
      <div className={styles.titleFlow}>{children}</div>
    </div>
  );
}

// ─── Annotations ────────────────────────────────────────────────────────────

type Box = { x: number; y: number; w: number; h: number };

/** A small repeatable wobble, so a circle looks drawn and is the same on every replay. */
function wobble(seed: number, index: number): number {
  const value = Math.sin(seed * 12.9898 + index * 78.233) * 43758.5453;
  return value - Math.floor(value) - 0.5;
}

export function highlightPath(
  style: BoardHighlight['op']['style'],
  box: Box,
  seed: number,
  unit: number
): string {
  const pad = unit * 0.9;
  const r = (value: number) => Math.round(value * 10) / 10;
  if (style === 'underline') {
    const y = box.y + box.h + pad * 0.6;
    return `M${r(box.x - pad)} ${r(y + wobble(seed, 1) * pad)}Q${r(box.x + box.w / 2)} ${r(y + pad * 0.9 * (wobble(seed, 2) + 0.6))} ${r(box.x + box.w + pad)} ${r(y + wobble(seed, 3) * pad)}`;
  }
  if (style === 'box') {
    const left = box.x - pad;
    const right = box.x + box.w + pad;
    const top = box.y - pad * 0.6;
    const bottom = box.y + box.h + pad * 0.6;
    const j = (i: number) => wobble(seed, i) * pad * 0.5;
    return `M${r(left + j(1))} ${r(top + j(2))}L${r(right + j(3))} ${r(top + j(4))}L${r(right + j(5))} ${r(bottom + j(6))}L${r(left + j(7))} ${r(bottom + j(8))}L${r(left + j(9))} ${r(top - pad * 0.4)}`;
  }
  // A loop that overshoots its start a little, the way a hand circles a term.
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const rx = box.w / 2 + pad * 1.6;
  const ry = box.h / 2 + pad * 1.1;
  const steps = 44;
  const from = -2.6 + wobble(seed, 0) * 0.4;
  let d = '';
  for (let i = 0; i <= steps; i += 1) {
    const turn = i / steps;
    const angle = from + turn * Math.PI * 2.18;
    const grow = 1 + 0.07 * turn + wobble(seed, 1) * 0.03 * Math.sin(turn * 9);
    d += `${i === 0 ? 'M' : 'L'}${r(cx + rx * grow * Math.cos(angle))} ${r(cy + ry * grow * Math.sin(angle))}`;
  }
  return d;
}

function seedOf(key: string): number {
  let seed = 7;
  for (let i = 0; i < key.length; i += 1) seed = (seed * 31 + key.charCodeAt(i)) % 9973;
  return seed;
}

function HighlightStroke({
  highlight,
  frameRef,
  spanKey,
}: {
  highlight: BoardHighlight;
  frameRef: RefObject<HTMLDivElement | null>;
  spanKey: string | null;
}) {
  const ref = useRef<SVGPathElement>(null);
  const registry = useContext(PaintContext);
  const { op } = highlight;

  // Every render: the target may have moved (a region re-fitted, something erased above it).
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const path = ref.current;
    if (!frame || !path) return;
    const element = frame.querySelector(`[data-el="${op.target}"]`);
    let target: Element | null = element;
    if (element && op.part) target = element.querySelector(`[data-part="${op.part}"]`) ?? element;
    if (element && spanKey) target = element.querySelector(`[data-bs="${spanKey}"]`) ?? element;
    if (!target) {
      path.setAttribute('d', '');
      return;
    }
    const outer = frame.getBoundingClientRect();
    const inner = target.getBoundingClientRect();
    const unit = outer.width / 100;
    path.setAttribute(
      'd',
      highlightPath(
        op.style,
        { x: inner.left - outer.left, y: inner.top - outer.top, w: inner.width, h: inner.height },
        seedOf(highlight.key),
        unit
      )
    );
    path.style.strokeWidth = `${Math.max(2, unit * 0.42)}px`;
  });

  usePainter(`hl:${highlight.key}`, (tMs) => {
    const path = ref.current;
    if (!path) return null;
    const progress = registry?.reducedMotion ? 1 : revealProgress(highlight, tMs);
    path.style.strokeDasharray = progress >= 1 ? '' : '1';
    path.style.strokeDashoffset = progress >= 1 ? '' : String(1 - progress);
    return null;
  });

  return (
    <path
      ref={ref}
      pathLength={1}
      className={cn(styles.highlight, colorClass(op.color ?? 'accent'))}
    />
  );
}

// ─── The board ──────────────────────────────────────────────────────────────

export type LessonBoardProps = {
  layout: Layout;
  board: BoardState;
  /** Element id → the LaTeX spans later highlights point at (see sceneMathSpans). */
  mathSpans: Record<string, string[]>;
  /** Asset id → link, for `image` ops. */
  assets?: Record<string, string>;
  /** Clock time now, so an element that mounts while paused paints in its right state. */
  getTime: () => number;
  reducedMotion: boolean;
  handleRef: RefObject<BoardHandle | null>;
  /** Carries the handwriting font variable (see features/lesson/lesson-font.ts). */
  className?: string;
};

const NO_SPANS: readonly string[] = [];

export function LessonBoard({
  layout,
  board,
  mathSpans,
  assets,
  getTime,
  reducedMotion,
  handleRef,
  className,
}: LessonBoardProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const penRef = useRef<HTMLDivElement>(null);
  const painters = useRef(new Map<string, Painter>());
  const getTimeRef = useRef(getTime);
  // Re-render on resize (highlight shapes are in pixels) and when web fonts
  // arrive (KaTeX's faces change the width of every formula).
  const [, setWidth] = useState(0);
  const [, relayout] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    getTimeRef.current = getTime;
  }, [getTime]);

  const registry = useMemo<PaintRegistry>(
    () => ({
      register: (key, painter) => {
        painters.current.set(key, painter);
        return () => {
          if (painters.current.get(key) === painter) painters.current.delete(key);
        };
      },
      now: () => getTimeRef.current(),
      reducedMotion,
    }),
    [reducedMotion]
  );

  const paint = useCallback((tMs: number) => {
    let pen: PenPoint | null = null;
    for (const painter of painters.current.values()) pen = painter(tMs) ?? pen;
    const node = penRef.current;
    const frame = frameRef.current;
    if (!node || !frame) return;
    if (!pen) {
      node.style.opacity = '0';
      return;
    }
    const outer = frame.getBoundingClientRect();
    node.style.opacity = '1';
    node.style.transform = `translate(${Math.round(pen.x - outer.left)}px, ${Math.round(pen.y - outer.top)}px)`;
  }, []);

  useEffect(() => {
    handleRef.current = { paint };
    return () => {
      if (handleRef.current?.paint === paint) handleRef.current = null;
    };
  }, [handleRef, paint]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) =>
      setWidth(Math.round(entries[0]?.contentRect.width ?? 0))
    );
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (!fonts) return;
    let live = true;
    const onLoaded = () => {
      if (live) relayout();
    };
    fonts.addEventListener?.('loadingdone', onLoaded);
    void fonts.ready.then(onLoaded);
    return () => {
      live = false;
      fonts.removeEventListener?.('loadingdone', onLoaded);
    };
  }, []);

  // After the board changes, paint at the current time (the frame loop only runs while playing).
  useLayoutEffect(() => {
    paint(getTimeRef.current());
  }, [board, paint]);

  const inRegion = (region: Region) =>
    board.elements.filter((el) => el.region === region && !isFigureOp(el.op));
  const flow = (region: Region) =>
    inRegion(region).map((el) => (
      <FlowElement key={el.id} el={el} spans={mathSpans[el.id] ?? NO_SPANS} assets={assets} />
    ));
  const figure = board.elements.filter((el) => isFigureOp(el.op));
  const spoken = describeBoard(board);

  return (
    <div ref={frameRef} className={cn(styles.frame, className)}>
      <PaintContext.Provider value={registry}>
        <div className={cn(styles.board, LAYOUT_CLASS[layout])} aria-hidden="true">
          <TitleBox fitKey={board}>{flow('title')}</TitleBox>
          <div className={styles.body}>
            <RegionBox className={styles.main} fitKey={board}>
              {flow('main')}
            </RegionBox>
            {layout === 'two-column' && (
              <RegionBox className={styles.side} fitKey={board}>
                {flow('side')}
              </RegionBox>
            )}
            {layout === 'board-plus-figure' && (
              <div className={styles.figureRegion}>
                <BoardFigure elements={figure} />
              </div>
            )}
          </div>
        </div>
        <svg className={styles.highlights} aria-hidden="true" focusable="false">
          {board.highlights.map((highlight) => {
            const spanIndex = highlight.op.span
              ? (mathSpans[highlight.op.target] ?? []).indexOf(highlight.op.span)
              : -1;
            return (
              <HighlightStroke
                key={highlight.key}
                highlight={highlight}
                frameRef={frameRef}
                spanKey={spanIndex >= 0 ? `s${spanIndex}` : null}
              />
            );
          })}
        </svg>
        <div ref={penRef} className={styles.pen} aria-hidden="true">
          <Pencil />
        </div>
      </PaintContext.Provider>
      <ul className={styles.srOnly}>
        {spoken.map((item) => (
          <li key={item.id}>{item.text}</li>
        ))}
      </ul>
    </div>
  );
}
