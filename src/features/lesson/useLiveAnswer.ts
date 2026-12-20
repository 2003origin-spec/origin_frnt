'use client';

/**
 * Lesson explainer — a live board answer in the browser
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4 "Player").
 *
 * Ask → the stream starts → each beat is checked (src/lib/lesson/live-answer.ts),
 * its sound turned into a local link, and the beat-queue clock told how far it
 * may run → the frame loop draws the board from the clock, as the lesson
 * player does. The first beat starts playing as soon as it arrives.
 *
 * `ask` must be called inside the tap that asks, so the clock can unlock sound
 * on Safari.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { EMPTY_BOARD, advanceBoard, type BoardState } from '@/lib/lesson/board-state';
import {
  addLiveBeat,
  emptyAnswer,
  liveSegments,
  playableUntil,
  type LiveAnswer,
  type LiveBeatAudio,
} from '@/lib/lesson/live-answer';
import { beatAt, type BeatSpan } from '@/lib/lesson/timeline';

import {
  ExplainError,
  streamExplain,
  type ExplainFinal,
  type ExplainRequest,
} from './explain-client';
import { LiveAnswerClock } from './live-clock';
import type { BoardHandle } from './useLessonPlayer';

export type LiveStatus = 'idle' | 'thinking' | 'playing' | 'paused' | 'ended' | 'error';

export type LiveAnswerApi = {
  status: LiveStatus;
  /** What the student asked, as shown back to them. */
  question: string | null;
  answer: LiveAnswer | null;
  board: BoardState;
  caption: BeatSpan | null;
  /** The clock is held at the end of what has arrived, waiting for the next beat. */
  waiting: boolean;
  final: ExplainFinal | null;
  error: { message: string; code?: string } | null;
  boardHandle: React.RefObject<BoardHandle | null>;
  getTime: () => number;
  ask: (request: ExplainRequest, shownQuestion: string) => void;
  /** Unlock sound inside a tap, for an answer that will be asked for later (a spoken doubt). */
  prime: () => void;
  pause: () => void;
  resume: () => void;
  replay: () => void;
  stop: () => void;
  setRate: (rate: number) => void;
};

function audioLink(audio: LiveBeatAudio): string | null {
  if (typeof URL === 'undefined' || typeof atob === 'undefined') return null;
  try {
    const binary = atob(audio.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: audio.mimeType || 'audio/mpeg' }));
  } catch {
    return null;
  }
}

