import { normalizeRoomCode } from "@/lib/study-rooms/code";

/**
 * Rate-limit key for CBT resume: client IP + the NORMALISED room code, the same
 * form the lookup hashes. Security review 08/12/2026: the raw typed code was
 * used, so "AB CD", "AB-CD" and "abcd" each got a fresh guessing budget, and the
 * attacker-chosen slug could be varied the same way.
 */
export function cbtResumeLimitKey(ip: string, roomCode: unknown): string {
  return `${ip}:${normalizeRoomCode(String(roomCode ?? "")).slice(0, 64)}`;
}
