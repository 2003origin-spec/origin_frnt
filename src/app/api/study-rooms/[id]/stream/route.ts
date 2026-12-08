import type { NextRequest } from "next/server";

import { xreadRoomEvents } from "@/server/rooms-pubsub";
import { acquireStreamSlot, releaseStreamSlot, streamStartCursor, tooManyStreamsResponse } from "@/server/redis-streams";
import { requireRoomMembership } from "@/server/study-rooms";
import {
  getRoomId,
  handleStudyRoomError,
  requireStudyRoomUser,
  type IdRouteContext,
} from "@/app/api/study-rooms/_utils";

export const maxDuration = 60;

function encodeSse(eventId: string, eventType: string, payload: unknown): Uint8Array {
  const encoder = new TextEncoder();
  return encoder.encode(`id: ${eventId}\nevent: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export async function GET(request: NextRequest, context: IdRouteContext) {
  try {
    const user = await requireStudyRoomUser(request);
    const roomId = await getRoomId(context);
    await requireRoomMembership(roomId, user.id);

    // At most 3 open streams per user per room (security audit 03/12/2026).
    const slotKey = `study-room:${user.id}:${roomId}`;
    const slot = await acquireStreamSlot(slotKey, 3);
    if (!slot) return tooManyStreamsResponse();

    const initialCursor = streamStartCursor(request.headers.get("last-event-id"));
    const signal = request.signal;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();
        let cursor = initialCursor;
        let lastMembershipCheck = Date.now();

        controller.enqueue(encoder.encode(": connected\n\n"));

        try {
          // End cleanly before maxDuration (60 s) so `finally` frees the stream
          // slot; EventSource reconnects by itself after a normal close.
          const deadline = Date.now() + 50_000;
          while (!signal.aborted && Date.now() < deadline) {
            const events = await xreadRoomEvents(roomId, cursor, {
              count: 50,
              blockMs: Math.max(1_000, Math.min(20_000, deadline - Date.now())),
              signal,
            });

            const membershipCheckDue = Date.now() - lastMembershipCheck > 15_000;
            if (membershipCheckDue) {
              try {
                await requireRoomMembership(roomId, user.id);
                lastMembershipCheck = Date.now();
              } catch {
                controller.enqueue(encodeSse(cursor, "membership_lost", { type: "membership_lost" }));
                break;
              }
            }

            if (events.length === 0) {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
              continue;
            }

            for (const entry of events) {
              controller.enqueue(encodeSse(entry.id, entry.event.type, entry.event));
              cursor = entry.id;
              if (
                (entry.event.type === "kicked" && entry.event.user_id === user.id) ||
                entry.event.type === "room_closed"
              ) {
                return;
              }
            }
          }
        } catch (error) {
          if (!signal.aborted) {
            controller.error(error);
          }
        } finally {
          void releaseStreamSlot(slotKey, slot);
          try {
            controller.close();
          } catch {
            // Already closed by the client.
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
    return handleStudyRoomError(error);
  }
}
