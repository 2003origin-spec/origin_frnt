/**
 * Forgot-password via a 6-digit email OTP (mirrors the CBT login-OTP design).
 *
 * Codes are 6-digit, stored ONLY as a SHA-256 hash in origin_password_reset_otps
 * (USER pool), 15-minute expiry, 5 verify attempts before invalidation, with a
 * resend cooldown. One row per (email, role) — the same email can hold separate
 * student/teacher accounts. On success the OTP is consumed and the account's
 * bcrypt password hash is replaced.
 *
 * Sending goes through the shared transport (SES primary → adminoffice fallback).
 */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";

import { getUserPostgresPool } from "@/server/user-postgres";
import { sendEmail } from "@/server/email";
import { renderOtpEmail } from "@/server/email/templates/otp";
import {
  dbFindUserByEmail,
  dbIncrementAuthTokenVersionAndRevokeSessions,
  dbUpdateUser,
} from "@/server/db-users";
import { withSchemaLock } from "@/server/schema-lock";

declare global {
  var __originPasswordResetSchemaReady: Promise<void> | undefined;
}

const OTP_TTL_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 30 * 1000;

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS origin_password_reset_otps (
    email        TEXT NOT NULL,
    role         TEXT NOT NULL,
    code_hash    TEXT NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (email, role)
  );
`;

/** Reset is only offered for password accounts (admins use OTP login). */
export type PasswordResetRole = "student" | "teacher";

function pool() {
  const p = getUserPostgresPool();
  if (!p) throw new Error("USER_DATABASE_URL is not configured");
  return p;
}

async function ensureSchema(): Promise<void> {
  const p = getUserPostgresPool();
  if (!p) return;
  if (!globalThis.__originPasswordResetSchemaReady) {
    globalThis.__originPasswordResetSchemaReady = withSchemaLock(p, (client) => client.query(CREATE_TABLE_SQL))
      .then(() => undefined)
      .catch((error) => {
        globalThis.__originPasswordResetSchemaReady = undefined;
        throw error;
      });
  }
  await globalThis.__originPasswordResetSchemaReady;
}

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

function generateCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function hashesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function normalize(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Issue a reset code for (email, role) IF such an account exists, and email it.
 * Never reveals whether the account exists (the caller returns a generic OK) —
 * only sends when the account is real. Enforces a resend cooldown.
 */
export async function requestPasswordReset(
  email: string,
  role: PasswordResetRole,
): Promise<{ sent: boolean; devCode?: string }> {
  await ensureSchema();
  const to = normalize(email);

  const user = await dbFindUserByEmail(to, role);
  if (!user) return { sent: false };

  // DEV-ONLY surfacing: when no mail channel is configured the code is never
  // delivered, so return it for the dev UI. Guarded to non-prod AND no SMTP/SES.
  const devSurface =
    process.env.NODE_ENV !== "production" && !process.env.SMTP_HOST && !process.env.SES_SMTP_HOST;

  const existing = await pool().query<{ last_sent_at: string | null; attempts: number; expires_at: string }>(
    "SELECT last_sent_at, attempts, expires_at FROM origin_password_reset_otps WHERE email = $1 AND role = $2",
    [to, role],
  );
  const lastSent = existing.rows[0]?.last_sent_at;
  // Security audit 03/12/2026: a resend used to set attempts = 0, so every
  // resend bought 5 fresh guesses. A code locked by 5 wrong guesses now stays
  // locked (no new code is sent) until it expires, and a resend of a live code
  // keeps its failure count.
  const current = existing.rows[0];
  if (current && current.attempts >= MAX_ATTEMPTS && new Date(current.expires_at).getTime() > Date.now()) {
    return { sent: false };
  }
  if (!devSurface && lastSent && Date.now() - new Date(lastSent).getTime() < RESEND_COOLDOWN_MS) {
    return { sent: false };
  }

  const code = generateCode();
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);
  await pool().query(
    `INSERT INTO origin_password_reset_otps (email, role, code_hash, expires_at, attempts, last_sent_at)
       VALUES ($1, $2, $3, $4, 0, NOW())
     ON CONFLICT (email, role) DO UPDATE SET
       code_hash = EXCLUDED.code_hash,
       expires_at = EXCLUDED.expires_at,
       attempts = CASE WHEN origin_password_reset_otps.expires_at > NOW() THEN origin_password_reset_otps.attempts ELSE 0 END,
       last_sent_at = NOW()`,
    [to, role, hashCode(code), expiresAt],
  );

  const result = await sendEmail({ to, ...renderOtpEmail("reset", code) });
  return { sent: result.success, devCode: devSurface ? code : undefined };
}

export type PasswordResetResult = "ok" | "invalid" | "expired" | "locked" | "not_found";

/**
 * Verify a submitted code and, on success, set the new bcrypt password hash.
 * Row-locked so concurrent guesses cannot race the attempt counter. Single-use:
 * the OTP is consumed on success.
 */
export async function verifyAndResetPassword(
  email: string,
  role: PasswordResetRole,
  code: string,
  newPassword: string,
): Promise<PasswordResetResult> {
  await ensureSchema();
  const to = normalize(email);
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const res = await client.query<{ code_hash: string; expires_at: string; attempts: number }>(
      "SELECT code_hash, expires_at, attempts FROM origin_password_reset_otps WHERE email = $1 AND role = $2 FOR UPDATE",
      [to, role],
    );
    const row = res.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return "not_found";
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      await client.query("DELETE FROM origin_password_reset_otps WHERE email = $1 AND role = $2", [to, role]);
      await client.query("COMMIT");
      return "expired";
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      // Kept (not deleted) until it expires, so a resend can't mint a fresh code.
      await client.query("COMMIT");
      return "locked";
    }
    if (!hashesEqual(row.code_hash, hashCode(code))) {
      await client.query(
        "UPDATE origin_password_reset_otps SET attempts = attempts + 1 WHERE email = $1 AND role = $2",
        [to, role],
      );
      await client.query("COMMIT");
      return "invalid";
    }
    // Code is correct — consume it, then update the account password.
    await client.query("DELETE FROM origin_password_reset_otps WHERE email = $1 AND role = $2", [to, role]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const user = await dbFindUserByEmail(to, role);
  if (!user) return "not_found";
  const hashed = bcrypt.hashSync(newPassword, 10);
  // A reset sets a real password, so a Google sign-up isn't asked to set one again.
  await dbUpdateUser(user.id, { password: hashed, passwordSet: true });

  // A password reset is the recovery path for a compromised account, so it must
  // end every session that already exists — otherwise whoever prompted the reset
  // keeps their session. This bumps auth_token_version (killing in-flight access
  // JWTs, which are verified statelessly at the edge) AND revokes the refresh
  // rows. Load-bearing since android sessions have no expiry to fall back on:
  // without this, a stolen app session would outlive the reset indefinitely.
  // Deliberately after the password write and deliberately fatal-free: the reset
  // itself has already succeeded, so a revoke failure must not report failure to
  // a user whose password HAS changed — it is logged loudly instead.
  try {
    await dbIncrementAuthTokenVersionAndRevokeSessions(user.id);
  } catch (error) {
    console.error(
      "[password-reset] session revocation after reset failed — sessions may survive for user",
      user.id,
      error instanceof Error ? error.message : error,
    );
  }
  return "ok";
}
