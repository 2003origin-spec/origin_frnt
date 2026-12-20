/**
 * Lesson explainer — the clock of a live board answer
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1 "Clocks": the beat queue).
 *
 * A lesson scene has one narration file, so its <audio> element is its clock
 * (clock.ts). A live answer arrives as separate beats, each with its own short
 * sound, while later beats are still being written. So here a timer is the
 * clock, and each beat's sound starts when the timer reaches that beat; a beat
 * lasts a few seconds, so the two cannot drift apart noticeably.
 *
 * The timer never runs past `limitMs`, the end of what has arrived: it waits
 * there and goes on when the next beat lands.
 *
 * One audio element serves the whole answer. It is unlocked during the tap
 * that asked the question, because Safari only lets an element play sound
 * that started inside a gesture.
 */

import type { LiveSegment } from '@/lib/lesson/live-answer';

export type ClockNow = () => number;

/** The little of an <audio> element the clock uses (a fake in tests). */
export type ClockAudio = {
  src: string;
  currentTime: number;
  playbackRate: number;
  preservesPitch?: boolean;
  play(): Promise<void>;
  pause(): void;
  removeAttribute(name: string): void;
  load(): void;
};

/** 0.05 s of silence as a WAV data link: what the unlocking tap plays. */
export function silentWav(): string {
  const samples = 400;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) bytes[at + i] = value.charCodeAt(i);
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM header size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8000, true); // sample rate
  view.setUint32(28, 8000, true); // bytes per second
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  text(36, 'data');
  view.setUint32(40, samples, true);
  bytes.fill(128, 44); // 8-bit silence
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:audio/wav;base64,${btoa(binary)}`;
}

export type ClockSegment = LiveSegment & { audioUrl: string | null };

/** `play()` returns nothing on some older browsers (and in jsdom); never let that throw. */
function startSound(audio: ClockAudio, then?: () => void): void {
  try {
    const started = audio.play() as Promise<void> | undefined;
    if (started && typeof started.then === 'function') {
      started.then(
        () => then?.(),
        () => undefined
      );
    } else {
      then?.();
    }
  } catch {
    // The board still plays; only the sound is missing.
  }
}

export class LiveAnswerClock {
  private readonly perfNow: ClockNow;
  private audio: ClockAudio | null;
  private segments: ClockSegment[] = [];
  private limitMs = 0;
  private playing = false;
  private rate = 1;
  private baseMs = 0;
  private anchor = 0;
  /** The beat whose sound is loaded in the element. */
  private sounding: string | null = null;

  constructor(perfNow: ClockNow = () => performance.now(), audio: ClockAudio | null = null) {
    this.perfNow = perfNow;
    this.audio = audio;
  }

  /** Call inside the tap that asks the question. Safe to call more than once. */
  unlock(): void {
    if (!this.audio && typeof Audio !== 'undefined') {
      const element = new Audio();
      element.preload = 'auto';
      element.preservesPitch = true;
      this.audio = element;
    }
    const audio = this.audio;
    if (!audio || this.sounding) return;
    audio.src = silentWav();
    // Pause the silence only if no beat has taken the element over meanwhile.
    startSound(audio, () => {
      if (!this.sounding) audio.pause();
    });
  }

  get running(): boolean {
    return this.playing;
  }

  /** Every beat that has arrived, and how far the clock may run for now. */
  update(segments: ClockSegment[], limitMs: number): void {
    this.segments = segments;
    const at = this.now();
    this.limitMs = Math.max(0, limitMs);
    // Re-anchor so time held at the old limit does not jump ahead.
    this.baseMs = Math.min(at, this.limitMs);
    this.anchor = this.perfNow();
  }

  /** True while the clock is held at the end of what has arrived. */
  waiting(): boolean {
    return this.playing && this.now() >= this.limitMs;
  }

  now(): number {
    const elapsed = this.playing ? (this.perfNow() - this.anchor) * this.rate : 0;
    const t = this.baseMs + elapsed;
    if (t >= this.limitMs) {
      // Hold here; re-anchor so waiting does not bank time.
      this.baseMs = this.limitMs;
      this.anchor = this.perfNow();
      return this.limitMs;
    }
    return Math.max(0, t);
  }

  play(): void {
    if (this.playing) return;
    this.anchor = this.perfNow();
    this.playing = true;
    const segment = this.segmentAt(this.baseMs);
    if (segment && segment.beatId === this.sounding && this.audio) startSound(this.audio);
  }

  pause(): void {
    if (!this.playing) return;
    this.baseMs = this.now();
    this.playing = false;
    this.audio?.pause();
  }

  /** Back to the start (Replay). Leaves the clock paused. */
  restart(): void {
    this.pause();
    this.baseMs = 0;
    this.anchor = this.perfNow();
    this.sounding = null;
  }

  setRate(rate: number): void {
    if (rate === this.rate) return;
    this.baseMs = this.now();
    this.anchor = this.perfNow();
    this.rate = rate;
    if (this.audio) this.audio.playbackRate = rate;
  }

  /** Each frame: start the sound of the beat under the clock. */
  tick(tMs: number): void {
    if (!this.playing || !this.audio) return;
    const segment = this.segmentAt(tMs);
    if (!segment || !segment.audioUrl || segment.beatId === this.sounding) return;
    this.sounding = segment.beatId;
    const audio = this.audio;
    audio.src = segment.audioUrl;
    audio.playbackRate = this.rate;
    try {
      audio.currentTime = Math.max(0, (tMs - segment.startMs) / 1000);
    } catch {
      // Not seekable yet: it starts from the beginning of the beat.
    }
    startSound(audio);
  }

  destroy(): void {
    this.playing = false;
    const audio = this.audio;
    if (!audio) return;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    this.audio = null;
  }

  private segmentAt(tMs: number): ClockSegment | null {
    for (const segment of this.segments) {
      if (tMs >= segment.startMs && tMs < segment.endMs) return segment;
    }
    return null;
  }
}
