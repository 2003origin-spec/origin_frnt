'use client';

/**
 * Lesson explainer — one lesson, played for a student
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 2).
 *
 * Loads the manifest from /api/lessons, hands it to the player, and reports
 * back: where the student is (every 15 s while playing, on pause, on leaving),
 * each finished concept check, and the end of the lesson. The player itself
 * knows nothing about the API.
 *
 * Narration links last an hour. They are replaced shortly before they expire,
 * and the new ones are used from the next scene that loads.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';

import {
  LessonApiError,
  fetchLessonManifest,
  fetchLessonPractice,
  saveLessonProgress,
  sendLessonEvents,
} from '@/features/lesson/lesson-client';
import { trackEvent } from '@/lib/analytics';
import type { LessonLang, LessonManifest, PracticePick } from '@/lib/lesson/lesson-api';
import { buildTimelines } from '@/lib/lesson/timeline';

import { LessonPlayer, type LessonPlayerEvent, type LessonPosition } from './LessonPlayer';

const SAVE_EVERY_MS = 15_000;
const REFRESH_LINKS_BEFORE_MS = 2 * 60 * 1000;

type Load =
  | { kind: 'loading' }
  | { kind: 'ready'; manifest: LessonManifest }
  | { kind: 'error'; status: number; code: string; detail: string };

function newId(): string {
  return crypto.randomUUID();
}

export function LessonPage({
  slug,
  fontClassName,
  doubtsEnabled = false,
  voiceEnabled = false,
}: {
  slug: string;
  fontClassName?: string;
  /** Ori answers doubts on the board (decided on the server: flag, AI toggle, premium). */
  doubtsEnabled?: boolean;
  /** The student may also ask by voice (lessonVoice, and Ori's own toggle). */
  voiceEnabled?: boolean;
}) {
  const [selectedLang, setSelectedLang] = useState<LessonLang>('en-IN');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [audio, setAudio] = useState<Record<string, string>>({});
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [practice, setPractice] = useState<PracticePick[] | null>(null);

  const manifest = load.kind === 'ready' ? load.manifest : null;
  const manifestRef = useRef<LessonManifest | null>(null);
  const position = useRef<LessonPosition | null>(null);
  const furthest = useRef(0);
  const lastSaved = useRef(0);
  const wasPlaying = useRef(false);

  useEffect(() => {
    const abort = new AbortController();
    fetchLessonManifest(slug, selectedLang, abort.signal)
      .then((next) => {
        manifestRef.current = next;
        furthest.current = next.progress?.furthestMs ?? 0;
        position.current = null;
        setAudio(next.audio);
        setExpiresAt(next.audioExpiresAt);
        setPractice(null);
        setLoad({ kind: 'ready', manifest: next });
        trackEvent('lesson_start', {
          source:
            next.progress && !next.progress.completed && next.progress.tMs > 0 ? 'resume' : 'start',
        });
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        if (error instanceof LessonApiError)
          setLoad({ kind: 'error', status: error.status, code: error.code, detail: error.message });
        else
          setLoad({
            kind: 'error',
            status: 0,
            code: 'network',
            detail: 'Could not load this lesson. Check your connection and try again.',
          });
      });
    return () => abort.abort();
  }, [slug, selectedLang]);

  // Fresh narration links a little before the old ones expire.
  useEffect(() => {
    if (!expiresAt) return;
    const wait = new Date(expiresAt).getTime() - Date.now() - REFRESH_LINKS_BEFORE_MS;
    const timer = setTimeout(
      () => {
        fetchLessonManifest(slug, manifestRef.current?.version.lang ?? selectedLang)
          .then((next) => {
            setAudio(next.audio);
            setExpiresAt(next.audioExpiresAt);
          })
          .catch(() => undefined);
      },
      Math.max(5_000, wait)
    );
    return () => clearTimeout(timer);
  }, [expiresAt, slug, selectedLang]);

  const save = useCallback((completed: boolean, keepalive = false) => {
    const current = manifestRef.current;
    const at = position.current;
    if (!current || !at) return;
    lastSaved.current = Date.now();
    saveLessonProgress(
      current.lesson.id,
      {
        versionId: current.version.id,
        lang: current.version.lang,
        sceneId: at.sceneId,
        tMs: at.tMs,
        furthestMs: Math.max(furthest.current, at.lessonMs),
        completed,
      },
      keepalive
    ).catch(() => undefined); // Progress is a convenience: a failed save never interrupts the lesson.
  }, []);

  const onPosition = useCallback(
    (next: LessonPosition) => {
      position.current = next;
      furthest.current = Math.max(furthest.current, next.lessonMs);
      const paused = wasPlaying.current && !next.playing;
      wasPlaying.current = next.playing;
      if (paused || (next.playing && Date.now() - lastSaved.current >= SAVE_EVERY_MS)) save(false);
    },
    [save]
  );

  const onEvent = useCallback(
    (event: LessonPlayerEvent) => {
      const current = manifestRef.current;
      if (!current) return;
      if (event.type === 'doubt') {
        // The server records where the doubt was asked; only the kind of doubt goes to analytics.
        trackEvent('lesson_doubt', { source: event.source });
        return;
      }
      if (event.type === 'gate_answer') {
        trackEvent('lesson_check_answer', { action: event.correct ? 'right' : 'wrong' });
        sendLessonEvents(current.lesson.id, current.version.id, [
          {
            id: newId(),
            kind: 'gate_answer',
            sceneId: event.sceneId,
            payload: { correct: event.correct, attempts: event.attempts },
          },
        ]).catch(() => undefined);
        return;
      }
      trackEvent('lesson_complete', {
        action:
          event.total === 0
            ? 'no_checks'
            : event.right === event.total
              ? 'all_right'
              : 'some_wrong',
      });
      save(true);
      sendLessonEvents(current.lesson.id, current.version.id, [
        {
          id: newId(),
          kind: 'complete',
          sceneId: null,
          payload: { right: event.right, total: event.total },
        },
      ]).catch(() => undefined);
      fetchLessonPractice(current.lesson.id)
        .then(setPractice)
        .catch(() => setPractice([]));
    },
    [save]
  );

  // Leaving the page: one last save that survives the unload.
  useEffect(() => {
    const onHide = () => save(false, true);
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      save(false, true);
    };
  }, [save]);

  const timelines = useMemo(
    () => (manifest ? buildTimelines(manifest.script, manifest.timings) : undefined),
    [manifest]
  );
  const resume = useMemo(() => {
    const progress = manifest?.progress;
    return progress && !progress.completed && progress.sceneId
      ? { sceneId: progress.sceneId, tMs: progress.tMs }
      : null;
  }, [manifest]);

  const availableLangs = manifest?.availableLangs ?? (manifest ? [manifest.version.lang] : []);
  const activeLang = manifest?.version.lang ?? selectedLang;

  return (
    // The back link sits above the player, so the player has that much less height to fit in.
    <div className="mx-auto w-full max-w-5xl [--lesson-chrome:19.5rem]">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <Link
          href="/learn"
          className="text-muted-foreground hover:text-foreground focus-visible:ring-primary inline-flex min-h-12 items-center gap-2 rounded-full px-3 text-sm font-medium focus-visible:ring-2 focus-visible:outline-none"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          All lessons
        </Link>

        {availableLangs.length > 1 && (
          <div
            className="bg-surface-1 border-border inline-flex items-center rounded-full border p-1"
            role="group"
            aria-label="Lesson language"
          >
            {(['en-IN', 'hi-Latn'] as const)
              .filter((code) => availableLangs.includes(code))
              .map((code) => {
                const active = activeLang === code;
                const label = code === 'en-IN' ? 'English' : 'Hinglish';
                return (
                  <button
                    key={code}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      if (code === activeLang) return;
                      save(false);
                      setLoad({ kind: 'loading' });
                      setSelectedLang(code);
                    }}
                    className={`focus-visible:ring-primary min-h-9 rounded-full px-3.5 text-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:outline-none ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
          </div>
        )}
      </div>

      {load.kind === 'loading' && (
        <div
          className="bg-surface-1 text-muted-foreground flex aspect-[4/3] w-full items-center justify-center rounded-[18px] text-base"
          role="status"
        >
          Loading the lesson…
        </div>
      )}

      {load.kind === 'error' && (
        <LessonRefusal status={load.status} code={load.code} detail={load.detail} />
      )}

      {manifest && (
        <LessonPlayer
          key={manifest.version.id}
          script={manifest.script}
          timelines={timelines}
          audio={audio}
          resume={resume}
          onEvent={onEvent}
          onPosition={onPosition}
          fontClassName={fontClassName}
          endSlot={<PracticeList picks={practice} />}
          doubts={doubtsEnabled ? { versionId: manifest.version.id, voice: voiceEnabled } : null}
        />
      )}
    </div>
  );
}

function LessonRefusal({ status, code, detail }: { status: number; code: string; detail: string }) {
  const premium = code === 'premium_required';
  const missing = status === 404;
  return (
    <div className="bg-surface-1 rounded-[18px] p-6" role="alert">
      <h1 className="text-lg font-semibold">
        {premium
          ? 'This lesson is part of Premium'
          : missing
            ? 'Lesson not found'
            : 'This lesson could not be opened'}
      </h1>
      <p className="text-muted-foreground mt-1 text-base">
        {premium
          ? 'Unlock a subject to watch its lessons.'
          : missing
            ? 'It may have been moved or taken down.'
            : status === 403
              ? 'Lessons are for student accounts. Admins can preview them in Admin, under Lessons.'
              : detail}
      </p>
      <Link
        href={premium ? '/premium' : '/learn'}
        className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:ring-primary mt-4 inline-flex min-h-12 items-center rounded-full px-6 text-base font-semibold focus-visible:ring-2 focus-visible:outline-none"
      >
        {premium ? 'See Premium' : 'All lessons'}
      </Link>
    </div>
  );
}

const DIFFICULTY_LABEL: Record<string, string> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
  insane: 'Very hard',
};

/** Five questions to try straight after the lesson. Nothing is shown until the lesson ends. */
function PracticeList({ picks }: { picks: PracticePick[] | null }) {
  if (picks === null) return null;
  return (
    <div className="border-border mt-4 border-t pt-4">
      <h3 className="text-base font-semibold">Practise this now</h3>
      {picks.length === 0 ? (
        <p className="text-muted-foreground mt-1 text-base">
          Open the question bank to practise this chapter.
        </p>
      ) : (
        <ol className="mt-2 grid gap-2 sm:grid-cols-2">
          {picks.map((pick, index) => (
            <li key={pick.id}>
              <Link
                href={`/ogcode/${encodeURIComponent(pick.id)}`}
                className="border-border bg-surface-1 hover:border-primary focus-visible:ring-primary flex min-h-12 items-center justify-between gap-3 rounded-[12px] border px-4 py-2 text-base focus-visible:ring-2 focus-visible:outline-none"
              >
                <span>Question {index + 1}</span>
                <span className="text-muted-foreground text-sm">
                  {pick.pyq ? 'Past paper · ' : ''}
                  {DIFFICULTY_LABEL[pick.difficulty.toLowerCase()] ?? pick.difficulty}
                </span>
              </Link>
            </li>
          ))}
        </ol>
      )}
      <Link
        href="/ogcode"
        className="text-primary focus-visible:ring-primary mt-3 inline-flex min-h-12 items-center rounded-full px-1 text-base font-semibold focus-visible:ring-2 focus-visible:outline-none"
      >
        Open the question bank
      </Link>
    </div>
  );
}
