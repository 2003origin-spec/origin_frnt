import type { NextRequest } from "next/server";
import { revalidateTag } from "next/cache";

import { listOgcodeCatalogFacets } from "@/server/ogcode-catalog";
import { requireFeatureEnabled } from "@/lib/feature-flags";
import { isExamPresetId } from "@/lib/exam-blueprints";
import { requireUserFromRequest, resolveTokenToUser, withFreshUserInStore } from "@/server/auth";
import { isAuthServiceUnavailableError } from "@/server/auth-errors";
import { getStudentScope, renderStudyModeKey } from "@/server/study-scope";
import { submitLimiter, generalLimiter, checkRateLimit } from "@/lib/rate-limit";
import {
  type CustomTestPayload,
  checkGeneratedDppQuestion,
  createCustomTest,
  createFullLengthTest,
  getGeneratedDppDetail,
  getChallengeOfTheDay,
  getFocusAreas,
  getOgcodeLeaderboard,
  listOgcodeQuestionChapters,
  listOgcodeQuestionPage,
  listOgcodeQuestions,
  listGeneratedDpps,
  getOgcodeSubjectRanks,
  getOgcodeUserStats,
  getPracticeQuestionDetail,
  getSingleResultAnalysis,
  getSingleResult,
  getTestDetail,
  beginTeacherTestSitting,
  listTestPreviews,
  listPracticeQuestions,
  listTestResults,
  type PracticeSubmissionPayload,
  type DppQuestionCheckPayload,
  submitGeneratedDpp,
  submitPracticeQuestion,
  type TestSubmissionPayload,
  submitTest,
  startAssessmentAttempt,
  type UpdateOgcodeLocationPayload,
  updateOgcodeLocation,
} from "@/server/assessments";
import { badRequest, created, forbidden, getSlugSegments, json, methodNotAllowed, notFound, ok, parseJsonBody, serviceUnavailable, unauthorized } from "@/server/http";
import { isTestWindowError } from "@/lib/assessments/test-window";
import {
  readStoreAsync,
  readStoreWithFreshUserRows,
  OWN_OGCODE_STATS_LOADS,
  OWN_PRACTICE_PROGRESS_LOADS,
  ScopedWritePlan,
  withStoreAsyncScoped,
  withUserStoreScoped,
  TEST_SUBMIT_PERSIST_COLLECTIONS,
  practiceSubmitLoads,
  PRACTICE_SUBMIT_PERSIST_COLLECTIONS,
  type UserStoreLoads,
} from "@/server/store";
import { getOgcodeLeaderboardForRender } from "@/server/render-loaders";
import { clampLeaderboardLimit } from "@/server/leaderboard-points";
import { getChampionshipSnapshot } from "@/server/leaderboard-points";

function revalidateUserProgress(userId: string) {
  revalidateTag("milestones", "max");
  revalidateTag("progress", "max");
  revalidateTag(`progress-user:${userId}`, "max");
  revalidateTag("leaderboard", "max");
  revalidateTag("auth-user", "max");
  revalidateTag(`user:${userId}`, "max");
}

function revalidateTestMutation(userId: string, testId?: string) {
  revalidateTag("tests", "max");
  if (testId) {
    revalidateTag(`test:${testId}`, "max");
  }
  revalidateUserProgress(userId);
  revalidateTag("ogcode-catalog", "max");
}

/**
 * `/dpp` server-renders from `listGeneratedDppsForRender`, an `unstable_cache`
 * with `revalidate: 30, tags: ["dpps"]`. Nothing used to bust that tag, so a
 * student who answered a question and came back saw a score up to 30 s old —
 * sometimes fresh, sometimes not, which is precisely how the staleness was
 * reported. Every write to a DPP's graded record now invalidates it.
 * Plan: V1/allmd/TEACHER_DPP_DELIVERY_AND_LIVE_SCORING_PLAN.md (D4)
 */
function revalidateDppMutation(userId: string) {
  revalidateTag("dpps", "max");
  revalidateUserProgress(userId);
}

function revalidateOgcodeMutation(userId: string, questionId?: string) {
  revalidateUserProgress(userId);
  revalidateTag("ogcode-catalog", "max");
  revalidateTag(`ogcode-user:${userId}`, "max");
  revalidateTag("user-stats", "max");
  if (questionId) {
    revalidateTag(`ogcode-question:${questionId}`, "max");
  }
}

