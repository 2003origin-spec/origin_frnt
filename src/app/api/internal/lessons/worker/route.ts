import { NextResponse, type NextRequest } from 'next/server';

import { LessonError } from '@/server/lessons/store';
import { WORKER_BODY_MAX_BYTES, handleWorkerAction, workerTokenMatches } from '@/server/lessons/worker-api';

/**
 * POST /api/internal/lessons/worker — the authoring worker's callbacks
 * (validate, checkpoint, complete, fail). allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 3.
 *
 * Public at the edge (src/server/route-policy.ts PUBLIC_API_PATHS), exactly
 * like the log-drain receiver: the worker holds LESSON_WORKER_TOKEN, not
 * INTERNAL_CRON_TOKEN, and this handler checks it on every request.
 * CSRF-exempt by the /api/internal/ prefix; no session is ever read here.
 */

// A `yield` sends the job's next part from inside after(), which waits for the worker's answer
// (the worker runs that part in its request), exactly as starting a job does.
export const maxDuration = 800;

export async function POST(request: NextRequest) {
  if (!workerTokenMatches(request.headers.get('authorization'))) {
    return NextResponse.json({ detail: 'Invalid worker token.', code: 'unauthorized' }, { status: 401 });
  }
  const text = await request.text();
  if (Buffer.byteLength(text) > WORKER_BODY_MAX_BYTES) {
    return NextResponse.json({ detail: 'Body too large.', code: 'too_large' }, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return NextResponse.json({ detail: 'Invalid JSON body.', code: 'invalid_body' }, { status: 400 });
  }
  try {
    return await handleWorkerAction(body);
  } catch (error) {
    if (error instanceof LessonError) {
      return NextResponse.json({ detail: error.message, code: error.code, ...error.extra }, { status: error.status });
    }
    console.error('[lessons worker] callback failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ detail: 'Something went wrong.', code: 'server_error' }, { status: 500 });
  }
}