export function useLiveAnswer(): LiveAnswerApi {
  const [status, setStatus] = useState<LiveStatus>('idle');
  const [question, setQuestion] = useState<string | null>(null);
  const [answer, setAnswer] = useState<LiveAnswer | null>(null);
  const [board, setBoard] = useState<BoardState>(EMPTY_BOARD);
  const [caption, setCaption] = useState<BeatSpan | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [final, setFinal] = useState<ExplainFinal | null>(null);
  const [error, setError] = useState<LiveAnswerApi['error']>(null);

  const clockRef = useRef<LiveAnswerClock | null>(null);
  const answerRef = useRef<LiveAnswer | null>(null);
  const completeRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const linksRef = useRef<Record<string, string>>({});
  const boardRef = useRef<BoardState>(EMPTY_BOARD);
  const boardHandle = useRef<BoardHandle | null>(null);
  const statusRef = useRef<LiveStatus>('idle');
  const captionId = useRef<string | null>(null);
  const waitingRef = useRef(false);
  const frame = useRef(0);

  const clock = useCallback((): LiveAnswerClock => {
    if (!clockRef.current) clockRef.current = new LiveAnswerClock();
    return clockRef.current;
  }, []);

  const moveTo = useCallback((next: LiveStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const releaseLinks = useCallback(() => {
    for (const link of Object.values(linksRef.current)) URL.revokeObjectURL(link);
    linksRef.current = {};
  }, []);

  /** Tell the clock about every beat so far and how far it may run. */
  const feedClock = useCallback(() => {
    const current = answerRef.current;
    if (!current) return;
    clock().update(
      liveSegments(current).map((segment) => ({
        ...segment,
        audioUrl: linksRef.current[segment.beatId] ?? null,
      })),
      playableUntil(current, completeRef.current)
    );
  }, [clock]);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    cancelAnimationFrame(frame.current);
    clockRef.current?.restart();
    releaseLinks();
    answerRef.current = null;
    completeRef.current = false;
    boardRef.current = EMPTY_BOARD;
    captionId.current = null;
    waitingRef.current = false;
    setAnswer(null);
    setBoard(EMPTY_BOARD);
    setCaption(null);
    setWaiting(false);
    setFinal(null);
    setError(null);
  }, [releaseLinks]);

  const ask = useCallback(
    (request: ExplainRequest, shownQuestion: string) => {
      reset();
      clock().unlock();
      setQuestion(shownQuestion);
      moveTo('thinking');
      const abort = new AbortController();
      abortRef.current = abort;

      streamExplain(
        request,
        {
          onStart: ({ title, layout }) => {
            if (abort.signal.aborted) return;
            answerRef.current = emptyAnswer(title, layout);
            setAnswer(answerRef.current);
          },
          onBeat: (event) => {
            if (abort.signal.aborted) return;
            const base = answerRef.current ?? emptyAnswer('', 'full');
            const added = addLiveBeat(base, event);
            answerRef.current = added.answer;
            if (!added.accepted) {
              console.warn(
                '[lessons] a live beat was dropped',
                added.answer.lastIssues.slice(0, 3)
              );
              setAnswer(added.answer);
              return;
            }
            const beatId = added.answer.scene.beats[added.answer.scene.beats.length - 1].id;
            const sound = added.answer.audio[beatId];
            if (sound) {
              const link = audioLink(sound);
              if (link) linksRef.current[beatId] = link;
            }
            feedClock();
            setAnswer(added.answer);
            if (statusRef.current === 'thinking') {
              moveTo('playing');
              clock().play();
            }
          },
          onFinal: (result) => {
            if (abort.signal.aborted) return;
            completeRef.current = true;
            feedClock();
            setFinal(result);
          },
        },
        abort.signal
      ).catch((failure: unknown) => {
        if (abort.signal.aborted) return;
        completeRef.current = true;
        feedClock();
        const drawn = (answerRef.current?.scene.beats.length ?? 0) > 0;
        const message =
          failure instanceof ExplainError || failure instanceof Error
            ? failure.message
            : 'Ori could not answer.';
        setError({ message, code: failure instanceof ExplainError ? failure.code : undefined });
        // A half-drawn answer stays on the board and plays to where it got.
        if (!drawn) moveTo('error');
      });
    },
    [clock, feedClock, moveTo, reset]
  );

  // The frame loop, while the answer plays.
  useEffect(() => {
    if (status !== 'playing') return;
    const loop = () => {
      const current = answerRef.current;
      if (!current) {
        frame.current = requestAnimationFrame(loop);
        return;
      }
      const live = clock();
      const t = live.now();
      live.tick(t);
      const next = advanceBoard(boardRef.current, current.timeline, t);
      if (next !== boardRef.current) {
        boardRef.current = next;
        setBoard(next);
      }
      const beat = beatAt(current.timeline.beats, t);
      if ((beat?.id ?? null) !== captionId.current) {
        captionId.current = beat?.id ?? null;
        setCaption(beat);
      }
      const held = live.waiting() && !completeRef.current;
      if (held !== waitingRef.current) {
        waitingRef.current = held;
        setWaiting(held);
      }
      boardHandle.current?.paint(t);
      if (completeRef.current && t >= current.timeline.durationMs - 1) {
        live.pause();
        moveTo('ended');
        return;
      }
      frame.current = requestAnimationFrame(loop);
    };
    frame.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame.current);
  }, [status, clock, moveTo]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      cancelAnimationFrame(frame.current);
      clockRef.current?.destroy();
      clockRef.current = null;
      for (const link of Object.values(linksRef.current)) URL.revokeObjectURL(link);
    },
    []
  );

  const pause = useCallback(() => {
    if (statusRef.current !== 'playing') return;
    clock().pause();
    moveTo('paused');
  }, [clock, moveTo]);

  const resume = useCallback(() => {
    if (statusRef.current !== 'paused') return;
    clock().play();
    moveTo('playing');
  }, [clock, moveTo]);

  const replay = useCallback(() => {
    if (!answerRef.current || answerRef.current.scene.beats.length === 0) return;
    clock().restart();
    feedClock();
    boardRef.current = EMPTY_BOARD;
    captionId.current = null;
    setBoard(EMPTY_BOARD);
    setCaption(null);
    clock().play();
    moveTo('playing');
  }, [clock, feedClock, moveTo]);

  const stop = useCallback(() => {
    reset();
    setQuestion(null);
    moveTo('idle');
  }, [moveTo, reset]);

  const setRate = useCallback((rate: number) => clock().setRate(rate), [clock]);
  const getTime = useCallback(() => clockRef.current?.now() ?? 0, []);
  const prime = useCallback(() => clock().unlock(), [clock]);

  return {
    status,
    question,
    answer,
    board,
    caption,
    waiting,
    final,
    error,
    boardHandle,
    getTime,
    ask,
    prime,
    pause,
    resume,
    replay,
    stop,
    setRate,
  };
}
