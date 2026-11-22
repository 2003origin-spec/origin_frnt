/**
 * Serves a room's institute logo from OUR origin (22/11/2026).
 *
 * The logo lives in the public R2 bucket, which sends no CORS headers. The
 * report card loads it with crossOrigin="anonymous" (the PDF download needs
 * a CORS-clean image), so the browser refused it and the "Institute × Origin"
 * header showed no institute logo at all. Same-origin bytes need no CORS.
 *
 * Only images on the public R2 host are fetched (no open proxy), with a size
 * cap and a timeout.
 */

import { getUserPostgresPool } from "@/server/user-postgres";

import { ensureCbtSchema } from "./cbt-schema";

const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 5_000;

/** The institute logo URL for a room's public slug, or null. */
export async function getInstituteLogoUrlBySlug(slug: string): Promise<string | null> {
  const pool = getUserPostgresPool();
  if (!pool || !slug) return null;
  await ensureCbtSchema();
  const res = await pool.query<{ logo: string | null }>(
    `SELECT t.logo FROM cbt.rooms r JOIN cbt.teachers t ON t.id = r.teacher_id WHERE r.public_slug = $1`,
    [slug],
  );
  return res.rows[0]?.logo ?? null;
}

/** True only for an https URL on the public R2 host (R2_PUBLIC_BASE_URL). */
export function isAllowedLogoUrl(url: string, publicBase = process.env.R2_PUBLIC_BASE_URL): boolean {
  try {
    const target = new URL(url);
    const base = new URL(String(publicBase ?? "").trim());
    return target.protocol === "https:" && target.host === base.host;
  } catch {
    return false;
  }
}

export async function fetchInstituteLogo(url: string): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  if (!isAllowedLogoUrl(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.startsWith("image/") || contentType.includes("svg")) return null;
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_LOGO_BYTES) return null;
    const body = await res.arrayBuffer();
    if (body.byteLength > MAX_LOGO_BYTES) return null;
    return { body, contentType };
  } catch {
    return null;
  }
}

/** Same-origin URL the report and thank-you screens use for the logo. */
export function instituteLogoProxyPath(slug: string): string {
  return `/api/cbt-student/report?logo=${encodeURIComponent(slug)}`;
}
