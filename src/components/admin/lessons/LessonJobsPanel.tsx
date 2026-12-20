'use client';

/**
 * /admin/lessons — the authoring pipeline (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 3).
 *
 * "Write a lesson" starts a job that plans, writes, checks and voices a new
 * lesson for a syllabus chapter, of the length chosen. The finished version
 * arrives in review like an import, with any beats the checks were unsure
 * about already flagged. The table shows every job: where it is, when it last
 * reported, what it has cost, and why it stopped. A long lesson is written in
 * several parts; the job stays "Running" throughout.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { mutateJson } from '@/lib/csrf';
import type { AdminJobView } from '@/server/lessons/admin';

import { ErrorLine, Section, Table, Td, buttonClass, ghostButtonClass, inputClass } from '../now/ui';

const API = '/api/admin/lessons';

type Chapter = { key: string; name: string; classLevel: number; subject: string; hasBankChapters: boolean };
type JobsBody = { jobs: AdminJobView[]; workerConfigured: boolean; startedToday: number; dailyLimit: number };

const STATUS: Record<string, string> = {
  queued: 'Waiting',
  processing: 'Running',
  succeeded: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
const KIND: Record<string, string> = { generate: 'Write', revoice: 'Voice', variant: 'Hinglish' };
/** Lesson lengths, as src/server/lessons/jobs.ts LESSON_TARGET_MINUTES. */
const LENGTHS: Array<{ minutes: number; label: string }> = [
  { minutes: 8, label: 'About 8 minutes' },
  { minutes: 12, label: 'About 12 minutes' },
  { minutes: 20, label: 'About 20 minutes' },
  { minutes: 30, label: 'About 30 minutes' },
];
const DEFAULT_MINUTES = 12;
/** A running job that has said nothing for this long has probably lost its worker; the cron restarts it. */
const QUIET_MINUTES = 6;

function minutesSince(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  return Number.isFinite(then) ? Math.max(0, Math.floor((now - then) / 60_000)) : null;
}
const SUBJECT: Record<string, string> = { physics: 'Physics', chemistry: 'Chemistry', mathematics: 'Maths', biology: 'Biology' };

async function readDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: unknown };
    return typeof body.detail === 'string' ? body.detail : `Request failed (${res.status}).`;
  } catch {
    return `Request failed (${res.status}).`;
  }
}

/** Where a job is. A long lesson is written in parts, so a job between two parts still reads as running. */
function JobStatus({ job, now }: { job: AdminJobView; now: number }) {
  // Queued again after a run: between two parts of a long job, not waiting to start.
  const between = job.status === 'queued' && job.steps > 0;
  const live = job.status === 'processing' || between;
  const quiet = live ? minutesSince(job.updatedAt, now) : null;
  return (
    <>
      <span className={job.status === 'failed' ? 'font-medium text-red-600' : ''}>{between ? STATUS.processing : (STATUS[job.status] ?? job.status)}</span>
      {live && (
        <span className="text-muted-foreground block text-xs">
          {job.stage.replace(/_/gu, ' ')}
          {job.steps > 1 ? ` · part ${job.steps}` : ''}
        </span>
      )}
      {quiet !== null && quiet >= QUIET_MINUTES && (
        <span className="block text-xs text-amber-700 dark:text-amber-300">
          no report for {quiet} min; it restarts by itself from where it stopped
        </span>
      )}
      {job.attempts > 1 && <span className="text-muted-foreground block text-xs">attempt {job.attempts}</span>}
      {job.errorDetail && <span className="block max-w-sm text-xs text-red-600">{job.errorDetail}</span>}
    </>
  );
}

