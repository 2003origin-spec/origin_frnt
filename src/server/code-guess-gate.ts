/**
 * Daily cap on guessing an emailed code (signup/login OTP, password reset, CBT
 * teacher login). Security review 08/12/2026.
 *
 * Only WRONG guesses are counted, after the code was checked, so:
 *  - a right code always works while the cap is not used up;
 *  - a stranger who knows an email can only exhaust the per-network budget of
 *    their own network (/24 or /48), not the real user's;
 *  - the per-email budget is a looser backstop against guessing spread over
 *    many networks.
 * `canGuess` fails CLOSED when the limiter backend cannot be read.
 */

import {
  codeGuessAccountDailyLimiter,
  codeGuessDailyLimiter,
  type AppRateLimiter,
} from "@/lib/rate-limit";
import { ipPrefix } from "@/server/auth-login-gate";

export type CodeGuessScope = "otp" | "cbt" | "reset";

export type CodeGuessGateDeps = {
  networkLimiter: AppRateLimiter;
  accountLimiter: AppRateLimiter;
};

export function createCodeGuessGate(deps: CodeGuessGateDeps) {
  const keys = (scope: CodeGuessScope, email: string, ip: string) => {
    const who = `${scope}:${email.trim().toLowerCase()}`;
    return { network: `${who}:${ipPrefix(ip || "anonymous")}`, account: who };
  };
  return {
    async canGuess(scope: CodeGuessScope, email: string, ip: string): Promise<boolean> {
      const k = keys(scope, email, ip);
      try {
        const [network, account] = await Promise.all([
          deps.networkLimiter.remaining(k.network),
          deps.accountLimiter.remaining(k.account),
        ]);
        return network > 0 && account > 0;
      } catch (error) {
        console.error("[code-guess-gate] limiter read failed; denying", error);
        return false;
      }
    },
    async recordWrongGuess(scope: CodeGuessScope, email: string, ip: string): Promise<void> {
      const k = keys(scope, email, ip);
      await Promise.all([
        deps.networkLimiter.limit(k.network).catch((error) => {
          console.error("[code-guess-gate] failed to record a wrong guess", error);
        }),
        deps.accountLimiter.limit(k.account).catch((error) => {
          console.error("[code-guess-gate] failed to record a wrong guess", error);
        }),
      ]);
    },
  };
}

export const codeGuessGate = createCodeGuessGate({
  networkLimiter: codeGuessDailyLimiter,
  accountLimiter: codeGuessAccountDailyLimiter,
});
