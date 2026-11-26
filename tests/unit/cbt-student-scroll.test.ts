/**
 * CBT student screens must not be a second scroll box inside the app shell.
 *
 * 26/11/2026: on the CBT "General Instructions" screen the mouse wheel did nothing in
 * Chrome (1280x720, measured), so a student could not reach "Enter Full-screen & Begin".
 * The screen's own <main> had overflow-y-auto; globals.css gives every overflow-y-auto box
 * overscroll-behavior: contain, so that never-scrolling box caught the wheel and the app
 * shell's <main> (the real page scroller) never moved. Touch screens and taller screens did
 * not show it, which is why it worked for some people.
 *
 * A source check, because the bug only shows with a real wheel in a real browser.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../..", import.meta.url).pathname;

const STUDENT_FILES = [
  "src/sections/cbt/CbtTestInterface.tsx",
  "src/components/cbt/CbtStudentExperience.tsx",
];

/** Every <main …> opening tag's className in a file. */
function mainClassNames(source: string): string[] {
  return [...source.matchAll(/<main\b[^>]*className="([^"]*)"/g)].map((m) => m[1]);
}

for (const file of STUDENT_FILES) {
  test(`${file}: no <main> is its own vertical scroll box`, () => {
    const classes = mainClassNames(readFileSync(join(root, file), "utf8"));
    assert.ok(classes.length > 0, "expected at least one <main> in the file");
    for (const cls of classes) {
      assert.doesNotMatch(cls, /\boverflow-y-(auto|scroll)\b|\boverflow-(auto|scroll)\b/, `<main className="${cls}">`);
    }
  });
}

test("the in-test player keeps its own scroll box (it is a fixed-height h-dvh pane, not a page)", () => {
  const source = readFileSync(join(root, "src/sections/cbt/CbtTestInterface.tsx"), "utf8");
  assert.match(source, /<div ref=\{containerRef\} className="flex h-dvh flex-col overflow-y-auto/);
});
