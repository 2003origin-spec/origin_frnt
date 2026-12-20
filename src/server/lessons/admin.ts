/**
 * Lesson explainer — the admin side (Admin → Lessons),
 * allmd/LESSON_EXPLAINER_PLAN.md §6, §7 Phase 2.
 *
 * Import a Board Script, look at it in the real player, comment on a beat,
 * approve, publish, retire. Every write is audited (`lesson.*`). A version's
 * script never changes once stored: a fix is a new import, which becomes the
 * next version.
 *
 * The life of a version: review → approved → published → superseded, or
 * review → rejected. Only a version that passes every authoring check can be
 * stored at all, and the checks run again at publish time.
 */

import { parseBoardScript, type ScriptIssue } from '@/lib/lesson/board-script-check';
import {
  LESSON_ACCESS,
  LESSON_COMMENT_MAX,
  LESSON_PREVIEW_LINK_SECONDS,
  LESSON_REVIEW_KINDS,
  type LessonAccess,
  type LessonManifest,
  type LessonReviewKind,
  isLessonLang,
  isReservedLessonSlug,
} from '@/lib/lesson/lesson-api';
import { buildTimeMap, buildTimelines, type SceneTiming } from '@/lib/lesson/timeline';
import { listSyllabusChapters } from '@/lib/notes/syllabus';
import { recordAuditEvent } from '@/server/workspaces/audit';

import { signLessonAudio } from './audio';
import { checkTimings, timingsSchema } from './timings-input';
import {
  cancelJob,
  createGenerateJob,
  createRevoiceJob,
  createVariantJob,
  findJob,
  isPendingScript,
  LESSON_TARGET_MINUTES,
  jobLimits,
  jobsStartedToday,
  listJobs,
  retryJob,
  scheduleDispatch,
  workerConfig,
  type JobRow,
} from './jobs';
import { chapterNameFor } from './chapters';
import {
  LessonError,
  addReview,
  countOpenFlags,
  findLesson,
  findVersion,
  hasPublishedVersion,
  importVersion,
  listAdminLessons,
  listReviews,
  publishVersion,
  resolveReview,
  setLessonStatus,
  setVersionStatus,
  stamp,
  updateLessonSettings,
  type LessonRow,
  type ReviewRow,
  type VersionMeta,
  type VersionRow,
} from './store';

/** An import is one lesson: a few hundred KB at most. */
export const LESSON_IMPORT_MAX_BYTES = 1_500_000;

async function audit(
  adminId: string,
  action: string,
  entityType: 'lesson' | 'lesson_version' | 'lesson_review',
  entityId: string,
  before?: unknown,
  after?: unknown
) {
  try {
    await recordAuditEvent({
      actorUserId: adminId,
      workspaceId: null,
      entityType,
      entityId,
      action,
      before,
      after,
    });
  } catch (error) {
    // The write already happened; a lost audit row is logged, not a failed request.
    console.error('[admin lessons] audit failed:', error instanceof Error ? error.message : error);
  }
}

// ─── Views ──────────────────────────────────────────────────────────────────

export function lessonView(row: LessonRow) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    classLevel: row.class_level,
    subject: row.subject,
    syllabusKey: row.syllabus_key,
    chapterName: chapterNameFor(row.syllabus_key),
    bankChapters: row.bank_chapters,
    concepts: row.concepts,
    examTags: row.exam_tags,
    access: row.access,
    status: row.status,
    sortOrder: row.sort_order,
    updatedAt: stamp(row.updated_at),
    publishedAt: stamp(row.published_at),
  };
}

export function versionView(row: VersionMeta) {
  return {
    id: row.id,
    lessonId: row.lesson_id,
    lang: row.lang,
    version: row.version,
    status: row.status,
    durationMs: row.duration_ms,
    warnings: Array.isArray(row.validation) ? row.validation.length : 0,
    scenesWithAudio: Object.keys(row.audio ?? {}).length,
    createdAt: stamp(row.created_at),
    approvedAt: stamp(row.approved_at),
    publishedAt: stamp(row.published_at),
  };
}

