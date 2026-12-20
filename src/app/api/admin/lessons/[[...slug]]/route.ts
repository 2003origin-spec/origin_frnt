import { NextResponse, type NextRequest } from 'next/server';

import { isAuthServiceUnavailableError } from '@/server/auth-errors';
import { AuthzError, authzErrorResponse, requireAdmin } from '@/server/authz';
import { getSlugSegments } from '@/server/http';
import {
  LESSON_IMPORT_MAX_BYTES,
  cancelJobForAdmin,
  generateLesson,
  listChaptersForAdmin,
  listJobsForAdmin,
  makeVariant,
  retryJobForAdmin,
  revoiceVersion,
  addComment,
  approveVersion,
  getVersionForAdmin,
  importLesson,
  listLessonsForAdmin,
  publishApprovedVersion,
  rejectVersion,
  resolveComment,
  restoreLesson,
  retireLesson,
  updateLesson,
} from '@/server/lessons/admin';
import { LessonError } from '@/server/lessons/store';

/**
 * Lesson explainer admin (Admin → Lessons), allmd/LESSON_EXPLAINER_PLAN.md §6.
 * One optional catch-all route file (the Next 16 new-route-404 rule).
 * "/api/admin" is only "authenticated" at the edge (CSRF + mutation limiter
 * there), so EVERY request calls requireAdmin (with the fresh-principal
 * check). NOT behind the `lessons` flag or its kill switch: lessons are
 * prepared and reviewed while students cannot see anything yet.
 *
 *   GET    /api/admin/lessons                          → { lessons } (each with its versions)
 *   POST   /api/admin/lessons/import                   { script, timings?, access? } → { lesson, version, warnings, created }
 *   PATCH  /api/admin/lessons/:id                      { access?, sortOrder? } → { lesson }
 *   POST   /api/admin/lessons/:id/retire               → { lesson }
 *   POST   /api/admin/lessons/:id/restore              → { lesson }
 *   GET    /api/admin/lessons/versions/:vid            → { lesson, version, issues, reviews, manifest } (5-minute links)
 *   POST   /api/admin/lessons/versions/:vid/comments   { comment, kind?, sceneId?, beatId? } → { review }
 *   POST   /api/admin/lessons/versions/:vid/approve    → { version }
 *   POST   /api/admin/lessons/versions/:vid/reject     → { version }
 *   POST   /api/admin/lessons/versions/:vid/publish    → { lesson, version }
 *   POST   /api/admin/lessons/comments/:cid/resolve    → { review }
 *   GET    /api/admin/lessons/chapters                 → { chapters }  (the notes syllabus)
 *   GET    /api/admin/lessons/jobs                     → { jobs, workerConfigured, startedToday, dailyLimit }
 *   POST   /api/admin/lessons/generate                 { syllabusKey, title?, focus?, access? } → { lesson, job }
 *   POST   /api/admin/lessons/versions/:vid/revoice    → { job }   (voice an existing script)
 *   POST   /api/admin/lessons/versions/:vid/variant    { lang } → { job }   (Hinglish)
 *   POST   /api/admin/lessons/jobs/:id/cancel | retry  → { job }
 *
 * Refusals are { detail, code }; a script that fails its checks also carries { issues }.
 */

// Starting a job dispatches it inside after(), which waits for the worker (it runs the job in its request).
export const maxDuration = 800;

type RouteContext = { params: Promise<{ slug?: string[] }> };

