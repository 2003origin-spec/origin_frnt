/**
 * Lesson explainer — timelines (allmd/LESSON_EXPLAINER_PLAN.md §4, §7 Phase 1).
 *
 * A scene's timeline is a flat, time-sorted list of board ops plus the span
 * of each beat. The pipeline builds it from real TTS timings; without audio
 * (dev fixtures, silent Quick solve, the validator's duration estimate) the
 * timings are estimated from the length of the narration.
 *
 * Pure: no DOM, no timers, no audio.
 */

import {
  mainScenes,
  parseSay,
  type Beat,
  type BoardOp,
  type BoardScript,
  type ParsedSay,
  type Scene,
} from './board-script';

/** Silence between two beats. */
export const BEAT_GAP_MS = 250;
/** Quiet tail after a scene's last beat, so the last reveal can finish. */
export const SCENE_TAIL_MS = 600;
/** Speaking rate used when there is no audio (about 150 words a minute). */
export const ESTIMATE_CHARS_PER_SECOND = 15;
const MIN_BEAT_MS = 1200;

export type BeatTiming = {
  /** Length of the beat's narration. */
  durationMs: number;
  /** Mark name → milliseconds from the start of the beat. */
  marks: Record<string, number>;
  /**
   * Where the beat starts in the scene's audio. TTS that voices a whole scene
   * in one file knows this exactly; without it beats are laid end to end with
   * a fixed gap.
   */
  startMs?: number;
};

/** Beat id → timing. */
export type SceneTiming = Record<string, BeatTiming>;

export type TimelineOp = {
  tMs: number;
  beatId: string;
  /** Position in the scene's op order; stable across rebuilds. */
  index: number;
  op: BoardOp;
  /** How long the op takes to draw itself. 0 for instant ops. */
  revealMs: number;
};

export type BeatSpan = { id: string; startMs: number; endMs: number; text: string };

export type SceneTimeline = {
  sceneId: string;
  durationMs: number;
  beats: BeatSpan[];
  ops: TimelineOp[];
};

/** Where in its beat an op fires, as a fraction of the narration. */
export function atFraction(at: BoardOp['at'], said: ParsedSay): number {
  if (at === 'start') return 0;
  if (typeof at === 'number') return at;
  const mark = said.marks.find((m) => m.name === at);
  if (!mark || said.text.length === 0) return 0;
  return mark.index / said.text.length;
}

/** A beat's ops in the order they fire (ties keep the written order). */
export function orderedOps(beat: Beat): BoardOp[] {
  const said = parseSay(beat.say);
  return beat.ops
    .map((op, index) => ({ op, index, when: atFraction(op.at, said) }))
    .sort((a, b) => a.when - b.when || a.index - b.index)
    .map((entry) => entry.op);
}

/** Extra silence a beat asks for with `pause` ops. */
export function beatPauseMs(beat: Beat): number {
  return beat.ops.reduce((sum, op) => (op.op === 'pause' ? sum + op.ms : sum), 0);
}

/** Timing for a beat with no audio: length from the text, marks by position. */
export function estimateBeatTiming(
  beat: Beat,
  charsPerSecond = ESTIMATE_CHARS_PER_SECOND
): BeatTiming {
  const said = parseSay(beat.say);
  const durationMs = Math.max(MIN_BEAT_MS, Math.round((said.text.length / charsPerSecond) * 1000));
  const marks: Record<string, number> = {};
  for (const mark of said.marks) {
    marks[mark.name] = said.text.length
      ? Math.round((mark.index / said.text.length) * durationMs)
      : 0;
  }
  return { durationMs, marks };
}

