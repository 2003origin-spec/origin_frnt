'use client';

/**
 * Lesson explainer — small browser hooks the player uses
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1 "Player behaviour").
 */

import { useEffect, useRef, useSyncExternalStore } from 'react';

import { useStudyMusic } from '@/features/study-music/StudyMusicProvider';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

function subscribeReducedMotion(notify: () => void): () => void {
  const query = window.matchMedia(REDUCED_MOTION);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}

/** True when the student asked the system for less motion. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_MOTION).matches,
    () => false
  );
}

type WakeLockSentinelLike = { release: () => Promise<void> };
type WakeLockNavigator = Navigator & {
  wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
};

/** Keep the screen on while the lesson plays. Quietly does nothing where the browser has no Wake Lock. */
export function useScreenAwake(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const wakeLock = (navigator as WakeLockNavigator).wakeLock;
    if (!wakeLock) return;
    let sentinel: WakeLockSentinelLike | null = null;
    let cancelled = false;

    const request = () => {
      if (document.visibilityState !== 'visible') return;
      wakeLock
        .request('screen')
        .then((lock) => {
          if (cancelled) void lock.release().catch(() => undefined);
          else sentinel = lock;
        })
        .catch(() => undefined);
    };
    // The lock is dropped when the tab is hidden; take it again on return.
    document.addEventListener('visibilitychange', request);
    request();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', request);
      void sentinel?.release().catch(() => undefined);
    };
  }, [active]);
}

/** BoomBoom gives way while a lesson is speaking, and comes back by itself afterwards. */
export function useLessonMusicHold(active: boolean): void {
  const music = useStudyMusic();
  const latest = useRef(music);
  useEffect(() => {
    latest.current = music;
  });
  useEffect(() => {
    if (!active) return;
    try {
      latest.current?.lessonStarted();
    } catch {
      /* music must never break a lesson */
    }
    return () => {
      try {
        latest.current?.lessonEnded();
      } catch {
        /* as above */
      }
    };
  }, [active]);
}

/** Lock-screen and headset buttons. */
export function useLessonMediaSession(input: {
  title: string;
  playing: boolean;
  onPlay: () => void;
  onPause: () => void;
  onSkip: (deltaMs: number) => void;
}): void {
  const latest = useRef(input);
  useEffect(() => {
    latest.current = input;
  });
  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      typeof MediaMetadata === 'undefined'
    )
      return;
    const session = navigator.mediaSession;
    session.metadata = new MediaMetadata({
      title: input.title,
      artist: 'Origin',
      album: 'Lessons',
    });
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        session.setActionHandler(action, handler);
      } catch {
        /* this browser does not know the action */
      }
    };
    set('play', () => latest.current.onPlay());
    set('pause', () => latest.current.onPause());
    set('seekbackward', () => latest.current.onSkip(-10_000));
    set('seekforward', () => latest.current.onSkip(10_000));
    return () => {
      set('play', null);
      set('pause', null);
      set('seekbackward', null);
      set('seekforward', null);
      session.metadata = null;
    };
  }, [input.title]);
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = input.playing ? 'playing' : 'paused';
  }, [input.playing]);
}

function subscribeFullscreen(notify: () => void): () => void {
  document.addEventListener('fullscreenchange', notify);
  return () => document.removeEventListener('fullscreenchange', notify);
}
const neverChanges = () => () => undefined;

/** Fullscreen on an element, with the state kept in step with Escape and the browser's own button. */
export function useFullscreen(target: React.RefObject<HTMLElement | null>): {
  active: boolean;
  toggle: () => void;
  supported: boolean;
} {
  const active = useSyncExternalStore(
    subscribeFullscreen,
    () => document.fullscreenElement !== null && document.fullscreenElement === target.current,
    () => false
  );
  const supported = useSyncExternalStore(
    neverChanges,
    () => Boolean(document.fullscreenEnabled),
    () => false
  );
  const toggle = () => {
    const node = target.current;
    if (!node) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void node.requestFullscreen().catch(() => undefined);
  };
  return { active, toggle, supported };
}
