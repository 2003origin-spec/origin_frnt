/**
 * Lesson explainer — the player's pure logic (allmd/LESSON_EXPLAINER_PLAN.md
 * §7 Phase 1).
 *
 * A reducer with no DOM, no audio and no timers. It decides which scene is on
 * the board and what the player is doing; the clock inside a scene belongs to
 * the audio element (src/features/lesson/). tests/lessons/player.test.ts
 * covers every rule here.
 *
 * Concept checks:
 *   - a scene with a check stops at its end and asks;
 *   - right: a short affirmation, then the next scene;
 *   - first wrong answer: the remediation scenes play, then the check is
 *     asked once more;
 *   - wrong again (or no remediation): the answer and its one-line reason are
 *     shown, then the lesson moves on.
 * Seeking forward never skips a check that has not been answered.
 */

import { mainScenes, type BoardScript, type Gate } from './board-script';

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export type GatePhase = 'ask' | 'right' | 'wrong_retry' | 'wrong_final';

export type GateView = {
  /** The main scene the check belongs to. */
  sceneId: string;
  phase: GatePhase;
  /** Answers given so far in this sitting, wrong ones included. */
  attempts: number;
  /** The last answer: an option index, or what was typed. */
  chosen: number | string | null;
};

export type GateResult = { correct: boolean; attempts: number };

export type PlayerStatus = 'idle' | 'playing' | 'paused' | 'gate' | 'ended';

export type SeekRequest = { sceneId: string; tMs: number; nonce: number };

export type PlayerState = {
  /** Main scene ids, in order. */
  order: string[];
  gates: Record<string, Gate>;
  /** The scene on the board (a main scene or a remediation scene). */
  sceneId: string | null;
  status: PlayerStatus;
  gate: GateView | null;
  /** Remediation scenes still to play, and the check to return to after them. */
  remediation: { queue: string[]; returnTo: string } | null;
  /** Finished checks, by the main scene they belong to. */
  results: Record<string, GateResult>;
  rate: PlaybackRate;
  captions: boolean;
  /** Where the clock should jump; the hook consumes it by nonce. */
  seek: SeekRequest | null;
};

export const INITIAL_PLAYER_STATE: PlayerState = {
  order: [],
  gates: {},
  sceneId: null,
  status: 'idle',
  gate: null,
  remediation: null,
  results: {},
  rate: 1,
  captions: true,
  seek: null,
};

export type PlayerAction =
  | { type: 'loaded'; script: BoardScript; resume?: { sceneId: string; tMs: number } | null }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'toggle' }
  | { type: 'sceneEnded' }
  | { type: 'answer'; value: number | string }
  | { type: 'continue' }
  | { type: 'goto'; sceneId: string; tMs: number }
  | { type: 'setRate'; rate: PlaybackRate }
  | { type: 'toggleCaptions' }
  | { type: 'restart' };

/** Is this answer right? Numeric answers accept a comma as the decimal mark. */
export function isCorrectAnswer(gate: Gate, value: number | string): boolean {
  if (gate.type === 'mcq') return typeof value === 'number' && value === gate.answer;
  const typed = typeof value === 'number' ? value : Number(String(value).trim().replace(',', '.'));
  if (!Number.isFinite(typed)) return false;
  return Math.abs(typed - gate.answer_value) <= gate.tolerance + 1e-12;
}

function seekTo(state: PlayerState, sceneId: string, tMs: number): SeekRequest {
  return { sceneId, tMs: Math.max(0, Math.round(tMs)), nonce: (state.seek?.nonce ?? 0) + 1 };
}

function nextMain(state: PlayerState, afterSceneId: string): string | null {
  const at = state.order.indexOf(afterSceneId);
  if (at === -1) return null;
  return state.order[at + 1] ?? null;
}

function moveOn(state: PlayerState, afterSceneId: string): PlayerState {
  const next = nextMain(state, afterSceneId);
  if (!next) return { ...state, status: 'ended', gate: null, remediation: null };
  return {
    ...state,
    sceneId: next,
    status: 'playing',
    gate: null,
    remediation: null,
    seek: seekTo(state, next, 0),
  };
}

function needsAnswer(state: PlayerState, sceneId: string): boolean {
  return Boolean(state.gates[sceneId]) && !state.results[sceneId];
}

function askGate(state: PlayerState, sceneId: string, attempts = 0): PlayerState {
  return { ...state, status: 'gate', gate: { sceneId, phase: 'ask', attempts, chosen: null } };
}

