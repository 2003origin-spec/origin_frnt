/**
 * Review 08/12/2026 N19: POST /api/subscriptions?action=validate_coupon checked
 * coupon codes with no rate limit (the newer /api/payments/coupon/validate had
 * one), so a student could guess codes without end.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const read = (file: string) => readFileSync(path.resolve(__dirname, "../..", file), "utf8");

test("every route that calls validateCoupon charges the coupon limiters", () => {
  for (const file of ["src/app/api/subscriptions/route.ts", "src/app/api/payments/coupon/validate/route.ts"]) {
    const src = read(file);
    const call = src.indexOf("await validateCoupon(");
    assert.ok(call > 0, file);
    const before = src.slice(0, call);
    assert.match(before, /checkRateLimit\(paymentsCouponLimiter, `user:\$\{ctx\.userId\}`\)/, `${file}: limiter before the check`);
    assert.match(src.slice(call), /checkRateLimit\(\s*paymentsCouponFailureLimiter/, `${file}: failures are charged`);
  }
});

test("an exhausted failure budget stops the guess before the code is checked (code review 08/12/2026)", () => {
  // Charging the failure limiter only AFTER validateCoupon left an oracle: once
  // locked out, a wrong code got 429 but a right code still got 200.
  for (const file of ["src/app/api/subscriptions/route.ts", "src/app/api/payments/coupon/validate/route.ts"]) {
    const src = read(file);
    const before = src.slice(0, src.indexOf("await validateCoupon("));
    assert.match(before, /checkFailureBudget\(\[\s*\{\s*limiter: paymentsCouponFailureLimiter/, `${file}: failure budget read first`);
  }
});