/**
 * A teacher-assigned test refused by its assignment window: 403
 * `test_not_started` / 409 `test_ended`, with the window so the client can say
 * when it opens or that it has closed. Null for every other error.
 */
function testWindowErrorResponse(error: unknown) {
  if (!isTestWindowError(error)) return null;
  return json(
    { detail: error.message, code: error.code, startsAt: error.startsAt, endsAt: error.endsAt },
    { status: error.status },
  );
}

/**
 * The caller (checked against their fresh row, not the 5-minute snapshot, so
 * a new account is not refused on an instance that hydrated before it
 * existed) and the cached store the read handlers work from. A 503 Response
 * when the user lookup itself failed.
 */
async function authUser(request: Request) {
  const store = await readStoreAsync();
  let user;
  try {
    user = await withFreshUserInStore(store, request);
  } catch (error) {
    if (isAuthServiceUnavailableError(error)) return serviceUnavailable(error.message);
    throw error;
  }
  if (!user) {
    return null;
  }
  return { store, user };
}

/**
 * The caller alone, from their fresh row, for POST: the write branches load
 * their own store (or none), so waiting for the whole-store snapshot here
 * (a full hydration on a cold instance) would only delay a deck answer. A 503
 * Response when the user lookup itself failed.
 */
async function authCaller(request: Request) {
  let user;
  try {
    user = await resolveTokenToUser(request);
  } catch (error) {
    if (isAuthServiceUnavailableError(error)) return serviceUnavailable(error.message);
    throw error;
  }
  return user ? { user } : null;
}

/**
 * The caller's own rows a GET shows them from the snapshot (solved / attempted
 * status, their stats). These are re-read fresh, so an answer saved through
 * another instance shows at once instead of after the snapshot's TTL. Null for
 * every other GET.
 */
function ownProgressLoads(root?: string, first?: string, second?: string): UserStoreLoads | null {
  if (root === "practice" && !second) return OWN_PRACTICE_PROGRESS_LOADS;
  if (root === "ogcode" && (first === "questions" || first === "challenge")) return OWN_PRACTICE_PROGRESS_LOADS;
  if (root === "ogcode" && first === "user-stats") return OWN_OGCODE_STATS_LOADS;
  return null;
}

type RouteContext = {
  params: Promise<{ slug?: string[] }>;
};

