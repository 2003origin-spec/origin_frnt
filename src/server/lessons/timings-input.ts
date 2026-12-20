/**
 * Lesson explainer — narration timings as they arrive from outside
 * (an admin import, or the authoring worker). allmd/LESSON_EXPLAINER_PLAN.md §4.
 */

import { z } from 'zod';

import { idSchema, markNameSchema, type BoardScript } from '@/lib/lesson/board-script';
import type { SceneTiming } from '@/lib/lesson/timeline';

export const beatTimingSchema = z
  .object({
    durationMs: z.number().int().min(200).max(120_000),
    marks: z.record(markNameSchema, z.number().int().min(0).max(120_000)),
    startMs: z.number().int().min(0).max(600_000).optional(),
  })
  .strict();
export const timingsSchema = z.record(idSchema, z.record(idSchema, beatTimingSchema));

/** Timings may only name scenes and beats the script has, and a mark cannot fall after its beat ends. */
export function checkTimings(script: BoardScript, timings: Record<string, SceneTiming>): string | null {
  for (const [sceneId, beats] of Object.entries(timings)) {
    const scene = script.scenes.find((s) => s.id === sceneId);
    if (!scene) return `Timings name a scene "${sceneId}" that the script does not have.`;
    for (const [beatId, timing] of Object.entries(beats)) {
      if (!scene.beats.some((b) => b.id === beatId))
        return `Timings name a beat "${beatId}" that scene "${sceneId}" does not have.`;
      if (Object.values(timing.marks).some((at) => at > timing.durationMs))
        return `A mark in beat "${beatId}" falls after the beat ends.`;
    }
  }
  return null;
}

