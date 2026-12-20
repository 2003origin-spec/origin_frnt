'use client';

/**
 * Lesson explainer — the figure region (allmd/LESSON_EXPLAINER_PLAN.md §4, §7
 * Phase 1).
 *
 * One SVG, 1000 × 750, shared by every diagram, plot and drawing in the
 * scene, so a script can lay an extra arrow over a template. A script gives a
 * diagram's parameters and never its paths: the templates here own the
 * geometry, which keeps figures tidy and makes their parts addressable
 * (`data-part`, for a highlight).
 *
 * Each drawn node carries its turn in the reveal (`data-s`, `data-w`,
 * `data-kind`); board-paint.ts stages them from the clock.
 */

import { useContext, useMemo, useRef, type ReactNode } from 'react';

import { compileExpression } from '@/lib/grapher/expression';
import {
  FIGURE_HEIGHT,
  FIGURE_WIDTH,
  type DiagramOp,
  type DrawShape,
  type ElementOp,
  type InkColor,
} from '@/lib/lesson/board-script';
import { revealProgress, type BoardElement } from '@/lib/lesson/board-state';
import { cn } from '@/lib/utils';

import { PaintContext, paintStaged, usePainter } from './board-paint';
import styles from './LessonBoard.module.css';

type Stage = { s: number; w: number };
/** A part that was already on the board before this op: drawn, not animated. */
const DONE: Stage = { s: -1, w: 1 };
const WHOLE: Stage = { s: 0, w: 1 };

type ProjectileOp = Extract<DiagramOp, { template: 'projectile' }>;
type InclineOp = Extract<DiagramOp, { template: 'incline' }>;
type FreeBodyOp = Extract<DiagramOp, { template: 'free_body' }>;
type PlotOp = Extract<ElementOp, { op: 'plot' }>;

const rad = (deg: number) => (deg * Math.PI) / 180;
const n1 = (value: number) => Math.round(value * 10) / 10;

export function colorClass(color: InkColor | undefined): string | undefined {
  return color ? styles[`c_${color}`] : undefined;
}

function Stroke({
  d,
  stage,
  dashed,
  thin,
  className,
}: {
  d: string;
  stage: Stage;
  dashed?: boolean;
  thin?: boolean;
  className?: string;
}) {
  // A dashed line cannot be drawn along its length (the dashes are the dash
  // pattern), so it fades in instead.
  if (dashed) {
    return (
      <path
        d={d}
        data-kind="fade"
        data-s={stage.s}
        data-w={stage.w}
        className={cn(styles.stroke, styles.dashed, thin && styles.thin, className)}
      />
    );
  }
  return (
    <path
      d={d}
      pathLength={1}
      data-kind="stroke"
      data-s={stage.s}
      data-w={stage.w}
      className={cn(styles.stroke, thin && styles.thin, className)}
    />
  );
}

function Label({
  x,
  y,
  stage,
  anchor = 'middle',
  small,
  children,
}: {
  x: number;
  y: number;
  stage: Stage;
  anchor?: 'start' | 'middle' | 'end';
  small?: boolean;
  children: ReactNode;
}) {
  return (
    <text
      x={n1(x)}
      y={n1(y)}
      textAnchor={anchor}
      data-kind="fade"
      data-s={stage.s}
      data-w={stage.w}
      className={cn(styles.label, small && styles.labelSmall)}
    >
      {children}
    </text>
  );
}

function Sub({ children }: { children: ReactNode }) {
  return (
    <tspan dy="14" fontSize="0.62em">
      {children}
    </tspan>
  );
}

function arrowPath(x1: number, y1: number, x2: number, y2: number, head = 26): string {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const ax = x2 - head * Math.cos(angle - 0.42);
  const ay = y2 - head * Math.sin(angle - 0.42);
  const bx = x2 - head * Math.cos(angle + 0.42);
  const by = y2 - head * Math.sin(angle + 0.42);
  return `M${n1(x1)} ${n1(y1)}L${n1(x2)} ${n1(y2)}M${n1(ax)} ${n1(ay)}L${n1(x2)} ${n1(y2)}L${n1(bx)} ${n1(by)}`;
}