export function reviewView(row: ReviewRow) {
  return {
    id: row.id,
    versionId: row.version_id,
    sceneId: row.scene_id,
    beatId: row.beat_id,
    kind: row.kind,
    comment: row.comment,
    status: row.status,
    createdAt: stamp(row.created_at),
    resolvedAt: stamp(row.resolved_at),
  };
}

export type AdminLessonView = ReturnType<typeof lessonView> & {
  versions: Array<ReturnType<typeof versionView>>;
};
export type AdminVersionView = ReturnType<typeof versionView>;
export type AdminReviewView = ReturnType<typeof reviewView>;

// ─── Reads ──────────────────────────────────────────────────────────────────

export async function listLessonsForAdmin(): Promise<{ lessons: AdminLessonView[] }> {
  const rows = await listAdminLessons();
  return {
    lessons: rows.map((row) => ({ ...lessonView(row), versions: row.versions.map(versionView) })),
  };
}

async function requireVersion(versionId: string): Promise<VersionRow> {
  const version = await findVersion(versionId);
  if (!version) throw new LessonError(404, 'not_found', 'Version not found.');
  return version;
}

async function requireLesson(lessonId: string): Promise<LessonRow> {
  const lesson = await findLesson(lessonId);
  if (!lesson) throw new LessonError(404, 'not_found', 'Lesson not found.');
  return lesson;
}

/** One version for the reviewer: its warnings, its comments, and what the player needs to show it. */
export async function getVersionForAdmin(versionId: string): Promise<{
  lesson: ReturnType<typeof lessonView>;
  version: AdminVersionView;
  issues: ScriptIssue[];
  reviews: AdminReviewView[];
  manifest: LessonManifest;
}> {
  const version = await requireVersion(versionId);
  if (isPendingScript(version.board_script)) {
    throw new LessonError(409, 'still_generating', 'This version has no script yet: its job is still running, or failed.');
  }
  const lesson = await requireLesson(version.lesson_id);
  const reviews = await listReviews(version.id);
  const signed = signLessonAudio(version, LESSON_PREVIEW_LINK_SECONDS);
  const view = lessonView(lesson);
  return {
    lesson: view,
    version: versionView(version),
    issues: Array.isArray(version.validation) ? version.validation : [],
    reviews: reviews.map(reviewView),
    manifest: {
      lesson: {
        id: view.id,
        slug: view.slug,
        title: version.board_script.title,
        classLevel: view.classLevel,
        subject: view.subject,
        syllabusKey: view.syllabusKey,
        chapterName: view.chapterName,
        examTags: view.examTags,
        access: view.access,
        durationMs: version.duration_ms,
      },
      version: {
        id: version.id,
        version: version.version,
        lang: version.lang,
        durationMs: version.duration_ms,
      },
      script: version.board_script,
      timings: version.timings ?? {},
      audio: signed.audio,
      audioExpiresAt: signed.audioExpiresAt,
      progress: null,
    },
  };
}

// ─── Import ─────────────────────────────────────────────────────────────────


