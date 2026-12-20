/**
 * Lesson explainer — the board and the player as components
 * (src/components/lesson/): what the board draws for a board state, the
 * concept-check card in each phase, and one jsdom run of the whole player
 * (reducer + clock + frame loop + board) on the fixture lesson.
 * allmd/LESSON_EXPLAINER_PLAN.md §13.
 */

import './_css-modules';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { JSDOM as JSDOMBase } from 'jsdom';

import {
  boardScriptSchema,
  findScene,
  type BoardScript,
  type Gate,
} from '../../src/lib/lesson/board-script';
import { boardAt, sceneMathSpans } from '../../src/lib/lesson/board-state';
import type { GateView } from '../../src/lib/lesson/player';
import { buildTimelines } from '../../src/lib/lesson/timeline';
import type { BoardHandle } from '../../src/features/lesson/useLessonPlayer';

// The bundled jsdom types only declare the html argument; the options are real.
const JSDOM = JSDOMBase as unknown as new (
  html: string,
  options: Record<string, unknown>
) => JSDOMBase;

const script: BoardScript = boardScriptSchema.parse(
  JSON.parse(
    readFileSync(
      join(
        process.cwd(),
        'src',
        'lib',
        'lesson',
        'schema',
        'fixtures',
        'projectile-two-motions.en.json'
      ),
      'utf8'
    )
  )
);
const timelines = buildTimelines(script);
const board = () => import('../../src/components/lesson/LessonBoard');
const player = () => import('../../src/components/lesson/LessonPlayer');

async function boardHtml(sceneId: string, tMs = Number.MAX_SAFE_INTEGER): Promise<string> {
  const { LessonBoard } = await board();
  const scene = findScene(script, sceneId);
  assert.ok(scene);
  const timeline = timelines[sceneId];
  return renderToStaticMarkup(
    createElement(LessonBoard, {
      layout: scene.layout,
      board: boardAt(timeline, Math.min(tMs, timeline.durationMs)),
      mathSpans: sceneMathSpans(timeline),
      getTime: () => timeline.durationMs,
      reducedMotion: false,
      handleRef: createRef<BoardHandle | null>(),
    })
  );
}

test('board: text, formulas with their highlight span, and the figure with named parts', async () => {
  const html = await boardHtml('s2');
  assert.match(html, /data-el="t2"[^>]*>Splitting the velocity</u);
  for (const id of ['a1', 'eq1', 'eq2', 'eq3', 'eq4', 'fig1'])
    assert.match(html, new RegExp(`data-el="${id}"`, 'u'));
  assert.match(html, /class="[^"]*katex/u);
  assert.match(html, /data-bs="s0"/u, 'the highlighted part of eq4 is marked');
  for (const part of ['u', 'ux', 'uy', 'angle'])
    assert.match(html, new RegExp(`data-part="${part}"`, 'u'));
  assert.doesNotMatch(html, /data-part="trajectory"/u, 'this scene keeps the trajectory off');
  assert.match(html, /layout_board_plus_figure/u);
  // Screen readers get the board as a plain list.
  assert.match(html, /<li>Launch velocity u<\/li>/u);
});

test('board: nothing is drawn before its time, and erased things are gone', async () => {
  const early = await boardHtml('s2', 10);
  assert.match(early, /data-el="t2"/u);
  assert.doesNotMatch(early, /data-el="eq1"/u);
  const s4 = await boardHtml('s4');
  assert.doesNotMatch(s4, /data-el="f1"/u);
  assert.match(s4, /data-part="max_height"/u);
});

test('board: digits use the UI face, and the two-column layout has both columns', async () => {
  const s1 = await boardHtml('s1');
  assert.match(s1, /<span class="num">20<\/span> m\/s at <span class="num">30<\/span>°/u);
  const s3 = await boardHtml('s3');
  assert.match(s3, /layout_two_column/u);
  assert.match(s3, /class="[^"]*side[^"]*"/u);
});

test('board: a re-issued diagram draws only its new parts', async () => {
  const html = await boardHtml('s2');
  // `u` was on the board before the components were switched on: no turn to wait for.
  const launch = html.match(/data-part="u"[\s\S]*?<\/g>/u)?.[0] ?? '';
  assert.match(launch, /data-s="-1"/u);
  const forward = html.match(/data-part="ux"[\s\S]*?<\/g>/u)?.[0] ?? '';
  assert.match(forward, /data-s="0"/u);
});

test('highlight shapes are repeatable and sized to their target', async () => {
  const { highlightPath } = await board();
  const box = { x: 100, y: 50, w: 200, h: 40 };
  assert.equal(highlightPath('circle', box, 7, 10), highlightPath('circle', box, 7, 10));
  assert.notEqual(highlightPath('circle', box, 7, 10), highlightPath('circle', box, 8, 10));
  assert.match(highlightPath('underline', box, 7, 10), /^M[\d.-]+ [\d.]+Q/u);
  assert.equal(highlightPath('box', box, 7, 10).split('L').length, 5);
});