/** An arc with angles measured the maths way: 0 to the right, growing anticlockwise. */
function arcPath(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const x1 = cx + r * Math.cos(rad(startDeg));
  const y1 = cy - r * Math.sin(rad(startDeg));
  const x2 = cx + r * Math.cos(rad(endDeg));
  const y2 = cy - r * Math.sin(rad(endDeg));
  const large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
  const sweep = endDeg > startDeg ? 0 : 1;
  return `M${n1(x1)} ${n1(y1)}A${r} ${r} 0 ${large} ${sweep} ${n1(x2)} ${n1(y2)}`;
}

/** When each part takes its turn: its own slot the first time, at once when added later. */
function stager<P>(previous: P | undefined, shown: (params: P, part: string) => boolean) {
  return (part: string, s: number, w: number, isLabel = false): Stage => {
    if (previous === undefined) return { s, w };
    if (shown(previous, part)) return DONE;
    return isLabel ? { s: 0.6, w: 0.3 } : { s: 0, w: 0.7 };
  };
}

// ─── Projectile ─────────────────────────────────────────────────────────────

function projectileShows(params: ProjectileOp['params'], part: string): boolean {
  switch (part) {
    case 'ux':
    case 'uy':
      return params.show_components !== false;
    case 'trajectory':
      return params.show_trajectory !== false;
    case 'max_height':
      return params.show_max_height === true;
    case 'range':
      return params.show_range === true;
    default:
      return true;
  }
}

function Projectile({ op, previous }: { op: ProjectileOp; previous?: ProjectileOp }) {
  const p = op.params;
  const stage = stager(previous?.params, projectileShows);
  const show = (part: string) => projectileShows(p, part);

  const theta = rad(p.theta_deg);
  const tan = Math.tan(theta);
  // With no flight path to show, the launch itself fills the box.
  const closeUp = !show('trajectory') && !show('max_height') && !show('range');
  const ox = closeUp ? 170 : 110;
  // The curve is the true parabola for this angle, scaled to fit the box.
  const range = Math.min(800, (4 * 430) / tan);
  const height = (range * tan) / 4;
  const arrow = closeUp ? Math.min(600, 480 / Math.sin(theta)) : 250;
  const arc = closeUp ? 130 : 80;
  // Ground level: the drawing is centred in the box, whatever its height.
  const rise = Math.max(closeUp ? 0 : height, arrow * Math.sin(theta));
  const oy = Math.min(closeUp ? 630 : 590, FIGURE_HEIGHT / 2 + rise / 2 + (closeUp ? 10 : 30));
  const tx = ox + arrow * Math.cos(theta);
  const ty = oy - arrow * Math.sin(theta);
  const apexX = ox + range / 2;
  const apexY = oy - height;

  return (
    <>
      <g data-part="ground">
        <Stroke
          d={`M50 ${oy}L950 ${oy}`}
          stage={stage('ground', 0, 0.15)}
          thin
          className={styles.c_muted}
        />
      </g>
      {show('trajectory') && (
        <g data-part="trajectory" className={styles.c_muted}>
          <Stroke
            d={`M${ox} ${oy}Q${n1(apexX)} ${n1(oy - 2 * height)} ${n1(ox + range)} ${oy}`}
            stage={stage('trajectory', 0.3, 0.6)}
            thin
          />
        </g>
      )}
      <g data-part="angle">
        <Stroke d={arcPath(ox, oy, arc, 0, p.theta_deg)} stage={stage('angle', 0.4, 0.15)} thin />
        <Label
          x={ox + (arc + 48) * Math.cos(theta / 2)}
          y={oy - (arc + 48) * Math.sin(theta / 2) + 18}
          stage={stage('angle', 0.5, 0.12, true)}
          small
        >
          θ
        </Label>
      </g>
      <g data-part="u">
        <Stroke d={arrowPath(ox, oy, tx, ty)} stage={stage('u', 0.1, 0.3)} />
        <Label
          x={(ox + tx) / 2 - 46 * Math.sin(theta)}
          y={(oy + ty) / 2 - 46 * Math.cos(theta)}
          stage={stage('u', 0.36, 0.12, true)}
        >
          u
        </Label>
      </g>
      {show('ux') && (
        <g data-part="ux" className={styles.c_accent}>
          <Stroke d={arrowPath(ox, oy, tx, oy)} stage={stage('ux', 0.52, 0.2)} />
          <Label x={(ox + tx) / 2} y={oy + 58} stage={stage('ux', 0.7, 0.12, true)} small>
            u<Sub>x</Sub>
          </Label>
        </g>
      )}
      {show('uy') && (
        <g data-part="uy" className={styles.c_accent}>
          <Stroke d={arrowPath(ox, oy, ox, ty)} stage={stage('uy', 0.62, 0.2)} />
          <Label
            x={ox - 18}
            y={(oy + ty) / 2 + 10}
            anchor="end"
            stage={stage('uy', 0.8, 0.12, true)}
            small
          >
            u<Sub>y</Sub>
          </Label>
        </g>
      )}
      {show('max_height') && (
        <g data-part="max_height" className={styles.c_accent}>
          <Stroke
            d={`M${n1(apexX)} ${oy}L${n1(apexX)} ${n1(apexY)}`}
            stage={stage('max_height', 0.8, 0.2)}
            dashed
            thin
          />
          <Label
            x={apexX + 20}
            y={(oy + apexY) / 2 + 16}
            anchor="start"
            stage={stage('max_height', 0.85, 0.15, true)}
          >
            H
          </Label>
        </g>
      )}
      {show('range') && (
        <g data-part="range" className={styles.c_accent}>
          <Stroke
            d={`${arrowPath(ox + range / 2, oy + 100, ox + range, oy + 100)}${arrowPath(ox + range / 2, oy + 100, ox, oy + 100)}`}
            stage={stage('range', 0.8, 0.2)}
            thin
          />
          <Label x={ox + range / 2} y={oy + 84} stage={stage('range', 0.85, 0.15, true)}>
            R
          </Label>
        </g>
      )}
    </>
  );
}

