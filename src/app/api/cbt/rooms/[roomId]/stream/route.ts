/** GET /api/cbt/rooms/[roomId]/stream — teacher SSE (ownership rechecked ~15s). */

import type { NextRequest } from "next/server";

import { handleTeacherError, teacherJson } from "@/app/api/teacher/_utils";
import { requireCbtTeacher } from "@/server/cbt/cbt-authz";
import { getRoomForTeacher } from "@/server/cbt/cbt-rooms-service";
import { readCbtRoomEvents } from "@/server/cbt/cbt-redis";
import { acquireStreamSlot, releaseStreamSlot, streamStartCursor, tooManyStreamsResponse } from "@/server/redis-streams";

export const maxDuration = 60;

function encodeSse(eventId: string, eventType: string, payload: unknown): Uint8Array {
  return new TextEncoder().encode(`id: ${eventId}\nevent: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export async function GET(request: NextRequest, context: { params: Promise<{ roomId: string }> }) {
  try {
    const ctx = await requireCbtTeacher(request);
    const { roomId } = await context.params;
    const room = await getRoomForTeacher(ctx.cbtTeacherId, roomId);
    if (!room) return teacherJson({ detail: "Room not found." }, { status: 404 });

    // At most 3 open streams per teacher per room (security audit 03/12/2026).
    const slotKey = `cbt-teacher:${ctx.cbtTeacherId}:${roomId}`;
    const slot = await acquireStreamSlot(slotKey, 3);
    if (!slot) return tooManyStreamsResponse();

    const initialCursor = streamStartCursor(request.headers.get("last-event-id"));
    const signal = request.signal;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();
        let cursor = initialCursor;
        let lastOwnershipCheck = Date.now();
        controller.enqueue(encoder.encode(": connected\n\n"));
        try {
          // End cleanly before maxDuration (60 s) so `finally` frees the stream
          // slot; EventSource reconnects by itself after a normal close.
          const deadline = Date.now() + 50_000;
          while (!signal.aborted && Date.now() < deadline) {
            const events = await readCbtRoomEvents(roomId, cursor, { count: 50, blockMs: Math.max(1_000, Math.min(20_000, deadline - Date.now())), signal });

            if (Date.now() - lastOwnershipCheck > 15_000) {
              const still = await getRoomForTeacher(ctx.cbtTeacherId, roomId);
              if (!still) break;
              lastOwnershipCheck = Date.now();
            }

            if (events.length === 0) {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
              continue;
            }
            for (const entry of events) {
              controller.enqueue(encodeSse(entry.id, entry.event.type, entry.event));
              cursor = entry.id;
              if (entry.event.type === "room_closed") return;
            }
          }
        } catch (error) {
          if (!signal.aborted) controller.error(error);
        } finally {
          void releaseStreamSlot(slotKey, slot);
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    return handleTeacherError(error);
  }
}
