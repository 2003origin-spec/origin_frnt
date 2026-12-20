/**
 * Lesson explainer — what the authoring pipeline writes from
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 3, step "Plan").
 *
 * Origin's own material only: the chapter's typed notes from the notes
 * library, and stored worked solutions from the question bank. Assembled here,
 * once, when a job is created, and sent to the worker with the job; the
 * worker adds the knowledge-base atoms it already holds. Both reads are best
 * effort: a chapter with no notes or no stored solutions still gets a job.
 */

import { getOgcodePostgresPool } from '@/server/postgres';
import { getUserPostgresPool } from '@/server/user-postgres';

export const SOURCE_NOTES_MAX_CHARS = 24_000;
export const SOURCE_SOLUTIONS = 8;
const SOLUTION_TEXT_MAX = 1_500;
const SOLUTION_EXPLANATION_MAX = 2_500;

export type SourceSolution = {
  id: string;
  text: string;
  explanation: string;
  difficulty: string;
  /** A past-year paper it came from, when known. */
  occurrence: string | null;
};

export type LessonSources = {
  notes: string;
  solutions: SourceSolution[];
};

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

const NOTE_ORDER: Record<string, number> = { short_notes: 0, key_points: 1, formula_sheet: 2, practice: 3, other: 4 };

/** The chapter's typed notes, short notes first, as one Markdown text. */
export async function chapterNotes(syllabusKey: string): Promise<string> {
  const pool = getUserPostgresPool();
  if (!pool) return '';
  try {
    const exists = await pool.query<{ ok: string | null }>(`SELECT to_regclass('notes.items')::text AS ok`);
    if (!exists.rows[0]?.ok) return '';
    const { rows } = await pool.query<{ title: string; note_type: string; body_md: string }>(
      `SELECT i.title, i.note_type, i.body_md
         FROM notes.items i
         JOIN notes.folders f ON f.id = i.folder_id
        WHERE f.syllabus_key = $1 AND i.kind = 'typed' AND i.body_md IS NOT NULL`,
      [syllabusKey]
    );
    const ordered = [...rows].sort((a, b) => (NOTE_ORDER[a.note_type] ?? 9) - (NOTE_ORDER[b.note_type] ?? 9));
    return clip(ordered.map((row) => `## ${row.title}\n\n${row.body_md}`).join('\n\n---\n\n'), SOURCE_NOTES_MAX_CHARS);
  } catch (error) {
    console.warn('[lessons] chapter notes unavailable:', error instanceof Error ? error.message : error);
    return '';
  }
}

/** Worked solutions from the bank chapters: past-year questions first, the same draw for the same lesson. */
export async function chapterSolutions(bankChapters: readonly string[], seed: string): Promise<SourceSolution[]> {
  const pool = getOgcodePostgresPool();
  if (!pool || !bankChapters.length) return [];
  try {
    const { rows } = await pool.query<{
      id: string;
      text: string;
      explanation: string;
      difficulty: string;
      occurrence: string | null;
    }>(
      `SELECT id, text, explanation, difficulty, occurrence
         FROM ogcode_questions
        WHERE chapter = ANY($1::text[])
          AND COALESCE(is_contest_import, false) = false
          AND char_length(COALESCE(explanation, '')) > 80
        ORDER BY (occurrence IS NOT NULL AND occurrence <> '') DESC, md5($2 || id)
        LIMIT $3`,
      [bankChapters, seed, SOURCE_SOLUTIONS]
    );
    return rows.map((row) => ({
      id: row.id,
      text: clip(row.text, SOLUTION_TEXT_MAX),
      explanation: clip(row.explanation, SOLUTION_EXPLANATION_MAX),
      difficulty: row.difficulty,
      occurrence: row.occurrence || null,
    }));
  } catch (error) {
    console.warn('[lessons] stored solutions unavailable:', error instanceof Error ? error.message : error);
    return [];
  }
}

export async function gatherSources(syllabusKey: string, bankChapters: readonly string[], seed: string): Promise<LessonSources> {
  const [notes, solutions] = await Promise.all([chapterNotes(syllabusKey), chapterSolutions(bankChapters, seed)]);
  return { notes, solutions };
}