export async function importLesson(
  adminId: string,
  body: Record<string, unknown>
): Promise<{
  lesson: ReturnType<typeof lessonView>;
  version: AdminVersionView;
  warnings: ScriptIssue[];
  created: boolean;
}> {
  const parsed = parseBoardScript(body.script, 'lesson');
  if (!parsed.ok) {
    throw new LessonError(422, 'invalid_script', 'This script does not pass the lesson checks.', {
      issues: parsed.issues.slice(0, 100),
    });
  }
  if (isReservedLessonSlug(parsed.script.lesson_id)) {
    throw new LessonError(400, 'reserved_slug', `"${parsed.script.lesson_id}" is a page under /learn; pick another lesson_id.`);
  }
  let timings: Record<string, SceneTiming> = {};
  if (body.timings !== undefined && body.timings !== null) {
    const read = timingsSchema.safeParse(body.timings);
    if (!read.success)
      throw new LessonError(400, 'invalid_timings', 'The timings are not in the expected shape.');
    const problem = checkTimings(parsed.script, read.data);
    if (problem) throw new LessonError(400, 'invalid_timings', problem);
    timings = read.data;
  }
  let access: LessonAccess | undefined;
  if (body.access !== undefined) {
    if (!(LESSON_ACCESS as readonly unknown[]).includes(body.access))
      throw new LessonError(400, 'invalid_access', 'access is free or premium.');
    access = body.access as LessonAccess;
  }

  const timelines = buildTimelines(parsed.script, timings);
  const durationMs = buildTimeMap(parsed.script, timelines).totalMs;
  const stored = await importVersion(adminId, {
    script: parsed.script,
    timings,
    warnings: parsed.warnings,
    durationMs,
    access,
  });
  await audit(adminId, 'lesson.version.imported', 'lesson_version', stored.version.id, undefined, {
    lessonId: stored.lesson.id,
    slug: stored.lesson.slug,
    lang: stored.version.lang,
    version: stored.version.version,
    durationMs,
    warnings: parsed.warnings.length,
  });
  return {
    lesson: lessonView(stored.lesson),
    version: versionView(stored.version),
    warnings: parsed.warnings,
    created: stored.created,
  };
}

// ─── Review, approve, publish ───────────────────────────────────────────────

const SCENE_OR_BEAT = /^[a-z][a-z0-9_]{0,31}$/u;

export async function addComment(
  adminId: string,
  versionId: string,
  body: Record<string, unknown>
): Promise<AdminReviewView> {
  const version = await requireVersion(versionId);
  const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
  if (!comment || comment.length > LESSON_COMMENT_MAX) {
    throw new LessonError(
      400,
      'invalid_comment',
      `Write a comment of up to ${LESSON_COMMENT_MAX} characters.`
    );
  }
  const kind: LessonReviewKind = (LESSON_REVIEW_KINDS as readonly unknown[]).includes(body.kind)
    ? (body.kind as LessonReviewKind)
    : 'comment';
  const sceneId =
    typeof body.sceneId === 'string' && SCENE_OR_BEAT.test(body.sceneId) ? body.sceneId : null;
  const beatId =
    typeof body.beatId === 'string' && SCENE_OR_BEAT.test(body.beatId) ? body.beatId : null;
  if (sceneId && !version.board_script.scenes.some((s) => s.id === sceneId))
    throw new LessonError(400, 'invalid_comment', 'That scene is not in this version.');
  if (beatId && !version.board_script.scenes.some((s) => s.beats.some((b) => b.id === beatId))) {
    throw new LessonError(400, 'invalid_comment', 'That beat is not in this version.');
  }
  const row = await addReview({
    versionId: version.id,
    reviewerId: adminId,
    sceneId,
    beatId,
    kind,
    comment,
  });
  await audit(adminId, 'lesson.review.added', 'lesson_review', row.id, undefined, {
    versionId: version.id,
    sceneId,
    beatId,
    kind,
  });
  return reviewView(row);
}

export async function resolveComment(adminId: string, reviewId: string): Promise<AdminReviewView> {
  const row = await resolveReview(reviewId);
  if (!row) throw new LessonError(404, 'not_found', 'That comment is not open.');
  await audit(
    adminId,
    'lesson.review.resolved',
    'lesson_review',
    row.id,
    { status: 'open' },
    { status: 'resolved' }
  );
  return reviewView(row);
}

