'use client';

/**
 * Lesson explainer — the player hook (allmd/LESSON_EXPLAINER_PLAN.md §7
 * Phase 1).
 *
 * Connects the pure pieces (src/lib/lesson/: player reducer, timelines, board
 * reducer) to a scene clock and the frame loop. The rules live in those pure
 * files; this file only moves time forward:
 *
 *   each frame: read the clock → apply the ops now due → let the board paint
 *   its reveals → notice the end of the scene.
 *
 * React re-renders when the board's contents change, a caption changes or the
 * shown time moves on by a step; the per-frame writing sweep is painted
 * straight onto the elements through `boardHandle`.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type RefObject,
} from 'react';

import { findScene, type BoardScript, type Scene } from '@/lib/lesson/board-script';
import { EMPTY_BOARD, advanceBoard, boardAt, type BoardState } from '@/lib/lesson/board-state';
import {
  INITIAL_PLAYER_STATE,
  playerReducer,
  type PlayerAction,
  type PlayerState,
} from '@/lib/lesson/player';
import {
  beatAt,
  buildTimeMap,
  locate,
  toGlobal,
  type BeatSpan,
  type LessonTimeMap,
  type SceneTimeline,
} from '@/lib/lesson/timeline';

import { SceneClock } from './clock';

/** What the board exposes so the frame loop can paint reveals without a render. */
export type BoardHandle = { paint: (tMs: number) => void };

export type LessonPlayerInput = {
  script: BoardScript;
  timelines: Record<string, SceneTimeline>;
  /** Scene id → narration link. A scene without one plays silently on a timer. */
  audio?: Record<string, string>;
  resume?: { sceneId: string; tMs: number } | null;
};

export type LessonPlayerApi = {
  state: PlayerState;
  dispatch: (action: PlayerAction) => void;
  scene: Scene | null;
  timeline: SceneTimeline | null;
  board: BoardState;
  boardHandle: RefObject<BoardHandle | null>;
  /** Time inside the current scene, updated a few times a second. */
  sceneMs: number;
  /** Time on the lesson's seek bar, or null during a remediation scene. */
  lessonMs: number | null;
  timeMap: LessonTimeMap;
  caption: BeatSpan | null;
  /** The browser refused to start sound without a tap. */
  needsGesture: boolean;
  /** The scene clock right now (for painting; not for rendering). */
  getTime: () => number;
  seekLesson: (lessonMs: number) => void;
  skip: (deltaMs: number) => void;
  seekScene: (sceneId: string, tMs: number) => void;
};

const SHOWN_TIME_STEP_MS = 200;

