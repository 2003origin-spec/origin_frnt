/**
 * Lesson explainer — KaTeX for the board (allmd/LESSON_EXPLAINER_PLAN.md §4).
 *
 * Same KaTeX build and mhchem extension the rest of the site uses, with one
 * addition: a highlight may point at part of a formula (`highlight.span`).
 * That part is wrapped in `\htmlData{bs=<key>}{…}`, which KaTeX turns into a
 * `data-bs` attribute the annotation layer can find. `\htmlData` with that
 * one attribute is the only command the board trusts; links, classes, styles
 * and ids from a script are never honoured.
 *
 * The plan named `\htmlId`; a data attribute does the same job without
 * putting ids from lesson content into the page (decision log, 15 Dec 2026).
 */

import katex from 'katex';
// \ce{…} and \pu{…}: registered once on the shared KaTeX instance.
import 'katex/contrib/mhchem';

export const SPAN_ATTR = 'data-bs';
const SPAN_KEY = /^s[0-9]{1,2}$/u;

/** Key of the nth span of a formula. */
export function spanKey(index: number): string {
  return `s${index}`;
}

function trustSpanOnly(context: {
  command?: string;
  attributes?: Record<string, string>;
}): boolean {
  if (context.command !== '\\htmlData') return false;
  const names = Object.keys(context.attributes ?? {});
  return (
    names.length === 1 &&
    names[0] === SPAN_ATTR &&
    SPAN_KEY.test(context.attributes?.[SPAN_ATTR] ?? '')
  );
}

/** How many times `needle` occurs in `haystack` (no overlaps). */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const found = haystack.indexOf(needle, from);
    if (found === -1) return count;
    count += 1;
    from = found + needle.length;
  }
}

/** True when braces in `tex` pair up, so wrapping it cannot break the formula. */
export function bracesBalanced(tex: string): boolean {
  let depth = 0;
  for (let i = 0; i < tex.length; i += 1) {
    const ch = tex[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export type SpanProblem = 'not_found' | 'ambiguous' | 'unbalanced' | 'overlap' | 'command';

/** True when position `at` falls inside a command name ("\\al|pha"), so cutting there breaks the command. */
function insideCommand(latex: string, at: number): boolean {
  if (at <= 0 || at >= latex.length || !/[A-Za-z]/u.test(latex[at])) return false;
  let start = at;
  while (start > 0 && /[A-Za-z]/u.test(latex[start - 1])) start -= 1;
  // Letters straight after a backslash that is not itself escaped ("\\\\" is a line break).
  if (start === at || latex[start - 1] !== '\\') return false;
  let slashes = 0;
  for (let i = start - 1; i >= 0 && latex[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/** Why a span cannot be wrapped in this formula, or null when it can. */
export function spanProblem(latex: string, span: string): SpanProblem | null {
  const hits = countOccurrences(latex, span);
  if (hits === 0) return 'not_found';
  if (hits > 1) return 'ambiguous';
  if (!bracesBalanced(span)) return 'unbalanced';
  const start = latex.indexOf(span);
  if (insideCommand(latex, start) || insideCommand(latex, start + span.length)) return 'command';
  return null;
}

/**
 * Wrap each span in the formula. Spans are wrapped in the order given and get
 * the keys s0, s1, …; a span that cannot be wrapped is left as it is.
 */
export function wrapSpans(
  latex: string,
  spans: readonly string[]
): { latex: string; keys: Array<string | null> } {
  const ranges: Array<{ start: number; end: number; key: string }> = [];
  const keys: Array<string | null> = [];
  spans.forEach((span, index) => {
    if (spanProblem(latex, span)) {
      keys.push(null);
      return;
    }
    const start = latex.indexOf(span);
    const end = start + span.length;
    if (ranges.some((r) => start < r.end && end > r.start)) {
      keys.push(null);
      return;
    }
    const key = spanKey(index);
    ranges.push({ start, end, key });
    keys.push(key);
  });

  let out = latex;
  for (const range of [...ranges].sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, range.start)}\\htmlData{bs=${range.key}}{${out.slice(range.start, range.end)}}${out.slice(range.end)}`;
  }
  return { latex: out, keys };
}

export type BoardMathResult = { ok: boolean; html: string; error: string | null };

/**
 * Render a formula to an HTML string. `strict` is for authoring checks: any
 * KaTeX error fails. Without it the board shows KaTeX's best effort, so one
 * bad formula in a live answer never blanks the board.
 */
export function renderBoardMath(
  latex: string,
  options: { display: boolean; strict?: boolean }
): BoardMathResult {
  const base = {
    displayMode: options.display,
    strict: false,
    trust: trustSpanOnly,
    output: 'htmlAndMathml',
  } as const;
  try {
    return {
      ok: true,
      html: katex.renderToString(latex, { ...base, throwOnError: true }),
      error: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'KaTeX could not read this formula.';
    if (options.strict) return { ok: false, html: '', error: message };
    try {
      return {
        ok: false,
        html: katex.renderToString(latex, { ...base, throwOnError: false }),
        error: message,
      };
    } catch {
      return { ok: false, html: '', error: message };
    }
  }
}