export async function approveVersion(
  adminId: string,
  versionId: string
): Promise<AdminVersionView> {
  const version = await requireVersion(versionId);
  if (version.status !== 'review')
    throw new LessonError(409, 'wrong_status', 'Only a version in review can be approved.');
  const flags = await countOpenFlags(version.id);
  if (flags > 0)
    throw new LessonError(
      409,
      'open_flags',
      `Resolve the ${flags} open flag${flags === 1 ? '' : 's'} first.`
    );
  const row = await setVersionStatus(version.id, ['review'], 'approved', adminId);
  if (!row)
    throw new LessonError(
      409,
      'wrong_status',
      'This version was changed by someone else. Reload and try again.'
    );
  await audit(
    adminId,
    'lesson.version.approved',
    'lesson_version',
    row.id,
    { status: 'review' },
    { status: 'approved' }
  );
  return versionView(row);
}

export async function rejectVersion(adminId: string, versionId: string): Promise<AdminVersionView> {
  const version = await requireVersion(versionId);
  const row = await setVersionStatus(version.id, ['review', 'approved'], 'rejected');
  if (!row)
    throw new LessonError(
      409,
      'wrong_status',
      'Only a version in review or approved can be rejected.'
    );
  await audit(
    adminId,
    'lesson.version.rejected',
    'lesson_version',
    row.id,
    { status: version.status },
    { status: 'rejected' }
  );
  return versionView(row);
}

export async function publishApprovedVersion(
  adminId: string,
  versionId: string
): Promise<{ lesson: ReturnType<typeof lessonView>; version: AdminVersionView }> {
  const version = await requireVersion(versionId);
  if (version.status !== 'approved')
    throw new LessonError(409, 'wrong_status', 'Approve this version before publishing it.');
  // The checks ran at import; they run again here in case the rules have tightened since.
  const checked = parseBoardScript(version.board_script, 'lesson');
  if (!checked.ok) {
    throw new LessonError(
      409,
      'invalid_script',
      'This version no longer passes the lesson checks. Import a corrected script.',
      {
        issues: checked.issues.slice(0, 100),
      }
    );
  }
  const result = await publishVersion(version.id);
  if (!result)
    throw new LessonError(
      409,
      'wrong_status',
      'This version was changed by someone else. Reload and try again.'
    );
  await audit(
    adminId,
    'lesson.version.published',
    'lesson_version',
    result.version.id,
    { status: 'approved' },
    {
      status: 'published',
      lessonId: result.lesson.id,
      replaced: result.replaced,
    }
  );
  return { lesson: lessonView(result.lesson), version: versionView(result.version) };
}

// ─── Lesson settings ────────────────────────────────────────────────────────

export async function updateLesson(
  adminId: string,
  lessonId: string,
  body: Record<string, unknown>
): Promise<ReturnType<typeof lessonView>> {
  const before = await requireLesson(lessonId);
  const fields: { access?: LessonAccess; sortOrder?: number } = {};
  if (body.access !== undefined) {
    if (!(LESSON_ACCESS as readonly unknown[]).includes(body.access))
      throw new LessonError(400, 'invalid_lesson', 'access is free or premium.');
    fields.access = body.access as LessonAccess;
  }
  if (body.sortOrder !== undefined) {
    if (
      typeof body.sortOrder !== 'number' ||
      !Number.isInteger(body.sortOrder) ||
      body.sortOrder < 0 ||
      body.sortOrder > 9999
    ) {
      throw new LessonError(400, 'invalid_lesson', 'sortOrder is a whole number from 0 to 9999.');
    }
    fields.sortOrder = body.sortOrder;
  }
  if (fields.access === undefined && fields.sortOrder === undefined)
    throw new LessonError(400, 'invalid_lesson', 'Nothing to change.');
  const row = await updateLessonSettings(before.id, fields);
  if (!row) throw new LessonError(404, 'not_found', 'Lesson not found.');
  await audit(
    adminId,
    'lesson.updated',
    'lesson',
    row.id,
    { access: before.access, sortOrder: before.sort_order },
    { access: row.access, sortOrder: row.sort_order }
  );
  return lessonView(row);
}

