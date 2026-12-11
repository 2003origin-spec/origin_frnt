/**
 * Security audit 03/12/2026 items 3 and 4 (+ review 08/12/2026): emailed codes
 * must not be guessable.
 *  - Email OTP (signup / login / app): a code dies after MAX_OTP_GUESSES wrong
 *    guesses, and parallel guesses can't all be compared first.
 *  - CBT teacher code and password-reset code: a resend no longer resets the
 *    failure count, and a locked code stays locked until it expires.
 *
 * Needs a THROWAWAY Postgres in USER_DATABASE_URL; skipped without one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { dbConfigured, rawPool } from "./_db";
import { MAX_OTP_GUESSES, putOtp, verifyOtp } from "@/server/otp-store";
import { issueCbtOtp, verifyCbtOtp } from "@/server/cbt/cbt-otp";
import { verifyAndResetPassword } from "@/server/password-reset";

const skip = !dbConfigured();
const later = () => new Date(Date.now() + 5 * 60 * 1000).toISOString();
const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

test("email OTP: 4 wrong guesses then the right code still works", { skip }, async () => {
  await rawPool().query("CREATE SCHEMA IF NOT EXISTS app");
  const email = `otp-ok-${Date.now()}@example.test`;
  await putOtp({ email, otp: "123456", expiresAt: later() });
  for (let i = 0; i < MAX_OTP_GUESSES - 1; i++) assert.equal(await verifyOtp(email, wrong("123456")), "invalid");
  assert.equal(await verifyOtp(email, "123456"), "ok");
  // A verified code typed again (double submit) still answers ok.
  assert.equal(await verifyOtp(email, "123456"), "ok");
});

test("email OTP: after 5 wrong guesses the right code is refused", { skip }, async () => {
  const email = `otp-lock-${Date.now()}@example.test`;
  await putOtp({ email, otp: "123456", expiresAt: later() });
  for (let i = 0; i < MAX_OTP_GUESSES; i++) assert.equal(await verifyOtp(email, wrong("123456")), "invalid");
  assert.equal(await verifyOtp(email, "123456"), "invalid");
});

test("email OTP: parallel guesses can't beat the cap", { skip }, async () => {
  const email = `otp-race-${Date.now()}@example.test`;
  await putOtp({ email, otp: "654321", expiresAt: later() });
  // 30 wrong guesses at once, with the right code in the last slot.
  const guesses = Array.from({ length: 30 }, (_, i) => (i === 29 ? "654321" : String(100000 + i)));
  const results = await Promise.all(guesses.map((g) => verifyOtp(email, g)));
  assert.equal(results[29], "invalid", "the right code arrived after the 5 slots were used");
  assert.equal(results.filter((r) => r === "ok").length, 0);
});

test("CBT teacher code: a resend keeps the failure count; a locked code stays locked", { skip }, async () => {
  delete process.env.SMTP_HOST; // dev surface: the code is returned, no cooldown
  const email = `cbt-${Date.now()}@example.test`;
  const first = await issueCbtOtp(email);
  assert.ok(first.devCode);
  for (let i = 0; i < 3; i++) assert.equal(await verifyCbtOtp(email, wrong(first.devCode!)), "invalid");

  const resent = await issueCbtOtp(email);
  assert.ok(resent.devCode);
  const row = await rawPool().query<{ attempts: number }>("SELECT attempts FROM cbt.login_otps WHERE email = $1", [email]);
  assert.equal(row.rows[0].attempts, 3, "resend must not reset the count");

  for (let i = 0; i < 2; i++) assert.equal(await verifyCbtOtp(email, wrong(resent.devCode!)), "invalid");
  assert.equal(await verifyCbtOtp(email, resent.devCode!), "locked");
  assert.equal((await issueCbtOtp(email)).sent, false, "no fresh code while locked");
  assert.equal(await verifyCbtOtp(email, resent.devCode!), "locked");
});

test("password reset: a locked code stays locked even for the right code", { skip }, async () => {
  await verifyAndResetPassword("warmup@example.test", "student", "000000", "x".repeat(8)); // creates the table
  const email = `reset-${Date.now()}@example.test`;
  const hash = createHash("sha256").update("246810").digest("hex");
  await rawPool().query(
    `INSERT INTO origin_password_reset_otps (email, role, code_hash, expires_at, attempts, last_sent_at)
       VALUES ($1, 'student', $2, NOW() + INTERVAL '10 minutes', 0, NOW())`,
    [email, hash],
  );
  for (let i = 0; i < 5; i++) {
    assert.equal(await verifyAndResetPassword(email, "student", "000000", "x".repeat(8)), "invalid");
  }
  assert.equal(await verifyAndResetPassword(email, "student", "246810", "x".repeat(8)), "locked");
  assert.equal(await verifyAndResetPassword(email, "student", "246810", "x".repeat(8)), "locked");
});

test.after(async () => {
  if (!skip) await rawPool().end();
});
