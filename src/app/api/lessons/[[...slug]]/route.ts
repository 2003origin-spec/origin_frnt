import { NextResponse, type NextRequest } from 'next/server';

import { getAuthContext } from '@/server/authz';
import { getSlugSegments, notFound } from '@/server/http';
import { handleLessonsApi } from '@/server/lessons/student-api';
import { checkSharedMutationLimit } from '@/server/shared-mutation-limit';

/**
 * Lesson explainer for the website (allmd/LESSON_EXPLAINER_PLAN.md §6),
 * served by src/server/lessons/student-api.ts.
 *
 *   GET  /api/lessons
 *   GET  /api/lessons/:idOrSlug
 *   PUT  /api/lessons/:id/progress
 *   POST /api/lessons/:id/events
 *   GET  /api/lessons/:id/practice
 *
 * Edge: "/api/lessons" is an authenticated prefix (src/server/route-policy.ts);
 * the middleware verifies the cookie session, checks CSRF on writes and
 * refuses everything while the `lessons` kill-switch is on. Writes charge the
 * shared per-user mutation budget HERE, not at the edge
 * (HANDLER_LIMITED_MUTATION_PREFIXES). The handler checks the flag and the role.
 *
 * Optional catch-all, one route file for the whole surface (the Next 16
 * new-route-404 rule, AGENTS.md).
 */

type RouteContext = { params: Promise<{ slug?: string[] }> };

async function dispatch(
  method: string,
  request: NextRequest,
  context: RouteContext
): Promise<Response> {
  try {
    const auth = await getAuthContext(request);
    const limited = await checkSharedMutationLimit(request, auth?.userId);
    if (limited) return limited;
    const slug = getSlugSegments(await context.params);
    return (await handleLessonsApi(method, request, slug, 'web')) ?? notFound();
  } catch (error) {
    console.error('[lessons] request failed:', error instanceof Error ? error.message : error);
    return NextResponse.json(
      { detail: 'Something went wrong. Please try again.' },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest, context: RouteContext) {
  return dispatch('GET', request, context);
}
export async function PUT(request: NextRequest, context: RouteContext) {
  return dispatch('PUT', request, context);
}
export async function POST(request: NextRequest, context: RouteContext) {
  return dispatch('POST', request, context);
}
