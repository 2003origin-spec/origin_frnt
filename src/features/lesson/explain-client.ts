/**
 * Lesson explainer — the browser side of a live board answer
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4).
 *
 *   POST /api/origin-ai/explain/doubt  { versionId, sceneId, tMs, question, speech? }
 *   POST /api/origin-ai/explain/ask    { mode, question, questionId?, sessionId?, lang?, speech? }
 *
 * Server-Sent Events back: start, beat…, final, done (or error). The request
 * goes through the same opener as Ori's other streams (CSRF, token refresh,
 * the AI-disabled notice).
 */

import { openStreamRequest } from '@/features/origin-ai/stream-client';
import type { LiveBeatEvent } from '@/lib/lesson/live-answer';

export type DoubtRequest = {
  versionId: string;
  sceneId: string;
  tMs: number;
  question: string;
  speech?: boolean;
};

export type AskRequest = {
  mode: 'teach' | 'solve';
  question: string;
  questionId?: string;
  sessionId?: string;
  lang?: 'en-IN' | 'hi-Latn';
  speech?: boolean;
};

export type ExplainRequest =
  | { kind: 'doubt'; body: DoubtRequest }
  | { kind: 'ask'; body: AskRequest };

export type ExplainFinal = {
  tokensUsed: number;
  sessionId: string;
  turnId: string;
  chips: string[];
  done: boolean;
  dropped: number;
  truncated: boolean;
};

export type ExplainHandlers = {
  onStart?: (start: { title: string; layout: string }) => void;
  onBeat?: (beat: LiveBeatEvent) => void;
  onFinal?: (final: ExplainFinal) => void;
};

export class ExplainError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function toFinal(payload: Record<string, unknown>): ExplainFinal {
  return {
    tokensUsed: Number(payload.tokens_used ?? 0) || 0,
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : '',
    turnId: typeof payload.turnId === 'string' ? payload.turnId : '',
    chips: Array.isArray(payload.chips)
      ? payload.chips.filter((chip): chip is string => typeof chip === 'string').slice(0, 3)
      : [],
    done: payload.done !== false,
    dropped: Number(payload.dropped ?? 0) || 0,
    truncated: payload.truncated === true,
  };
}

/** Read `data:` frames from an event stream, one JSON object each. */
export async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: Record<string, unknown>) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = (raw: string) => {
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        const value = JSON.parse(line.slice(5).trim()) as unknown;
        if (value && typeof value === 'object') onEvent(value as Record<string, unknown>);
      } catch {
        // A frame that is not JSON is skipped.
      }
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut = buffer.indexOf('\n\n');
    while (cut >= 0) {
      flush(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 2);
      cut = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim()) flush(buffer);
}

/** Ask, and hand each event to `handlers` as it arrives. Resolves with the final event. */
export async function streamExplain(
  request: ExplainRequest,
  handlers: ExplainHandlers,
  signal?: AbortSignal
): Promise<ExplainFinal> {
  let response: Response;
  try {
    response = await openStreamRequest(`/origin-ai/explain/${request.kind}`, request.body, signal);
  } catch (error) {
    const failure = error as Error & { status?: number; code?: string };
    throw new ExplainError(
      failure.message || 'Ori could not answer.',
      failure.status,
      failure.code
    );
  }
  if (!response.body) throw new ExplainError('Ori sent an empty answer.');

  let final: ExplainFinal | null = null;
  let failure: string | null = null;
  await readEvents(response.body, (event) => {
    switch (event.type) {
      case 'start':
        handlers.onStart?.({
          title: typeof event.title === 'string' ? event.title : '',
          layout: typeof event.layout === 'string' ? event.layout : 'full',
        });
        return;
      case 'beat':
        handlers.onBeat?.(event as unknown as LiveBeatEvent);
        return;
      case 'final':
        final = toFinal(event);
        handlers.onFinal?.(final);
        return;
      case 'error':
        failure = typeof event.message === 'string' ? event.message : 'Ori could not answer.';
        return;
      default:
    }
  });
  if (final) return final;
  throw new ExplainError(failure ?? 'The answer stopped before it was finished.');
}
