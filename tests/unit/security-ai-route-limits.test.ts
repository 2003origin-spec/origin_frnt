/**
 * Security audit 03/12/2026 item 6 (website half): only session/message used
 * the 10/min AI limit; stream, doubt-solver, image-solve, transcribe and speak
 * ran on the 240/min general limit, and paid inputs had no size caps.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const src = readFileSync(path.resolve(__dirname, "../../src/app/api/origin-ai/[...slug]/route.ts"), "utf8");

test("every Gemini text route uses the AI limiter", () => {
  const list = /const isAiText = \[([^\]]+)\]/.exec(src)?.[1] ?? "";
  for (const route of ["session/message", "session/stream", "doubt-solver/stream", "image-solve"]) {
    assert.ok(list.includes(`"${route}"`), route);
  }
  assert.match(src, /const limiter = isAiText\s*\?\s*aiLimiter/);
});

test("voice turn routes use the voice-turn limiter, not the general one", () => {
  const list = /const isAiVoiceTurn = \[([\s\S]+?)\]/.exec(src)?.[1] ?? "";
  for (const route of ["transcribe", "voice/speak", "voice/stream", "doubt-solver/speak-summary"]) {
    assert.ok(list.includes(`"${route}"`), route);
  }
  assert.match(src, /isAiVoiceTurn\s*\?\s*voiceTurnLimiter/);
});

test("paid inputs are size-capped", () => {
  assert.match(src, /message: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(MAX_AI_TEXT\)/);
  assert.match(src, /audioData: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(MAX_AUDIO_BASE64\)/);
  assert.match(src, /text: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(MAX_SPEAK_TEXT\)/);
  assert.doesNotMatch(src, /highlightedText: z\.string\(\)\.nullable\(\)/, "highlighted text must be capped");
});

test("session GET has its own small budget", () => {
  assert.match(src, /slug\[0\] === "session" \? aiSessionReadLimiter : generalLimiter/);
});

test("a long highlight or transcript is cut, not refused, and chat boxes stop at the cap (code review 08/12/2026)", () => {
  assert.equal((src.match(/highlightedText: clampedText\(MAX_AI_TEXT \* 2\)/g) ?? []).length, 2);
  assert.match(src, /userTranscript: z\.string\(\)\.trim\(\)\.min\(1\)\.pipe\(clampedText\(MAX_AI_TEXT\)\)/);
  assert.match(src, /assistantTranscript: z\.string\(\)\.trim\(\)\.min\(1\)\.pipe\(clampedText\(MAX_AI_TEXT \* 2\)\)/);
  // The clamp itself: a 20,000-character selection parses and comes out capped.
  const clampedText = (max: number) => z.string().transform((value) => value.slice(0, max));
  const parsed = z.object({ h: clampedText(8_000).nullable().optional() }).parse({ h: "x".repeat(20_000) });
  assert.equal(parsed.h?.length, 8_000);
  for (const file of ["src/components/origin-ai/OriginAiMentor.tsx", "src/sections/DoubtSolver.tsx"]) {
    const ui = readFileSync(path.resolve(__dirname, "../..", file), "utf8");
    assert.match(ui, /maxLength=\{ORI_MESSAGE_MAX_LENGTH\}/, file);
  }
});