const mcq = findScene(script, 's2')?.gate as Gate;
const numeric = findScene(script, 's4')?.gate as Gate;

async function gateHtml(gate: Gate, view: Partial<GateView>): Promise<string> {
  const { GateCard } = await player();
  return renderToStaticMarkup(
    createElement(GateCard, {
      gate,
      view: { sceneId: 's2', phase: 'ask', attempts: 0, chosen: null, ...view },
      onAnswer: () => undefined,
      onContinue: () => undefined,
    })
  );
}

test('concept check: asking, right, a first wrong answer and the final answer', async () => {
  const asking = await gateHtml(mcq, {});
  assert.equal((asking.match(/<button/gu) ?? []).length, 4, 'four options, no Continue yet');
  assert.doesNotMatch(asking, / disabled=""/u, 'options can be picked');
  for (const button of asking.match(/<button[^>]*>/gu) ?? [])
    assert.match(button, /min-h-12/u, '48 px targets');

  const right = await gateHtml(mcq, { phase: 'right', attempts: 1, chosen: 1 });
  assert.match(right, /Correct\./u);
  assert.match(right, />Continue</u);
  assert.match(right, /\(correct answer\)/u);

  const retry = await gateHtml(mcq, { phase: 'wrong_retry', attempts: 1, chosen: 0 });
  assert.match(retry, /Not quite\./u);
  assert.match(retry, />Show me</u);
  assert.equal((retry.match(/ disabled=""/gu) ?? []).length, 4, 'options lock once answered');
  assert.doesNotMatch(
    retry,
    /\(correct answer\)/u,
    'the answer is not given away before the retry'
  );
  assert.match(retry, /\(your answer\)/u);

  const final = await gateHtml(numeric, {
    sceneId: 's4',
    phase: 'wrong_final',
    attempts: 1,
    chosen: '2.5',
  });
  assert.match(final, /The answer is 3 s\./u);
  assert.match(final, /value="2.5"/u);
});

test('player (jsdom): loads paused, plays, writes on the board, pauses again', async () => {
  const dom = new JSDOM('<!doctype html><body><div id=root></div></body>', {
    pretendToBeVisual: true,
  });
  const g = globalThis as Record<string, unknown>;
  const win = dom.window as unknown as Record<string, unknown>;
  win.matchMedia = () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  g.window = dom.window;
  g.document = dom.window.document;
  g.HTMLElement = dom.window.HTMLElement;
  g.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
  g.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
  g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  g.IS_REACT_ACT_ENVIRONMENT = true;
  if (!('navigator' in g)) g.navigator = dom.window.navigator;

  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { LessonPlayer } = await player();
  const events: string[] = [];
  const root = createRoot(dom.window.document.getElementById('root')!);
  const doc = dom.window.document;
  const button = (name: string) =>
    [...doc.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === name);
  const settle = (ms: number) =>
    act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  try {
    await act(async () => {
      root.render(
        createElement(LessonPlayer, { script, onEvent: (event) => events.push(event.type) })
      );
    });
    assert.match(doc.body.textContent ?? '', /Projectile motion: two motions in one/u);
    assert.match(doc.body.textContent ?? '', /Part 1 of 6/u);
    assert.ok(button('Play'), 'starts paused');
    assert.ok(
      doc.querySelector('[data-el="t1"]'),
      'the title is due at 0 and is on the board while paused'
    );

    await act(async () => button('Play')!.click());
    await settle(120);
    assert.ok(button('Pause'), 'now playing');
    assert.match(
      doc.body.textContent ?? '',
      /Kick a football forward and up/u,
      'the caption follows the narration'
    );

    await act(async () => button('Pause')!.click());
    assert.ok(button('Play'));

    // The transcript jumps to a beat; a jump past an unanswered check stops at the check.
    await act(async () => button('Transcript')!.click());
    const later = [...doc.querySelectorAll('[aria-label="Transcript"] button')].find((b) =>
      /how far away does the ball land/u.test(b.textContent ?? '')
    );
    assert.ok(later);
    await act(async () => (later as HTMLButtonElement).click());
    assert.match(doc.body.textContent ?? '', /which part of the velocity is zero\?/u);
    assert.equal(doc.activeElement?.textContent, mcq.prompt, 'focus moves to the question');

    const option = [...doc.querySelectorAll('button')].find(
      (b) => b.textContent === 'The upward part'
    );
    await act(async () => option!.click());
    assert.match(doc.body.textContent ?? '', /Correct\./u);
    assert.deepEqual(events, ['gate_answer']);
  } finally {
    await act(async () => root.unmount());
  }
});

