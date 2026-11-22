/**
 * Encryption at rest for a KEPT room join code (see src/lib/cbt/code-keep.ts).
 * AES-256-GCM with a key derived (HKDF-SHA256) from CBT_PARTICIPANT_TOKEN_SECRET,
 * which every CBT deployment already has, so no new secret is needed.
 *
 * Format: "v1:<iv b64>:<tag b64>:<ciphertext b64>". A value that fails to
 * decrypt (secret rotated, corrupted) reads as "no kept code".
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

function key(): Buffer {
  const secret = process.env.CBT_PARTICIPANT_TOKEN_SECRET?.trim();
  if (!secret || secret.length < 32) {
    throw new Error("CBT_PARTICIPANT_TOKEN_SECRET must be set and at least 32 characters.");
  }
  return Buffer.from(hkdfSync("sha256", secret, "origin-cbt", "room-code-keep-v1", 32));
}

export function encryptRoomCode(code: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
}

export function decryptRoomCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const [version, iv, tag, body] = value.split(":");
  if (version !== "v1" || !iv || !tag || !body) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
