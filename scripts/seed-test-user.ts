// Dev-only: seed a verified student account into the local DB, bypassing the
// email-OTP action layer (calls the register handler directly). For local UI
// verification only. Run:
//   SEED_TEST_PASSWORD='pick-one' npx tsx --env-file=.env.local scripts/seed-test-user.ts
// No real email or password lives in this file (security audit 03/12/2026).
import { handleRegister } from '@/server/users';

async function main() {
  const password = process.env.SEED_TEST_PASSWORD?.trim();
  if (!password || password.length < 10) {
    throw new Error('Set SEED_TEST_PASSWORD (10+ characters) for the local test account.');
  }
  const res: unknown = await handleRegister({
    name: 'Local Test Student',
    email: process.env.SEED_TEST_EMAIL?.trim() || 'test-student@example.test',
    password,
    role: 'student',
    mobile: '9000000001',
    location: 'Tripura',
  } as never);
  console.log('register result:', JSON.stringify(res, null, 2).slice(0, 800));
}

main().then(() => process.exit(0)).catch((e) => { console.error('SEED FAILED:', e); process.exit(1); });
