'use client';

/**
 * Lesson explainer — talking to Ori during a lesson
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 5 "Client").
 *
 * The mic is off until the student taps it. A tap connects Ori's live voice
 * (LiveKit + Gemini Live, the same call Ori uses everywhere). Short replies
 * stay as speech; a doubt that needs the board comes back through
 * `onBoardRequest`, and the page asks for the board answer the way a typed
 * doubt does. The call ends after two idle minutes, or when the student taps
 * the mic again. No audio is stored.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  startOriginAiVoiceMode,
  type OriginAiVoiceController,
} from '@/features/origin-ai/voice-client';
import type { OriginAiClientPageContext } from '@/features/origin-ai/client';

export type LessonVoiceStatus =
  | 'off'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

export type LessonVoiceApi = {
  status: LessonVoiceStatus;
  error: string | null;
  /** The student's last words, as heard. */
  heard: string;
  start: () => void;
  stop: () => void;
  /** Mute the mic while a board answer plays, so Ori does not hear the board. */
  setMuted: (muted: boolean) => void;
};

/** A call with nothing said or drawn for this long hangs up. */
export const VOICE_IDLE_MS = 120_000;

export function useLessonVoice(input: {
  pageContext: OriginAiClientPageContext;
  onBoardRequest: (question: string) => void;
}): LessonVoiceApi {
  const [status, setStatus] = useState<LessonVoiceStatus>('off');
  const [error, setError] = useState<string | null>(null);
  const [heard, setHeard] = useState('');
  const controller = useRef<OriginAiVoiceController | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const muted = useRef(false);
  const generation = useRef(0);
  const latest = useRef(input);
  useEffect(() => {
    latest.current = input;
  });

  const clearIdle = useCallback(() => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = null;
  }, []);

  const stop = useCallback(() => {
    generation.current += 1;
    clearIdle();
    const running = controller.current;
    controller.current = null;
    muted.current = false;
    setStatus('off');
    setHeard('');
    void running?.stop().catch(() => undefined);
  }, [clearIdle]);

  /** Something happened in the call: wait another two minutes before hanging up. */
  const stillHere = useCallback(() => {
    clearIdle();
    idleTimer.current = setTimeout(() => stop(), VOICE_IDLE_MS);
  }, [clearIdle, stop]);

  const start = useCallback(() => {
    if (controller.current) return;
    const mine = (generation.current += 1);
    setError(null);
    setStatus('connecting');
    stillHere();
    startOriginAiVoiceMode(latest.current.pageContext, () => null, {
      onStatusChange: (next) => {
        if (generation.current !== mine) return;
        if (next === 'listening' || next === 'thinking' || next === 'speaking') {
          setStatus(next);
          if (next !== 'listening') stillHere();
        } else if (next === 'error') {
          setStatus('error');
        }
      },
      onUserTranscript: (text) => {
        if (generation.current !== mine) return;
        setHeard(text);
        stillHere();
      },
      onBoardRequest: (question) => {
        if (generation.current !== mine) return;
        stillHere();
        latest.current.onBoardRequest(question);
      },
      onError: (message) => {
        if (generation.current !== mine) return;
        setError(message || 'Ori could not hear you. Try again, or type your doubt.');
      },
    })
      .then((started) => {
        if (generation.current !== mine) {
          void started.stop().catch(() => undefined);
          return;
        }
        if (started.transport !== 'livekit') {
          // The board tool lives in the LiveKit agent only.
          void started.stop().catch(() => undefined);
          setStatus('error');
          setError(
            'Talking to Ori on the board is not available right now. Type your doubt instead.'
          );
          return;
        }
        controller.current = started;
        if (muted.current) void started.setMicMuted(true);
      })
      .catch((failure: unknown) => {
        if (generation.current !== mine) return;
        setStatus('error');
        setError(
          failure instanceof Error && failure.message
            ? failure.message
            : 'Ori could not start listening. Check the microphone permission.'
        );
      });
  }, [stillHere]);

  const setMuted = useCallback((next: boolean) => {
    if (muted.current === next) return;
    muted.current = next;
    void controller.current?.setMicMuted(next);
  }, []);

  useEffect(
    () => () => {
      generation.current += 1;
      if (idleTimer.current) clearTimeout(idleTimer.current);
      void controller.current?.stop().catch(() => undefined);
      controller.current = null;
    },
    []
  );

  return { status, error, heard, start, stop, setMuted };
}
