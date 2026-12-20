'use client';

/**
 * /admin/lessons — the review desk (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 2).
 *
 * Import: paste or choose a Board Script JSON file. The server runs every
 * authoring check; a script that fails is not stored and its problems are
 * listed here. A script that passes becomes a new version in review.
 * Review: the version plays in the same player students get. Comment on a
 * beat, or flag it (an open flag blocks approval). Approve, then publish:
 * publishing replaces the version students see. Retire takes the lesson out
 * of the catalog at once.
 * A note, a flag or a renewed sound link never restarts the preview: the same
 * version loaded again keeps the script the player already holds. The sound
 * links are short-lived and are renewed while the version is open, so a
 * 30-minute lesson can be heard to its end.
 * Data: /api/admin/lessons/* (admin role checked there on every call).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { toast } from 'sonner';

import { LessonPlayer } from '@/components/lesson/LessonPlayer';
import { mutateJson } from '@/lib/csrf';
import { parseSay } from '@/lib/lesson/board-script';
import type { ScriptIssue } from '@/lib/lesson/board-script-check';
import { formatLessonLength, type LessonManifest } from '@/lib/lesson/lesson-api';
import { buildTimelines } from '@/lib/lesson/timeline';
import type { AdminLessonView, AdminReviewView, AdminVersionView } from '@/server/lessons/admin';

import {
  ErrorLine,
  Section,
  Table,
  Td,
  buttonClass,
  ghostButtonClass,
  inputClass,
} from '../now/ui';
import { LessonJobsPanel } from './LessonJobsPanel';

const API = '/api/admin/lessons';

type VersionDetail = {
  lesson: Omit<AdminLessonView, 'versions'>;
  version: AdminVersionView;
  issues: ScriptIssue[];
  reviews: AdminReviewView[];
  manifest: LessonManifest;
};

type Refusal = { detail: string; issues?: ScriptIssue[] };

/** How often an open version's sound links are renewed: well inside their life (LESSON_PREVIEW_LINK_SECONDS). */
const PREVIEW_RENEW_MS = 4 * 60_000;

/**
 * The same version, loaded again. A stored script never changes, so the player
 * keeps the script and timings it already has (a new object would send the
 * preview back to the first scene); the reviews, the status and the sound
 * links are the new ones.
 */
function sameVersionKept(prev: VersionDetail | null, next: VersionDetail): VersionDetail {
  if (!prev || prev.version.id !== next.version.id) return next;
  return {
    ...next,
    manifest: { ...next.manifest, script: prev.manifest.script, timings: prev.manifest.timings },
  };
}

async function readJson<T>(
  res: Response
): Promise<{ ok: true; body: T } | { ok: false; refusal: Refusal }> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok) return { ok: true, body: body as T };
  const raw = (body ?? {}) as { detail?: unknown; issues?: unknown };
  return {
    ok: false,
    refusal: {
      detail:
        typeof raw.detail === 'string' ? raw.detail : 'Something went wrong. Please try again.',
      issues: Array.isArray(raw.issues) ? (raw.issues as ScriptIssue[]) : undefined,
    },
  };
}

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  review: 'In review',
  approved: 'Approved',
  published: 'Published',
  superseded: 'Replaced',
  rejected: 'Rejected',
  retired: 'Retired',
};

function IssueList({ issues }: { issues: ScriptIssue[] }) {
  if (!issues.length) return null;
  return (
    <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto rounded-md border p-2 text-sm">
      {issues.map((issue, index) => (
        <li key={`${issue.path}-${issue.code}-${index}`}>
          <span
            className={
              issue.level === 'error'
                ? 'font-semibold text-red-600'
                : 'font-semibold text-amber-700 dark:text-amber-300'
            }
          >
            {issue.level === 'error' ? 'Error' : 'Warning'}
          </span>{' '}
          <code className="bg-muted rounded px-1">{issue.path}</code> {issue.message}
        </li>
      ))}
    </ul>
  );
}

