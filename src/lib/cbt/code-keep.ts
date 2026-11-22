/**
 * "Keep this code" for a CBT room join code (22/11/2026).
 *
 * A room code is stored only as a hash, so a teacher who left the room page
 * (e.g. switching between a NEET and a JEE room) could only see a code again by
 * rotating it — which broke the code students were still typing. While a code
 * is kept, the console shows the SAME code each time it opens and "Reveal"
 * never rotates. Pure; shared by the console and the server.
 */

/** Minutes a teacher can keep a code for. */
export const CODE_KEEP_OPTIONS = [30, 60, 120, 240] as const;
export const DEFAULT_CODE_KEEP_MINUTES = 120;

/** A whole number of minutes in the offered range, or null (do not keep). */
export function clampKeepMinutes(value: unknown): number | null {
  if (value == null || value === false) return null;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(CODE_KEEP_OPTIONS[CODE_KEEP_OPTIONS.length - 1], Math.max(CODE_KEEP_OPTIONS[0], n));
}

export function keepLabel(minutes: number): string {
  return minutes < 60 ? `${minutes} min` : `${minutes / 60} h`;
}
