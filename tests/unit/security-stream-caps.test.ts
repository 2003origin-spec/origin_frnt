/**
 * Security audit 03/12/2026 item 11a: live-update streams had no per-user cap
 * (each open stream polls Redis about 15 times a minute), and several pollers
 * never paused.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { acquireStreamSlot, releaseStreamSlot, STREAM_SLOT_MAX_AGE_MS, MIN_EMPTY_POLL_MS } from "@/server/redis-streams";

test("live streams are capped per key and old slots age out", async () => {
  const key = `test:${Math.random()}`;
  const now = 1_000_000;
  const a = await acquireStreamSlot(key, 2, now);
  const b = await acquireStreamSlot(key, 2, now + 1);
  assert.ok(a && b);
  assert.equal(await acquireStreamSlot(key, 2, now + 2), null);
  await releaseStreamSlot(key, a);
  assert.ok(await acquireStreamSlot(key, 2, now + 3));
  // A slot whose stream died without releasing frees itself.
  assert.ok(await acquireStreamSlot(key, 2, now + STREAM_SLOT_MAX_AGE_MS + 10));
});

test("every SSE stream route takes a slot and idle polls wait 4 s", () => {
  assert.equal(MIN_EMPTY_POLL_MS, 4_000);
  for (const file of [
    "src/app/api/cbt-student/stream/route.ts",
    "src/app/api/cbt/rooms/[roomId]/stream/route.ts",
    "src/app/api/study-rooms/[id]/stream/route.ts",
  ]) {
    const src = readFileSync(path.resolve(__dirname, "../..", file), "utf8");
    assert.match(src, /acquireStreamSlot\(/, file);
    assert.match(src, /releaseStreamSlot\(/, file);
  }
});

test("no blocking read runs past the stream deadline (code review 08/12/2026)", () => {
  // A 20 s read started at 49 s ran past maxDuration (60 s); the killed
  // function never freed its slot.
  for (const file of [
    "src/app/api/cbt-student/stream/route.ts",
    "src/app/api/cbt/rooms/[roomId]/stream/route.ts",
    "src/app/api/study-rooms/[id]/stream/route.ts",
  ]) {
    const src = readFileSync(path.resolve(__dirname, "../..", file), "utf8");
    assert.doesNotMatch(src, /blockMs: 20_000/, file);
    assert.match(src, /blockMs: Math\.max\(1_000, Math\.min\(20_000, deadline - Date\.now\(\)\)\)/, file);
  }
});
