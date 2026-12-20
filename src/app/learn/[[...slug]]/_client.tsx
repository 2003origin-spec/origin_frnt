'use client';

import dynamic from 'next/dynamic';

import { LessonCatalog } from '@/components/lesson/LessonCatalog';
import { lessonHand } from '@/features/lesson/lesson-font';
import type { AskQuestion } from '@/components/lesson/AskPage';
import type { BoardScript } from '@/lib/lesson/board-script';

// The player measures the DOM and drives an audio clock; there is nothing to render on the server.
const LessonPlayer = dynamic(
  () => import('@/components/lesson/LessonPlayer').then((mod) => mod.LessonPlayer),
  { ssr: false }
);
const LessonPage = dynamic(
  () => import('@/components/lesson/LessonPage').then((mod) => mod.LessonPage),
  { ssr: false }
);
const AskPage = dynamic(() => import('@/components/lesson/AskPage').then((mod) => mod.AskPage), {
  ssr: false,
});

export function LearnCatalogClient({ askEnabled = false }: { askEnabled?: boolean }) {
  return (
    <main className="bg-background min-h-dvh">
      <LessonCatalog askEnabled={askEnabled} />
    </main>
  );
}

export function LearnLessonClient({
  slug,
  doubtsEnabled,
  voiceEnabled,
}: {
  slug: string;
  doubtsEnabled: boolean;
  voiceEnabled: boolean;
}) {
  return (
    <main className="bg-background min-h-dvh px-2 py-3 sm:px-4 sm:py-6">
      <LessonPage
        slug={slug}
        fontClassName={lessonHand.variable}
        doubtsEnabled={doubtsEnabled}
        voiceEnabled={voiceEnabled}
      />
    </main>
  );
}

/** The fixture lesson, with no API behind it (Phase 1's harness, kept for development). */
export function LearnDevClient({ script }: { script: BoardScript }) {
  return (
    <main className="bg-background min-h-dvh px-2 py-3 sm:px-4 sm:py-6">
      <LessonPlayer script={script} fontClassName={lessonHand.variable} />
    </main>
  );
}

/** Ask mode: Teach me and Quick solve on a blank board. */
export function LearnAskClient({ question }: { question: AskQuestion | null }) {
  return (
    <main className="bg-background min-h-dvh px-2 py-3 sm:px-4 sm:py-6">
      <AskPage question={question} fontClassName={lessonHand.variable} />
    </main>
  );
}
