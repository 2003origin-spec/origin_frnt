/**
 * Check (and mend) a Board Script from the command line, with the same rules
 * the authoring worker's callback uses (src/lib/lesson/board-script-fix.ts
 * `checkForAuthoring`). allmd/LESSON_EXPLAINER_PLAN.md §17.
 *
 *   npx tsx scripts/lesson-check.ts lesson.json            check; exit 1 when it has errors
 *   npx tsx scripts/lesson-check.ts lesson.json --fix      mend what can be mended, then check
 *   npx tsx scripts/lesson-check.ts lesson.json --force    also take out what still fails
 *   npx tsx scripts/lesson-check.ts lesson.json --fragment check as a script still being written
 *   npx tsx scripts/lesson-check.ts --serve                one request a line on stdin, one answer a line on stdout:
 *                                                          {"script": …, "profile": "lesson"|"fragment", "fix"?, "force"?}
 *
 * `--serve` is how the worker's own tests (origin-ai/tests) run against the real
 * rules without a site: they start this once and send it every script.
 */

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { checkForAuthoring } from '../src/lib/lesson/board-script-fix';

type Request = { script?: unknown; profile?: unknown; fix?: unknown; force?: unknown };

function answer(request: Request) {
  const profile = request.profile === 'fragment' ? 'fragment' : 'lesson';
  return checkForAuthoring(request.script, {
    profile,
    fix: request.fix === true || request.force === true,
    force: request.force === true,
  });
}

const args = process.argv.slice(2);

if (args.includes('--serve')) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let out: unknown;
    try {
      out = answer(JSON.parse(line) as Request);
    } catch (error) {
      out = { ok: false, issues: [], error: error instanceof Error ? error.message : 'Bad request.' };
    }
    process.stdout.write(`${JSON.stringify(out)}\n`);
  });
} else {
  const file = args.find((arg) => !arg.startsWith('--'));
  if (!file) {
    console.error('Usage: npx tsx scripts/lesson-check.ts <script.json> [--fix] [--force] [--fragment] | --serve');
    process.exit(2);
  }
  const result = answer({
    script: JSON.parse(readFileSync(file, 'utf8')),
    profile: args.includes('--fragment') ? 'fragment' : 'lesson',
    fix: args.includes('--fix'),
    force: args.includes('--force'),
  });
  for (const note of result.notes ?? []) {
    console.warn(`mended (${note.level}) ${[note.sceneId, note.beatId].filter(Boolean).join('.')}: ${note.message}`);
  }
  for (const issue of result.issues) console.warn(`${issue.level} ${issue.code} ${issue.path}: ${issue.message}`);
  if (result.script !== undefined) process.stdout.write(`${JSON.stringify(result.script, null, 2)}\n`);
  console.warn(result.ok ? 'The script passes.' : 'The script has errors.');
  process.exit(result.ok ? 0 : 1);
}