/** Take a lesson out of the catalog at once. Students lose it; nothing is deleted. */
export async function retireLesson(
  adminId: string,
  lessonId: string
): Promise<ReturnType<typeof lessonView>> {
  const lesson = await requireLesson(lessonId);
  const row = await setLessonStatus(lesson.id, 'published', 'retired');
  if (!row) throw new LessonError(409, 'wrong_status', 'Only a published lesson can be retired.');
  await audit(
    adminId,
    'lesson.retired',
    'lesson',
    row.id,
    { status: 'published' },
    { status: 'retired' }
  );
  return lessonView(row);
}

export async function restoreLesson(
  adminId: string,
  lessonId: string
): Promise<ReturnType<typeof lessonView>> {
  const lesson = await requireLesson(lessonId);
  if (lesson.status !== 'retired')
    throw new LessonError(409, 'wrong_status', 'Only a retired lesson can be restored.');
  if (!(await hasPublishedVersion(lesson.id)))
    throw new LessonError(
      409,
      'no_published_version',
      'This lesson has no published version to show.'
    );
  const row = await setLessonStatus(lesson.id, 'retired', 'published');
  if (!row)
    throw new LessonError(
      409,
      'wrong_status',
      'This lesson was changed by someone else. Reload and try again.'
    );
  await audit(
    adminId,
    'lesson.restored',
    'lesson',
    row.id,
    { status: 'retired' },
    { status: 'published' }
  );
  return lessonView(row);
}

// ─── Phase 3: the authoring pipeline ────────────────────────────────────────

type JobViewRow = Pick<
  JobRow,
  'id' | 'lesson_id' | 'version_id' | 'kind' | 'lang' | 'status' | 'stage' | 'attempts' | 'steps' | 'cost' | 'error_code' | 'error_detail' | 'created_at' | 'updated_at' | 'finished_at'
> & { lesson_title?: string; version?: number | null; target_minutes?: number | null; input?: Record<string, unknown> };

export function jobView(row: JobViewRow) {
  const cost = (row.cost ?? {}) as { inputTokens?: number; outputTokens?: number; ttsCharacters?: number };
  const asked = row.target_minutes ?? row.input?.targetMinutes;
  return {
    id: row.id,
    lessonId: row.lesson_id,
    lessonTitle: row.lesson_title ?? null,
    versionId: row.version_id,
    version: row.version ?? null,
    kind: row.kind,
    lang: row.lang,
    status: row.status,
    /** Where the job is, in the worker's words: "writing 5/14", "voicing 3/16". */
    stage: row.stage,
    attempts: row.attempts,
    /** Runs the job has had: a long job is written in several parts (jobs.ts). */
    steps: row.steps ?? 0,
    /** The length that was asked for, in minutes (generate jobs). */
    targetMinutes: typeof asked === 'number' ? asked : null,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    cost: { inputTokens: cost.inputTokens ?? 0, outputTokens: cost.outputTokens ?? 0, ttsCharacters: cost.ttsCharacters ?? 0 },
    createdAt: stamp(row.created_at),
    /** When the job last reported: a running job that has been quiet for long is stuck. */
    updatedAt: stamp(row.updated_at),
    finishedAt: stamp(row.finished_at),
  };
}
export type AdminJobView = ReturnType<typeof jobView>;

/** The chapters a lesson can be written for: the notes syllabus. */
export function listChaptersForAdmin() {
  return {
    chapters: listSyllabusChapters().map((chapter) => ({
      key: chapter.key,
      name: chapter.name,
      classLevel: chapter.classLevel,
      subject: chapter.subject,
      hasBankChapters: chapter.bankChapters.length > 0,
    })),
  };
}

export async function listJobsForAdmin(): Promise<{ jobs: AdminJobView[]; workerConfigured: boolean; startedToday: number; dailyLimit: number }> {
  const [rows, today] = await Promise.all([listJobs(60), jobsStartedToday()]);
  return { jobs: rows.map(jobView), workerConfigured: workerConfig() !== null, startedToday: today, dailyLimit: jobLimits().daily };
}

