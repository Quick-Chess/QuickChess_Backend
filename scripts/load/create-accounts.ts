/**
 * Create the load-test accounts (GitHub issue #257): <prefix>001 … <prefix><count>, all with the
 * password in LOADTEST_PASSWORD, through the normal sign-up (POST /api/auth/sign-up/email).
 * Accounts that already exist are left as they are, so it can be run again to add more.
 *
 *   LOADTEST_PASSWORD=… npx tsx scripts/load/create-accounts.ts --api https://<api> \
 *     --origin https://<a CORS_ORIGINS entry> --count 100
 *
 * Options: --prefix (default loadtest-), --from (the first number, default 1), --email-domain
 * (default example.com: sign-up needs an email; nothing is sent to it).
 *
 * The password comes only from the environment and is never printed. Sign-up is limited per
 * address (RATE_LIMIT_SIGN_UP, 5 an hour): raise it on the server while this runs; a 429 waits
 * for X-Retry-After (at most a minute) and tries again.
 */
import { parseArgs } from 'node:util';
import { accountEmail, accountName, DEFAULT_PREFIX } from '../../load-tests/lib/accounts.js';

const { values } = parseArgs({
  options: {
    api: { type: 'string' },
    origin: { type: 'string', default: 'http://localhost:5173' },
    count: { type: 'string' },
    from: { type: 'string', default: '1' },
    prefix: { type: 'string', default: DEFAULT_PREFIX },
    'email-domain': { type: 'string', default: 'example.com' },
  },
});

const password = process.env.LOADTEST_PASSWORD ?? '';
if (!values.api || !values.count || password.length < 8) {
  console.error('Usage: LOADTEST_PASSWORD=<8+ characters> npx tsx scripts/load/create-accounts.ts');
  console.error('         --api https://<api> --origin <a CORS_ORIGINS entry> --count <n>');
  console.error('Options: --prefix loadtest-, --from 1, --email-domain example.com');
  process.exit(2);
}

const api = values.api.replace(/\/+$/, '');
const first = Number(values.from);
const last = first + Number(values.count) - 1;

/** Sign up one account: 'created', 'exists', or throws. */
async function signUp(username: string): Promise<'created' | 'exists'> {
  for (let attempt = 1; attempt <= 10; attempt++) {
    const response = await fetch(`${api}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: values.origin! },
      body: JSON.stringify({
        username,
        name: username,
        email: accountEmail(username, values['email-domain']!),
        password,
      }),
    });
    if (response.ok) return 'created';
    const body = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    if (response.status === 429) {
      const seconds = Math.min(60, Number(response.headers.get('X-Retry-After')) || 10);
      console.log(`  sign-up limit reached: waiting ${seconds} s`);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      continue;
    }
    if (/ALREADY|EXISTS|TAKEN/i.test(body.code ?? '')) return 'exists';
    throw new Error(`${username}: ${response.status} ${body.code ?? ''} ${body.message ?? ''}`);
  }
  throw new Error(`${username}: still refused (429) after 10 tries`);
}

let created = 0;
let existing = 0;
for (let index = first; index <= last; index++) {
  const username = accountName(values.prefix!, index);
  const outcome = await signUp(username);
  if (outcome === 'created') created++;
  else existing++;
  console.log(`${username} ${outcome}`);
}
console.log(
  `Done: ${created} created, ${existing} already there (${values.prefix}${String(first).padStart(3, '0')} …).`,
);
