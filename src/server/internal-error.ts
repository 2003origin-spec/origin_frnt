/**
 * True for errors whose message is about our internals, not the user's input:
 * Postgres errors (they carry `severity` + a SQLSTATE `code`) and Node system
 * errors (`syscall` / `errno`, e.g. ECONNREFUSED with a host and port).
 *
 * Security audit 03/12/2026: the teacher and social API error handlers turned
 * any Error into `{ detail: error.message }`, so a failed query sent table,
 * column and constraint names to the browser.
 */
export function isInternalSystemError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { severity?: unknown; code?: unknown; syscall?: unknown; errno?: unknown; status?: unknown };
  if (typeof e.status === "number") return false;
  if (typeof e.severity === "string" && typeof e.code === "string") return true;
  if (typeof e.syscall === "string" || typeof e.errno === "number") return true;
  return false;
}
