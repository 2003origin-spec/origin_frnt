import { Suspense } from 'react';
import { notFound, redirect } from 'next/navigation';

import AiDisabledNotice from '@/components/origin-ai/AiDisabledNotice';
import OriLoadingScreen from '@/components/ui/OriLoadingScreen';
import { getServerFrontendUser } from '@/lib/auth-server';
import { LESSON_SLUG_PATTERN, isReservedLessonSlug } from '@/lib/lesson/lesson-api';
import { resolveAiAccessForUser } from '@/server/ai-access';
import { shouldRedirectFreeStudent } from '@/server/entitlements';
import { isFeatureEnabledRuntime } from '@/server/feature-flags-runtime';
import { loadBankPreview } from '@/server/lessons/explain-context';
import { loadFixtureLesson } from '@/server/lessons/fixture';

import { LearnAskClient, LearnCatalogClient, LearnDevClient, LearnLessonClient } from './_client';

/**
 * Lesson explainer pages (allmd/LESSON_EXPLAINER_PLAN.md §7).
 *
 * One optional catch-all for the whole surface:
 *   /learn          the catalog of published lessons
 *   /learn/<slug>   one lesson in the player (with doubts, when they are on)
 *   /learn/ask      Ask mode: a blank board for Teach me and Quick solve,
 *                   ?q=<bank question id> to start from an OGCode question
 *   /learn/dev      the hand-written fixture lesson on a timer, no API.
 *                   Outside production only.
 * Lessons are a 404 while the `lessons` flag is off; Ask mode is a 404 while
 * `lessonAsk` is off. The pages hold no lesson data themselves: the client
 * asks the APIs, which check the flags, the role and access again.
 */

type PageProps = {
  params: Promise<{ slug?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type PageUser = NonNullable<Awaited<ReturnType<typeof getServerFrontendUser>>>;

export default function LearnPage(props: PageProps) {
  return (
    <Suspense fallback={<OriLoadingScreen />}>
      <LearnGate {...props} />
    </Suspense>
  );
}

/** Board answers follow the AI Explainer's rules: its toggle, premium, and students or teachers only. */
async function boardAnswersAllowed(user: PageUser): Promise<{ board: boolean; voice: boolean }> {
  if (user.role !== 'student' && user.role !== 'teacher') return { board: false, voice: false };
  if (shouldRedirectFreeStudent(user)) return { board: false, voice: false };
  const access = await resolveAiAccessForUser({ id: user.id, role: user.role });
  // Talking to Ori is Ori's own toggle; the board answer it hands over is the Explainer's.
  return { board: access.aiExplainer, voice: access.aiExplainer && access.originAi };
}

async function LearnGate({ params, searchParams }: PageProps) {
  const { slug = [] } = await params;

  if (slug.length === 1 && slug[0] === 'ask') {
    if (!(await isFeatureEnabledRuntime('lessonAsk'))) notFound();
    const user = await getServerFrontendUser();
    if (!user) redirect('/');
    if (shouldRedirectFreeStudent(user)) redirect('/premium');
    if (!(await boardAnswersAllowed(user)).board) return <AiDisabledNotice />;
    const q = (await searchParams).q;
    const questionId = typeof q === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(q) ? q : null;
    const question = questionId ? await loadBankPreview(user.id, questionId) : null;
    return <LearnAskClient question={question} />;
  }

  if (!(await isFeatureEnabledRuntime('lessons'))) notFound();
  const user = await getServerFrontendUser();
  if (!user) redirect('/');

  if (slug.length === 0) {
    // The way into Ask mode, once it is on and this student may use board answers.
    const askEnabled =
      (await isFeatureEnabledRuntime('lessonAsk')) && (await boardAnswersAllowed(user)).board;
    return <LearnCatalogClient askEnabled={askEnabled} />;
  }
  if (slug.length !== 1) notFound();

  if (slug[0] === 'dev' && process.env.NODE_ENV !== 'production') {
    const lesson = await loadFixtureLesson();
    if (!lesson) notFound();
    return <LearnDevClient script={lesson} />;
  }
  if (!LESSON_SLUG_PATTERN.test(slug[0]) || isReservedLessonSlug(slug[0])) notFound();
  const allowed = (await isFeatureEnabledRuntime('lessonDoubts'))
    ? await boardAnswersAllowed(user)
    : { board: false, voice: false };
  const voiceEnabled = allowed.board && allowed.voice && (await isFeatureEnabledRuntime('lessonVoice'));
  return <LearnLessonClient slug={slug[0]} doubtsEnabled={allowed.board} voiceEnabled={voiceEnabled} />;
}
