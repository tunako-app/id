import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Algorithm, hash } from '@node-rs/argon2';
import type { Db } from '@tunako/nest';
import type { Teams } from './teams';
import { type UserRow, type Users } from './users';

const DEMO = [
  {
    id: 'alice',
    name: 'Alice Martin',
    email: 'alice@acme.example',
    role: 'admin' as const,
    teams: ['Direction'],
  },
  { id: 'bob', name: 'Bob Durand', email: 'bob@acme.example', role: 'member' as const, teams: ['Direction'] },
  {
    id: 'carol',
    name: 'Carol Petit',
    email: 'carol@acme.example',
    role: 'member' as const,
    teams: ['Commerce'],
  },
];

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const randomBase32 = (n: number) => Array.from(randomBytes(n), (b) => B32[b % 32]).join('');

/**
 * Demo credentials: the env vars win, then the local gitignored file (so a second seed keeps the same
 * values), then fresh random ones. Nothing fixed is ever committed. The file is written with mode 0600.
 */
export function demoCredentials(env = process.env) {
  const file = env.DEMO_CREDENTIALS_FILE ?? '.demo-credentials.json';
  const saved: { password?: string; totpSecret?: string } = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : {};
  const password = env.DEMO_PASSWORD ?? saved.password ?? randomBytes(18).toString('base64url');
  const totpSecret = env.DEMO_TOTP_SECRET ?? saved.totpSecret ?? randomBase32(32);
  if (password !== saved.password || totpSecret !== saved.totpSecret)
    writeFileSync(file, `${JSON.stringify({ password, totpSecret }, null, 2)}\n`, { mode: 0o600 });
  return { password, totpSecret, file };
}

export async function seedDemo(teams: Teams, users: Users, db: Db, out: (s: string) => void) {
  const { password, totpSecret: secret, file } = demoCredentials();
  const passwordHash = await hash(password, { algorithm: Algorithm.Argon2id });
  const names = new Map((await teams.list()).map((t) => [t.name, t.id]));
  for (const t of new Set(DEMO.flatMap((d) => d.teams))) {
    if (!names.has(t)) names.set(t, (await teams.create('system', t)).id);
  }
  for (const d of DEMO) {
    let row: UserRow | null = await users.row(d.id);
    if (!row) {
      const after: Array<(q?: never) => Promise<unknown>> = [];
      row = (
        await db.tx((c) =>
          users.fromEmployee(
            c,
            {
              preferredId: d.id,
              employeeUrn: `urn:tunako:acme:people:employee:${d.id}`,
              name: d.name,
              email: d.email,
              startDate: '2026-01-01',
              role: d.role,
            },
            'seed',
            after as never,
          ),
        )
      ).user;
      for (const f of after) await f();
      out(`created ${d.id}`);
    }
    // Demo only: a generated password and TOTP secret, so the command-line client can sign in without a browser.
    await db.query(
      'UPDATE users SET password_hash = $2, totp_secret = $3, totp_confirmed = true, passkey_prompt_skipped = true WHERE id = $1',
      [row.id, passwordHash, secret],
    );
    for (const t of d.teams)
      await teams.addMember('system', names.get(t) as string, row.id).catch(() => undefined);
  }
  out(`demo accounts: ${DEMO.map((d) => d.id).join(', ')}; password and TOTP secret are in ${file}`);
}
