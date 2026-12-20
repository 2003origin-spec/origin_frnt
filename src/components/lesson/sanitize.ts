/**
 * Lesson explainer — HTML and SVG that reach the board through
 * dangerouslySetInnerHTML (allmd/LESSON_EXPLAINER_PLAN.md §8 "Security").
 *
 * Two sources, two levels of trust:
 *   - KaTeX output, which we generate ourselves from a formula. Sanitised in
 *     the browser as defence in depth, with the same MathML allowance the
 *     site's LatexRenderer uses. On the server (a static render in a test)
 *     there is no DOM to sanitise with and KaTeX's own output is returned.
 *   - Structure SVG that arrives inside a script. That is content from
 *     outside, so without a DOM it is dropped rather than trusted.
 */

import DOMPurify from 'dompurify';

const MATHML_TAGS = [
  'math',
  'annotation',
  'semantics',
  'mrow',
  'mi',
  'mn',
  'mo',
  'mfrac',
  'msup',
  'msub',
  'msubsup',
  'msqrt',
  'mover',
  'munder',
  'mtable',
  'mtr',
  'mtd',
  'mtext',
  'menclose',
  'mspace',
  'mstyle',
];
const MATHML_ATTRS = ['encoding', 'alttext', 'mathvariant', 'class', 'style'];

function canSanitize(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof DOMPurify.sanitize === 'function' &&
    DOMPurify.isSupported
  );
}

/** KaTeX output for the board. Keeps the `data-bs` span markers. */
export function sanitizeMathHtml(html: string): string {
  if (!canSanitize()) return html;
  return DOMPurify.sanitize(html, { ADD_TAGS: MATHML_TAGS, ADD_ATTR: MATHML_ATTRS });
}

/** A structure drawing from a script: shapes and text only, no scripts, links or embedded pages. */
export function sanitizeStructureSvg(svg: string | undefined): string {
  if (!svg || !canSanitize()) return '';
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: false },
    FORBID_TAGS: ['foreignObject', 'a', 'image', 'use', 'style', 'script', 'animate', 'set'],
    FORBID_ATTR: ['href', 'xlink:href', 'style'],
  });
}
