/** POST /api/cbt-student/resume — { roomCode, studentCode }. Cross-device resume. */

import type { NextRequest, NextResponse } from "next/server";

import { cbtResumeLimiter, checkRateLimit } from "@/lib/rate-limit";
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
    // fresh budget for every guessed ID (security audit 03/12/2026).
    const roomKey = (body.slug?.trim() || body.roomCode.trim().toUpperCase()).slice(0, 64);
    const limited = await checkRateLimit(cbtResumeLimiter, `${clientIpOf(request)}:${roomKey}`);
    if (limited) return limited as unknown as NextResponse;

    const result = await resumeParticipant({
      roomCode: body.roomCode,
      studentCode: body.studentCode,
      slug: body.slug,
    });
    if (!result) return studentJson({ detail: "No matching session found." }, { status: 404 });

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
