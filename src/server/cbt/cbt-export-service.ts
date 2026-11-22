/**
 * CBT results → Excel workbook. exceljs is imported dynamically inside the
 * builder so it never bloats the shared server bundle. Teacher-scoped:
 * ownership is enforced by the caller and re-checked in the room query.
 */

import { getUserPostgresPool } from "@/server/user-postgres";
import { finalizeRemark, finalizeStatusLabel, isCbtFinalizeReason } from "@/lib/cbt/finalize-reason";
import type { CbtRoomStatus } from "@/lib/cbt/room-model";
import { formatISTDateTimeDMY, formatISTSheetDMY } from "@/lib/format-time";

import { ensureCbtSchema } from "./cbt-schema";
import { finalizeIfExpired } from "./cbt-rooms-service";
import { loadTestSections } from "./cbt-analytics-service";
import { loadSectionScores } from "./cbt-sections-service";

function pool() {
  const p = getUserPostgresPool();
  if (!p) throw new Error("USER_DATABASE_URL is not configured");
  return p;
}

function fmtTime(seconds: number | null): string {
  if (seconds == null) return "";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function slugifyFilename(name: string): string {
  return (name || "room").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "room";
}

export async function buildResultsWorkbook(
  teacherId: string,
  roomId: string,
  opts: { detail?: boolean } = {},
): Promise<{ body: ArrayBuffer; filename: string } | null> {
  await ensureCbtSchema();

  const roomRes = await pool().query(
    `SELECT r.name, r.created_at, r.test_id, r.status, t.title AS test_title
       FROM cbt.rooms r LEFT JOIN cbt.tests t ON t.id = r.test_id
      WHERE r.id = $1 AND r.teacher_id = $2`,
    [roomId, teacherId],
  );
  const room = roomRes.rows[0];
  if (!room) return null;

  // Exporting a room whose time is up finalizes it first. This is the guarantee
  // that a student whose browser died mid-test is scored from the answers the
  // server already holds instead of being exported as "absent" with no marks.
  await finalizeIfExpired({ id: roomId, status: room.status as CbtRoomStatus }, { regrade: true });

  const parts = await pool().query(
    `SELECT id, display_name, student_code, score, max_score, rank, time_taken_seconds,
            joined_at, finished_at, auto_submitted, finalize_reason, answered_count,
            rejoin_count, violation_count, section_scores
       FROM cbt.room_participants
      WHERE room_id = $1
      ORDER BY (finished_at IS NULL), rank ASC NULLS LAST, score DESC NULLS LAST, joined_at ASC`,
    [roomId],
  );

  // Sectional marking: one Score/Max column pair per subject, in paper order,
  // after the total. Empty for a single-subject paper (the total already says
  // it). Legacy attempts are derived + healed by loadSectionScores.
  const sections = room.test_id ? await loadTestSections(room.test_id) : [];
  const sectionsByParticipant = await loadSectionScores(
    roomId,
    parts.rows.map((r) => ({
      id: String(r.id),
      sectionScores: r.section_scores,
      finished: Boolean(r.finished_at),
    })),
  );

  const ExcelJSNS = await import("exceljs");
  // exceljs is CJS: under Node ESM the class lives on `.default`; fall back to
  // the namespace when a bundler has already interop-flattened it.
  const ExcelJS = (ExcelJSNS as unknown as { default?: typeof ExcelJSNS }).default ?? ExcelJSNS;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Origin CBT";
  workbook.created = new Date();

  // ── Results sheet ──────────────────────────────────────────────────────────
  const sheet = workbook.addWorksheet("Results");
  sheet.addRow([`Room: ${room.name ?? ""}`]);
  sheet.addRow([`Test: ${room.test_title ?? "—"}`]);
  // Times are stored as exact moments (TIMESTAMPTZ, UTC); teachers read them in IST.
  sheet.addRow([`Exported: ${formatISTDateTimeDMY(new Date())}`]);
  sheet.addRow([]);

  const headerRow = sheet.addRow([
    "Rank",
    "Name",
    "Student ID",
    "Score",
    "Max Score",
    "Percentage",
    ...sections.flatMap((s) => [`${s.label} Score`, `${s.label} Max`]),
    "Answered",
    "Time Taken",
    "Joined At (IST)",
    "Submitted At (IST)",
    "Status",
    "Rejoins",
    "Violations",
    "Remark",
  ]);
  headerRow.font = { bold: true };

  for (const p of parts.rows) {
    const score = p.score != null ? Number(p.score) : null;
    const maxScore = p.max_score != null ? Number(p.max_score) : null;
    const pct = score != null && maxScore ? `${((score / maxScore) * 100).toFixed(1)}%` : "";
    const reason = isCbtFinalizeReason(p.finalize_reason) ? p.finalize_reason : null;
    const legacyAuto = Boolean(p.auto_submitted);
    // A participant with no sectional data (absent, or never graded) gets blank
    // cells rather than zeros — the same distinction the total score makes.
    const participantSections = sectionsByParticipant[String(p.id)] ?? {};
    sheet.addRow([
      p.rank ?? "",
      p.display_name ?? "",
      p.student_code ?? "",
      score ?? "",
      maxScore ?? "",
      pct,
      ...sections.flatMap((s): (string | number)[] => {
        const row = participantSections[s.key];
        return row ? [row.score, row.maxScore] : ["", ""];
      }),
      Number(p.answered_count ?? 0),
      fmtTime(p.time_taken_seconds != null ? Number(p.time_taken_seconds) : null),
      formatISTSheetDMY(p.joined_at),
      formatISTSheetDMY(p.finished_at),
      finalizeStatusLabel(reason, p.finished_at, legacyAuto),
      Number(p.rejoin_count ?? 0),
      Number(p.violation_count ?? 0),
      finalizeRemark(reason, p.finished_at, legacyAuto),
    ]);
  }
  sheet.columns.forEach((col) => {
    col.width = 16;
  });
  // The remark is a sentence, not a value — give it room. Its index shifts by
  // the Score/Max pair each section adds.
  const remarkCol = sheet.getColumn(14 + sections.length * 2);
  remarkCol.width = 46;

  // ── Optional per-question detail sheet ──────────────────────────────────────
  if (opts.detail && room.test_id) {
    const positions = await pool().query(
      `SELECT position FROM cbt.test_questions WHERE test_id = $1 ORDER BY position ASC`,
      [room.test_id],
    );
    const posList = positions.rows.map((r) => Number(r.position));

    const answers = await pool().query(
      `SELECT participant_id, position, marks_awarded
         FROM cbt.submission_answers WHERE room_id = $1`,
      [roomId],
    );
    const byParticipant = new Map<string, Map<number, number>>();
    for (const a of answers.rows) {
      const pid = String(a.participant_id);
      if (!byParticipant.has(pid)) byParticipant.set(pid, new Map());
      byParticipant.get(pid)!.set(Number(a.position), Number(a.marks_awarded ?? 0));
    }

    const detail = workbook.addWorksheet("Per-question");
    const detailHeader = detail.addRow(["Name", "Student ID", ...posList.map((p) => `Q${p}`)]);
    detailHeader.font = { bold: true };
    for (const p of parts.rows) {
      const marks = byParticipant.get(String(p.id)) ?? new Map<number, number>();
      detail.addRow([p.display_name ?? "", p.student_code ?? "", ...posList.map((pos) => marks.get(pos) ?? "")]);
    }
    detail.columns.forEach((col) => {
      col.width = 12;
    });
  }

  const body = (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
  return { body, filename: `cbt-${slugifyFilename(room.name)}-results.xlsx` };
}
