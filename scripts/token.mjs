#!/usr/bin/env node
// Prints an access token for a demo user by driving the REAL authorization code + PKCE flow over HTTP
// (no browser, nothing special on the server): authorize -> sign-in page -> password -> TOTP code -> code ->
// token endpoint, with the `tunako-cli` client and the audience urn:tunako:api. For tests and scripts.
//   node scripts/token.mjs alice            prints the access token (a JWT)
//   node scripts/token.mjs alice --json     prints the whole token response
// Needs the demo accounts: `ID_SEED_DEMO=1 npm run seed` (the generated password and TOTP secret are read from .demo-credentials.json).
// Env: OIDC_ISSUER (default http://localhost:5100), DEMO_PASSWORD, DEMO_TOTP_SECRET, DEMO_CREDENTIALS_FILE, DEMO_EMAIL_DOMAIN.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const user = process.argv[2];
const asJson = process.argv.includes('--json');
if (!user || user.startsWith('--')) {
  console.error('usage: node scripts/token.mjs <alice|bob|carol|email> [--json]');
  process.exit(2);
}
const ISSUER = process.env.OIDC_ISSUER ?? 'http://localhost:5100';
// The seed writes the generated credentials to this gitignored file; the env vars win over it.
const CREDS_FILE = process.env.DEMO_CREDENTIALS_FILE ?? '.demo-credentials.json';
const saved = existsSync(CREDS_FILE) ? JSON.parse(readFileSync(CREDS_FILE, 'utf8')) : {};
const PASSWORD = process.env.DEMO_PASSWORD ?? saved.password;
const SECRET = process.env.DEMO_TOTP_SECRET ?? saved.totpSecret;
if (!PASSWORD || !SECRET) {
  console.error(
    `no demo credentials: run \`ID_SEED_DEMO=1 npm run seed\` or set DEMO_PASSWORD and DEMO_TOTP_SECRET (file: ${CREDS_FILE})`,
  );
  process.exit(2);
}
const EMAIL = user.includes('@') ? user : `${user}@${process.env.DEMO_EMAIL_DOMAIN ?? 'acme.example'}`;
const CLIENT_ID = 'tunako-cli';
const REDIRECT = `${ISSUER}/cli/callback`;
const RESOURCE = 'urn:tunako:api';

const b64url = (buf) => buf.toString('base64url');

/** RFC 6238, six digits, thirty seconds, SHA-1. */
function totp(secret, step) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const key = [];
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from(key)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash('sha256').update(verifier).digest());
const state = b64url(randomBytes(8));

// A minimal cookie jar: name -> value.
const jar = new Map();
function store(res) {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value === '' || /max-age=0/i.test(line)) jar.delete(name);
    else jar.set(name, value);
  }
}
const cookie = () => [...jar].map(([n, v]) => `${n}=${v}`).join('; ');

async function request(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    redirect: 'manual',
    headers: { ...init.headers, cookie: cookie() },
  });
  store(res);
  return res;
}

/** Follows redirects by hand until the CLI callback (never fetched: nothing listens there) or the sign-in page. */
async function follow(res, from) {
  for (let hops = 0; hops < 12; hops++) {
    if (res.status < 300 || res.status > 399) return { res };
    const next = new URL(res.headers.get('location'), from).toString();
    if (next.startsWith(REDIRECT)) return { callback: new URL(next) };
    if (new URL(next).pathname === '/sign-in') return { signIn: new URL(next) };
    from = next;
    res = await request(next);
  }
  throw new Error('too many redirects');
}

const postJson = (path, body) =>
  request(`${ISSUER}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const authUrl = new URL(`${ISSUER}/auth`);
authUrl.search = new URLSearchParams({
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT,
  response_type: 'code',
  scope: 'openid profile email',
  resource: RESOURCE,
  state,
  code_challenge: challenge,
  code_challenge_method: 'S256',
}).toString();

let step = await follow(await request(authUrl), authUrl);
if (step.signIn) {
  const uid = step.signIn.searchParams.get('uid');
  const pw = await postJson('/api/auth/password', { email: EMAIL, password: PASSWORD });
  if (pw.status !== 200) throw new Error(`password refused (${pw.status}): ${await pw.text()}`);
  const { challengeId } = await pw.json();
  // A code works once: if this thirty-second step was used a moment ago, wait for the next one.
  let done;
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = Math.floor(Date.now() / 30_000);
    const code = totp(SECRET, now + attempt);
    done = await postJson('/api/auth/second-factor', { challengeId, code, uid });
    if (done.status === 200) break;
  }
  if (done.status !== 200) throw new Error(`second factor refused (${done.status}): ${await done.text()}`);
  const { redirectTo, next } = await done.json();
  if (!redirectTo)
    throw new Error(`the account needs a passkey first (next: ${next}): open ${ISSUER}/sign-in in a browser`);
  step = await follow(await request(new URL(redirectTo, ISSUER)), ISSUER);
}
const cb = step.callback;
if (!cb) throw new Error('the authorization did not complete');
if (cb.searchParams.get('error')) {
  throw new Error(
    `authorization error: ${cb.searchParams.get('error')} ${cb.searchParams.get('error_description') ?? ''}`,
  );
}
if (cb.searchParams.get('state') !== state) throw new Error('state mismatch');

const tokenRes = await fetch(`${ISSUER}/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    code: cb.searchParams.get('code'),
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    resource: RESOURCE,
  }).toString(),
});
const tokens = await tokenRes.json();
if (!tokenRes.ok) throw new Error(`token endpoint ${tokenRes.status}: ${JSON.stringify(tokens)}`);
console.log(asJson ? JSON.stringify(tokens, null, 2) : tokens.access_token);
