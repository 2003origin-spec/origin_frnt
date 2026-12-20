/**
 * Lesson explainer — the Board Script JSON Schema for the Python pipeline
 * (allmd/LESSON_EXPLAINER_PLAN.md §4 "Single source of truth").
 *
 * Generated from the zod schema and committed next to this file as
 * board-script.v1.schema.json. tests/lessons/board-script-schema.test.ts
 * fails when the two drift; refresh the file with
 * `npx tsx scripts/lesson-schema.ts --write`.
 */

import { z } from 'zod';

import { BOARD_SCRIPT_VERSION, boardScriptSchema } from '../board-script';

export const BOARD_SCRIPT_SCHEMA_FILE = `board-script.v${BOARD_SCRIPT_VERSION}.schema.json`;

export function boardScriptJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(boardScriptSchema) as Record<string, unknown>;
  return {
    $id: `https://www.o3origin.com/schemas/${BOARD_SCRIPT_SCHEMA_FILE}`,
    title: `Origin Board Script v${BOARD_SCRIPT_VERSION}`,
    ...schema,
  };
}

/** The exact text of the committed file. */
export function boardScriptJsonSchemaText(): string {
  return `${JSON.stringify(boardScriptJsonSchema(), null, 2)}\n`;
}
