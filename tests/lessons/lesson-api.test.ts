/**
 * Lesson explainer — what the lessons API accepts (src/lib/lesson/lesson-api.ts),
 * which narration keys the server will sign, the route policy for the new
 * surfaces, and the catalog's grouping and card text.
 * allmd/LESSON_EXPLAINER_PLAN.md §6, §8, §13.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { groupLessons, lessonCardStatus } from '../../src/components/lesson/LessonCatalog';
import { ALL_FLAG_KEYS, isFeatureEnabled } from '../../src/lib/feature-flags';
import {
  LESSON_EVENTS_PER_REQUEST,
  formatLessonLength,
  isLessonAudioKey,
  lessonAudioPrefix,
  parseEventsInput,
  parseProgressInput,
  type LessonSummary,
} from '../../src/lib/lesson/lesson-api';
import { FLAG_KILL_PREFIXES } from '../../src/server/incidents';
import {
  PUBLIC_API_PATHS,
  getApiRoutePolicy,
  getAppRoutePolicy,
} from '../../src/server/route-policy';
import { HANDLER_LIMITED_MUTATION_PREFIXES } from '../../src/server/shared-mutation-limit';

const VERSION = '0b0e2c1e-1111-4111-8111-111111111111';
const EVENT = '0b0e2c1e-2222-4222-8222-222222222222';

test('progress: a whole, bounded position on a real version', () => {
  const good = { versionId: VERSION, lang: 'en-IN', sceneId: 's2', tMs: 1200, furthestMs: 90_000 };
  const parsed = parseProgressInput(good);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.completed, false);
  assert.equal(parseProgressInput({ ...good, completed: true }).ok, true);

  for (const bad of [
    null,
    [],
    { ...good, versionId: 'nope' },
    { ...good, lang: 'fr-FR' },
    { ...good, sceneId: 'S2; DROP' },
    { ...good, tMs: -1 },
    { ...good, tMs: 1.5 },
    { ...good, furthestMs: 99_999_999 },
    { ...good, completed: 'yes' },
  ]) {
    assert.equal(parseProgressInput(bad).ok, false, JSON.stringify(bad));
  }
});

test('events: only the kinds a browser may report, each with its own payload', () => {
  const wrap = (events: unknown[]) => parseEventsInput({ versionId: VERSION, events });
  assert.equal(
    wrap([
      { id: EVENT, kind: 'gate_answer', sceneId: 's2', payload: { correct: true, attempts: 1 } },
    ]).ok,
    true
  );
  assert.equal(wrap([{ id: EVENT, kind: 'complete', payload: { right: 2, total: 3 } }]).ok, true);
  assert.equal(
    wrap([{ id: EVENT, kind: 'feedback', payload: { rating: 4, text: '  clear  ' } }]).ok,
    true
  );

  assert.equal(
    wrap([{ id: EVENT, kind: 'doubt', payload: {} }]).ok,
    false,
    'doubt rows are written by the server'
  );
  assert.equal(
    wrap([{ id: EVENT, kind: 'gate_answer', payload: { correct: true, attempts: 1 } }]).ok,
    false,
    'needs its scene'
  );
  assert.equal(
    wrap([
      { id: EVENT, kind: 'gate_answer', sceneId: 's2', payload: { correct: 'yes', attempts: 1 } },
    ]).ok,
    false
  );
  assert.equal(
    wrap([
      { id: EVENT, kind: 'gate_answer', sceneId: 's2', payload: { correct: true, attempts: 0 } },
    ]).ok,
    false
  );
  assert.equal(wrap([{ id: EVENT, kind: 'complete', payload: { right: 4, total: 3 } }]).ok, false);
  assert.equal(wrap([{ id: EVENT, kind: 'feedback', payload: { rating: 9, text: '' } }]).ok, false);
  assert.equal(
    wrap([{ id: 'not-a-uuid', kind: 'complete', payload: { right: 0, total: 0 } }]).ok,
    false
  );
  assert.equal(wrap([]).ok, false);
  assert.equal(
    wrap(
      Array.from({ length: LESSON_EVENTS_PER_REQUEST + 1 }, () => ({
        id: EVENT,
        kind: 'complete',
        payload: { right: 0, total: 0 },
      }))
    ).ok,
    false
  );
  assert.equal(parseEventsInput({ versionId: 'x', events: [{}] }).ok, false);

  // Extra fields in a payload are dropped, not stored.
  const trimmed = wrap([
    {
      id: EVENT,
      kind: 'feedback',
      sceneId: 's1',
      payload: { rating: 5, text: ' good ', extra: 'x'.repeat(5000) },
    },
  ]);
  assert.equal(trimmed.ok, true);
  if (trimmed.ok) assert.deepEqual(trimmed.value.events[0].payload, { rating: 5, text: 'good' });
});

test("the server signs a narration key only under the version's own prefix", () => {
  const prefix = lessonAudioPrefix(VERSION, 2, 'en-IN');
  assert.equal(prefix, `lessons/${VERSION}/v2/en-IN/audio/`);
  assert.equal(isLessonAudioKey(`${prefix}s1.m4a`, prefix), true);
  assert.equal(isLessonAudioKey(`${prefix}../../music/tracks/x.m4a`, prefix), false);
  assert.equal(isLessonAudioKey(`${prefix}s1.mp3`, prefix), true, 'Google TTS writes MP3');
  assert.equal(isLessonAudioKey(`${prefix}s1.wav`, prefix), false);
  assert.equal(isLessonAudioKey(`${prefix}s1.mp3.html`, prefix), false);
  assert.equal(
    isLessonAudioKey(`lessons/${VERSION}/v3/en-IN/audio/s1.m4a`, prefix),
    false,
    "another version's file"
  );
  assert.equal(isLessonAudioKey('music/tracks/a.m4a', prefix), false);
  assert.equal(isLessonAudioKey(undefined, prefix), false);
});

test('lesson lengths read naturally', () => {
  assert.equal(formatLessonLength(45_000), '45 s');
  assert.equal(formatLessonLength(422_000), '7 min');
});

test('lessons: flag ships dark in production, on in development', () => {
  assert.ok(ALL_FLAG_KEYS.includes('lessons'));
  const env = process.env as Record<string, string | undefined>;
  const before = { node: env.NODE_ENV, flag: env.TEACHER_LAUNCH_LESSONS };
  try {
    delete env.TEACHER_LAUNCH_LESSONS;
    env.NODE_ENV = 'production';
    assert.equal(isFeatureEnabled('lessons'), false);
    env.NODE_ENV = 'development';
    assert.equal(isFeatureEnabled('lessons'), true);
    env.NODE_ENV = 'production';
    env.TEACHER_LAUNCH_LESSONS = '1';
    assert.equal(isFeatureEnabled('lessons'), true);
  } finally {
    env.NODE_ENV = before.node;
    if (before.flag === undefined) delete env.TEACHER_LAUNCH_LESSONS;
    else env.TEACHER_LAUNCH_LESSONS = before.flag;
  }
});

test('lessons: student API and pages authenticated, admin API and page admin-gated, never public', () => {
  for (const path of [
    '/api/lessons',
    '/api/lessons/projectile-two-motions',
    `/api/lessons/${VERSION}/progress`,
    `/api/lessons/${VERSION}/events`,
  ]) {
    assert.equal(getApiRoutePolicy(path).kind, 'authenticated', path);
  }
  assert.notEqual(getApiRoutePolicy('/api/admin/lessons/import').kind, 'public');
  assert.notEqual(
    getApiRoutePolicy(`/api/admin/lessons/versions/${VERSION}/publish`).kind,
    'public'
  );
  assert.equal(
    getApiRoutePolicy('/api/admin/lessons').kind,
    getApiRoutePolicy('/api/admin/music').kind
  );
  // One exception, an exact path: the lesson worker's callbacks, which carry their own bearer token.
  assert.deepEqual(
    (PUBLIC_API_PATHS as readonly string[]).filter((p) => p.includes('lessons')),
    ['/api/internal/lessons/worker']
  );
  assert.notEqual(getApiRoutePolicy('/api/internal/lessons/drain').kind, 'public');
  assert.notEqual(getApiRoutePolicy('/api/internal/lessons/worker/extra').kind, 'public');
  assert.equal(getAppRoutePolicy('/learn').kind, 'authenticated');
  assert.equal(getAppRoutePolicy('/learn/projectile-two-motions').kind, 'authenticated');
  assert.equal(getAppRoutePolicy('/admin/lessons').kind, getAppRoutePolicy('/admin/music').kind);
});

test('lessons: the kill switch covers the student API, and writes are budgeted in the handler', () => {
  assert.deepEqual(FLAG_KILL_PREFIXES.lessons, ['/api/lessons']);
  assert.ok((HANDLER_LIMITED_MUTATION_PREFIXES as readonly string[]).includes('/api/lessons/'));
});

const card = (over: Partial<LessonSummary>): LessonSummary => ({
  id: VERSION,
  slug: 'a',
  title: 'A',
  classLevel: 11,
  subject: 'physics',
  syllabusKey: 'c11.physics.motion-in-a-plane',
  chapterName: 'Motion in a Plane',
  examTags: [],
  access: 'free',
  locked: false,
  durationMs: 420_000,
  langs: ['en-IN'],
  progress: null,
  ...over,
});

test('catalog: cards say where the student is, and lessons group by class, subject and chapter', () => {
  assert.equal(lessonCardStatus(card({})), '7 min');
  assert.equal(lessonCardStatus(card({ locked: true })), 'Premium');
  assert.equal(
    lessonCardStatus(
      card({
        progress: { lang: 'en-IN', sceneId: 's2', tMs: 0, furthestMs: 210_000, completed: false },
      })
    ),
    'Continue · 50% watched'
  );
  assert.equal(
    lessonCardStatus(
      card({
        progress: { lang: 'en-IN', sceneId: 's6', tMs: 0, furthestMs: 420_000, completed: true },
      })
    ),
    'Completed'
  );

  const groups = groupLessons([
    card({ id: '1', title: 'One' }),
    card({ id: '2', title: 'Two' }),
    card({ id: '3', title: 'Three', chapterName: 'Laws of Motion' }),
    card({ id: '4', title: 'Four', subject: 'chemistry', chapterName: 'Mole Concept' }),
  ]);
  assert.deepEqual(
    groups.map((g) => g.heading),
    ['Class 11 · Physics', 'Class 11 · Chemistry']
  );
  assert.deepEqual(
    groups[0].chapters.map((c) => [c.name, c.lessons.length]),
    [
      ['Motion in a Plane', 2],
      ['Laws of Motion', 1],
    ]
  );
});

test('the sidebar lists Lessons right after AI Explainer, behind the flag, and lights up on /learn', () => {
  const source = readFileSync(join(process.cwd(), 'src/components/layout/Navbar.tsx'), 'utf8');
  const navItems = source.slice(source.indexOf('const navItems'), source.indexOf('const isActive'));
  const explainer = navItems.indexOf("label: 'AI Explainer'");
  const lessons = navItems.indexOf("lessonsShown ? [{ label: 'Lessons'");
  assert.ok(explainer > 0 && lessons > explainer, 'Lessons sits in the sidebar, after AI Explainer');
  assert.ok(lessons < navItems.indexOf("label: 'Tests'"), 'and before Tests');
  // lessonsShown is the lessons flag, and never inside the app shell.
  assert.match(source, /const lessonsShown = Boolean\(lessonsEnabled\) && !inNativeApp;/u);
  assert.match(source, /item\.view === 'lessons' && \(currentViewValue === 'learn' \|\| currentViewValue\.startsWith\('learn\/'\)\)/u);
});

test('the Lessons page offers Ask mode only once it is on', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createElement } = await import('react');
  const { LessonCatalog } = await import('../../src/components/lesson/LessonCatalog');
  const on = renderToStaticMarkup(createElement(LessonCatalog, { askEnabled: true }));
  assert.match(on, /href="\/learn\/ask"/u);
  assert.match(on, /Explain on board/u);
  const off = renderToStaticMarkup(createElement(LessonCatalog, { askEnabled: false }));
  assert.doesNotMatch(off, /\/learn\/ask/u);
  assert.doesNotMatch(renderToStaticMarkup(createElement(LessonCatalog)), /\/learn\/ask/u);
});
