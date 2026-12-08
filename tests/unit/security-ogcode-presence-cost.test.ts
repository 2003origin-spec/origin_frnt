/**
 * Security audit 03/12/2026 item 5: OGCode "live practicing" counters polled
 * Redis every 12 s per tab (hidden tabs too) with up to 100 ZCOUNTs a call,
 * and the server actions had no rate limit.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("every presence server action is rate-limited per user", () => {
  const src = read("src/server/actions/ogcode-actions.ts");
  for (const name of [
    "ogcodePresenceHeartbeatAction",
    "ogcodePresenceCountAction",
    "ogcodeScreenHeartbeatAction",
    "ogcodePresenceCountsAction",
  ]) {
    const start = src.indexOf(`export async function ${name}(`);
    assert.ok(start >= 0, name);
    const body = src.slice(start, src.indexOf("\n}\n", start));
    assert.match(body, /isWithinLimit\(ogcodePresenceLimiter, `user:\$\{user\.id\}`\)/, `${name} must charge the limiter`);
  }
});

test("presence pollers run only on visible tabs and never on a bare setInterval", () => {
  for (const file of ["src/sections/OGCodeList.tsx", "src/sections/OGCodeWorkspace.tsx"]) {
    const src = read(file);
    assert.match(src, /useVisibleInterval\(/, file);
    assert.doesNotMatch(src, /setInterval\(\s*(poll|beat)\b/, `${file}: presence poll must not use a raw setInterval`);
  }
});

test("one batch read is capped at 40 counters", () => {
  assert.match(read("src/server/ogcode-presence.ts"), /const MAX_BATCH_QUESTIONS = 40;/);
  assert.match(read("src/sections/OGCodeList.tsx"), /ogcodePresenceCountsAction\(ids\.slice\(0, 40\)\)/);
});
