import { Controller, Get, type INestApplication, Req } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Outbox, TunakoModule } from '@tunako/nest';
import { decodeJwt } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/sessions';
import {
  adminWithToken,
  Browser,
  type Infra,
  person,
  startId,
  startInfra,
  type TestId,
  waitFor,
} from './helpers';

@Controller('whoami')
class WhoAmI {
  @Get()
  me(@Req() req: { user: unknown }) {
    return req.user;
  }
}

let infra: Infra;
let t: TestId;
let admin: Awaited<ReturnType<typeof adminWithToken>>;
let other: INestApplication;
let otherUrl: string;
let otherDb: string;

type Revoked = { userId: string; sid: string | null; revokedAt: string; refs: unknown[]; userUrn: string };
// The sign-up of a test person ends its enrolment session: count only what happens after `mark`.
const marks = new Map<string, number>();
const mark = async (userId: string) => {
  marks.set(userId, (await all(userId)).length);
};
const all = async (userId: string) =>
  (await t.outbox('app.tunako.id.session.revoked')).filter((e) => e.data.userId === userId);
const revoked = async (userId: string) =>
  (await all(userId))
    .slice(marks.get(userId) ?? 0)
    .map((e) => ({ ...e, data: e.data as unknown as Revoked }));

beforeAll(async () => {
  infra = await startInfra();
  t = await startId(infra);
  admin = await adminWithToken(t);
  // A second NestJS app (Chat) using the kit's AuthGuard, with its own database, against ID's JWKS.
  otherDb = `${infra.dbName}_chat`;
  const a = new pg.Client({ connectionString: infra.databaseUrl.replace(/\/[^/]+$/, '/postgres') });
  await a.connect();
  await a.query(`CREATE DATABASE ${otherDb}`);
  await a.end();
  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'chat',
        migrationsDir: `${__dirname}/chat-migrations`,
        config: {
          databaseUrl: infra.databaseUrl.replace(infra.dbName, otherDb),
          natsStream: infra.stream,
          natsSubjectPrefix: infra.prefix,
          openfgaUrl: t.cfg.openfgaUrl,
          openfgaStoreName: infra.storeName,
          oidcIssuer: t.cfg.oidcIssuer,
          oidcJwksUrl: t.cfg.oidcJwksUrl,
          revocationRefreshMs: 200,
          relay: false,
          port: 0,
        },
      }),
    ],
    controllers: [WhoAmI],
  }).compile();
  other = module.createNestApplication();
  other.setGlobalPrefix('api');
  await other.listen(0, '127.0.0.1');
  otherUrl = (await other.getUrl()).replace('[::1]', '127.0.0.1');
}, 60_000);

afterAll(async () => {
  await other?.close();
  await t?.stop();
  const a = new pg.Client({ connectionString: infra.databaseUrl.replace(/\/[^/]+$/, '/postgres') });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${otherDb} WITH (FORCE)`);
  await a.end();
  await infra?.drop();
});

const whoami = (token: string) =>
  fetch(`${otherUrl}/api/whoami`, { headers: { Authorization: `Bearer ${token}` } });

describe('id.session.revoked', () => {
  it('reads the claims from req.user in another app and keeps sid, role, kind in the token', async () => {
    const p = await person(t, 'Claim Carl', 'carl@acme.example');
    const claims = decodeJwt(p.token);
    expect(claims.sid).toBeTruthy();
    expect(claims.iat).toBeTypeOf('number');
    expect(claims.kind).toBe('person');
    expect(claims.role).toBeTruthy();
    const res = await whoami(p.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: p.user.id,
      sid: claims.sid,
      kind: 'person',
      role: claims.role,
    });
  });

  it('emits one event for a revoked session, in its transaction, and the other app then refuses its token', async () => {
    const p = await person(t, 'Rev Rita', 'revrita@acme.example');
    const second = (await new Browser(t).signInWithPasskey(p.soft)).body.access_token;
    const sidB = decodeJwt(second).sid as string;
    expect((await whoami(second)).status).toBe(200);
    await mark(p.user.id);
    const before = Date.now();
    const res = await t.call(p.token, 'DELETE', `/api/me/sessions/${sidB}`);
    expect(res.status).toBe(204);
    const events = await revoked(p.user.id);
    expect(events).toHaveLength(1);
    expect(events[0].subject).toBe(`urn:tunako:acme:id:user:${p.user.id}`);
    expect(events[0].data).toMatchObject({ sid: sidB, userId: p.user.id, refs: [] });
    // ID's own clock: the same one that sets `iat`.
    const at = Date.parse(events[0].data.revokedAt);
    expect(at).toBeGreaterThanOrEqual(before - 5);
    expect(at).toBeLessThanOrEqual(Date.now() + 5);
    await t.app.get(Outbox).relayOnce();
    await waitFor(async () => (await whoami(second)).status === 401, 15_000);
    // The first session is not revoked.
    expect((await whoami(p.token)).status).toBe(200);
  });

  it('"sign out everywhere" from the other sessions names each one, so the kept one stays valid', async () => {
    const p = await person(t, 'Every Eve', 'eve@acme.example');
    const second = (await new Browser(t).signInWithPasskey(p.soft)).body.access_token;
    const third = (await new Browser(t).signInWithPasskey(p.soft)).body.access_token;
    await mark(p.user.id);
    const res = await t.call(p.token, 'POST', '/api/me/sessions/revoke-others');
    expect(res.status).toBe(204);
    const events = await revoked(p.user.id);
    expect(events.map((e) => e.data.sid).sort()).toEqual(
      [decodeJwt(second).sid as string, decodeJwt(third).sid as string].sort(),
    );
    await t.app.get(Outbox).relayOnce();
    await waitFor(
      async () => (await whoami(second)).status === 401 && (await whoami(third)).status === 401,
      15_000,
    );
    expect((await whoami(p.token)).status).toBe(200);
  });

  it('an admin ending every session of a person emits sid null once, and every old token dies', async () => {
    const p = await person(t, 'All Abe', 'abe@acme.example');
    const second = (await new Browser(t).signInWithPasskey(p.soft)).body.access_token;
    await mark(p.user.id);
    const res = await t.call(admin.token, 'DELETE', `/api/users/${p.user.id}/sessions`);
    expect(res.status).toBe(204);
    const events = await revoked(p.user.id);
    expect(events).toHaveLength(1);
    expect(events[0].data.sid).toBeNull();
    await t.app.get(Outbox).relayOnce();
    await waitFor(
      async () => (await whoami(p.token)).status === 401 && (await whoami(second)).status === 401,
      15_000,
    );
  });

  it('a revocation that finds nothing to end emits nothing', async () => {
    const p = await person(t, 'None Nan', 'nan@acme.example');
    await mark(p.user.id);
    expect(await t.app.get(Sessions).revokeAll('nobody')).toBe(0);
    expect(await revoked('nobody')).toHaveLength(0);
    expect(await revoked(p.user.id)).toHaveLength(0);
  });
});
