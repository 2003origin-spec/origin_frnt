/**
 * Lesson explainer — the student API (allmd/LESSON_EXPLAINER_PLAN.md §6).
 * One service; today it has one door:
 *   website  /api/lessons/*   (src/app/api/lessons/[[...slug]]/route.ts, cookie session + CSRF)
 * It takes the platform as an argument, as Study Music's does, so the app's
 * door can be added later without changing it.
 *
 *   GET  ""                      ?class=&subject=&chapter=  → { lessons }   published only
 *   GET  :idOrSlug               ?lang=                     → LessonManifest  script, timings, signed narration links
 *   PUT  :id/progress            { versionId, lang, sceneId, tMs, furthestMs, completed? } → { progress }
 *   POST :id/events              { versionId, events: [...] } → { stored }
 *   GET  :id/practice                                        → { picks }     five questions from the bank
 *
 * Every request: the `lessons` flag (runtime, so the /admin/incidents switch
 * works here too), then a student or teacher session. Admins get 403 here:
 * they preview lessons from /admin/lessons. A lesson that is not published is
 * "not found", like one that does not exist. Refusals are { detail, code }.
 */

import { NextResponse, type NextRequest } from 'next/server';

import { FeatureDisabledError } from '@/lib/feature-flags';
import { LESSON_SUBJECTS } from '@/lib/lesson/board-script';
import {
  LESSON_AUDIO_LINK_SECONDS,
  isLessonLang,
  parseEventsInput,
  parseProgressInput,
  type LessonLang,
  type LessonManifest,
  type LessonSubject,
  type LessonSummary,
} from '@/lib/lesson/lesson-api';
import { checkRateLimit, lessonManifestLimiter } from '@/lib/rate-limit';
import { isAuthServiceUnavailableError } from '@/server/auth-errors';
import { AuthzError, authzErrorResponse, requireRole, type AuthContext } from '@/server/authz';
import { getStudentGate, type StudentGate } from '@/server/entitlements';
import { requireFeatureEnabledRuntime } from '@/server/feature-flags-runtime';
import { parseJsonBody } from '@/server/http';

import { signLessonAudio } from './audio';
import { chapterNameFor } from './chapters';
import { pickPractice } from './practice';
import {
  LessonError,
  findLesson,
  findPublishedVersion,
  getProgress,
  listPublishedLangs,
  insertEvents,
  lessonsDb,
  listPublishedLessons,
  saveProgress,
  type LessonRow,
} from './store';

export type LessonPlatform = 'web' | 'android';

function isLocked(lesson: Pick<LessonRow, 'access'>, gate: StudentGate): boolean {
  return lesson.access === 'premium' && gate.enforced && !gate.anyPremium;
}

function summaryOf(lesson: LessonRow, durationMs: number) {
  return {
    id: lesson.id,
    slug: lesson.slug,
    title: lesson.title,
    classLevel: lesson.class_level,
    subject: lesson.subject,
    syllabusKey: lesson.syllabus_key,
    chapterName: chapterNameFor(lesson.syllabus_key),
    examTags: lesson.exam_tags,
    access: lesson.access,
    durationMs,
  };
}

async function readBody(request: NextRequest): Promise<unknown> {
  try {
    return await parseJsonBody<unknown>(request);
  } catch {
    throw new LessonError(400, 'invalid_body', 'Invalid JSON body.');
  }
}

async function listLessons(request: NextRequest, auth: AuthContext): Promise<Response> {
  const params = request.nextUrl.searchParams;
  const classRaw = params.get('class');
  const classLevel = classRaw && /^(9|10|11|12)$/u.test(classRaw) ? Number(classRaw) : undefined;
  const subjectRaw = params.get('subject');
  const subject = (LESSON_SUBJECTS as readonly string[]).includes(subjectRaw ?? '')
    ? (subjectRaw as LessonSubject)
    : undefined;
  const chapter = params.get('chapter');
  const syllabusKey = chapter && chapter.length <= 120 ? chapter : undefined;

  const [rows, gate] = await Promise.all([
    listPublishedLessons(auth.userId, { classLevel, subject, syllabusKey }),
    getStudentGate(auth.userId, auth.role),
  ]);
  const lessons: LessonSummary[] = rows.map((row) => ({
    ...summaryOf(row, row.duration_ms),
    locked: isLocked(row, gate),
    langs: row.langs,
    progress: row.progress,
  }));
  return NextResponse.json({ lessons }, { headers: { 'Cache-Control': 'private, no-store' } });
}

/** A published lesson this student may open, or the refusal that says why not. */
async function openLesson(idOrSlug: string, auth: AuthContext): Promise<LessonRow> {
  const lesson = await findLesson(idOrSlug);
  if (!lesson || lesson.status !== 'published')
    throw new LessonError(404, 'not_found', 'Lesson not found.');
  if (isLocked(lesson, await getStudentGate(auth.userId, auth.role))) {
    throw new LessonError(403, 'premium_required', 'This lesson is part of Premium.');
  }
  return lesson;
}

