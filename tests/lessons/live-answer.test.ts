/**
 * Lesson explainer — live board answers in the browser
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4): every streamed beat is checked
 * with the site's own rules before it is drawn, the answer's clock waits for
 * beats that have not arrived and plays each beat's sound on its turn, and the
 * event stream is read across arbitrary chunk boundaries.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { boardScriptSchema, findScene, type BoardScript } from '../../src/lib/lesson/board-script';
import { boardAt } from '../../src/lib/lesson/board-state';
import {
  addLiveBeat,
  emptyAnswer,
  liveSegments,
  playableUntil,
  type LiveAnswer,
} from '../../src/lib/lesson/live-answer';
import { readEvents } from '../../src/features/lesson/explain-client';
import { LiveAnswerClock, silentWav, type ClockAudio } from '../../src/features/lesson/live-clock';

const script: BoardScript = boardScriptSchema.parse(
  JSON.parse(
    readFileSync(
      join(process.cwd(), 'src/lib/lesson/schema/fixtures/projectile-two-motions.en.json'),
      'utf8'
    )
  )
);
const s2 = findScene(script, 's2')!;
const beats = s2.beats.map((beat, index) => ({ ...beat, id: `b${index + 1}`, claims: undefined }));
const clean = (beat: (typeof beats)[number]) => {
  const { claims: _claims, ...rest } = beat;
  void _claims;
  return rest;
};

function stream(answer: LiveAnswer, list: unknown[]): LiveAnswer {
  let current = answer;
  for (const [index, beat] of list.entries()) current = addLiveBeat(current, { seq: index + 1, beat }).answer;
  return current;
}

test('live answer: beats that pass are drawn; a bad one is dropped and later beats still come', () => {
  let answer = emptyAnswer('Two motions at once', s2.layout);
  assert.equal(answer.layout, s2.layout);
  assert.equal(answer.timeline.durationMs > 0, true);

  const first = addLiveBeat(answer, { seq: 1, beat: clean(beats[0]) });
  assert.equal(first.accepted, true);
  answer = first.answer;

  // Raw HTML in the narration, an op type outside the schema, a target never drawn.
  for (const bad of [
    { ...clean(beats[1]), say: 'Look <b>here</b>.' },
    { id: 'bx', say: 'Hello.', ops: [{ op: 'html', at: 'start', html: '<img src=x>' }] },
    { id: 'by', say: 'Look.', ops: [{ op: 'highlight', at: 'start', target: 'nothing', style: 'box' }] },
    { id: 'bz', say: 'x', ops: [{ op: 'write', id: 'Bad Id', at: 'start', text: 'x' }] },
  ]) {
    const result = addLiveBeat(answer, { seq: 2, beat: bad });
    assert.equal(result.accepted, false, JSON.stringify(bad));
    assert.ok(result.answer.lastIssues.length > 0);
    answer = result.answer;
  }
  assert.equal(answer.dropped, 4);

  answer = addLiveBeat(answer, { seq: 2, beat: clean(beats[1]) }).answer;
  assert.deepEqual(
    answer.scene.beats.map((b) => b.id),
    ['b1', 'b2']
  );
  // The board at the end shows what both beats wrote, exactly as a lesson scene would.
  const drawn = boardAt(answer.timeline, Number.MAX_SAFE_INTEGER).elements.map((e) => e.id);
  assert.ok(drawn.length > 0);
});

test('live answer: TTS timing places beats; without sound the estimate is used', () => {
  let answer = emptyAnswer('', 'full');
  answer = addLiveBeat(answer, {
    seq: 1,
    beat: clean({ ...beats[0], ops: [] }),
    audio: { data: 'AAAA', mimeType: 'audio/mpeg', durationMs: 3000 },
    timing: { durationMs: 3000, marks: { m1: 1000, bogus: 5, m2: -4 } as Record<string, number> },
  }).answer;
  assert.equal(answer.timing.b1.durationMs, 3000);
  assert.deepEqual(answer.timing.b1.marks, { m1: 1000 }, 'only well-formed marks are kept');
  assert.ok(answer.audio.b1);

  // Timing with no sound is ignored: the beat is estimated from its text.
  answer = addLiveBeat(answer, {
    seq: 2,
    beat: clean({ ...beats[1], ops: [] }),
    timing: { durationMs: 99, marks: {} },
  }).answer;
  assert.notEqual(answer.timing.b2.durationMs, 99);
  assert.equal(answer.audio.b2, undefined);

  const [one, two] = answer.timeline.beats;
  assert.equal(one.startMs, 0);
  assert.equal(one.endMs, 3000);
  assert.ok(two.startMs > one.endMs, 'beats never overlap');

  // While more may come the clock stops at the last narration; once complete it runs to the end.
  assert.equal(playableUntil(answer, false), two.endMs);
  assert.equal(playableUntil(answer, true), answer.timeline.durationMs);
  assert.deepEqual(
    liveSegments(answer).map((s) => s.beatId),
    ['b1', 'b2']
  );
  assert.equal(playableUntil(emptyAnswer('', 'full'), false), 0);
});

test('live answer: an unknown layout falls back to full', () => {
  assert.equal(emptyAnswer('t', 'sideways').layout, 'full');
  assert.equal(stream(emptyAnswer('t', 'full'), []).scene.beats.length, 0);
});

class FakeAudio implements ClockAudio {
  src = '';
  currentTime = 0;
  playbackRate = 1;
  plays: string[] = [];
  paused = true;
  async play() {
    this.plays.push(this.src);
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  removeAttribute() {
    this.src = '';
  }
  load() {}
}

test('live clock: runs to the limit, waits there, and goes on when the next beat lands', () => {
  let now = 0;
  const audio = new FakeAudio();
  const clock = new LiveAnswerClock(() => now, audio);
  clock.update([{ beatId: 'b1', startMs: 0, endMs: 2000, audioUrl: 'blob:1' }], 2000);
  assert.equal(clock.now(), 0, 'paused until played');
  clock.play();
  now = 1500;
  assert.equal(clock.now(), 1500);
  now = 5000;
  assert.equal(clock.now(), 2000, 'held at the end of what has arrived');
  assert.equal(clock.waiting(), true);

  // The next beat arrives three seconds later: time goes on from 2000, not from 5000.
  now = 8000;
  clock.update(
    [
      { beatId: 'b1', startMs: 0, endMs: 2000, audioUrl: 'blob:1' },
      { beatId: 'b2', startMs: 2250, endMs: 4000, audioUrl: 'blob:2' },
    ],
    4000
  );
  now = 8500;
  assert.equal(clock.now(), 2500);
  assert.equal(clock.waiting(), false);

  clock.pause();
  now = 9500;
  assert.equal(clock.now(), 2500, 'paused time does not move');
  clock.setRate(2);
  clock.play();
  now = 10000;
  assert.equal(clock.now(), 3500, 'twice as fast');
});

test('live clock: each beat sounds when the clock reaches it, once, at the right place', () => {
  let now = 0;
  const audio = new FakeAudio();
  const clock = new LiveAnswerClock(() => now, audio);
  const segments = [
    { beatId: 'b1', startMs: 0, endMs: 2000, audioUrl: 'blob:1' },
    { beatId: 'b2', startMs: 2250, endMs: 4000, audioUrl: null },
    { beatId: 'b3', startMs: 4250, endMs: 6000, audioUrl: 'blob:3' },
  ];
  clock.update(segments, 6000);
  clock.tick(0);
  assert.deepEqual(audio.plays, [], 'nothing sounds while paused');
  clock.play();
  clock.tick(clock.now());
  clock.tick(clock.now());
  assert.deepEqual(audio.plays, ['blob:1'], 'started once');
  now = 3000;
  clock.tick(clock.now());
  assert.deepEqual(audio.plays, ['blob:1'], 'a silent beat starts nothing');
  now = 4750;
  clock.tick(clock.now());
  assert.deepEqual(audio.plays, ['blob:1', 'blob:3']);
  assert.equal(audio.currentTime, 0.5, 'joined half a second in');

  clock.restart();
  assert.equal(clock.now(), 0);
  clock.play();
  clock.tick(clock.now());
  assert.deepEqual(audio.plays, ['blob:1', 'blob:3', 'blob:1'], 'replay sounds the first beat again');

  clock.destroy();
  assert.equal(audio.src, '');
});

test('live clock: an element whose play() returns nothing does not break the clock', () => {
  const audio = new FakeAudio();
  (audio as unknown as { play: () => undefined }).play = () => undefined;
  const clock = new LiveAnswerClock(() => 0, audio);
  clock.unlock();
  clock.update([{ beatId: 'b1', startMs: 0, endMs: 1000, audioUrl: 'blob:1' }], 1000);
  clock.play();
  assert.doesNotThrow(() => clock.tick(0));
});

test('the silence that unlocks sound is a real WAV', () => {
  const link = silentWav();
  assert.match(link, /^data:audio\/wav;base64,/u);
  const bytes = Buffer.from(link.split(',')[1], 'base64');
  assert.equal(bytes.subarray(0, 4).toString('latin1'), 'RIFF');
  assert.equal(bytes.subarray(8, 12).toString('latin1'), 'WAVE');
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44, 'the data size matches');
});

test('event stream: frames split anywhere are read whole; junk frames are skipped', async () => {
  const frames = [
    { type: 'start', title: 'T', layout: 'full' },
    { type: 'beat', seq: 1, beat: { id: 'b1', say: 'Hi { there }.', ops: [] } },
    { type: 'final', tokens_used: 12 },
    { type: 'done' },
  ];
  const text = `${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')}data: not json\n\n: comment\n\n`;
  const encoder = new TextEncoder();
  for (const size of [1, 7, 64, text.length]) {
    const seen: unknown[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < text.length; i += size) controller.enqueue(encoder.encode(text.slice(i, i + size)));
        controller.close();
      },
    });
    await readEvents(body, (event) => seen.push(event));
    assert.deepEqual(seen, frames, `chunks of ${size}`);
  }
});

test('spoken doubts: only an agent, on the board topic, with a real question, reaches the board', async () => {
  const { readBoardPacket, BOARD_TOPIC } = await import('../../src/features/origin-ai/voice-client');
  const packet = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const good = packet({ type: 'explain_on_board', question: '  why   is v_y zero  at the top? ' });
  assert.equal(BOARD_TOPIC, 'origin.board', 'the same topic as origin-ai/app/voice_agent/worker.py');
  assert.equal(readBoardPacket(good, true, BOARD_TOPIC), 'why is v_y zero at the top?');
  assert.equal(readBoardPacket(good, false, BOARD_TOPIC), null, 'another student in the room cannot draw');
  assert.equal(readBoardPacket(good, true, 'chat'), null);
  assert.equal(readBoardPacket(good, true, undefined), null);
  assert.equal(readBoardPacket(packet({ type: 'other', question: 'x' }), true, BOARD_TOPIC), null);
  assert.equal(readBoardPacket(packet({ type: 'explain_on_board', question: 5 }), true, BOARD_TOPIC), null);
  assert.equal(readBoardPacket(packet({ type: 'explain_on_board', question: '   ' }), true, BOARD_TOPIC), null);
  assert.equal(readBoardPacket(new TextEncoder().encode('{nope'), true, BOARD_TOPIC), null);
  assert.equal(
    readBoardPacket(packet({ type: 'explain_on_board', question: 'x'.repeat(5000) }), true, BOARD_TOPIC)?.length,
    1000
  );
  assert.equal(
    readBoardPacket(new Uint8Array(9000), true, BOARD_TOPIC),
    null,
    'an oversized packet is ignored unread'
  );
});