test('player (jsdom): a doubt pauses the lesson, Ori answers on the board, and the lesson goes on', async () => {
  const dom = new JSDOM('<!doctype html><body><div id=root></div></body>', {
    pretendToBeVisual: true,
    url: 'http://localhost/learn/projectile',
  });
  const g = globalThis as Record<string, unknown>;
  const win = dom.window as unknown as Record<string, unknown>;
  win.matchMedia = () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  g.window = dom.window;
  g.document = dom.window.document;
  g.HTMLElement = dom.window.HTMLElement;
  g.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
  g.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
  g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  g.IS_REACT_ACT_ENVIRONMENT = true;
  if (!('navigator' in g)) g.navigator = dom.window.navigator;
  dom.window.document.cookie = 'origin_csrf=test-token';

  // origin-ai's answer, as the proxy streams it.
  const frames = [
    { type: 'start', title: 'Why v_y is zero at the top', layout: 'full' },
    {
      type: 'beat',
      seq: 1,
      beat: {
        id: 'b1',
        say: "At the top the ball stops <mark name='m1'/>rising for a moment.",
        ops: [{ op: 'write', id: 'w1', at: 'start', text: 'At the top: vertical speed = 0' }],
      },
    },
    {
      type: 'beat',
      seq: 2,
      // Refers to an element that was never drawn: the browser drops it.
      beat: { id: 'b2', say: 'Look here.', ops: [{ op: 'erase', at: 'start', target: 'ghost' }] },
    },
    { type: 'final', tokens_used: 900, sessionId: 's', turnId: 't', chips: [], done: true },
    { type: 'done' },
  ];
  const requests: Array<{ url: string; body: Record<string, unknown>; csrf: string | null }> = [];
  const realFetch = g.fetch;
  g.fetch = async (url: string, init: RequestInit) => {
    requests.push({
      url: String(url),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      csrf: new Headers(init.headers).get('X-CSRF-Token'),
    });
    const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
    return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { LessonPlayer } = await player();
  const root = createRoot(dom.window.document.getElementById('root')!);
  const doc = dom.window.document;
  const button = (name: string) =>
    [...doc.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === name || b.textContent?.trim() === name
    );
  const settle = (ms: number) =>
    act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const versionId = '0b0e2c1e-1111-4111-8111-111111111111';

  try {
    await act(async () => {
      root.render(createElement(LessonPlayer, { script, doubts: { versionId } }));
    });
    assert.equal(button('Talk to Ori'), undefined, 'no mic unless voice is allowed');
    await act(async () => button('Play')!.click());
    await settle(60);
    assert.ok(button('Pause'), 'the lesson is playing');

    await act(async () => button('Ask a doubt')!.click());
    assert.ok(button('Play'), 'asking pauses the lesson');
    const box = doc.querySelector('textarea');
    assert.ok(box, 'the question box opens');

    const setValue = Object.getOwnPropertyDescriptor(
      dom.window.HTMLTextAreaElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      setValue.call(box, 'Why is the vertical speed zero at the top?');
      box!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await act(async () => button('Ask Ori')!.click());
    await settle(150);

    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/origin-ai\/explain\/doubt$/u);
    assert.equal(requests[0].csrf, 'test-token');
    assert.equal(requests[0].body.versionId, versionId);
    assert.equal(requests[0].body.sceneId, 's1');
    assert.equal(typeof requests[0].body.tMs, 'number');
    assert.equal(requests[0].body.question, 'Why is the vertical speed zero at the top?');
    assert.equal(Object.keys(requests[0].body).length, 4, 'only ids, a moment and the question');

    const text = doc.body.textContent ?? '';
    assert.match(text, /Answering your doubt/u);
    assert.match(text, /You asked:.*Why is the vertical speed zero at the top\?/u);
    assert.ok(doc.querySelector('[data-el="w1"]'), "Ori's answer is written on the board");
    assert.equal(doc.querySelector('[data-el="t1"]'), null, "the lesson's board is set aside");
    assert.match(text, /At the top the ball stops rising/u, 'captions follow the answer');

    await act(async () => button('Back to the lesson')!.click());
    assert.ok(button('Pause'), 'the lesson carries on from where it was');
    assert.ok(doc.querySelector('[data-el="t1"]'), "the lesson's board is back");

    await act(async () => {
      root.render(createElement(LessonPlayer, { script, doubts: { versionId, voice: true } }));
    });
    const mic = button('Talk to Ori');
    assert.ok(mic, 'the mic is offered when voice is allowed');
    assert.equal(mic!.getAttribute('aria-pressed'), 'false', 'and it starts off');
  } finally {
    await act(async () => root.unmount());
    g.fetch = realFetch;
  }
});