export function playerReducer(state: PlayerState, action: PlayerAction): PlayerState {
  switch (action.type) {
    case 'loaded': {
      const main = mainScenes(action.script);
      const order = main.map((scene) => scene.id);
      const gates: Record<string, Gate> = {};
      for (const scene of main) if (scene.gate) gates[scene.id] = scene.gate;
      const base: PlayerState = {
        ...INITIAL_PLAYER_STATE,
        rate: state.rate,
        captions: state.captions,
        order,
        gates,
      };
      if (!order.length) return base;
      const resume = action.resume && order.includes(action.resume.sceneId) ? action.resume : null;
      const sceneId = resume?.sceneId ?? order[0];
      return { ...base, sceneId, status: 'paused', seek: seekTo(base, sceneId, resume?.tMs ?? 0) };
    }

    case 'play':
      if (state.status === 'paused') return { ...state, status: 'playing' };
      if (state.status === 'ended' && state.order.length) {
        // Play after the end starts again; finished checks stay finished.
        return {
          ...state,
          sceneId: state.order[0],
          status: 'playing',
          seek: seekTo(state, state.order[0], 0),
        };
      }
      return state;

    case 'pause':
      return state.status === 'playing' ? { ...state, status: 'paused' } : state;

    case 'toggle':
      if (state.status === 'playing') return { ...state, status: 'paused' };
      return playerReducer(state, { type: 'play' });

    case 'sceneEnded': {
      if (!state.sceneId || (state.status !== 'playing' && state.status !== 'paused')) return state;
      if (state.remediation) {
        const [next, ...rest] = state.remediation.queue;
        if (next) {
          return {
            ...state,
            sceneId: next,
            status: 'playing',
            remediation: { ...state.remediation, queue: rest },
            seek: seekTo(state, next, 0),
          };
        }
        // Remediation is over: ask the check once more.
        const attempts = state.gate?.attempts ?? 1;
        return { ...askGate(state, state.remediation.returnTo, attempts), remediation: null };
      }
      if (needsAnswer(state, state.sceneId)) return askGate(state, state.sceneId);
      return moveOn(state, state.sceneId);
    }

    case 'answer': {
      const view = state.gate;
      if (state.status !== 'gate' || !view || view.phase !== 'ask') return state;
      const gate = state.gates[view.sceneId];
      if (!gate) return state;
      const attempts = view.attempts + 1;
      if (isCorrectAnswer(gate, action.value)) {
        return {
          ...state,
          gate: { ...view, phase: 'right', attempts, chosen: action.value },
          results: { ...state.results, [view.sceneId]: { correct: true, attempts } },
        };
      }
      if (attempts === 1 && gate.on_wrong.length > 0) {
        return {
          ...state,
          gate: { ...view, phase: 'wrong_retry', attempts, chosen: action.value },
        };
      }
      return {
        ...state,
        gate: { ...view, phase: 'wrong_final', attempts, chosen: action.value },
        results: { ...state.results, [view.sceneId]: { correct: false, attempts } },
      };
    }

    case 'continue': {
      const view = state.gate;
      if (state.status !== 'gate' || !view) return state;
      if (view.phase === 'right' || view.phase === 'wrong_final')
        return moveOn(state, view.sceneId);
      if (view.phase === 'wrong_retry') {
        const gate = state.gates[view.sceneId];
        const [first, ...rest] = gate?.on_wrong ?? [];
        if (!first) return moveOn(state, view.sceneId);
        return {
          ...state,
          sceneId: first,
          status: 'playing',
          // The view is kept (hidden while playing) so the retry knows the count.
          gate: view,
          remediation: { queue: rest, returnTo: view.sceneId },
          seek: seekTo(state, first, 0),
        };
      }
      return state;
    }

    case 'goto': {
      const target = state.order.indexOf(action.sceneId);
      if (target === -1) return state;
      // A check that has not been answered stops any jump past it.
      const blocking = state.order.slice(0, target).find((id) => needsAnswer(state, id));
      if (blocking) {
        return {
          ...askGate(state, blocking),
          sceneId: blocking,
          remediation: null,
          seek: seekTo(state, blocking, Number.MAX_SAFE_INTEGER),
        };
      }
      const status: PlayerStatus = state.status === 'playing' ? 'playing' : 'paused';
      return {
        ...state,
        sceneId: action.sceneId,
        status,
        gate: null,
        remediation: null,
        seek: seekTo(state, action.sceneId, action.tMs),
      };
    }

    case 'setRate':
      return PLAYBACK_RATES.includes(action.rate) ? { ...state, rate: action.rate } : state;

    case 'toggleCaptions':
      return { ...state, captions: !state.captions };

    case 'restart': {
      if (!state.order.length) return state;
      return {
        ...state,
        sceneId: state.order[0],
        status: 'playing',
        gate: null,
        remediation: null,
        results: {},
        seek: seekTo(state, state.order[0], 0),
      };
    }
  }
}

/** True while the scene clock should be running. */
export function shouldRun(state: Pick<PlayerState, 'status'>): boolean {
  return state.status === 'playing';
}

/** The next faster rate, wrapping round to the slowest. */
export function nextRate(rate: PlaybackRate): PlaybackRate {
  const at = PLAYBACK_RATES.indexOf(rate);
  return PLAYBACK_RATES[(at + 1) % PLAYBACK_RATES.length];
}

/** Checks answered right, and how many there are, for the end card. */
export function scoreSummary(state: Pick<PlayerState, 'gates' | 'results'>): {
  right: number;
  total: number;
} {
  const total = Object.keys(state.gates).length;
  const right = Object.values(state.results).filter((r) => r.correct).length;
  return { right, total };
}
