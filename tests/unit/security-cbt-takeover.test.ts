/**
 * Security audit 03/12/2026 item 10: a classmate who knew a student's name got
 * that student's permanent CBT ID from the name-match reply, and resuming with
 * it worked even while the student was online (it threw them out).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { toReclaimCandidateView } from "@/lib/cbt/reclaim";

const read = (file: string) => readFileSync(path.resolve(__dirname, "../..", file), "utf8");

test("the CBT name-match list never carries the full student ID", () => {
  const view = toReclaimCandidateView({
    participantId: "p1",
    studentCode: "CBT-7F3K9Q",
    answeredCount: 12,
    lastSeenAt: null,
  });
  assert.equal(view.studentCodeHint, "9Q");
  assert.equal(JSON.stringify(view).includes("7F3K9Q"), false);
});

test("resume is refused while the attempt is online", () => {
  const src = read("src/server/cbt/cbt-rooms-service.ts");
  assert.match(src, /Date\.now\(\) - lastSeen <= CBT_PRESENCE_WINDOW_MS/);
  assert.match(src, /still open on another device/);
});

test("the resume limiter is keyed by IP + room, not by the guessed ID", () => {
  const src = read("src/app/api/cbt-student/resume/route.ts");
  assert.match(src, /checkRateLimit\(cbtResumeLimiter, cbtResumeLimitKey\(clientIpOf\(request\), body\.roomCode\)\)/);
  assert.doesNotMatch(src, /studentCode\}`\)/);
});

test("resume limiter key is the same for every spelling of one room code (code review 08/12/2026)", async () => {
  const { cbtResumeLimitKey } = await import("../../src/lib/cbt/reclaim");
  const keys = new Set(
    ["ab-cd12", "AB CD12", "A-B-C-D-1-2", " abcd12 "].map((code) => cbtResumeLimitKey("1.2.3.4", code)),
  );
  assert.equal(keys.size, 1);
  assert.notEqual(cbtResumeLimitKey("1.2.3.4", "ABCD12"), cbtResumeLimitKey("1.2.3.4", "ABCD13"));
});
