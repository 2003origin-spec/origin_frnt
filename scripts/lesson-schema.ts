/**
 * Write (or check) the committed Board Script JSON Schema.
 *
 *   npx tsx scripts/lesson-schema.ts           check; exit 1 when the file is stale
 *   npx tsx scripts/lesson-schema.ts --write   regenerate the file
 *
 * allmd/LESSON_EXPLAINER_PLAN.md §4.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOARD_SCRIPT_SCHEMA_FILE,
  boardScriptJsonSchemaText,
} from '../src/lib/lesson/schema/generate';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'src', 'lib', 'lesson', 'schema', BOARD_SCRIPT_SCHEMA_FILE);
const wanted = boardScriptJsonSchemaText();

if (process.argv.includes('--write')) {
  writeFileSync(target, wanted);
  console.warn(`Wrote ${target}`);
} else {
  let current = '';
  try {
    current = readFileSync(target, 'utf8');
  } catch {
    current = '';
  }
  if (current !== wanted) {
    console.error(
      `${BOARD_SCRIPT_SCHEMA_FILE} is stale. Run: npx tsx scripts/lesson-schema.ts --write`
    );
    process.exit(1);
  }
  console.warn(`${BOARD_SCRIPT_SCHEMA_FILE} is up to date.`);
}