export function estimateSceneTiming(
  scene: Scene,
  charsPerSecond = ESTIMATE_CHARS_PER_SECOND
): SceneTiming {
  const timing: SceneTiming = {};
  for (const beat of scene.beats) timing[beat.id] = estimateBeatTiming(beat, charsPerSecond);
  return timing;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

/**
 * How long an op takes to draw. Writing is paced by its length but never
 * runs past the end of its beat by more than a moment.
 */
export function revealDuration(op: BoardOp, remainingMs: number): number {
  const room = Math.max(remainingMs, 300);
  switch (op.op) {
    case 'write':
      return Math.round(clamp(op.text.length * 45, 350, Math.min(room, 3200)));
    case 'math':
      return Math.round(clamp(op.latex.length * 38, 450, Math.min(room, 2600)));
    case 'diagram':
      return Math.round(clamp(1800, 600, Math.max(room, 900)));
    case 'plot':
      return Math.round(clamp(1500, 600, Math.max(room, 900)));
    case 'draw':
      return Math.round(clamp(700, 300, room));
    case 'chem':
    case 'image':
      return Math.round(clamp(700, 300, room));
    case 'highlight':
      return Math.round(clamp(600, 300, room));
    default:
      return 0;
  }
}

/**
 * Lay a scene's ops on a clock. `timing` comes from TTS; a beat it does not
 * cover is estimated, so a half-voiced scene still plays.
 */
export function buildSceneTimeline(scene: Scene, timing: SceneTiming = {}): SceneTimeline {
  const beats: BeatSpan[] = [];
  const ops: TimelineOp[] = [];
  let cursor = 0;
  let index = 0;
  /** Where the previous beat's narration ended. */
  let lastEnd = 0;

  for (const beat of scene.beats) {
    const said = parseSay(beat.say);
    const beatTiming = timing[beat.id] ?? estimateBeatTiming(beat);
    const spokenMs = Math.max(1, Math.round(beatTiming.durationMs));
    // A real start time wins, but beats never overlap.
    const startMs = beatTiming.startMs !== undefined ? Math.max(Math.round(beatTiming.startMs), lastEnd) : cursor;

    const fired = beat.ops.map((op, written) => {
      let offset: number;
      if (op.at === 'start') offset = 0;
      else if (typeof op.at === 'number') offset = op.at * spokenMs;
      else offset = beatTiming.marks[op.at] ?? atFraction(op.at, said) * spokenMs;
      return { op, written, offset: clamp(Math.round(offset), 0, spokenMs) };
    });
    fired.sort((a, b) => a.offset - b.offset || a.written - b.written);

    for (const entry of fired) {
      ops.push({
        tMs: startMs + entry.offset,
        beatId: beat.id,
        index: index++,
        op: entry.op,
        revealMs: revealDuration(entry.op, spokenMs - entry.offset),
      });
    }

    const endMs = startMs + spokenMs;
    beats.push({ id: beat.id, startMs, endMs, text: said.text });
    lastEnd = endMs;
    cursor = endMs + beatPauseMs(beat) + BEAT_GAP_MS;
  }

  const narrationEnd = beats.length ? cursor - BEAT_GAP_MS : 0;
  const lastReveal = ops.reduce((latest, op) => Math.max(latest, op.tMs + op.revealMs), 0);
  return {
    sceneId: scene.id,
    durationMs: Math.max(narrationEnd, lastReveal) + SCENE_TAIL_MS,
    beats,
    ops,
  };
}

/** Index of the last op due at or before `tMs`, or -1. Ops are sorted by time. */
export function lastDueIndex(ops: readonly TimelineOp[], tMs: number): number {
  let low = 0;
  let high = ops.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (ops[mid].tMs <= tMs) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/** The beat being spoken at `tMs`; in a gap, the one that just ended. */
export function beatAt(beats: readonly BeatSpan[], tMs: number): BeatSpan | null {
  let current: BeatSpan | null = null;
  for (const beat of beats) {
    if (beat.startMs > tMs) break;
    current = beat;
  }
  return current;
}

// ─── Lesson-wide time (the seek bar) ────────────────────────────────────────

export type TimeMapEntry = { sceneId: string; startMs: number; durationMs: number };
export type LessonTimeMap = { scenes: TimeMapEntry[]; totalMs: number };

/** Main scenes end to end. Remediation scenes are not on the seek bar. */
export function buildTimeMap(
  script: BoardScript,
  timelines: Record<string, SceneTimeline>
): LessonTimeMap {
  const scenes: TimeMapEntry[] = [];
  let cursor = 0;
  for (const scene of mainScenes(script)) {
    const durationMs = timelines[scene.id]?.durationMs ?? 0;
    scenes.push({ sceneId: scene.id, startMs: cursor, durationMs });
    cursor += durationMs;
  }
  return { scenes, totalMs: cursor };
}

/** Lesson time → scene and time inside it. Clamped to the lesson. */
export function locate(
  map: LessonTimeMap,
  globalMs: number
): { sceneId: string; tMs: number } | null {
  if (!map.scenes.length) return null;
  const wanted = clamp(globalMs, 0, Math.max(0, map.totalMs - 1));
  for (const entry of map.scenes) {
    if (wanted < entry.startMs + entry.durationMs) {
      return { sceneId: entry.sceneId, tMs: Math.max(0, wanted - entry.startMs) };
    }
  }
  const last = map.scenes[map.scenes.length - 1];
  return { sceneId: last.sceneId, tMs: Math.max(0, last.durationMs - 1) };
}

/** Scene time → lesson time, or null for a scene that is not on the seek bar. */
export function toGlobal(map: LessonTimeMap, sceneId: string, tMs: number): number | null {
  const entry = map.scenes.find((scene) => scene.sceneId === sceneId);
  if (!entry) return null;
  return entry.startMs + clamp(tMs, 0, entry.durationMs);
}

/** Every scene's timeline (remediation included), from estimates or real timings. */
export function buildTimelines(
  script: BoardScript,
  timings: Record<string, SceneTiming> = {}
): Record<string, SceneTimeline> {
  const timelines: Record<string, SceneTimeline> = {};
  for (const scene of script.scenes)
    timelines[scene.id] = buildSceneTimeline(scene, timings[scene.id]);
  return timelines;
}
