import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { Redis } from '@upstash/redis';
import { Ratelimit } from '@upstash/ratelimit';

import { getGlobalAiAccess } from '@/server/ai-access';
import { demoClientKey } from '@/lib/demo-client-key';

const redis =
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
    ? new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL,
        token: process.env.UPSTASH_REDIS_REST_TOKEN,
      })
    : null;

// 8 per week = 5 text + 3 voice — matches the client-side weekly quota
const limiter = redis
  ? new Ratelimit({ redis, limiter: Ratelimit.fixedWindow(8, '7 d'), prefix: 'rl:demo-solve' })
  : null;

// Security audit 03/12/2026: the per-IP limit alone let anyone with many IPs
// (or a spoofable proxy) spend Gemini Pro without end. All visitors together
// now get at most DEMO_DAILY_TOTAL real answers a day; after that, and whenever
// Redis is missing or failing, the canned answer is returned (no AI spend).
// 0 turns the paid demo off (always the canned answer); unset or invalid = 300.
const DEMO_DAILY_TOTAL = (() => {
  const raw = Number(process.env.DEMO_SOLVE_DAILY_TOTAL ?? 300);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 300;
})();
const dailyLimiter = redis && DEMO_DAILY_TOTAL > 0
  ? new Ratelimit({ redis, limiter: Ratelimit.fixedWindow(DEMO_DAILY_TOTAL, '1 d'), prefix: 'rl:demo-solve-day' })
  : null;

/** 'ok' | 'ip' (this visitor is over) | 'closed' (no Redis, Redis error, or daily total spent). */
async function demoAllowance(ip: string): Promise<'ok' | 'ip' | 'closed'> {
  if (!limiter || !dailyLimiter) return 'closed';
  try {
    const perIp = await limiter.limit(`ip:${ip}`);
    if ((perIp as { reason?: string }).reason === 'timeout') return 'closed';
    if (!perIp.success) return 'ip';
    const total = await dailyLimiter.limit('all');
    if ((total as { reason?: string }).reason === 'timeout' || !total.success) return 'closed';
    return 'ok';
  } catch {
    return 'closed';
  }
}

const MAX_QUESTION_LEN = 500;

// Profanity / PII guard (simple keyword list — expand as needed)
const BLOCKED_PATTERNS = [/\b(fuck|shit|porn|nude|kill|hack)\b/i, /\b\d{10,}\b/, /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i];

function isBlocked(text: string): boolean {
  return BLOCKED_PATTERNS.some((re) => re.test(text));
}

const FALLBACK_ANSWER = `Here's how to approach this problem:

**Key Concept:** This is a fundamental JEE/NEET question that tests your understanding of core principles.

**Step-by-step solution:**

1. Identify the given quantities and what you need to find
2. Apply the relevant formula or theorem
3. Substitute values carefully with correct units
4. Simplify and verify the answer

**Answer:** Ori would solve this step-by-step with full explanations, diagrams, and follow-up insights — just for you.

*Create a free account to get the complete solution with AI that remembers your strengths and weaknesses.*`;

export async function POST(req: NextRequest) {
  // Honeypot — bots fill this field, real users don't
  let body: { question?: string; hp?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  if (body.hp) {
    // Silently accept but return empty response (don't reveal the trap)
    return NextResponse.json({ answer: '' });
  }

  const question = (body.question ?? '').trim().slice(0, MAX_QUESTION_LEN);
  if (!question || question.length < 5) {
    return NextResponse.json({ error: 'Question too short' }, { status: 400 });
  }
  if (isBlocked(question)) {
    return NextResponse.json({ error: 'Invalid question content' }, { status: 400 });
  }

  // AI Feature Toggle epic — the global kill switch also silences this public
  // demo widget. Return the canned fallback with no AI spend (and without
  // consuming the visitor's weekly quota). doc 04 §2.3.
  const globalAccess = await getGlobalAiAccess();
  if (!globalAccess.originAi) {
    return NextResponse.json({ answer: FALLBACK_ANSWER });
  }

  // Rate limit by IP: 8 solves per IP per week (matches client 5 text + 3 voice)
  const ip = demoClientKey(
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      req.headers.get('x-real-ip') ||
      'anonymous',
  );

  const allowance = await demoAllowance(ip);
  if (allowance === 'ip') {
    return NextResponse.json(
      { error: 'Weekly preview limit reached. Create a free account for unlimited solves.' },
      { status: 429 }
    );
  }
  if (allowance === 'closed') {
    return NextResponse.json({ answer: FALLBACK_ANSWER });
  }

  // Connect to the SAME real pipeline the in-app Doubt Solver uses
  // (POST /api/v1/chat/message → run_pipeline: knowledge-base retrieval +
  // provider generation). The service trusts any forwarded user id as long as
  // the service token matches, so we forward a one-off guest id per question:
  // nothing is shared between visitors or with real student data.
  const serviceUrl = process.env.ORIGIN_AI_SERVICE_URL;
  const serviceToken = process.env.ORIGIN_AI_SERVICE_TOKEN;
  if (serviceUrl && serviceToken) {
    try {
      // Review 08/12/2026 (N5): a guest id per IP gave everyone behind one
      // school / carrier IP the same Ori session, so one visitor could ask for
      // another's earlier questions. A fresh id per question keeps no history.
      const guestId = `landing-demo:${randomUUID()}`;
      const resp = await fetch(`${serviceUrl}/api/v1/chat/message`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${serviceToken}`,
          'X-Origin-User-Id': guestId,
          'X-Origin-User-Name': 'Guest',
          'X-Origin-User-Email': '',
          'X-Origin-User-Role': 'student',
          'X-Origin-User-Streak': '0',
        },
        body: JSON.stringify({
          message: question,
          pageContext: { pathname: '/', pageKind: 'doubt_solver' },
          highlightedText: null,
          threadId: null,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { answer?: string };
        if (data.answer && data.answer.trim()) {
          return NextResponse.json({ answer: data.answer });
        }
      }
    } catch {
      // fall through to fallback
    }
  }

  // Fallback: return curated demo answer when the service is unreachable
  return NextResponse.json({ answer: FALLBACK_ANSWER });
}