// ─── Incline ────────────────────────────────────────────────────────────────

function inclineShows(params: InclineOp['params'], part: string): boolean {
  switch (part) {
    case 'weight':
      return params.show_weight !== false;
    case 'weight_parallel':
    case 'weight_normal':
      return params.show_components === true;
    case 'normal':
      return params.show_normal === true;
    case 'friction':
      return params.show_friction === true;
    default:
      return true;
  }
}

function Incline({ op, previous }: { op: InclineOp; previous?: InclineOp }) {
  const p = op.params;
  const stage = stager(previous?.params, inclineShows);
  const show = (part: string) => inclineShows(p, part);

  const alpha = rad(p.angle_deg);
  const ax = 110;
  const ay = 640;
  const base = Math.min(760, 440 / Math.tan(alpha));
  const cx = ax + base;
  const cy = ay - base * Math.tan(alpha);
  // Along the slope (up) and out of it (up and to the left), in screen terms.
  const along = { x: Math.cos(alpha), y: -Math.sin(alpha) };
  const out = { x: -Math.sin(alpha), y: -Math.cos(alpha) };
  const slopeLength = base / Math.cos(alpha);
  const footX = ax + along.x * slopeLength * 0.56;
  const footY = ay + along.y * slopeLength * 0.56;
  const bw = 130;
  const bh = 84;
  const mx = footX + out.x * (bh / 2);
  const my = footY + out.y * (bh / 2);
  const weight = 170;
  const corner = (alongBy: number, outBy: number) =>
    `${n1(footX + along.x * alongBy + out.x * outBy)} ${n1(footY + along.y * alongBy + out.y * outBy)}`;
  const mg = p.mass_label ?? 'mg';

  return (
    <>
      <g data-part="slope">
        <Stroke
          d={`M${ax} ${ay}L${n1(cx)} ${ay}L${n1(cx)} ${n1(cy)}Z`}
          stage={stage('slope', 0, 0.3)}
        />
      </g>
      <g data-part="angle">
        <Stroke d={arcPath(ax, ay, 96, 0, p.angle_deg)} stage={stage('angle', 0.25, 0.12)} thin />
        <Label
          x={ax + 150 * Math.cos(alpha / 2)}
          y={ay - 150 * Math.sin(alpha / 2) + 18}
          stage={stage('angle', 0.32, 0.1, true)}
          small
        >
          θ
        </Label>
      </g>
      <g data-part="block">
        <Stroke
          d={`M${corner(-bw / 2, 0)}L${corner(bw / 2, 0)}L${corner(bw / 2, bh)}L${corner(-bw / 2, bh)}Z`}
          stage={stage('block', 0.3, 0.2)}
        />
      </g>
      {show('weight') && (
        <g data-part="weight" className={styles.c_accent}>
          <Stroke d={arrowPath(mx, my, mx, my + weight)} stage={stage('weight', 0.5, 0.2)} />
          <Label
            x={mx + 18}
            y={my + weight + 6}
            anchor="start"
            stage={stage('weight', 0.66, 0.1, true)}
            small
          >
            {mg}
          </Label>
        </g>
      )}
      {show('weight_parallel') && (
        <g data-part="weight_parallel" className={styles.c_warn}>
          <Stroke
            d={arrowPath(
              mx,
              my,
              mx - along.x * weight * Math.sin(alpha),
              my - along.y * weight * Math.sin(alpha)
            )}
            stage={stage('weight_parallel', 0.7, 0.15)}
            thin
          />
          <Label
            x={mx - along.x * weight * Math.sin(alpha) - 14}
            y={my - along.y * weight * Math.sin(alpha) + 50}
            anchor="end"
            stage={stage('weight_parallel', 0.82, 0.1, true)}
            small
          >
            {mg} sin θ
          </Label>
        </g>
      )}
      {show('weight_normal') && (
        <g data-part="weight_normal" className={styles.c_warn}>
          <Stroke
            d={arrowPath(
              mx,
              my,
              mx - out.x * weight * Math.cos(alpha),
              my - out.y * weight * Math.cos(alpha)
            )}
            stage={stage('weight_normal', 0.78, 0.15)}
            thin
          />
          <Label
            x={mx - out.x * weight * Math.cos(alpha) + 18}
            y={my - out.y * weight * Math.cos(alpha) + 44}
            anchor="start"
            stage={stage('weight_normal', 0.9, 0.1, true)}
            small
          >
            {mg} cos θ
          </Label>
        </g>
      )}
      {show('normal') && (
        <g data-part="normal" className={styles.c_good}>
          <Stroke
            d={arrowPath(mx, my, mx + out.x * 160, my + out.y * 160)}
            stage={stage('normal', 0.6, 0.18)}
          />
          <Label
            x={mx + out.x * 160 - 18}
            y={my + out.y * 160 - 10}
            anchor="end"
            stage={stage('normal', 0.75, 0.1, true)}
            small
          >
            N
          </Label>
        </g>
      )}
      {show('friction') && (
        <g data-part="friction" className={styles.c_good}>
          <Stroke
            d={arrowPath(mx, my, mx + along.x * 150, my + along.y * 150)}
            stage={stage('friction', 0.68, 0.18)}
          />
          <Label
            x={mx + along.x * 150 + 14}
            y={my + along.y * 150 - 12}
            anchor="start"
            stage={stage('friction', 0.83, 0.1, true)}
            small
          >
            f
          </Label>
        </g>
      )}
    </>
  );
}

