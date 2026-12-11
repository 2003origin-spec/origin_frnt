/**
 * POST /api/subscriptions                       — create a subject subscription
 * POST /api/subscriptions?action=create_subscription {subject}
 * POST /api/subscriptions?action=cancel {subject} — cancel at cycle end
 * GET  /api/subscriptions                        — list caller's subscriptions
 *
 * Student-only (enforced here + by the authenticated route policy). Gated by
 * the premiumSubscriptions feature flag so the whole surface ships dark. CSRF
 * is enforced at the edge by middleware. Entitlement is granted only by the
 * webhook — this route never unlocks anything.
 */

import type { NextRequest } from "next/server";
import { z } from "zod";

import { parseJsonBody } from "@/server/http";
import { requireFeatureEnabled } from "@/lib/feature-flags";
import { checkFailureBudget, checkRateLimit, paymentsCouponFailureLimiter, paymentsCouponLimiter } from "@/lib/rate-limit";
import { requireRole } from "@/server/authz";
import { ALL_SUBJECTS } from "@/lib/entitlements";
import {
  cancelSubjectSubscription,
  createSubjectSubscription,
  listMySubscriptions,
} from "@/server/subscriptions/subscriptions-service";
import { getPublicPricing, getSubjectPriceResolved } from "@/server/pricing/pricing-service";
import { validateCoupon } from "@/server/pricing/coupons-service";
import { isSubscriptionsRailEnabled } from "@/server/payments/razorpay-client";

import { handleTeacherError, teacherJson } from "@/app/api/teacher/_utils";

const SubjectSchema = z.object({
  subject: z.enum(ALL_SUBJECTS as [string, ...string[]]),
  couponCode: z.string().trim().min(1).max(40).optional(),
});

function callerIp(request: NextRequest): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "anonymous"
  );
}

export async function POST(request: NextRequest) {
  try {
    requireFeatureEnabled("premiumSubscriptions");
    const ctx = await requireRole(request, ["student"]);
    const action = new URL(request.url).searchParams.get("action");
    const body = await parseJsonBody(request);
    const parsed = SubjectSchema.safeParse(body);
    if (!parsed.success) {
      return teacherJson({ detail: parsed.error.message }, { status: 400 });
    }
    const subject = parsed.data.subject as (typeof ALL_SUBJECTS)[number];

    if (action === "cancel") {
      await cancelSubjectSubscription({ userId: ctx.userId, subject });
      return teacherJson({ ok: true });
    }

    if (action === "validate_coupon") {
      if (!parsed.data.couponCode) return teacherJson({ valid: false, reason: "Enter a coupon code." });
      // Review 08/12/2026 (N19): this older coupon check had no rate limit, so a
      // student could guess codes without end (a 100% code makes the order free).
      // Same limiters and keys as /api/payments/coupon/validate, so both routes
      // share one budget.
      const limited = await checkRateLimit(paymentsCouponLimiter, `user:${ctx.userId}`);
      if (limited) return limited;
      // Read the failure budget BEFORE checking the code: once it is spent, no
      // code is checked at all (otherwise a right code still answered 200).
      const failureBudget = await checkFailureBudget([
        { limiter: paymentsCouponFailureLimiter, identifier: `user:${ctx.userId}:ip:${callerIp(request)}` },
      ]);
      if (failureBudget) return failureBudget;
      const resolved = await getSubjectPriceResolved(subject);
      const result = await validateCoupon({
        code: parsed.data.couponCode,
        userId: ctx.userId,
        target: { kind: "subject", subject, baseAmountMinor: resolved.amountMinor },
      });
      if (!result.valid) {
        const failureLimited = await checkRateLimit(
          paymentsCouponFailureLimiter,
          `user:${ctx.userId}:ip:${callerIp(request)}`,
        );
        if (failureLimited) return failureLimited;
      }
      return teacherJson(result);
    }

    // Default action: create_subscription. Rail B (recurring mandate) is dark
    // until Razorpay approves e-mandate on the account — plan D1/Q2. Cancel and
    // list stay open above so anyone who already holds a mandate can manage it.
    if (!isSubscriptionsRailEnabled()) {
      return teacherJson(
        {
          detail:
            "Auto-renewing subscriptions are not available yet. Choose a prepaid term instead.",
        },
        { status: 409 },
      );
    }
    const result = await createSubjectSubscription({ userId: ctx.userId, subject, couponCode: parsed.data.couponCode });
    return teacherJson(result, { status: 201 });
  } catch (error) {
    return handleTeacherError(error);
  }
}

export async function GET(request: NextRequest) {
  try {
    requireFeatureEnabled("premiumSubscriptions");
    const ctx = await requireRole(request, ["student"]);
    const [subscriptions, pricing] = await Promise.all([
      listMySubscriptions(ctx.userId),
      getPublicPricing(),
    ]);
    // The browser needs to know whether to render a "Subscribe" control at all.
    return teacherJson({ subscriptions, pricing, subscriptionsEnabled: isSubscriptionsRailEnabled() });
  } catch (error) {
    return handleTeacherError(error);
  }
}
