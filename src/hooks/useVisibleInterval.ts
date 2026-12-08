'use client';

import { useEffect, useRef } from 'react';

/**
 * Run `tick` now and then every `intervalMs`, but only while the tab is visible.
 * A hidden tab makes no calls; coming back runs `tick` once at once and resumes.
 *
 * Security audit 03/12/2026: ambient pollers (OGCode live counts, presence
 * heartbeats) kept calling Redis from hidden and forgotten tabs, the same kind
 * of cost leak as November's Upstash bill.
 *
 * `restartKey`: when it changes (another question, another filter), `tick` runs
 * at once instead of waiting for the next interval.
 */
export function useVisibleInterval(
  tick: () => void,
  intervalMs: number,
  enabled = true,
  restartKey: string = '',
): void {
  const tickRef = useRef(tick);
  useEffect(() => {
    tickRef.current = tick;
  }, [tick]);

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      stop();
      tickRef.current();
      timer = setInterval(() => tickRef.current(), intervalMs);
    };
    const onVisibility = () => (document.hidden ? stop() : start());
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, enabled, restartKey]);
}