async function manifest(
  request: NextRequest,
  auth: AuthContext,
  idOrSlug: string
): Promise<Response> {
  const lesson = await openLesson(idOrSlug, auth);
  const langRaw = request.nextUrl.searchParams.get('lang');
  const lang: LessonLang = isLessonLang(langRaw) ? langRaw : 'en-IN';
  const version = await findPublishedVersion(lesson.id, lang);
  if (!version) throw new LessonError(404, 'not_found', 'Lesson not found.');

  // Each manifest mints signed links, so it is budgeted per student.
  const limited = await checkRateLimit(lessonManifestLimiter, `lesson-manifest:${auth.userId}`, {
    honorIncidentMode: false,
  });
  if (limited) return limited;

  const signed = signLessonAudio(version, LESSON_AUDIO_LINK_SECONDS);
  const [progress, availableLangs] = await Promise.all([
    getProgress(auth.userId, lesson.id),
    listPublishedLangs(lesson.id),
  ]);
  const body: LessonManifest = {
    lesson: summaryOf(lesson, version.duration_ms),
    version: {
      id: version.id,
      version: version.version,
      lang: version.lang,
      durationMs: version.duration_ms,
    },
    availableLangs,
    script: version.board_script,
    timings: version.timings ?? {},
    audio: signed.audio,
    audioExpiresAt: signed.audioExpiresAt,
    progress,
  };
  return NextResponse.json(body, { headers: { 'Cache-Control': 'private, no-store' } });
}

/** The version must be a version of this lesson, so one lesson's id cannot write under another's. */
async function assertVersionOfLesson(versionId: string, lessonId: string): Promise<void> {
  const db = await lessonsDb();
  const { rowCount } = await db.query(
    `SELECT 1 FROM lessons.lesson_versions WHERE id = $1 AND lesson_id = $2`,
    [versionId, lessonId]
  );
  if (!rowCount)
    throw new LessonError(400, 'invalid_version', 'That version does not belong to this lesson.');
}

async function putProgress(request: NextRequest, auth: AuthContext, id: string): Promise<Response> {
  const parsed = parseProgressInput(await readBody(request));
  if (!parsed.ok) throw new LessonError(400, 'invalid_progress', parsed.error);
  const lesson = await openLesson(id, auth);
  await assertVersionOfLesson(parsed.value.versionId, lesson.id);
  return NextResponse.json({ progress: await saveProgress(auth.userId, lesson.id, parsed.value) });
}

async function postEvents(request: NextRequest, auth: AuthContext, id: string): Promise<Response> {
  const parsed = parseEventsInput(await readBody(request));
  if (!parsed.ok) throw new LessonError(400, 'invalid_events', parsed.error);
  const lesson = await openLesson(id, auth);
  await assertVersionOfLesson(parsed.value.versionId, lesson.id);
  return NextResponse.json({ stored: await insertEvents(auth.userId, lesson.id, parsed.value) });
}

async function practice(auth: AuthContext, id: string): Promise<Response> {
  const lesson = await openLesson(id, auth);
  return NextResponse.json(
    { picks: await pickPractice(auth.userId, auth.role, lesson) },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
}

async function route(
  method: string,
  request: NextRequest,
  slug: string[],
  auth: AuthContext
): Promise<Response | null> {
  const [id, action] = slug;
  if (method === 'GET' && slug.length === 0) return listLessons(request, auth);
  if (method === 'GET' && slug.length === 1) return manifest(request, auth, id);
  if (method === 'PUT' && slug.length === 2 && action === 'progress')
    return putProgress(request, auth, id);
  if (method === 'POST' && slug.length === 2 && action === 'events')
    return postEvents(request, auth, id);
  if (method === 'GET' && slug.length === 2 && action === 'practice') return practice(auth, id);
  return null;
}

/**
 * Dispatch one lessons request. `slug` is the path AFTER "lessons". Returns
 * null for an unknown path or method; the caller answers 404.
 */
export async function handleLessonsApi(
  method: string,
  request: NextRequest,
  slug: string[],
  platform: LessonPlatform
): Promise<Response | null> {
  // Both doors behave the same today; the argument is here so the app's door needs no new signature.
  void platform;
  try {
    await requireFeatureEnabledRuntime('lessons');
    const auth = await requireRole(request, ['student', 'teacher']);
    return await route(method, request, slug, auth);
  } catch (error) {
    if (error instanceof FeatureDisabledError) {
      return NextResponse.json(
        { detail: 'Lessons are not available yet.', code: 'feature_disabled' },
        { status: 404 }
      );
    }
    if (error instanceof LessonError) {
      return NextResponse.json(
        { detail: error.message, code: error.code, ...error.extra },
        { status: error.status }
      );
    }
    if (error instanceof AuthzError || isAuthServiceUnavailableError(error))
      return authzErrorResponse(error);
    throw error;
  }
}