// ─── Free body ──────────────────────────────────────────────────────────────

function FreeBody({ op, previous }: { op: FreeBodyOp; previous?: FreeBodyOp }) {
  const cx = FIGURE_WIDTH / 2;
  const cy = FIGURE_HEIGHT / 2 + 10;
  const had = new Set(previous?.params.forces.map((force) => force.key) ?? []);
  const count = op.params.forces.length;
  const body = previous ? DONE : { s: 0, w: 0.2 };

  return (
    <>
      <g data-part="body">
        {op.params.body === 'dot' ? (
          <circle
            cx={cx}
            cy={cy}
            r={16}
            data-kind="fade"
            data-s={body.s}
            data-w={body.w}
            fill="currentColor"
          />
        ) : (
          <Stroke d={`M${cx - 80} ${cy - 56}h160v112h-160Z`} stage={body} />
        )}
      </g>
      {op.params.forces.map((force, index) => {
        const length = 100 + 55 * force.size;
        const angle = rad(force.angle_deg);
        const tipX = cx + length * Math.cos(angle);
        const tipY = cy - length * Math.sin(angle);
        const slot = 0.2 + (0.8 * index) / count;
        const width = 0.8 / count;
        const drawn: Stage = previous
          ? had.has(force.key)
            ? DONE
            : { s: 0, w: 0.7 }
          : { s: slot, w: width * 0.7 };
        const named: Stage = previous
          ? had.has(force.key)
            ? DONE
            : { s: 0.6, w: 0.3 }
          : { s: slot + width * 0.6, w: width * 0.4 };
        const anchor = Math.cos(angle) > 0.3 ? 'start' : Math.cos(angle) < -0.3 ? 'end' : 'middle';
        return (
          <g
            key={force.key}
            data-part={force.key}
            className={colorClass(force.color) ?? styles.c_accent}
          >
            <Stroke d={arrowPath(cx, cy, tipX, tipY)} stage={drawn} />
            <Label
              x={tipX + 34 * Math.cos(angle)}
              y={tipY - 34 * Math.sin(angle) + 18}
              anchor={anchor}
              stage={named}
              small
            >
              {force.label}
            </Label>
          </g>
        );
      })}
    </>
  );
}