export function useLessonPlayer({
  script,
  timelines,
  audio,
  resume,
}: LessonPlayerInput): LessonPlayerApi {
  const [state, dispatch] = useReducer(playerReducer, INITIAL_PLAYER_STATE);
  const [board, setBoard] = useState<BoardState>(EMPTY_BOARD);
  const [sceneMs, setSceneMs] = useState(0);
  const [caption, setCaption] = useState<BeatSpan | null>(null);
  const [needsGesture, setNeedsGesture] = useState(false);

  const boardHandle = useRef<BoardHandle | null>(null);
  const clockRef = useRef<SceneClock | null>(null);
  const boardRef = useRef<BoardState>(EMPTY_BOARD);
  const stateRef = useRef(state);
  const loadedNonce = useRef(0);
  const endedNonce = useRef(0);
  const shownAt = useRef(0);
  const captionId = useRef<string | null>(null);
  const frame = useRef(0);

  const timeMap = useMemo(() => buildTimeMap(script, timelines), [script, timelines]);
  const scene = useMemo(
    () => (state.sceneId ? findScene(script, state.sceneId) : null),
    [script, state.sceneId]
  );
  const timeline = state.sceneId ? (timelines[state.sceneId] ?? null) : null;

  const clock = useCallback((): SceneClock => {
    if (!clockRef.current) clockRef.current = new SceneClock();
    return clockRef.current;
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // A new lesson (or the first one).
  useEffect(() => {
    dispatch({ type: 'loaded', script, resume: resume ?? null });
    // `resume` is read once, when the lesson loads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [script]);

  /** Bring the board, captions and shown time in line with the clock. */
  const sync = useCallback(
    (activeTimeline: SceneTimeline, rebuild: boolean) => {
      const t = clock().now();
      const next = rebuild
        ? boardAt(activeTimeline, t)
        : advanceBoard(boardRef.current, activeTimeline, t);
      if (next !== boardRef.current) {
        boardRef.current = next;
        setBoard(next);
      }
      const beat = beatAt(activeTimeline.beats, t);
      if ((beat?.id ?? null) !== captionId.current) {
        captionId.current = beat?.id ?? null;
        setCaption(beat);
      }
      if (rebuild || Math.abs(t - shownAt.current) >= SHOWN_TIME_STEP_MS) {
        shownAt.current = t;
        setSceneMs(t);
      }
      boardHandle.current?.paint(t);
      return t;
    },
    [clock]
  );

  const start = useCallback(async () => {
    const ok = await clock().play();
    if (ok) {
      setNeedsGesture(false);
      return;
    }
    // Autoplay was refused: show the play button and wait for the tap.
    setNeedsGesture(true);
    dispatch({ type: 'pause' });
  }, [clock]);

  // The reducer asked for a jump: another scene, a seek, a restart.
  useEffect(() => {
    const seek = state.seek;
    if (!seek || seek.nonce === loadedNonce.current) return;
    const target = timelines[seek.sceneId];
    if (!target) return;
    loadedNonce.current = seek.nonce;
    clock().load(
      { durationMs: target.durationMs, audioUrl: audio?.[seek.sceneId] ?? null },
      seek.tMs
    );
    clock().setRate(stateRef.current.rate);
    sync(target, true);
    if (stateRef.current.status === 'playing') void start();
  }, [state.seek, timelines, audio, clock, sync, start]);

  // Play and pause follow the reducer.
  useEffect(() => {
    if (state.status === 'playing') void start();
    else clockRef.current?.pause();
  }, [state.status, start]);

  useEffect(() => {
    clockRef.current?.setRate(state.rate);
  }, [state.rate]);

  // The frame loop, only while playing.
  useEffect(() => {
    if (state.status !== 'playing' || !timeline) return;
    const nonce = state.seek?.nonce ?? 0;
    const loop = () => {
      const t = sync(timeline, false);
      if (t >= timeline.durationMs - 1 && endedNonce.current !== nonce) {
        endedNonce.current = nonce;
        dispatch({ type: 'sceneEnded' });
        return;
      }
      frame.current = requestAnimationFrame(loop);
    };
    frame.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame.current);
  }, [state.status, state.seek?.nonce, timeline, sync]);

  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      clockRef.current?.destroy();
      clockRef.current = null;
    },
    []
  );

  /** Move inside the current scene without asking the reducer (it stays in this scene). */
  const seekInScene = useCallback(
    (tMs: number) => {
      if (!timeline) return;
      clock().seek(tMs);
      endedNonce.current = 0;
      sync(timeline, true);
    },
    [clock, sync, timeline]
  );

  const seekScene = useCallback(
    (sceneId: string, tMs: number) => {
      if (
        sceneId === stateRef.current.sceneId &&
        stateRef.current.status !== 'gate' &&
        stateRef.current.status !== 'ended'
      ) {
        seekInScene(tMs);
        return;
      }
      dispatch({ type: 'goto', sceneId, tMs });
    },
    [seekInScene]
  );

  const seekLesson = useCallback(
    (lessonMs: number) => {
      const place = locate(timeMap, lessonMs);
      if (place) seekScene(place.sceneId, place.tMs);
    },
    [timeMap, seekScene]
  );

  const skip = useCallback(
    (deltaMs: number) => {
      const current = stateRef.current;
      if (!current.sceneId || !clockRef.current) return;
      const t = clockRef.current.now();
      const onBar = toGlobal(timeMap, current.sceneId, t);
      // A remediation scene is not on the seek bar: stay inside it.
      if (onBar === null) seekInScene(t + deltaMs);
      else seekLesson(onBar + deltaMs);
    },
    [timeMap, seekInScene, seekLesson]
  );

  const getTime = useCallback(() => clockRef.current?.now() ?? 0, []);
  const lessonMs = state.sceneId ? toGlobal(timeMap, state.sceneId, sceneMs) : null;

  return {
    state,
    dispatch,
    scene,
    timeline,
    board,
    boardHandle,
    sceneMs,
    lessonMs: state.status === 'ended' ? timeMap.totalMs : lessonMs,
    timeMap,
    caption,
    needsGesture,
    getTime,
    seekLesson,
    skip,
    seekScene,
  };
}