async function refuseOverDailyLimit(): Promise<void> {
  if ((await jobsStartedToday()) >= jobLimits().daily) {
    throw new LessonError(429, 'daily_limit', 'Today\'s limit on lesson jobs is reached. Try again tomorrow, or raise LESSON_DAILY_JOB_LIMIT.');
  }
}

export async function generateLesson(adminId: string, body: Record<string, unknown>): Promise<{ lesson: ReturnType<typeof lessonView>; job: AdminJobView }> {
  await refuseOverDailyLimit();
  const syllabusKey = typeof body.syllabusKey === 'string' ? body.syllabusKey : '';
  const title = typeof body.title === 'string' ? body.title : undefined;
  const focus = typeof body.focus === 'string' ? body.focus : undefined;
  if (title !== undefined && title.trim().length > 120) throw new LessonError(400, 'invalid_title', 'A title is at most 120 characters.');
  if (focus !== undefined && focus.trim().length > 200) throw new LessonError(400, 'invalid_focus', 'Describe the focus in at most 200 characters.');
  let minutes: number | undefined;
  if (body.minutes !== undefined) {
    if (!(LESSON_TARGET_MINUTES as readonly unknown[]).includes(body.minutes)) {
      throw new LessonError(400, 'invalid_minutes', `Choose a length of ${LESSON_TARGET_MINUTES.join(', ')} minutes.`);
    }
    minutes = body.minutes as number;
  }
  let access: LessonAccess | undefined;
  if (body.access !== undefined) {
    if (!(LESSON_ACCESS as readonly unknown[]).includes(body.access)) throw new LessonError(400, 'invalid_access', 'access is free or premium.');
    access = body.access as LessonAccess;
  }
  const { lesson, job } = await createGenerateJob(adminId, { syllabusKey, title, focus, access, minutes });
  await audit(adminId, 'lesson.job.created', 'lesson', lesson.id, undefined, { jobId: job.id, kind: job.kind, syllabusKey, minutes: minutes ?? null });
  scheduleDispatch(job.id);
  return { lesson: lessonView(lesson), job: jobView(job) };
}

export async function revoiceVersion(adminId: string, versionId: string): Promise<{ job: AdminJobView }> {
  await refuseOverDailyLimit();
  const job = await createRevoiceJob(adminId, await requireVersion(versionId));
  await audit(adminId, 'lesson.job.created', 'lesson_version', versionId, undefined, { jobId: job.id, kind: job.kind });
  scheduleDispatch(job.id);
  return { job: jobView(job) };
}

export async function makeVariant(adminId: string, versionId: string, body: Record<string, unknown>): Promise<{ job: AdminJobView }> {
  await refuseOverDailyLimit();
  const lang = body.lang;
  if (!isLessonLang(lang)) throw new LessonError(400, 'invalid_lang', 'Choose a language.');
  const job = await createVariantJob(adminId, await requireVersion(versionId), lang);
  await audit(adminId, 'lesson.job.created', 'lesson_version', versionId, undefined, { jobId: job.id, kind: job.kind, lang });
  scheduleDispatch(job.id);
  return { job: jobView(job) };
}

export async function cancelJobForAdmin(adminId: string, jobId: string): Promise<{ job: AdminJobView }> {
  if (!(await findJob(jobId))) throw new LessonError(404, 'not_found', 'Job not found.');
  const job = await cancelJob(jobId);
  await audit(adminId, 'lesson.job.cancelled', 'lesson', job.lesson_id, undefined, { jobId });
  return { job: jobView(job) };
}

export async function retryJobForAdmin(adminId: string, jobId: string): Promise<{ job: AdminJobView }> {
  if (!(await findJob(jobId))) throw new LessonError(404, 'not_found', 'Job not found.');
  await refuseOverDailyLimit();
  const job = await retryJob(jobId);
  await audit(adminId, 'lesson.job.retried', 'lesson', job.lesson_id, undefined, { jobId });
  scheduleDispatch(job.id);
  return { job: jobView(job) };
}