async function readBody(request: NextRequest, maxBytes = 64_000): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (Buffer.byteLength(text) > maxBytes)
    throw new LessonError(413, 'too_large', 'That is too large to import.');
  let body: unknown;
  try {
    body = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new LessonError(400, 'invalid_body', 'Invalid JSON body.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new LessonError(400, 'invalid_body', 'Send a JSON object.');
  return body as Record<string, unknown>;
}

async function route(
  method: string,
  request: NextRequest,
  slug: string[],
  adminId: string
): Promise<Response | null> {
  const [head, id, action] = slug;
  const noStore = { headers: { 'Cache-Control': 'no-store' } };

  if (method === 'GET' && slug.length === 0)
    return NextResponse.json(await listLessonsForAdmin(), noStore);
  if (method === 'POST' && slug.length === 1 && head === 'import') {
    return NextResponse.json(
      await importLesson(adminId, await readBody(request, LESSON_IMPORT_MAX_BYTES)),
      { status: 201 }
    );
  }

  // Phase 3: the authoring pipeline.
  if (method === 'GET' && slug.length === 1 && head === 'chapters')
    return NextResponse.json(listChaptersForAdmin(), noStore);
  if (method === 'GET' && slug.length === 1 && head === 'jobs')
    return NextResponse.json(await listJobsForAdmin(), noStore);
  if (method === 'POST' && slug.length === 1 && head === 'generate')
    return NextResponse.json(await generateLesson(adminId, await readBody(request)), { status: 201 });
  if (head === 'jobs' && method === 'POST' && slug.length === 3) {
    if (action === 'cancel') return NextResponse.json(await cancelJobForAdmin(adminId, id));
    if (action === 'retry') return NextResponse.json(await retryJobForAdmin(adminId, id));
    return null;
  }

  if (head === 'versions') {
    if (method === 'GET' && slug.length === 2)
      return NextResponse.json(await getVersionForAdmin(id), noStore);
    if (method !== 'POST' || slug.length !== 3) return null;
    if (action === 'comments')
      return NextResponse.json(
        { review: await addComment(adminId, id, await readBody(request)) },
        { status: 201 }
      );
    if (action === 'approve')
      return NextResponse.json({ version: await approveVersion(adminId, id) });
    if (action === 'reject')
      return NextResponse.json({ version: await rejectVersion(adminId, id) });
    if (action === 'publish') return NextResponse.json(await publishApprovedVersion(adminId, id));
    if (action === 'revoice')
      return NextResponse.json(await revoiceVersion(adminId, id), { status: 201 });
    if (action === 'variant')
      return NextResponse.json(await makeVariant(adminId, id, await readBody(request)), { status: 201 });
    return null;
  }

  if (head === 'comments') {
    if (method === 'POST' && slug.length === 3 && action === 'resolve')
      return NextResponse.json({ review: await resolveComment(adminId, id) });
    return null;
  }

  // Everything else is addressed by lesson id.
  if (method === 'PATCH' && slug.length === 1)
    return NextResponse.json({
      lesson: await updateLesson(adminId, head, await readBody(request)),
    });
  if (method === 'POST' && slug.length === 2 && id === 'retire')
    return NextResponse.json({ lesson: await retireLesson(adminId, head) });
  if (method === 'POST' && slug.length === 2 && id === 'restore')
    return NextResponse.json({ lesson: await restoreLesson(adminId, head) });
  return null;
}

async function dispatch(
  method: string,
  request: NextRequest,
  context: RouteContext
): Promise<Response> {
  try {
    const auth = await requireAdmin(request);
    const slug = getSlugSegments(await context.params);
    return (
      (await route(method, request, slug, auth.userId)) ??
      NextResponse.json({ detail: 'Not found.' }, { status: 404 })
    );
  } catch (error) {
    if (error instanceof LessonError) {
      return NextResponse.json(
        { detail: error.message, code: error.code, ...error.extra },
        { status: error.status }
      );
    }
    if (error instanceof AuthzError || isAuthServiceUnavailableError(error))
      return authzErrorResponse(error);
    console.error(
      '[admin lessons] request failed:',
      error instanceof Error ? error.message : error
    );
    return NextResponse.json(
      { detail: 'Something went wrong. Please try again.' },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest, context: RouteContext) {
  return dispatch('GET', request, context);
}
export async function POST(request: NextRequest, context: RouteContext) {
  return dispatch('POST', request, context);
}
export async function PATCH(request: NextRequest, context: RouteContext) {
  return dispatch('PATCH', request, context);
}
