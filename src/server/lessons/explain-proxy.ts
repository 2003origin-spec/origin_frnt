/**
 * Lesson explainer — the checks in front of a live board answer
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4 "Gates in the proxy").
 *
 * Called by the origin-ai proxy (src/app/api/origin-ai/[...slug]/route.ts) for
 *   POST /api/origin-ai/explain/doubt   a doubt during a lesson   (flags: lessons + lessonDoubts)
 *   POST /api/origin-ai/explain/ask     Ask mode: Teach me, Quick solve   (flag: lessonAsk)
 * before the request goes on to origin-ai. The proxy has already run the AI
 * Explainer toggle, premium and the rate limit; it runs the daily quota after
 * this. Refusals are { detail, code } like the lessons API.
 */

import { FeatureDisabledError } from '@/lib/feature-flags';
import { requireFeatureEnabledRuntime } from '@/server/feature-flags-runtime';

import {
  askInputSchema,
  buildAskPayload,
  buildDoubtPayload,
  doubtInputSchema,
  type ExplainPayload,
} from './explain-context';
import { LessonError } from './store';

export type ExplainKind = 'doubt' | 'ask';

export type PreparedExplain =
  | { ok: true; payload: ExplainPayload }
  | { ok: false; response: Response };

function refuse(status: number, code: string, detail: string): PreparedExplain {
  return {
    ok: false,
    response: new Response(JSON.stringify({ detail, code }), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    }),
  };
}

export async function prepareExplain(
  kind: ExplainKind,
  body: unknown,
  user: { id: string; role: string }
): Promise<PreparedExplain> {
  try {
    if (kind === 'doubt') {
      await requireFeatureEnabledRuntime('lessons');
      await requireFeatureEnabledRuntime('lessonDoubts');
    } else {
      await requireFeatureEnabledRuntime('lessonAsk');
    }
  } catch (error) {
    if (error instanceof FeatureDisabledError)
      return refuse(404, 'feature_disabled', 'Board answers are not available yet.');
    throw error;
  }
  if (user.role !== 'student' && user.role !== 'teacher')
    return refuse(403, 'role', 'Board answers are for students and teachers.');

  try {
    if (kind === 'doubt') {
      const parsed = doubtInputSchema.safeParse(body);
      if (!parsed.success) return refuse(400, 'invalid_body', 'Ask your doubt in a few words.');
      return {
        ok: true,
        payload: await buildDoubtPayload({ userId: user.id, role: user.role }, parsed.data),
      };
    }
    const parsed = askInputSchema.safeParse(body);
    if (!parsed.success)
      return refuse(400, 'invalid_body', 'Type the question you want explained.');
    return {
      ok: true,
      payload: await buildAskPayload({ userId: user.id, role: user.role }, parsed.data),
    };
  } catch (error) {
    if (error instanceof LessonError) return refuse(error.status, error.code, error.message);
    throw error;
  }
}
