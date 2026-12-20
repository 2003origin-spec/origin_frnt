/**
 * Lesson explainer — a live board answer, built beat by beat as it streams in
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4). Pure: no DOM, no network.
 *
 * Every beat from origin-ai is checked again here with the site's own schema
 * and whole-document checks (the `fragment` profile), on the answer as it would
 * stand with that beat added. A beat that fails is dropped and never drawn:
 * the model's output reaches the board only through the same rules a
 * teacher-approved lesson passes.
 */

import { parseBoardScript, type ScriptIssue } from './board-script-check';
import {
  BOARD_SCRIPT_VERSION,
  LAYOUTS,
  type Beat,
  type BoardScript,
  type Layout,
  type Scene,
} from './board-script';
import {
  buildSceneTimeline,
  estimateBeatTiming,
  type BeatTiming,
  type SceneTiming,
  type SceneTimeline,
} from './timeline';

export const LIVE_SCENE_ID = 'answer';
const TITLE_MAX = 80;

export type LiveBeatAudio = { data: string; mimeType: string; durationMs: number };

/** One `beat` event from the stream. */
export type LiveBeatEvent = {
  seq: number;
  beat: unknown;
  audio?: LiveBeatAudio;
  timing?: { durationMs: number; marks: Record<string, number> };
};

export type LiveAnswer = {
  title: string;
  layout: Layout;
  scene: Scene;
  timing: SceneTiming;
  timeline: SceneTimeline;
  /** Beat id → its narration, for beats that came with sound. */
  audio: Record<string, LiveBeatAudio>;
  dropped: number;
  /** Why the last dropped beat was refused (for logs). */
  lastIssues: ScriptIssue[];
};

export function isLayout(value: unknown): value is Layout {
  return typeof value === 'string' && (LAYOUTS as readonly string[]).includes(value);
}

export function emptyAnswer(title: string, layout: unknown): LiveAnswer {
  const scene: Scene = {
    id: LIVE_SCENE_ID,
    kind: 'answer',
    title: title.trim().slice(0, TITLE_MAX) || undefined,
    layout: isLayout(layout) ? layout : 'full',
    // The schema wants at least one beat; the scene is only checked with a candidate in it.
    beats: [],
  };
  return {
    title: scene.title ?? '',
    layout: scene.layout,
    scene,
    timing: {},
    timeline: buildSceneTimeline(scene, {}),
    audio: {},
    dropped: 0,
    lastIssues: [],
  };
}

/** The answer as a one-scene document, so the lesson checks apply unchanged. */
function asDocument(scene: Scene): BoardScript {
  return {
    schema_version: BOARD_SCRIPT_VERSION,
    lesson_id: 'live-answer',
    version: 1,
    title: scene.title || 'Answer',
    class_level: 11,
    subject: 'physics',
    syllabus_key: 'live',
    bank_chapters: [],
    concepts: [],
    exam_tags: [],
    lang: 'en-IN',
    scenes: [scene],
  };
}

function cleanTiming(value: LiveBeatEvent['timing']): BeatTiming | null {
  if (!value || !Number.isFinite(value.durationMs) || value.durationMs <= 0) return null;
  const marks: Record<string, number> = {};
  for (const [name, ms] of Object.entries(value.marks ?? {})) {
    if (/^m[1-9][0-9]?$/u.test(name) && Number.isFinite(ms) && ms >= 0) marks[name] = ms;
  }
  return { durationMs: Math.min(value.durationMs, 120_000), marks };
}

export type AddResult = { answer: LiveAnswer; accepted: boolean };

/** Add one streamed beat, if the answer stays valid with it. Returns a new answer. */
export function addLiveBeat(answer: LiveAnswer, event: LiveBeatEvent): AddResult {
  const candidate: Scene = { ...answer.scene, beats: [...answer.scene.beats, event.beat as Beat] };
  const parsed = parseBoardScript(asDocument(candidate), 'fragment');
  if (!parsed.ok) {
    return {
      answer: { ...answer, dropped: answer.dropped + 1, lastIssues: parsed.issues },
      accepted: false,
    };
  }
  const scene = parsed.script.scenes[0];
  const beat = scene.beats[scene.beats.length - 1];
  const voiced = event.audio && typeof event.audio.data === 'string' && event.audio.data.length > 0;
  const timing: SceneTiming = {
    ...answer.timing,
    // Sound without timing (or timing without sound) falls back to the estimate, as a lesson does.
    [beat.id]: (voiced ? cleanTiming(event.timing) : null) ?? estimateBeatTiming(beat),
  };
  return {
    answer: {
      ...answer,
      scene,
      timing,
      timeline: buildSceneTimeline(scene, timing),
      audio: voiced && event.audio ? { ...answer.audio, [beat.id]: event.audio } : answer.audio,
    },
    accepted: true,
  };
}

/**
 * How far the clock may run now. While beats are still coming, it stops at the
 * end of the last one's narration and waits; once the answer is complete it
 * runs to the end of the scene (the last reveals and a breath).
 */
export function playableUntil(answer: LiveAnswer, complete: boolean): number {
  if (complete) return answer.timeline.durationMs;
  const last = answer.timeline.beats[answer.timeline.beats.length - 1];
  return last ? last.endMs : 0;
}

/** Where each voiced beat sits on the answer's clock. */
export type LiveSegment = { beatId: string; startMs: number; endMs: number };

export function liveSegments(answer: LiveAnswer): LiveSegment[] {
  return answer.timeline.beats.map((beat) => ({
    beatId: beat.id,
    startMs: beat.startMs,
    endMs: beat.endMs,
  }));
}