export function LessonJobsPanel({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [jobs, setJobs] = useState<JobsBody | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [chapterKey, setChapterKey] = useState('');
  const [title, setTitle] = useState('');
  const [focus, setFocus] = useState('');
  const [minutes, setMinutes] = useState(DEFAULT_MINUTES);
  const [now, setNow] = useState(() => Date.now());

  const loadJobs = useCallback(async () => {
    const res = await fetch(`${API}/jobs`, { credentials: 'include' });
    if (res.ok) {
      setJobs((await res.json()) as JobsBody);
      setNow(Date.now());
      setError(null);
    } else setError(await readDetail(res));
  }, []);

  useEffect(() => {
    void fetch(`${API}/chapters`, { credentials: 'include' })
      .then(async (res) => (res.ok ? ((await res.json()) as { chapters: Chapter[] }).chapters : []))
      .then(setChapters)
      .catch(() => setChapters([]));
  }, []);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs, refreshKey]);

  // While anything is waiting or running, look again every 10 s.
  const active = jobs?.jobs.some((job) => job.status === 'queued' || job.status === 'processing') ?? false;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      void loadJobs();
      onChanged();
    }, 10_000);
    return () => clearInterval(timer);
  }, [active, loadJobs, onChanged]);

  const grouped = useMemo(() => {
    const out = new Map<string, Chapter[]>();
    for (const chapter of chapters) {
      const key = `Class ${chapter.classLevel} · ${SUBJECT[chapter.subject] ?? chapter.subject}`;
      out.set(key, [...(out.get(key) ?? []), chapter]);
    }
    return [...out.entries()];
  }, [chapters]);

  const post = async (path: string, body?: unknown) => {
    setBusy(true);
    try {
      const res = await mutateJson(`${API}/${path}`, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
      if (!res.ok) {
        toast.error(await readDetail(res));
        return false;
      }
      await loadJobs();
      onChanged();
      return true;
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    const ok = await post('generate', { syllabusKey: chapterKey, title: title.trim() || undefined, focus: focus.trim() || undefined, minutes });
    if (ok) {
      toast.success('The lesson is being written. It will appear in review when it is ready.');
      setTitle('');
      setFocus('');
    }
  };

  return (
    <Section title="Write a lesson">
      <p className="text-muted-foreground mb-2 text-sm">
        Gemini plans and writes the lesson from the chapter&apos;s notes and stored solutions, the checks run, every number is
        re-computed, and it is voiced. The result comes back here in review with anything doubtful already flagged. You can
        leave this page: the job carries on, in several parts for a long lesson. A 30-minute lesson can take half an hour
        or more to write and voice.
      </p>
      {jobs && !jobs.workerConfigured && (
        <p role="status" className="mb-2 rounded-md border border-amber-400/60 bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
          The lesson worker is not connected (LESSON_WORKER_URL / LESSON_WORKER_TOKEN). Jobs wait in the queue until it is.
        </p>
      )}
      <div className="grid gap-2 md:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(0,3fr)_minmax(0,2fr)_auto]">
        <select className={inputClass} value={chapterKey} onChange={(event) => setChapterKey(event.target.value)} aria-label="Chapter">
          <option value="">Choose a chapter…</option>
          {grouped.map(([group, list]) => (
            <optgroup key={group} label={group}>
              {list.map((chapter) => (
                <option key={chapter.key} value={chapter.key}>
                  {chapter.name}
                  {chapter.hasBankChapters ? '' : ' (no question bank link)'}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <input className={inputClass} value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} placeholder="Title (optional)" aria-label="Lesson title" />
        <input className={inputClass} value={focus} onChange={(event) => setFocus(event.target.value)} maxLength={200} placeholder="What it should cover (optional)" aria-label="Lesson focus" />
        <select className={inputClass} value={minutes} onChange={(event) => setMinutes(Number(event.target.value))} aria-label="Lesson length">
          {LENGTHS.map((length) => (
            <option key={length.minutes} value={length.minutes}>
              {length.label}
            </option>
          ))}
        </select>
        <button type="button" className={buttonClass} disabled={busy || !chapterKey} onClick={() => void start()}>
          Write it
        </button>
      </div>

      <h3 className="mt-5 mb-2 text-sm font-semibold">
        Jobs {jobs ? <span className="text-muted-foreground font-normal">· {jobs.startedToday} of {jobs.dailyLimit} today</span> : null}
      </h3>
      <ErrorLine error={error} />
      <Table head={['Lesson', 'Job', 'Status', 'Spend', '']} empty={jobs !== null && jobs.jobs.length === 0}>
        {(jobs?.jobs ?? []).map((job) => (
          <tr key={job.id}>
            <Td>
              <span className="font-medium">{job.lessonTitle ?? 'Lesson'}</span>
              {job.version !== null && <span className="text-muted-foreground block text-xs">v{job.version}</span>}
            </Td>
            <Td>
              {KIND[job.kind] ?? job.kind}
              {job.lang === 'hi-Latn' ? ' · Hinglish' : ''}
              {job.targetMinutes !== null && <span className="text-muted-foreground block text-xs">about {job.targetMinutes} min</span>}
            </Td>
            <Td>
              <JobStatus job={job} now={now} />
            </Td>
            <Td className="text-xs tabular-nums">
              {(job.cost.inputTokens + job.cost.outputTokens).toLocaleString('en-IN')} tokens
              <span className="block">{job.cost.ttsCharacters.toLocaleString('en-IN')} voiced chars</span>
            </Td>
            <Td>
              {(job.status === 'queued' || job.status === 'processing') && (
                <button type="button" className={ghostButtonClass} disabled={busy} onClick={() => void post(`jobs/${job.id}/cancel`)}>
                  Cancel
                </button>
              )}
              {(job.status === 'failed' || job.status === 'cancelled') && (
                <button type="button" className={ghostButtonClass} disabled={busy} onClick={() => void post(`jobs/${job.id}/retry`)}>
                  Try again
                </button>
              )}
            </Td>
          </tr>
        ))}
      </Table>
    </Section>
  );
}
