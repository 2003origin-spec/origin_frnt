/**
 * CBT issues from the live test of 22/11/2026: the join code had to be rotated
 * whenever the teacher came back to a room, and the report card lost the
 * institute logo (public R2 has no CORS).
 */

import test from "node:test";
import assert from "node:assert/strict";

import { clampKeepMinutes, keepLabel, CODE_KEEP_OPTIONS } from "@/lib/cbt/code-keep";
import { decryptRoomCode, encryptRoomCode } from "@/server/cbt/room-code-pin";
import { instituteLogoProxyPath, isAllowedLogoUrl } from "@/server/cbt/institute-logo";

process.env.CBT_PARTICIPANT_TOKEN_SECRET ??= "test-secret-test-secret-test-secret-123";

test("keep minutes: offered range, anything else means do not keep", () => {
  assert.deepEqual([...CODE_KEEP_OPTIONS], [30, 60, 120, 240]);
  assert.equal(clampKeepMinutes(120), 120);
  assert.equal(clampKeepMinutes("60"), 60);
  assert.equal(clampKeepMinutes(5), 30);
  assert.equal(clampKeepMinutes(10_000), 240);
  assert.equal(clampKeepMinutes(null), null);
  assert.equal(clampKeepMinutes(0), null);
  assert.equal(clampKeepMinutes("abc"), null);
  assert.equal(keepLabel(30), "30 min");
  assert.equal(keepLabel(120), "2 h");
});

test("a kept code is stored encrypted and reads back; tampering reads as nothing", () => {
  const stored = encryptRoomCode("K7QX2M");
  assert.ok(stored.startsWith("v1:"));
  assert.ok(!stored.includes("K7QX2M"));
  assert.notEqual(encryptRoomCode("K7QX2M"), stored, "a fresh IV every time");
  assert.equal(decryptRoomCode(stored), "K7QX2M");
  const [v, iv, tag, body] = stored.split(":");
  const flipped = Buffer.from(body, "base64");
  flipped[0] ^= 1;
  assert.equal(decryptRoomCode([v, iv, tag, flipped.toString("base64")].join(":")), null);
  assert.equal(decryptRoomCode(null), null);
  assert.equal(decryptRoomCode("garbage"), null);
});

test("the logo is fetched only from the public R2 host over https", () => {
  const base = "https://pub-abc.r2.dev";
  assert.equal(isAllowedLogoUrl("https://pub-abc.r2.dev/cbt/logo.png", base), true);
  assert.equal(isAllowedLogoUrl("http://pub-abc.r2.dev/cbt/logo.png", base), false);
  assert.equal(isAllowedLogoUrl("https://evil.example/logo.png", base), false);
  assert.equal(isAllowedLogoUrl("https://pub-abc.r2.dev.evil.example/x.png", base), false);
  assert.equal(isAllowedLogoUrl("https://pub-abc.r2.dev/x.png", ""), false);
  assert.equal(isAllowedLogoUrl("not a url", base), false);
  assert.equal(instituteLogoProxyPath("abc def"), "/api/cbt-student/report?logo=abc%20def");
});
