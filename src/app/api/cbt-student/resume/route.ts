/** POST /api/cbt-student/resume — { roomCode, studentCode }. Cross-device resume. */

import type { NextRequest, NextResponse } from "next/server";

import { cbtResumeFailLimiter, cbtResumeLimiter, checkRateLimit, isLockedOut } from "@/lib/rate-limit";
import { cbtResumeLimitKey } from "@/lib/cbt/resume-limit-key";
import { CBT_PARTICIPANT_COOKIE, CBT_PARTICIPANT_COOKIE_OPTS } from "@/lib/cbt/participant-token";
import { resumeParticipant } from "@/server/cbt/cbt-rooms-service";

import {
  cbtEnabled,
  clientIpOf,
  handleStudentError,
  notFoundWhenDisabled,
  requireJsonContentType,
  studentJson,
} from "../_utils";

export async function POST(request: NextRequest) {
  if (!cbtEnabled()) return notFoundWhenDisabled();
  try {
    if (!requireJsonContentType(request)) return studentJson({ detail: "Invalid content type." }, { status: 415 });
    const body = (await request.json().catch(() => ({}))) as {
      roomCode?: string;
      studentCode?: string;
      /** Sent when the student came in via the room link — makes the match exact. */
      slug?: string;
    };
    if (!body.roomCode || !body.studentCode) {
      return studentJson({ detail: "Room code and student ID are required." }, { status: 400 });
    }
    // Keyed by IP + room, not by the typed ID: keying on the ID let one IP try a
    // fresh budget for every guessed ID (security audit 03/12/2026). The room is
    // the NORMALISED code the lookup itself uses (the slug only narrows the match,
    // and is attacker-chosen), so spaces, dashes and case give no fresh budget;
    // only failed guesses spend the tight budget (security review 08/12/2026).
    const limitKey = cbtResumeLimitKey(clientIpOf(request), body.roomCode);
    const limited = await checkRateLimit(cbtResumeLimiter, limitKey);
    if (limited) return limited as unknown as NextResponse;
    if (await isLockedOut(cbtResumeFailLimiter, limitKey)) {
      return studentJson(
        { detail: "Too many wrong student IDs. Please wait a few minutes or ask your teacher." },
        { status: 429 },
      );
    }

    const result = await resumeParticipant({
      roomCode: body.roomCode,
      studentCode: body.studentCode,
      slug: body.slug,
    });
    if (!result) {
      await cbtResumeFailLimiter.limit(limitKey).catch(() => undefined);
      return studentJson({ detail: "No matching session found." }, { status: 404 });
    }

    const res = studentJson({
      roomId: result.roomId,
      participantId: result.participantId,
      studentCode: result.studentCode,
    });
    res.cookies.set(CBT_PARTICIPANT_COOKIE, result.token, CBT_PARTICIPANT_COOKIE_OPTS);
    return res;
  } catch (error) {
    return handleStudentError(error);
  }
}
