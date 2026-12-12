import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mintDemoToken } from '../src/demo-token';
import { ID_CONFIG, type IdConfig } from '../src/id-config';
import { Keys } from '../src/keys';
import { seedDemo } from '../src/seed';
import { Sessions } from '../src/sessions';
import { Teams } from '../src/teams';
import { Users } from '../src/users';
import { type Infra, startId, startInfra, type TestId } from './helpers';

// Credentials are generated per run into a temp file; nothing fixed is committed.
const credsFile = join(mkdtempSync(join(tmpdir(), 'id-demo-')), 'creds.json');
process.env.DEMO_CREDENTIALS_FILE = credsFile;

let infra: Infra;
let t: TestId;

beforeAll(async () => {
  infra = await startInfra();
  t = await startId(infra);
  // What `npm run seed` does with ID_SEED_DEMO=1, on this app's own database.
  await seedDemo(t.app.get(Teams), t.app.get(Users), t.app.get(Db), () => undefined);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await infra?.drop();
});

// Asynchronous on purpose: the script talks to this very process, which must keep serving.
const run = promisify(execFile);
const runToken = async (user: string) =>
  (
    await run('node', [join(__dirname, '..', 'scripts', 'token.mjs'), user], {
      env: { ...process.env, OIDC_ISSUER: t.url },
    })
  ).stdout.trim();

describe('scripts/token.mjs', () => {
  it('signs a demo user in through the real flow and prints a token the kit accepts', async () => {
    const token = await runToken('alice');
    const claims = decodeJwt(token);
    expect(claims).toMatchObject({
      sub: 'alice',
      name: 'Alice Martin',
      org: 'acme',
      role: 'admin',
      aud: 'urn:tunako:api',
      iss: t.url,
    });
  });

  it('works for a member too, and is accepted by the API', async () => {
    const token = await runToken('bob');
    const me = await t.get<{ id: string; teamIds: string[] }>(token, '/api/me');
    expect(me.body).toMatchObject({ id: 'bob', teamIds: ['direction'] });
    expect(await t.fga.check('user:bob', 'member', 'team:direction')).toBe(true);
  });

  it('seeding is idempotent', async () => {
    await seedDemo(t.app.get(Teams), t.app.get(Users), t.app.get(Db), () => undefined);
    expect(
      (await t.db.query("SELECT count(*) AS n FROM users WHERE id IN ('alice','bob','carol')")).rows[0].n,
    ).toBe('3');
  });
});

describe('cli token', () => {
  const deps = (seedDemo: boolean) => ({
    users: t.app.get(Users),
    sessions: t.app.get(Sessions),
    keys: t.app.get(Keys),
    id: { ...t.app.get<IdConfig>(ID_CONFIG), seedDemo },
    cfg: t.app.get<TunakoConfig>(TUNAKO_CONFIG),
  });

  it('refuses unless ID_SEED_DEMO is on, and says why', async () => {
    await expect(mintDemoToken(deps(false), 'alice')).rejects.toThrow(/ID_SEED_DEMO=1/);
  });

  it('mints a token the apps accept, with a live session behind its sid', async () => {
    const token = await mintDemoToken(deps(true), 'bob');
    expect(decodeJwt(token)).toMatchObject({
      sub: 'bob',
      name: 'Bob Durand',
      org: 'acme',
      role: 'member',
      aud: 'urn:tunako:api',
      iss: t.url,
    });
    const me = await t.get<{ id: string }>(token, '/api/me');
    expect(me.body.id).toBe('bob');
    const sid = decodeJwt(token).sid as string;
    expect(
      (await t.db.query('SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL', [sid])).rowCount,
    ).toBe(1);
  });

  it('refuses an unknown account', async () => {
    await expect(mintDemoToken(deps(true), 'nobody')).rejects.toThrow();
  });
});
