/**
 * GET | POST /api/internal/lessons/drain — the authoring pipeline's cron
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 3).
 *
 * Sends queued jobs nobody picked up, and jobs whose worker went quiet, to
 * the worker again (with their checkpoints), inside the concurrency and daily
 * limits; fails jobs that used every attempt. GET because Vercel Cron issues
 * GET. Auth: requireCronCaller. Not behind the `lessons` flag: admins prepare
 * lessons while students cannot see them.
 */

import { NextResponse, type NextRequest } from 'next/server';

import { AuthzError, authzErrorResponse, requireCronCaller } from '@/server/authz';
import { drainJobs } from '@/server/lessons/jobs';
import { isUserPostgresConfigured } from '@/server/user-postgres';

// Each dispatch waits for the worker inside after(); the worker runs the whole job in its request.
export const maxDuration = 800;

async function run(request: NextRequest) {
  try {
    await requireCronCaller(request);
    if (!isUserPostgresConfigured()) return NextResponse.json({ ok: true, skipped: 'no database' });
    return NextResponse.json({ ok: true, ...(await drainJobs()) });
  } catch (error) {
    if (error instanceof AuthzError) return authzErrorResponse(error);
    console.error('[lessons drain] failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ ok: false, detail: 'Drain failed.' }, { status: 500 });
  }
}

export const GET = run;
export const POST = run;
