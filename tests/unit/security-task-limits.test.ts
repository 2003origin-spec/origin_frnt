/**
 * Security audit 03/12/2026 item 7: tasks had no size, count or rate limit,
 * and every server loads all users' tasks into memory, so one student could
 * fill the database and break login for everyone.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { MAX_TASK_FIELD, MAX_TASK_TEXT, MAX_TASKS_PER_USER, taskInputProblem, taskWriteProblem } from "@/server/task-limits";

test("task text and fields are size-capped", () => {
  assert.equal(taskInputProblem({ text: "Revise optics", due: "2026-12-09" }), null);
  assert.equal(taskInputProblem({ text: "x".repeat(MAX_TASK_TEXT) }), null);
  assert.match(String(taskInputProblem({ text: "x".repeat(MAX_TASK_TEXT + 1) })), /at most 500/);
  assert.ok(taskInputProblem({ text: "ok", category: "c".repeat(MAX_TASK_FIELD + 1) }));
  assert.ok(taskInputProblem({ text: "ok", due: "d".repeat(4 * 1024 * 1024) }));
  assert.equal(MAX_TASKS_PER_USER, 500);
});

test("task writes are rate-limited per user", async () => {
  delete process.env.USER_DATABASE_URL; // count check needs Postgres; the limiter does not
  const user = `rate-${Date.now()}`;
  const results: (string | null)[] = [];
  for (let i = 0; i < 31; i++) results.push(await taskWriteProblem(user, { creating: false }));
  assert.equal(results.filter((r) => r === null).length, 30);
  assert.match(String(results[30]), /Too many task changes/);
});

test("every task write path runs the checks", () => {
  const root = path.resolve(__dirname, "../..");
  const actions = readFileSync(path.join(root, "src/server/actions/task-actions.ts"), "utf8");
  const legacy = readFileSync(path.join(root, "src/legacy/users.ts"), "utf8");
  assert.equal((actions.match(/taskWriteProblem\(/g) ?? []).length, 2, "add + edit actions");
  for (const fn of ["handleTaskCreate", "handleTaskUpdate"]) {
    const start = legacy.indexOf(`async function ${fn}(`);
    const body = legacy.slice(start, legacy.indexOf("\n}\n", start));
    assert.match(body, /taskInputProblem\(/, fn);
    assert.match(body, /taskWriteProblem\(/, fn);
  }
});