export function LessonsConsole({ fontClassName }: { fontClassName?: string }) {
  const [lessons, setLessons] = useState<AdminLessonView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [jobsKey, setJobsKey] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<VersionDetail | null>(null);

  // Import form.
  const [source, setSource] = useState('');
  const [importIssues, setImportIssues] = useState<ScriptIssue[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadLessons = useCallback(async () => {
    const result = await readJson<{ lessons: AdminLessonView[] }>(
      await fetch(API, { credentials: 'include' })
    );
    if (result.ok) {
      setLessons(result.body.lessons);
      setError(null);
    } else {
      setError(result.refusal.detail);
    }
  }, []);

  const loadVersion = useCallback(async (versionId: string, quiet = false) => {
    try {
      const result = await readJson<VersionDetail>(
        await fetch(`${API}/versions/${versionId}`, { credentials: 'include' })
      );
      if (result.ok) setDetail((prev) => sameVersionKept(prev, result.body));
      else if (!quiet) toast.error(result.refusal.detail);
    } catch (error) {
      // A renewal that fails (offline for a moment) is tried again on the next tick.
      if (!quiet) toast.error(error instanceof Error ? error.message : 'Could not load the version.');
    }
  }, []);

  useEffect(() => {
    void loadLessons();
  }, [loadLessons]);

  useEffect(() => {
    if (selected) void loadVersion(selected);
  }, [selected, loadVersion]);

  // Renew the open version's sound links before they run out, and when the tab is looked at again.
  const voiced = detail !== null && detail.version.id === selected && Object.keys(detail.manifest.audio).length > 0;
  useEffect(() => {
    if (!selected || !voiced) return;
    const renew = () => void loadVersion(selected, true);
    const timer = setInterval(renew, PREVIEW_RENEW_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') renew();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [selected, voiced, loadVersion]);

  const post = useCallback(
    async (path: string, body?: unknown, method = 'POST'): Promise<boolean> => {
      setBusy(true);
      try {
        const result = await readJson<unknown>(
          await mutateJson(`${API}/${path}`, {
            method,
            body: body === undefined ? undefined : JSON.stringify(body),
          })
        );
        if (!result.ok) {
          toast.error(result.refusal.detail);
          return false;
        }
        await loadLessons();
        if (selected) await loadVersion(selected);
        return true;
      } finally {
        setBusy(false);
      }
    },
    [loadLessons, loadVersion, selected]
  );

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) setSource(await file.text());
  };

  const runImport = async () => {
    setImportError(null);
    setImportIssues([]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      setImportError('This is not valid JSON.');
      return;
    }
    // A file may hold the script on its own, or { script, timings } from the compile tool.
    const wrapped =
      parsed && typeof parsed === 'object' && 'script' in (parsed as Record<string, unknown>);
    setBusy(true);
    try {
      const result = await readJson<{
        version: AdminVersionView;
        warnings: ScriptIssue[];
        created: boolean;
      }>(
        await mutateJson(`${API}/import`, {
          method: 'POST',
          body: JSON.stringify(wrapped ? parsed : { script: parsed }),
        })
      );
      if (!result.ok) {
        setImportError(result.refusal.detail);
        setImportIssues(result.refusal.issues ?? []);
        return;
      }
      setImportIssues(result.body.warnings);
      setSource('');
      if (fileRef.current) fileRef.current.value = '';
      toast.success(
        result.body.created
          ? 'Lesson created. Its first version is in review.'
          : `Version ${result.body.version.version} is in review.`
      );
      await loadLessons();
      setSelected(result.body.version.id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <LessonJobsPanel refreshKey={jobsKey} onChanged={() => void loadLessons()} />

      <Section title="Import a lesson">
        <p className="text-muted-foreground mb-2 text-sm">
          Choose a Board Script file or paste its JSON. A script whose lesson id is already here
          becomes that lesson&apos;s next version.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            onChange={onFile}
            className={inputClass}
            aria-label="Board Script file"
          />
          <button
            type="button"
            className={buttonClass}
            disabled={busy || !source.trim()}
            onClick={runImport}
          >
            Check and import
          </button>
        </div>
        <textarea
          value={source}
          onChange={(event) => setSource(event.target.value)}
          rows={5}
          spellCheck={false}
          aria-label="Board Script JSON"
          placeholder='{ "schema_version": 1, "lesson_id": "…", … }'
          className={`${inputClass} mt-2 w-full font-mono`}
        />
        <ErrorLine error={importError} />
        <IssueList issues={importIssues} />
      </Section>

      <Section title="Lessons">
        <ErrorLine error={error} />
        <Table
          head={['Lesson', 'Class', 'Status', 'Access', 'Versions', '']}
          empty={lessons !== null && lessons.length === 0}
        >
          {(lessons ?? []).map((lesson) => (
            <tr key={lesson.id}>
              <Td>
                <span className="font-medium">{lesson.title}</span>
                <span className="text-muted-foreground block text-xs">
                  {lesson.chapterName} · {lesson.slug}
                </span>
              </Td>
              <Td>
                {lesson.classLevel} · {lesson.subject}
              </Td>
              <Td>{STATUS_LABEL[lesson.status] ?? lesson.status}</Td>
              <Td>
                <select
                  className={inputClass}
                  value={lesson.access}
                  disabled={busy}
                  aria-label={`Access for ${lesson.title}`}
                  onChange={(event) =>
                    void post(lesson.id, { access: event.target.value }, 'PATCH')
                  }
                >
                  <option value="free">Free</option>
                  <option value="premium">Premium</option>
                </select>
              </Td>
              <Td>
                <div className="flex flex-wrap gap-1">
                  {lesson.versions.map((version) => (
                    <button
                      key={version.id}
                      type="button"
                      className={selected === version.id ? buttonClass : ghostButtonClass}
                      // A draft has no script yet: its job is still running (see Jobs).
                      disabled={version.status === 'draft'}
                      title={version.status === 'draft' ? 'Being written or voiced; see Jobs below' : undefined}
                      onClick={() => setSelected(version.id)}
                    >
                      v{version.version} {version.lang === 'hi-Latn' ? 'Hinglish' : 'English'} ·{' '}
                      {STATUS_LABEL[version.status] ?? version.status}
                    </button>
                  ))}
                </div>
              </Td>
              <Td>
                {lesson.status === 'published' && (
                  <button
                    type="button"
                    className={ghostButtonClass}
                    disabled={busy}
                    onClick={() => void post(`${lesson.id}/retire`)}
                  >
                    Retire
                  </button>
                )}
                {lesson.status === 'retired' && (
                  <button
                    type="button"
                    className={ghostButtonClass}
                    disabled={busy}
                    onClick={() => void post(`${lesson.id}/restore`)}
                  >
                    Restore
                  </button>
                )}
              </Td>
            </tr>
          ))}
        </Table>
      </Section>

      {detail && selected === detail.version.id && (
        <VersionReview
          detail={detail}
          busy={busy}
          fontClassName={fontClassName}
          onAction={post}
          onJobStarted={() => setJobsKey((key) => key + 1)}
        />
      )}
    </div>
  );
}

function VersionReview({
  detail,
  busy,
  fontClassName,
  onAction,
  onJobStarted,
}: {
  detail: VersionDetail;
  busy: boolean;
  fontClassName?: string;
  onAction: (path: string, body?: unknown, method?: string) => Promise<boolean>;
  onJobStarted: () => void;
}) {
  const { version, manifest, reviews, issues } = detail;
  const timelines = useMemo(
    () => buildTimelines(manifest.script, manifest.timings),
    [manifest.script, manifest.timings]
  );
  const [beatId, setBeatId] = useState('');
  const [comment, setComment] = useState('');
  const openFlags = reviews.filter(
    (review) => review.kind === 'flag' && review.status === 'open'
  ).length;
  const beats = useMemo(
    () =>
      manifest.script.scenes.flatMap((scene) =>
        scene.beats.map((beat) => ({
          sceneId: scene.id,
          beatId: beat.id,
          text: parseSay(beat.say).text,
        }))
      ),
    [manifest]
  );

  const add = async (kind: 'comment' | 'flag') => {
    const beat = beats.find((entry) => entry.beatId === beatId);
    const ok = await onAction(`versions/${version.id}/comments`, {
      kind,
      comment,
      sceneId: beat?.sceneId,
      beatId: beat?.beatId,
    });
    if (ok) setComment('');
  };

  return (
    <Section
      title={`${detail.lesson.title} · v${version.version} · ${STATUS_LABEL[version.status] ?? version.status}`}
      actions={
        <div className="flex flex-wrap gap-2">
          {version.status === 'review' && (
            <button
              type="button"
              className={buttonClass}
              disabled={busy || openFlags > 0}
              onClick={() => void onAction(`versions/${version.id}/approve`)}
            >
              Approve
            </button>
          )}
          {version.status === 'approved' && (
            <button
              type="button"
              className={buttonClass}
              disabled={busy}
              onClick={() => void onAction(`versions/${version.id}/publish`)}
            >
              Publish to students
            </button>
          )}
          {(version.status === 'review' || version.status === 'approved') && (
            <button
              type="button"
              className={ghostButtonClass}
              disabled={busy}
              onClick={() => void onAction(`versions/${version.id}/reject`)}
            >
              Reject
            </button>
          )}
          <button
            type="button"
            className={ghostButtonClass}
            disabled={busy}
            title="Make a new version of this script with fresh narration"
            onClick={() => void onAction(`versions/${version.id}/revoice`).then((ok) => ok && onJobStarted())}
          >
            Voice it
          </button>
          {version.lang === 'en-IN' && (
            <button
              type="button"
              className={ghostButtonClass}
              disabled={busy}
              title="Translate the narration to Hinglish (the board stays) and voice it"
              onClick={() => void onAction(`versions/${version.id}/variant`, { lang: 'hi-Latn' }).then((ok) => ok && onJobStarted())}
            >
              Make Hinglish
            </button>
          )}
        </div>
      }
    >
      <p className="text-muted-foreground mb-3 text-sm">
        {formatLessonLength(version.durationMs)} · {manifest.script.scenes.length} scenes ·{' '}
        {version.scenesWithAudio > 0
          ? `${version.scenesWithAudio} scenes voiced`
          : 'no audio yet, plays on estimated timings'}
        {openFlags > 0
          ? ` · ${openFlags} open flag${openFlags === 1 ? '' : 's'} block approval`
          : ''}
      </p>

      <LessonPlayer
        key={version.id}
        script={manifest.script}
        timelines={timelines}
        audio={manifest.audio}
        fontClassName={fontClassName}
      />

      {issues.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-semibold">Warnings from the checks</h3>
          <IssueList issues={issues} />
        </div>
      )}

      <div className="mt-4">
        <h3 className="text-sm font-semibold">Review notes</h3>
        <div className="mt-2 flex flex-wrap items-start gap-2">
          <select
            className={`${inputClass} max-w-xs`}
            value={beatId}
            onChange={(event) => setBeatId(event.target.value)}
            aria-label="Beat this note is about"
          >
            <option value="">The whole lesson</option>
            {beats.map((beat) => (
              <option key={beat.beatId} value={beat.beatId}>
                {beat.beatId}: {beat.text.slice(0, 60)}
              </option>
            ))}
          </select>
          <textarea
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            rows={2}
            maxLength={2000}
            aria-label="Review note"
            placeholder="What should change?"
            className={`${inputClass} min-w-64 flex-1`}
          />
          <button
            type="button"
            className={ghostButtonClass}
            disabled={busy || !comment.trim()}
            onClick={() => void add('comment')}
          >
            Add note
          </button>
          <button
            type="button"
            className={ghostButtonClass}
            disabled={busy || !comment.trim()}
            onClick={() => void add('flag')}
          >
            Flag (blocks approval)
          </button>
        </div>
        <ul className="mt-3 space-y-2">
          {reviews.map((review) => (
            <li
              key={review.id}
              className="flex flex-wrap items-start gap-2 rounded-md border p-2 text-sm"
            >
              <span
                className={review.kind === 'flag' ? 'font-semibold text-red-600' : 'font-semibold'}
              >
                {review.kind === 'flag' ? 'Flag' : 'Note'}
              </span>
              {review.beatId && <code className="bg-muted rounded px-1">{review.beatId}</code>}
              <span
                className={`min-w-0 flex-1 ${review.status === 'resolved' ? 'text-muted-foreground line-through' : ''}`}
              >
                {review.comment}
              </span>
              {review.status === 'open' && (
                <button
                  type="button"
                  className={ghostButtonClass}
                  disabled={busy}
                  onClick={() => void onAction(`comments/${review.id}/resolve`)}
                >
                  Resolve
                </button>
              )}
            </li>
          ))}
          {reviews.length === 0 && <li className="text-muted-foreground text-sm">No notes yet.</li>}
        </ul>
      </div>
    </Section>
  );
}
