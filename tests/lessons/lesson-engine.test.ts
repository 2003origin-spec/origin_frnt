/**
 * Lesson explainer — the pure engine (src/lib/lesson/timeline.ts,
 * board-state.ts, player.ts): timelines from estimated and real timings,
 * seek as replay, and every concept-check path through the player.
 * allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1, §13.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { boardScriptSchema, findScene, type BoardScript } from '../../src/lib/lesson/board-script';
import {
  EMPTY_BOARD,
  advanceBoard,
  boardAt,
  describeBoard,
  revealProgress,
  sceneMathSpans,
  writingElement,
} from '../../src/lib/lesson/board-state';
import {
  INITIAL_PLAYER_STATE,
  isCorrectAnswer,
  nextRate,
  playerReducer,
  scoreSummary,
  type PlayerAction,
  type PlayerState,
} from '../../src/lib/lesson/player';
import {
  BEAT_GAP_MS,
  beatAt,
  buildSceneTimeline,
  buildTimeMap,
  buildTimelines,
  estimateBeatTiming,
  lastDueIndex,
  locate,
  toGlobal,
} from '../../src/lib/lesson/timeline';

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
const scene = (id: string) => {
  const found = findScene(script, id);
  assert.ok(found, `scene ${id}`);
  return found;
};
const timelines = buildTimelines(script);

function run(actions: PlayerAction[], from: PlayerState = INITIAL_PLAYER_STATE): PlayerState {
  return actions.reduce(playerReducer, from);
}
const loaded = () => run([{ type: 'loaded', script }, { type: 'play' }]);

// ─── Timelines ──────────────────────────────────────────────────────────────

test('an estimated beat lasts as long as its narration takes, with marks by position', () => {
  const beat = scene('s2').beats[2];
  const timing = estimateBeatTiming(beat);
  assert.ok(timing.durationMs > 8000 && timing.durationMs < 16000, String(timing.durationMs));
  assert.ok(timing.marks.m1 > 0 && timing.marks.m1 < timing.durationMs);
  // A very short beat still gets a floor.
  assert.equal(estimateBeatTiming({ id: 'x', say: 'Yes.', ops: [] }).durationMs, 1200);
});

test('a timeline is sorted, beats do not overlap, and reveals fit their scene', () => {
  for (const timeline of Object.values(timelines)) {
    for (let i = 1; i < timeline.ops.length; i += 1) {
      assert.ok(timeline.ops[i].tMs >= timeline.ops[i - 1].tMs, `${timeline.sceneId} op ${i}`);
      assert.equal(timeline.ops[i].index, i);
    }
    for (let i = 1; i < timeline.beats.length; i += 1) {
      assert.ok(timeline.beats[i].startMs >= timeline.beats[i - 1].endMs + BEAT_GAP_MS);
    }
    for (const op of timeline.ops) assert.ok(op.tMs + op.revealMs <= timeline.durationMs);
  }
});

test('real TTS timings place ops at their marks', () => {
  const s2 = scene('s2');
  const timeline = buildSceneTimeline(s2, { s2b1: { durationMs: 6000, marks: { m1: 2500 } } });
  const diagram = timeline.ops.find((op) => op.op.op === 'diagram');
  assert.equal(diagram?.tMs, 2500);
  assert.equal(timeline.beats[0].endMs, 6000);
  // The second beat was not voiced, so it is estimated and starts after the gap.
  assert.equal(timeline.beats[1].startMs, 6000 + BEAT_GAP_MS);
});

test('start times from one-file-per-scene TTS place beats exactly, and never overlap', () => {
  const s2 = scene('s2');
  const timeline = buildSceneTimeline(s2, {
    s2b1: { startMs: 0, durationMs: 6000, marks: { m1: 2500 } },
    s2b2: { startMs: 6400, durationMs: 7000, marks: { m1: 3000 } },
    // A start that would overlap the previous beat is pushed to its end.
    s2b3: { startMs: 13000, durationMs: 5000, marks: {} },
  });
  assert.deepEqual(
    timeline.beats.slice(0, 3).map((b) => [b.id, b.startMs, b.endMs]),
    [
      ['s2b1', 0, 6000],
      ['s2b2', 6400, 13400],
      ['s2b3', 13400, 18400],
    ]
  );
  assert.equal(timeline.ops.find((op) => op.beatId === 's2b2' && op.op.op === 'diagram')?.tMs, 9400);
});

test('lastDueIndex and beatAt find the right place', () => {
  const timeline = timelines.s2;
  assert.equal(lastDueIndex(timeline.ops, -1), -1);
  assert.equal(lastDueIndex(timeline.ops, 0), 0);
  assert.equal(lastDueIndex(timeline.ops, timeline.durationMs), timeline.ops.length - 1);
  const third = timeline.ops[3];
  assert.equal(lastDueIndex(timeline.ops, third.tMs - 1) < 3, true);
  assert.equal(beatAt(timeline.beats, timeline.beats[2].startMs + 10)?.id, 's2b3');
  assert.equal(beatAt(timeline.beats, timeline.beats[2].endMs + 10)?.id, 's2b3');
  assert.equal(beatAt(timeline.beats, -5), null);
});

test('the seek bar covers main scenes only', () => {
  const map = buildTimeMap(script, timelines);
  assert.deepEqual(
    map.scenes.map((s) => s.sceneId),
    ['s1', 's2', 's3', 's4', 's5', 's6']
  );
  assert.deepEqual(locate(map, 0), { sceneId: 's1', tMs: 0 });
  const intoS2 = map.scenes[1].startMs + 1234;
  assert.deepEqual(locate(map, intoS2), { sceneId: 's2', tMs: 1234 });
  assert.equal(toGlobal(map, 's2', 1234), intoS2);
  assert.equal(toGlobal(map, 's2r', 0), null);
  assert.equal(locate(map, map.totalMs + 99999)?.sceneId, 's6');
});

// ─── Board state ────────────────────────────────────────────────────────────

test('seeking is a replay: the board at t is the same however you get there', () => {
  for (const timeline of Object.values(timelines)) {
    let stepped = EMPTY_BOARD;
    for (let t = 0; t <= timeline.durationMs; t += 700) {
      stepped = advanceBoard(stepped, timeline, t);
      assert.deepEqual(stepped, boardAt(timeline, t), `${timeline.sceneId} at ${t}`);
    }
  }
});

test('clear and erase remove elements and the highlights on them', () => {
  const s1 = timelines.s1;
  const beforeClear = s1.ops.find((op) => op.op.op === 'clear');
  assert.ok(beforeClear);
  const before = boardAt(s1, beforeClear.tMs - 1);
  assert.ok(before.elements.some((el) => el.id === 'c2'));
  assert.equal(before.highlights.length, 1);
  const after = boardAt(s1, beforeClear.tMs);
  assert.deepEqual(
    after.elements.map((el) => el.id),
    ['t1', 'g0']
  );
  assert.equal(after.highlights.length, 0);

  const s4 = timelines.s4;
  const end = boardAt(s4, s4.durationMs);
  assert.equal(
    end.elements.some((el) => el.id === 'f1'),
    false
  );
});

test('writing an id again replaces the element where it stands', () => {
  const s2 = timelines.s2;
  const end = boardAt(s2, s2.durationMs);
  const figures = end.elements.filter((el) => el.id === 'fig1');
  assert.equal(figures.length, 1);
  assert.equal(
    figures[0].op.op === 'diagram' &&
      figures[0].op.template === 'projectile' &&
      figures[0].op.params.show_components,
    true
  );
  assert.equal(end.elements[1].id, 'fig1');
});

test('reveal progress, the element being written, spans and the plain-text board', () => {
  assert.equal(revealProgress({ shownAtMs: 1000, revealMs: 500 }, 900), 0);
  assert.equal(revealProgress({ shownAtMs: 1000, revealMs: 500 }, 1250), 0.5);
  assert.equal(revealProgress({ shownAtMs: 1000, revealMs: 0 }, 1000), 1);

  const s2 = timelines.s2;
  const eq1 = s2.ops.find((op) => 'id' in op.op && op.op.id === 'eq1');
  assert.ok(eq1);
  assert.equal(writingElement(boardAt(s2, eq1.tMs + 50), eq1.tMs + 50)?.id, 'eq1');
  assert.deepEqual(sceneMathSpans(s2), { eq4: ['10\\ \\text{m/s}'] });

  const summary = describeBoard(boardAt(s2, s2.durationMs));
  assert.deepEqual(
    summary.map((item) => item.id),
    ['t2', 'fig1', 'a1', 'eq1', 'eq2', 'eq3', 'eq4']
  );
  assert.equal(summary[1].text, 'projectile diagram');
});

// ─── Player ─────────────────────────────────────────────────────────────────

test('loading cues the first scene; scenes without a check run on', () => {
  const start = run([{ type: 'loaded', script }]);
  assert.equal(start.status, 'paused');
  assert.equal(start.sceneId, 's1');
  assert.deepEqual(start.order, ['s1', 's2', 's3', 's4', 's5', 's6']);
  const next = run([{ type: 'play' }, { type: 'sceneEnded' }], start);
  assert.equal(next.sceneId, 's2');
  assert.equal(next.status, 'playing');
  assert.equal(next.seek?.sceneId, 's2');
  assert.ok((next.seek?.nonce ?? 0) > (start.seek?.nonce ?? 0));
});

test('a right answer affirms and moves on', () => {
  const asked = run([{ type: 'sceneEnded' }, { type: 'sceneEnded' }], loaded());
  assert.equal(asked.status, 'gate');
  assert.equal(asked.gate?.sceneId, 's2');
  const right = run([{ type: 'answer', value: 1 }], asked);
  assert.equal(right.gate?.phase, 'right');
  assert.deepEqual(right.results.s2, { correct: true, attempts: 1 });
  const on = run([{ type: 'continue' }], right);
  assert.equal(on.sceneId, 's3');
  assert.equal(on.status, 'playing');
  assert.equal(on.gate, null);
});

test('a first wrong answer plays remediation, then asks again', () => {
  const asked = run([{ type: 'sceneEnded' }, { type: 'sceneEnded' }], loaded());
  const wrong = run([{ type: 'answer', value: 0 }], asked);
  assert.equal(wrong.gate?.phase, 'wrong_retry');
  assert.equal(wrong.results.s2, undefined, 'not final yet');
  const remediating = run([{ type: 'continue' }], wrong);
  assert.equal(remediating.sceneId, 's2r');
  assert.equal(remediating.status, 'playing');
  const again = run([{ type: 'sceneEnded' }], remediating);
  assert.equal(again.status, 'gate');
  assert.equal(again.gate?.phase, 'ask');
  assert.equal(again.gate?.attempts, 1);
  assert.equal(again.remediation, null);

  const rightSecond = run([{ type: 'answer', value: 1 }, { type: 'continue' }], again);
  assert.deepEqual(rightSecond.results.s2, { correct: true, attempts: 2 });
  assert.equal(rightSecond.sceneId, 's3');

  const wrongTwice = run([{ type: 'answer', value: 2 }], again);
  assert.equal(wrongTwice.gate?.phase, 'wrong_final');
  assert.deepEqual(wrongTwice.results.s2, { correct: false, attempts: 2 });
  assert.equal(run([{ type: 'continue' }], wrongTwice).sceneId, 's3');
});

test('a check with no remediation shows the answer after one wrong try', () => {
  const atS4 = run(
    [
      { type: 'sceneEnded' },
      { type: 'sceneEnded' },
      { type: 'answer', value: 1 },
      { type: 'continue' },
      { type: 'sceneEnded' },
      { type: 'sceneEnded' },
    ],
    loaded()
  );
  assert.equal(atS4.gate?.sceneId, 's4');
  const wrong = run([{ type: 'answer', value: '2,5' }], atS4);
  assert.equal(wrong.gate?.phase, 'wrong_final');
  assert.equal(
    run([{ type: 'answer', value: '3' }], wrong).gate?.phase,
    'wrong_final',
    'no second answer'
  );
});

test('numeric answers use the tolerance and accept a decimal comma', () => {
  const gate = scene('s4').gate;
  assert.ok(gate && gate.type === 'numeric');
  assert.equal(isCorrectAnswer(gate, '3'), true);
  assert.equal(isCorrectAnswer(gate, ' 3,04 '), true);
  assert.equal(isCorrectAnswer(gate, '3.06'), false);
  assert.equal(isCorrectAnswer(gate, 'three'), false);
  const mcq = scene('s2').gate;
  assert.ok(mcq);
  assert.equal(isCorrectAnswer(mcq, '1'), false, 'an option is chosen by index, not typed');
});

test('seeking forward stops at a check that has not been answered', () => {
  const blocked = run([{ type: 'goto', sceneId: 's5', tMs: 4000 }], loaded());
  assert.equal(blocked.status, 'gate');
  assert.equal(blocked.gate?.sceneId, 's2');
  assert.equal(blocked.sceneId, 's2');

  const back = run([{ type: 'goto', sceneId: 's1', tMs: 2000 }], blocked);
  assert.equal(back.sceneId, 's1');
  assert.equal(back.gate, null);
  assert.equal(back.seek?.tMs, 2000);

  const within = run([{ type: 'goto', sceneId: 's2', tMs: 9000 }], loaded());
  assert.equal(within.sceneId, 's2');
  assert.equal(within.status, 'playing');
});

test('the lesson ends after the last scene; play starts it again', () => {
  let state = loaded();
  const answers: Record<string, number | string> = { s2: 1, s4: '3', s5: 1 };
  for (let guard = 0; guard < 40 && state.status !== 'ended'; guard += 1) {
    if (state.status === 'gate' && state.gate) {
      state = run(
        [{ type: 'answer', value: answers[state.gate.sceneId] }, { type: 'continue' }],
        state
      );
    } else {
      state = run([{ type: 'sceneEnded' }], state);
    }
  }
  assert.equal(state.status, 'ended');
  assert.deepEqual(scoreSummary(state), { right: 3, total: 3 });
  const replay = run([{ type: 'play' }], state);
  assert.equal(replay.sceneId, 's1');
  assert.equal(replay.status, 'playing');
  assert.deepEqual(scoreSummary(replay), { right: 3, total: 3 }, 'finished checks stay finished');
  assert.deepEqual(scoreSummary(run([{ type: 'restart' }], state)), { right: 0, total: 3 });
});

test('resume, pause, rate and captions', () => {
  const resumed = run([{ type: 'loaded', script, resume: { sceneId: 's3', tMs: 5000 } }]);
  assert.equal(resumed.sceneId, 's3');
  assert.equal(resumed.seek?.tMs, 5000);
  const unknown = run([{ type: 'loaded', script, resume: { sceneId: 's2r', tMs: 5 } }]);
  assert.equal(unknown.sceneId, 's1', 'a remediation scene is not a place to resume');

  const paused = run([{ type: 'toggle' }], loaded());
  assert.equal(paused.status, 'paused');
  assert.equal(run([{ type: 'toggle' }], paused).status, 'playing');
  assert.equal(
    run([{ type: 'sceneEnded' }], { ...paused, status: 'gate' }).status,
    'gate',
    'no scene end while asking'
  );

  assert.equal(nextRate(1), 1.25);
  assert.equal(nextRate(2), 0.75);
  const fast = run([{ type: 'setRate', rate: 1.5 }, { type: 'toggleCaptions' }], loaded());
  assert.equal(fast.rate, 1.5);
  assert.equal(fast.captions, false);
  const reloaded = run([{ type: 'loaded', script }], fast);
  assert.equal(reloaded.rate, 1.5, 'preferences survive a reload of the lesson');
});
