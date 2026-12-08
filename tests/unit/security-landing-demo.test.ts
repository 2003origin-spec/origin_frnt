/**
 * Landing demo (/api/public/demo-solve):
 *  - audit 03/12/2026 item 11b: no daily total, Pro model per IP only;
 *  - review 08/12/2026 N5: every visitor behind one IP shared one Ori session,
 *    so one could read another's earlier questions; IPv6 rotation beat the
 *    per-IP limit.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { demoClientKey } from "@/lib/demo-client-key";

const src = readFileSync(path.resolve(__dirname, "../../src/app/api/public/demo-solve/route.ts"), "utf8");

test("each demo question gets its own one-off guest id", () => {
  assert.match(src, /const guestId = `landing-demo:\$\{randomUUID\(\)\}`/);
  assert.doesNotMatch(src, /landing-demo:\$\{ip\}/);
});

test("there is a daily total for all visitors together", () => {
  assert.match(src, /DEMO_SOLVE_DAILY_TOTAL/);
});

test("IPv6 visitors are counted per /64, IPv4 per address", () => {
  assert.equal(demoClientKey("203.0.113.9"), "203.0.113.9");
  assert.equal(demoClientKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(demoClientKey("2001:db8:1:2:ffff::1"), "2001:db8:1:2::/64");
  assert.equal(demoClientKey("2001:db8::1"), "2001:db8:0:0::/64");
});

test("DEMO_SOLVE_DAILY_TOTAL=0 turns the paid demo off (code review 08/12/2026)", () => {
  const src = readFileSync(path.resolve(__dirname, "../../src/app/api/public/demo-solve/route.ts"), "utf8");
  assert.doesNotMatch(src, /DEMO_SOLVE_DAILY_TOTAL \?\? 300\) \|\| 300/);
  assert.match(src, /const dailyLimiter = redis && DEMO_DAILY_TOTAL > 0/);
});