export async function GET(request: NextRequest, context: RouteContext) {
  // Rank Predictor "fill from my tests" reads: their own auth (fresh row, no
  // whole-store snapshot), flag and student-only checks. Plan §7.2.
  const earlySlug = getSlugSegments(await context.params);
  if (earlySlug[0] === "rank-predictor") {
    // Loaded on demand: the branch pulls the server-only data tables, which the
    // rest of this route (and its tests) never need.
    const { handleRankPredictorGet } = await import("@/server/rank-predictor/routes");
    return handleRankPredictorGet(request, earlySlug);
  }
  // College finder (plan §7.3): its own auth, flag and limiter; loaded on demand.
  if (earlySlug[0] === "counselling") {
    const { handleCounsellingGet } = await import("@/server/counselling/routes");
    return handleCounsellingGet(request, earlySlug);
  }

  const auth = await authUser(request);
  if (!auth) {
    return unauthorized();
  }
  if (auth instanceof Response) return auth;

  const limited = await checkRateLimit(generalLimiter, auth.user.id);
  if (limited) return limited;

  const { user } = auth;
  const params = await context.params;
  const slug = getSlugSegments(params);
  const [root, first, second] = slug;
  const freshLoads = ownProgressLoads(root, first, second);
  const store = freshLoads ? await readStoreWithFreshUserRows(user.id, freshLoads) : auth.store;

  try {
    if (root === "tests" && !first) {
      return ok(await listTestPreviews(store, user));
    }

    if (root === "tests" && first && !second) {
      return ok(await getTestDetail(store, user, first, { startAttempt: true }));
    }

    if (root === "tests" && first && second === "results") {
      return ok(await listTestResults(store, user, first));
    }

    if (root === "results" && first && second === "analysis") {
      return ok(await getSingleResultAnalysis(store, user, first));
    }

    if (root === "results" && first) {
      return ok(await getSingleResult(store, user, first));
    }

    if (root === "dpps" && !first) {
      return ok(await listGeneratedDpps(store, user));
    }

    if (root === "dpps" && first && !second) {
      return ok(await getGeneratedDppDetail(store, user, first));
    }

    if (root === "practice" && !first) {
      const url = new URL(request.url);
      return ok(
        listPracticeQuestions(store, user, {
          subject: url.searchParams.get("subject"),
          difficulty: url.searchParams.get("difficulty"),
          type: url.searchParams.get("type"),
        }),
      );
    }

    if (root === "practice" && first && !second) {
      return ok(await getPracticeQuestionDetail(store, user, first));
    }

    if (root === "ogcode" && first === "questions") {
      const url = new URL(request.url);
      const limit = url.searchParams.get("limit");
      const offset = url.searchParams.get("offset");
      // Read repeated ?chapters=… params. Chapter names contain commas,
      // so we can't use a CSV separator here.
      const chapters = url.searchParams
        .getAll("chapters")
        .map((entry) => entry.trim())
        .filter(Boolean);
      const classes = url.searchParams.getAll("classes").map(Number).filter(n => !isNaN(n) && n > 0);
      const occurrences = url.searchParams.getAll("occurrences").filter(Boolean);
      const subjects = url.searchParams.getAll("subjects").filter(Boolean);
      const concepts = url.searchParams.getAll("concepts").filter(Boolean);
      const pyqOnly = url.searchParams.get("pyq_only") === "true";
      const likedOnly = url.searchParams.get("liked_only") === "true";
      const contributedOnly = url.searchParams.get("contributed_only") === "true";

      if (limit) {
        return ok(
          await listOgcodeQuestionPage(store, user, {
            subject: url.searchParams.get("subject"),
            difficulty: url.searchParams.get("difficulty"),
            type: url.searchParams.get("type"),
            search: url.searchParams.get("search"),
            status: url.searchParams.get("status") as "solved" | "unsolved" | "fresh" | null,
            chapters,
            limit: Number(limit),
            offset: offset ? Number(offset) : 0,
            classes: classes.length ? classes : null,
            occurrences: occurrences.length ? occurrences : null,
            subjects: subjects.length ? subjects : null,
            concepts: concepts.length ? concepts : null,
            pyqOnly,
            likedOnly,
            contributedOnly,
          }),
        );
      }

      return ok(
        await listOgcodeQuestions(store, user, {
          subject: url.searchParams.get("subject"),
          difficulty: url.searchParams.get("difficulty"),
          type: url.searchParams.get("type"),
        }),
      );
    }

    if (root === "ogcode" && first === "facets") {
      const url = new URL(request.url);
      const level = url.searchParams.get("level");
      const validLevels = ['class', 'occurrence', 'subject', 'chapter', 'concept'];
      if (!level || !validLevels.includes(level)) {
        return badRequest("Missing or invalid level parameter");
      }
      const facetClasses = url.searchParams.getAll("classes").map(Number).filter(n => !isNaN(n) && n > 0);
      const facetOccurrences = url.searchParams.getAll("occurrences").filter(Boolean);
      const facetSubjects = url.searchParams.getAll("subjects").filter(Boolean);
      const facetChapters = url.searchParams.getAll("chapters").filter(Boolean);
      // Facets enumerate the catalog, so they must respect the student's scope —
      // otherwise `?subjects=biology` leaks the Biology tree to a JEE-mode
      // student. But the SCOPE differs by facet level: chapter/concept names are
      // non-sensitive public syllabus and the test builder legitimately offers
      // every STUDY-MODE subject (not just the premium-entitled ones), so those
      // facets scope to the study mode. Question ACCESS stays entitlement-gated
      // at generation/take time. class/occurrence/subject keep the tighter
      // entitlement scope. (Study mode still bounds it — Biology never leaks to
      // a JEE-mode student.)
      const facetScope = await getStudentScope(user.id, user.role);
      const scopeSubjects =
        level === 'chapter' || level === 'concept'
          ? facetScope.modeSubjects
          : facetScope.subjects;
      return ok(await listOgcodeCatalogFacets({
        level: level as 'class' | 'occurrence' | 'subject' | 'chapter' | 'concept',
        classes: facetClasses,
        occurrences: facetOccurrences,
        subjects: facetSubjects,
        chapters: facetChapters,
        allowedSubjects: facetScope.enforced ? scopeSubjects : null,
      }));
    }

    if (root === "ogcode" && first === "challenge") {
      return ok(await getChallengeOfTheDay(store, user));
    }

    if (root === "ogcode" && first === "chapters") {
      const url = new URL(request.url);
      const subject = url.searchParams.get("subject");
      return ok(subject ? await listOgcodeQuestionChapters(store, user, subject) : []);
    }

    if (root === "ogcode" && first === "user-stats") {
      return ok(await getOgcodeUserStats(store, user));
    }

    if (root === "ogcode" && first === "leaderboard" && second === "subjects") {
      return ok(await getOgcodeSubjectRanks(store, user));
    }

    if (root === "ogcode" && first === "stats") {
      return ok(await getOgcodeSubjectRanks(store, user));
    }

    if (root === "ogcode" && first === "leaderboard") {
      const url = new URL(request.url);
      const subject = url.searchParams.get("subject");
      const location = url.searchParams.get("location");
      // Top-N: 20/50/100/1000 or "all". Capped at 1000 ("all" → 1000) so a
      // single request can never pull the whole student population.
      const limit = clampLeaderboardLimit(url.searchParams.get("limit"));
      // The common (no-location) view goes through the cached loader
      // (60s revalidate, tag:"leaderboard", one global entry per
      // [mode, subject, limit]; the viewer's own row is fetched separately).
      // The regional view stays live — it's not part of the cache.
      if (!location) {
        return ok(await getOgcodeLeaderboardForRender(await renderStudyModeKey(user), user.id, subject, limit));
      }
      return ok(await getOgcodeLeaderboard(store, user, subject, location, limit));
    }

    // Home championship banner: top-3 + the viewer's rank/points + the rival
    // ranked directly above them (all-time prestige points).
    if (root === "ogcode" && first === "championship") {
      return ok(await getChampionshipSnapshot(user.id));
    }

    if (root === "focus-areas") {
      return ok(await getFocusAreas(store, user));
    }
  } catch (error) {
    const windowResponse = testWindowErrorResponse(error);
    if (windowResponse) return windowResponse;
    if ((error as { status?: number })?.status === 403) {
      return forbidden(error instanceof Error ? error.message : "Forbidden.");
    }
    return notFound(error instanceof Error ? error.message : "Not found.");
  }

  return notFound();
}

