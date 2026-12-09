import { isWithinLimit, taskWriteLimiter } from '@/lib/rate-limit';
import { dbGetTasks } from '@/server/db-users';
import { isUserPostgresConfigured } from '@/server/user-postgres';

/**
 * Size, count and rate limits for to-do tasks (security audit 03/12/2026).
 *
 * Before this a task's text had no length limit (server actions accept 12 MB
 * bodies) and a user could add tasks without end. Every server loads the whole
 * task table into memory, so one student could fill Neon and run every server
 * out of memory, breaking login for everyone.
 */
export const MAX_TASK_TEXT = 500;
export const MAX_TASK_FIELD = 40;
export const MAX_TASKS_PER_USER = 500;

type TaskFields = { text?: string | null; due?: string | null; category?: string | null; priority?: string | null };

/** A user-facing reason the fields are refused, or null when they are fine. */
export function taskInputProblem(fields: TaskFields): string | null {
  if ((fields.text ?? '').length > MAX_TASK_TEXT) return `A task can be at most ${MAX_TASK_TEXT} characters.`;
  for (const value of [fields.due, fields.category, fields.priority]) {
    if ((value ?? '').length > MAX_TASK_FIELD) return 'That task field is too long.';
  }
  return null;
}

/** A user-facing reason this user may not write a task now, or null. */
export async function taskWriteProblem(userId: string, opts: { creating: boolean }): Promise<string | null> {
  if (!(await isWithinLimit(taskWriteLimiter, `user:${userId}`))) {
    return 'Too many task changes. Please wait a minute.';
  }
  if (opts.creating && isUserPostgresConfigured()) {
    const existing = await dbGetTasks(userId);
    if (existing.length >= MAX_TASKS_PER_USER) {
      return `You can keep up to ${MAX_TASKS_PER_USER} tasks. Delete some old ones first.`;
    }
  }
  return null;
}
