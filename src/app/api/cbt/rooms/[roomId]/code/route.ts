/**
 * /api/cbt/rooms/[roomId]/code — the room's join code.
 *
 *   GET   → the KEPT code while it is kept ({ code, keptUntil }), else { code: null }.
 *   POST  → a fresh code; body { keepMinutes? } keeps it for that long.
 *   PATCH → keep (or stop keeping) the CURRENT code without rotating it;
 *           body { code, keepMinutes } (keepMinutes null = stop keeping).
 */

import type { NextRequest } from "next/server";

import { handleTeacherError, teacherJson } from "@/app/api/teacher/_utils";
import { requireCbtTeacher } from "@/server/cbt/cbt-authz";
import { getKeptRoomCode, keepRoomCode, regenerateRoomCode } from "@/server/cbt/cbt-rooms-service";
import { clampKeepMinutes } from "@/lib/cbt/code-keep";

type RouteContext = { params: Promise<{ roomId: string }> };

async function readBody(request: NextRequest): Promise<{ code?: unknown; keepMinutes?: unknown }> {
  try {
    const body = (await request.json()) as unknown;
    return body && typeof body === "object" ? (body as { code?: unknown; keepMinutes?: unknown }) : {};
  } catch {
    return {};
  }
}

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const ctx = await requireCbtTeacher(request);
    const { roomId } = await context.params;
    const kept = await getKeptRoomCode(ctx.cbtTeacherId, roomId);
    return teacherJson(kept ?? { code: null, keptUntil: null });
  } catch (error) {
    return handleTeacherError(error);
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const ctx = await requireCbtTeacher(request);
    const { roomId } = await context.params;
    const body = await readBody(request);
    const result = await regenerateRoomCode(ctx.cbtTeacherId, roomId, clampKeepMinutes(body.keepMinutes));
    if (!result) return teacherJson({ detail: "Room not found." }, { status: 404 });
    return teacherJson(result);
  } catch (error) {
    return handleTeacherError(error);
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const ctx = await requireCbtTeacher(request);
    const { roomId } = await context.params;
    const body = await readBody(request);
    const result = await keepRoomCode(
      ctx.cbtTeacherId,
      roomId,
      typeof body.code === "string" ? body.code : "",
      clampKeepMinutes(body.keepMinutes),
    );
    if (!result) return teacherJson({ detail: "Room not found." }, { status: 404 });
    return teacherJson(result);
  } catch (error) {
    return handleTeacherError(error);
  }
}