// ─── Plot ───────────────────────────────────────────────────────────────────

const PLOT = { left: 150, right: 930, top: 70, bottom: 610 };
const short = (value: number) => String(Number(value.toPrecision(3)));

function Plot({ op }: { op: PlotOp }) {
  const curve = useMemo(() => {
    const compiled = compileExpression(op.expr);
    if (!compiled.ok || compiled.variables.length) return null;
    const samples: Array<{ x: number; y: number }> = [];
    const steps = 96;
    for (let i = 0; i <= steps; i += 1) {
      const x = op.x_min + ((op.x_max - op.x_min) * i) / steps;
      let y: number;
      try {
        y = compiled.evaluate({ x });
      } catch {
        continue;
      }
      if (Number.isFinite(y)) samples.push({ x, y });
    }
    if (samples.length < 2) return null;
    let yMin = op.y_min ?? Math.min(...samples.map((s) => s.y), 0);
    let yMax = op.y_max ?? Math.max(...samples.map((s) => s.y), 0);
    if (yMax - yMin < 1e-9) {
      yMin -= 1;
      yMax += 1;
    }
    if (op.y_min === undefined && op.y_max === undefined) {
      const pad = (yMax - yMin) * 0.08;
      yMax += pad;
      if (yMin < 0) yMin -= pad;
    }
    const px = (x: number) =>
      PLOT.left + ((x - op.x_min) / (op.x_max - op.x_min)) * (PLOT.right - PLOT.left);
    const py = (y: number) => PLOT.bottom - ((y - yMin) / (yMax - yMin)) * (PLOT.bottom - PLOT.top);
    const inside = samples.filter((s) => s.y >= yMin - 1e-9 && s.y <= yMax + 1e-9);
    const d = inside.map((s, i) => `${i === 0 ? 'M' : 'L'}${n1(px(s.x))} ${n1(py(s.y))}`).join('');
    const axisY = yMin <= 0 && yMax >= 0 ? py(0) : PLOT.bottom;
    const axisX = op.x_min <= 0 && op.x_max >= 0 ? px(0) : PLOT.left;
    return { d, axisX, axisY, yMin, yMax };
  }, [op]);

  if (!curve) {
    return (
      <Label x={FIGURE_WIDTH / 2} y={FIGURE_HEIGHT / 2} stage={WHOLE} small>
        This graph could not be drawn
      </Label>
    );
  }
  return (
    <>
      <g data-part="axes" className={styles.c_muted}>
        <Stroke
          d={arrowPath(PLOT.left - 30, curve.axisY, PLOT.right + 30, curve.axisY)}
          stage={{ s: 0, w: 0.2 }}
          thin
        />
        <Stroke
          d={arrowPath(curve.axisX, PLOT.bottom + 30, curve.axisX, PLOT.top - 30)}
          stage={{ s: 0.1, w: 0.2 }}
          thin
        />
        <Label
          x={PLOT.right + 20}
          y={curve.axisY + 60}
          anchor="end"
          stage={{ s: 0.25, w: 0.1 }}
          small
        >
          {op.x_label ?? 'x'}
        </Label>
        <Label
          x={curve.axisX + 22}
          y={PLOT.top - 6}
          anchor="start"
          stage={{ s: 0.25, w: 0.1 }}
          small
        >
          {op.y_label ?? 'y'}
        </Label>
        <Label x={PLOT.right} y={curve.axisY - 16} anchor="end" stage={{ s: 0.3, w: 0.1 }} small>
          {short(op.x_max)}
        </Label>
        <Label x={curve.axisX - 16} y={PLOT.top + 40} anchor="end" stage={{ s: 0.3, w: 0.1 }} small>
          {short(curve.yMax)}
        </Label>
      </g>
      <g data-part="curve">
        <Stroke d={curve.d} stage={{ s: 0.3, w: 0.7 }} />
      </g>
    </>
  );
}

