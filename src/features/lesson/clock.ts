/**
 * Lesson explainer — the scene clock (allmd/LESSON_EXPLAINER_PLAN.md §7
 * Phase 1 "Clocks").
 *
 * Every reveal on the board is driven by one clock per scene. When the scene
 * has narration, the <audio> element is the clock, so the board cannot drift
 * from the voice. Without audio (dev fixtures, a silent Quick solve, tests) a
 * timer stands in. Both sit behind the same few methods.
 *
 * The audio element reports its position in steps on some browsers, so
 * between two reports the clock runs on at the playback rate; that keeps a
 * writing sweep smooth without ever getting far ahead of the sound.
 */

export type ClockSource = {
  /** Length of the scene's timeline. The clock stops here. */
  durationMs: number;
  /** The scene's narration, or nothing for a silent scene. */
  audioUrl?: string | null;
};

export type ClockNow = () => number;

const MAX_RUN_AHEAD_MS = 300;

export class SceneClock {
  private readonly perfNow: ClockNow;
  private audio: HTMLAudioElement | null = null;
  private source: ClockSource = { durationMs: 0, audioUrl: null };
  private rate = 1;
  private playing = false;

  // Timer mode, and the quiet tail after the audio ends.
  private baseMs = 0;
  private anchor = 0;

  // Audio mode: the last position the element reported, and when.
  private usingAudio = false;
  private audioEnded = false;
  private lastReportedMs = 0;
  private lastReportAt = 0;

  constructor(perfNow: ClockNow = () => performance.now()) {
    this.perfNow = perfNow;
  }

  get running(): boolean {
    return this.playing;
  }

  get durationMs(): number {
    return this.source.durationMs;
  }

  /** Point the clock at a scene and a position in it. Leaves it paused. */
  load(source: ClockSource, startMs: number): void {
    this.pause();
    this.source = source;
    const start = this.clampMs(startMs);
    this.baseMs = start;
    this.anchor = this.perfNow();
    this.audioEnded = false;
    this.usingAudio = Boolean(source.audioUrl);

    if (!this.usingAudio) {
      if (this.audio) this.audio.pause();
      return;
    }
    const audio = this.ensureAudio();
    if (audio.getAttribute('src') !== source.audioUrl) {
      audio.src = source.audioUrl ?? '';
      audio.load();
    }
    this.setAudioTime(start);
  }

  now(): number {
    if (!this.usingAudio || this.audioEnded) {
      const elapsed = this.playing ? (this.perfNow() - this.anchor) * this.rate : 0;
      return this.clampMs(this.baseMs + elapsed);
    }
    const audio = this.audio;
    if (!audio) return this.clampMs(this.baseMs);
    const reported = audio.currentTime * 1000;
    const at = this.perfNow();
    if (reported !== this.lastReportedMs) {
      this.lastReportedMs = reported;
      this.lastReportAt = at;
    }
    const ahead =
      this.playing && !audio.paused
        ? Math.min((at - this.lastReportAt) * this.rate, MAX_RUN_AHEAD_MS)
        : 0;
    return this.clampMs(reported + ahead);
  }

  /** Start or resume. False when the browser wants a tap first. */
  async play(): Promise<boolean> {
    if (this.playing) return true;
    if (this.usingAudio && !this.audioEnded) {
      const audio = this.ensureAudio();
      try {
        audio.playbackRate = this.rate;
        await audio.play();
      } catch {
        return false;
      }
      this.lastReportedMs = audio.currentTime * 1000;
      this.lastReportAt = this.perfNow();
    } else {
      this.anchor = this.perfNow();
    }
    this.playing = true;
    return true;
  }

  pause(): void {
    if (!this.playing) return;
    const at = this.now();
    this.playing = false;
    this.baseMs = at;
    if (this.usingAudio && this.audio) this.audio.pause();
  }

  seek(ms: number): void {
    const target = this.clampMs(ms);
    this.baseMs = target;
    this.anchor = this.perfNow();
    if (!this.usingAudio) return;
    const audio = this.audio;
    const audioMs =
      audio && Number.isFinite(audio.duration) ? audio.duration * 1000 : Number.POSITIVE_INFINITY;
    if (target >= audioMs) {
      // Past the end of the narration: the quiet tail runs on the timer.
      this.audioEnded = true;
      if (audio) audio.pause();
      return;
    }
    const wasEnded = this.audioEnded;
    this.audioEnded = false;
    this.setAudioTime(target);
    if (wasEnded && this.playing && audio) void audio.play().catch(() => undefined);
  }

  setRate(rate: number): void {
    if (rate === this.rate) return;
    // Re-anchor so the change applies from now, not from the last anchor.
    const at = this.now();
    this.baseMs = at;
    this.anchor = this.perfNow();
    this.rate = rate;
    if (this.audio) this.audio.playbackRate = rate;
  }

  destroy(): void {
    this.playing = false;
    const audio = this.audio;
    if (!audio) return;
    audio.pause();
    audio.removeEventListener('ended', this.onAudioEnded);
    audio.removeAttribute('src');
    audio.load();
    this.audio = null;
  }

  private clampMs(ms: number): number {
    if (!Number.isFinite(ms)) return this.source.durationMs;
    return Math.min(Math.max(0, ms), Math.max(0, this.source.durationMs));
  }

  private setAudioTime(ms: number): void {
    const audio = this.audio;
    if (!audio) return;
    try {
      audio.currentTime = ms / 1000;
    } catch {
      // Not seekable yet; the element starts from 0 and the board follows it.
    }
    this.lastReportedMs = ms;
    this.lastReportAt = this.perfNow();
  }

  private readonly onAudioEnded = (): void => {
    // The narration is over; the scene's tail (last reveal, a breath) runs on the timer.
    const audio = this.audio;
    this.baseMs = this.clampMs(
      audio && Number.isFinite(audio.duration) ? audio.duration * 1000 : this.lastReportedMs
    );
    this.anchor = this.perfNow();
    this.audioEnded = true;
  };

  private ensureAudio(): HTMLAudioElement {
    if (this.audio) return this.audio;
    // No `crossOrigin`: a signed R2 link then needs no CORS rule (as Study Music does).
    const audio = new Audio();
    audio.preload = 'auto';
    audio.preservesPitch = true;
    audio.addEventListener('ended', this.onAudioEnded);
    this.audio = audio;
    return audio;
  }
}