export async function POST(request: NextRequest, context: RouteContext) {
  const params = await context.params;
  const slug = getSlugSegments(params);
  const [root, first, second] = slug;

  // College finder search (plan §7.3): its own auth, flag, limiter and body cap.
  if (root === "counselling") {
    const { handleCounsellingPost } = await import("@/server/counselling/routes");
    return handleCounsellingPost(request, slug);
  }

  const auth = await authCaller(request);
  if (!auth) {
    return unauthorized();
  }
  if (auth instanceof Response) return auth;

  const isSubmit = second === "submit" || (root === "ogcode" && first === "location");
  const limited = await checkRateLimit(isSubmit ? submitLimiter : generalLimiter, auth.user.id);
  if (limited) return limited;

  try {
    if (root === "tests" && first === "custom") {
      const body = await parseJsonBody<CustomTestPayload>(request);
      // createCustomTest writes its durable record via persistGeneratedCustomTest
      // and mutates no store collection, so skip the wholesale store persist.
      const response = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          throw new Error("Authentication credentials were not provided.");
        }
        return createCustomTest(store, user, body);
      }, null);
      revalidateTag("tests", "max");
      revalidateTag(`progress-user:${auth.user.id}`, "max");
      return created(response);
    }

    // POST /api/assessments/tests/full-length — generate a JEE Main / JEE
    // Advanced / NEET mock. Mirrors createFullLengthTestAction for non-RSC
    // callers (the mobile shell). Entitlement is decided server-side from the
    // resolved scope; the client's view of what is unlocked is never trusted.
    if (root === "tests" && first === "full-length") {
      requireFeatureEnabled("fullLengthMocks");
      const body = await parseJsonBody<{ preset?: string }>(request);
      if (!isExamPresetId(body?.preset)) {
        return badRequest("Unknown exam preset.");
      }
      const preset = body.preset;
      const response = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          throw new Error("Authentication credentials were not provided.");
        }
        const scope = await getStudentScope(user.id, user.role);
        const { testId } = await createFullLengthTest({ userId: user.id, preset, scope });
        return getTestDetail(store, user, testId);
      }, null);
      revalidateTag("tests", "max");
      revalidateTag(`progress-user:${auth.user.id}`, "max");
      return created(response);
    }

    // G7: record when the student opened a self test / DPP so submit can time
    // the attempt server-side. Idempotent while the attempt is open.
    if ((root === "tests" || root === "dpps") && first && second === "start") {
      const response = await startAssessmentAttempt(await readStoreAsync(), auth.user, root === "tests" ? "test" : "dpp", first);
      return ok(response);
    }

    if (root === "tests" && first && second === "submit") {
      const body = await parseJsonBody<TestSubmissionPayload>(request);
      const response = await withStoreAsyncScoped(
        async (store) => {
          const user = await requireUserFromRequest(store, request);
          if (!user) {
            throw new Error("Authentication credentials were not provided.");
          }
          return submitTest(store, user, first, body);
        },
        { userId: auth.user.id, collections: TEST_SUBMIT_PERSIST_COLLECTIONS, persistUser: true },
      );
      revalidateTestMutation(auth.user.id, first);
      return created(response);
    }

    if (root === "tests" && first && second === "begin") {
      // The student pressed Start on a teacher-assigned test: the sitting's
      // server clock starts now (capped at the window end). Returns the window,
      // the DB clock and `attemptEndsAt` for the timer; 404 for any other test.
      const sitting = await beginTeacherTestSitting(auth.user.id, first);
      return sitting ? ok(sitting) : notFound("Not a teacher-assigned test.");
    }

    if (root === "dpps" && first && second === "submit") {
      const body = await parseJsonBody<TestSubmissionPayload>(request);
      // DPP submit persists its attempt via persistDppAttemptResult; only the
      // shared gamification collections need a scoped store write.
      const response = await withStoreAsyncScoped(
        async (store) => {
          const user = await requireUserFromRequest(store, request);
          if (!user) {
            throw new Error("Authentication credentials were not provided.");
          }
          return submitGeneratedDpp(store, user, first, body);
        },
        { userId: auth.user.id, collections: TEST_SUBMIT_PERSIST_COLLECTIONS, persistUser: true },
      );
      revalidateTestMutation(auth.user.id);
      revalidateDppMutation(auth.user.id);
      return created(response);
    }

    if (root === "dpps" && first && second === "check") {
      const body = await parseJsonBody<DppQuestionCheckPayload>(request);
      // The graded answer is written by its own targeted writer
      // (recordDppQuestionResult); the store is only read, so persist nothing.
      const response = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          throw new Error("Authentication credentials were not provided.");
        }
        return checkGeneratedDppQuestion(store, user, first, body);
      }, null);
      // A retry writes nothing, so there is nothing to invalidate.
      if (response.scored) {
        revalidateDppMutation(auth.user.id);
      }
      return ok(response);
    }

    if (root === "practice" && first && second === "submit") {
      const body = await parseJsonBody<PracticeSubmissionPayload>(request);
      // Practice submit's attempt + subject-rank live only in the store (no
      // targeted writer), so they are included in the scoped persist set. It
      // reads only this student's rows (for this question), so it loads just
      // those instead of hydrating every user's store under the global lock.
      const response = await withUserStoreScoped(
        auth.user.id,
        practiceSubmitLoads(first),
        async (store) => {
          const user = await requireUserFromRequest(store, request);
          if (!user) {
            throw new Error("Authentication credentials were not provided.");
          }
          return submitPracticeQuestion(store, user, first, body);
        },
        { userId: auth.user.id, collections: PRACTICE_SUBMIT_PERSIST_COLLECTIONS, persistUser: true },
      );
      revalidateOgcodeMutation(auth.user.id, first);
      return ok(response);
    }

    if (root === "ogcode" && first === "location") {
      const body = await parseJsonBody<UpdateOgcodeLocationPayload>(request);
      // Only this user's subject-rank row (location fields) changes.
      const plan = new ScopedWritePlan();
      const response = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          throw new Error("Authentication credentials were not provided.");
        }
        const result = updateOgcodeLocation(store, user, body);
        plan.forUser(user.id).touch("subjectRanks");
        return result;
      }, plan.toPersist);
      revalidateTag("leaderboard", "max");
      revalidateTag(`progress-user:${auth.user.id}`, "max");
      return ok(response);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("not provided")) {
      return unauthorized(error.message);
    }
    const windowResponse = testWindowErrorResponse(error);
    if (windowResponse) return windowResponse;
    if ((error as { status?: number })?.status === 403) {
      return forbidden(error instanceof Error ? error.message : "Forbidden.");
    }
    return badRequest(error instanceof Error ? error.message : "Invalid request.");
  }

  return methodNotAllowed();
}