// ─── Free drawing ───────────────────────────────────────────────────────────

function Shape({ shape }: { shape: DrawShape }) {
  switch (shape.kind) {
    case 'line':
      return (
        <Stroke
          d={`M${shape.from.x} ${shape.from.y}L${shape.to.x} ${shape.to.y}`}
          stage={WHOLE}
          dashed={shape.dashed}
        />
      );
    case 'arrow': {
      const angle = Math.atan2(shape.to.y - shape.from.y, shape.to.x - shape.from.x);
      return (
        <>
          <Stroke
            d={arrowPath(shape.from.x, shape.from.y, shape.to.x, shape.to.y)}
            stage={{ s: 0, w: 0.75 }}
          />
          {shape.label && (
            <Label
              x={shape.to.x + 36 * Math.cos(angle)}
              y={shape.to.y + 36 * Math.sin(angle) + 18}
              stage={{ s: 0.7, w: 0.3 }}
              small
            >
              {shape.label}
            </Label>
          )}
        </>
      );
    }
    case 'arc':
      return (
        <Stroke
          d={arcPath(shape.center.x, shape.center.y, shape.radius, shape.start_deg, shape.end_deg)}
          stage={WHOLE}
        />
      );
    case 'circle': {
      const { x, y } = shape.center;
      const r = shape.radius;
      return (
        <Stroke
          d={`M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`}
          stage={WHOLE}
        />
      );
    }
    case 'polygon':
      return (
        <Stroke
          d={`${shape.points.map((point, i) => `${i === 0 ? 'M' : 'L'}${point.x} ${point.y}`).join('')}Z`}
          stage={WHOLE}
        />
      );
    case 'label':
      return (
        <Label x={shape.at.x} y={shape.at.y} stage={WHOLE} small>
          {shape.text}
        </Label>
      );
  }
}

// ─── One element, then the whole figure ─────────────────────────────────────

function FigureElement({ el }: { el: BoardElement }) {
  const ref = useRef<SVGGElement>(null);
  const registry = useContext(PaintContext);
  usePainter(`fig:${el.id}`, (tMs) => {
    if (ref.current)
      paintStaged(ref.current, registry?.reducedMotion ? 1 : revealProgress(el, tMs));
    return null;
  });

  const op = el.op;
  let content: ReactNode = null;
  if (op.op === 'diagram') {
    const previous =
      el.previous?.op === 'diagram' && el.previous.template === op.template
        ? el.previous
        : undefined;
    if (op.template === 'projectile')
      content = <Projectile op={op} previous={previous as ProjectileOp | undefined} />;
    else if (op.template === 'incline')
      content = <Incline op={op} previous={previous as InclineOp | undefined} />;
    else content = <FreeBody op={op} previous={previous as FreeBodyOp | undefined} />;
  } else if (op.op === 'plot') {
    content = <Plot op={op} />;
  } else if (op.op === 'draw') {
    content = <Shape shape={op.shape} />;
  }

  return (
    <g ref={ref} data-el={el.id} className={colorClass('color' in op ? op.color : undefined)}>
      {content}
    </g>
  );
}

export function BoardFigure({ elements }: { elements: readonly BoardElement[] }) {
  return (
    <svg
      className={styles.figure}
      viewBox={`0 0 ${FIGURE_WIDTH} ${FIGURE_HEIGHT}`}
      aria-hidden="true"
      focusable="false"
    >
      {elements.map((el) => (
        <FigureElement key={el.id} el={el} />
      ))}
    </svg>
  );
}
