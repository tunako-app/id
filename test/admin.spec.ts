import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Domains } from '../src/integrations';
import { adminWithToken, Browser, type Infra, person, startId, startInfra, type TestId } from './helpers';

let infra: Infra;
let t: TestId;
let admin: Awaited<ReturnType<typeof adminWithToken>>;

beforeAll(async () => {
  infra = await startInfra();
  t = await startId(infra, { env: { TUNAKO_APPS: 'id,home' } });
  admin = await adminWithToken(t);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await infra?.drop();
});

const types = async (type: string) => (await t.outbox(type)).map((e) => e.data);

describe('groups', () => {
  it('manual groups: create, rename, fill, empty, delete, with events and OpenFGA tuples', async () => {
    const made = await t.call<{ id: string; origin: string; urn: string }>(
      admin.token,
      'POST',
      '/api/teams',
      { name: 'Projet Moreau' },
    );
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      id: 'projet-moreau',
      origin: 'manual',
      urn: 'urn:tunako:acme:id:team:projet-moreau',
    });
    expect((await t.call(admin.token, 'POST', '/api/teams', { name: 'projet moreau' })).status).toBe(409);
    const bob = await person(t, 'Bob Durand', 'bob@acme.example');
    expect((await t.call(bob.token, 'POST', '/api/teams', { name: 'Nope' })).status).toBe(403);
    expect((await t.call(admin.token, 'PUT', `/api/teams/projet-moreau/members/${bob.user.id}`)).status).toBe(
      204,
    );
    expect((await t.call(admin.token, 'PUT', `/api/teams/projet-moreau/members/${bob.user.id}`)).status).toBe(
      204,
    ); // idempotent
    expect(await t.fga.check(`user:${bob.user.id}`, 'member', 'team:projet-moreau')).toBe(true);
    expect(
      (await types('app.tunako.id.team.member.added')).filter((d) => d.userId === bob.user.id),
    ).toHaveLength(1);
    expect((await t.get<unknown[]>(bob.token, '/api/teams/projet-moreau/members')).body).toHaveLength(1);
    expect(
      (await t.get<{ memberCount: number }>(bob.token, '/api/teams/projet-moreau')).body.memberCount,
    ).toBe(1);
    expect(
      (
        await t.call<{ name: string }>(admin.token, 'PATCH', '/api/teams/projet-moreau', {
          name: 'Projet Moreau 2',
        })
      ).body.name,
    ).toBe('Projet Moreau 2');
    expect((await types('app.tunako.id.team.updated')).length).toBe(1);
    expect(
      (await t.call(admin.token, 'DELETE', `/api/teams/projet-moreau/members/${bob.user.id}`)).status,
    ).toBe(204);
    expect(await t.fga.check(`user:${bob.user.id}`, 'member', 'team:projet-moreau')).toBe(false);
    expect((await t.call(admin.token, 'PUT', '/api/teams/nope/members/x')).status).toBe(404);
    expect((await t.call(admin.token, 'PUT', '/api/teams/projet-moreau/members/ghost')).status).toBe(404);
    expect((await t.call(admin.token, 'DELETE', '/api/teams/projet-moreau')).status).toBe(204);
    expect((await t.outbox('app.tunako.id.team.deleted')).length).toBe(1);
    expect((await t.get(admin.token, '/api/teams/projet-moreau')).status).toBe(404);
  });

  it('automatic groups cannot be renamed, deleted or filled by hand', async () => {
    await t.db.query(
      "INSERT INTO teams (id, name, origin, people_team_urn) VALUES ('rh', 'RH', 'people', 'urn:tunako:acme:people:team:rh')",
    );
    const bob = (await t.get<Array<{ id: string }>>(admin.token, '/api/users?q=bob')).body[0];
    expect((await t.call(admin.token, 'PATCH', '/api/teams/rh', { name: 'X' })).status).toBe(409);
    expect((await t.call(admin.token, 'DELETE', '/api/teams/rh')).status).toBe(409);
    expect((await t.call(admin.token, 'PUT', `/api/teams/rh/members/${bob.id}`)).status).toBe(409);
    expect((await t.call(admin.token, 'DELETE', `/api/teams/rh/members/${bob.id}`)).status).toBe(409);
  });

  it('a group gives roles in apps: they are in the token of its members, for enabled apps', async () => {
    const made = await t.call<{ id: string }>(admin.token, 'POST', '/api/teams', { name: 'Comptables' });
    const carol = await person(t, 'Carol Petit', 'carol@acme.example');
    await t.call(admin.token, 'PUT', `/api/teams/${made.body.id}/members/${carol.user.id}`);
    expect(
      (await t.call(admin.token, 'PUT', `/api/teams/${made.body.id}/app-roles`, [{ app: 'nope', role: 'x' }]))
        .status,
    ).toBe(400);
    const put = await t.call<Array<{ app: string; role: string }>>(
      admin.token,
      'PUT',
      `/api/teams/${made.body.id}/app-roles`,
      [
        { app: 'home', role: 'comptable' },
        { app: 'expenses', role: 'approver' },
      ],
    );
    expect(put.status).toBe(200);
    expect(put.body).toHaveLength(2);
    expect((await t.get<unknown[]>(carol.token, `/api/teams/${made.body.id}/app-roles`)).body).toHaveLength(
      2,
    );
    expect((await t.call(carol.token, 'PUT', `/api/teams/${made.body.id}/app-roles`, [])).status).toBe(403);
    const ev = await types('app.tunako.id.team.approles.changed');
    expect(ev[0]).toMatchObject({
      teamUrn: 'urn:tunako:acme:id:team:comptables',
      appRoles: expect.arrayContaining([{ app: 'home', role: 'comptable' }]),
    });
    // Only `home` is enabled in this organization: `expenses` keeps its entry, unused.
    const token = (await new Browser(t).signInWithPasskey(carol.soft)).body.access_token;
    expect(decodeJwt(token).app_roles).toEqual(['home:comptable']);
  });
});

describe('accounts', () => {
  it('lets a person change their own name, language and time zone, and nothing else', async () => {
    const p = await person(t, 'Dora Self', 'dora@acme.example');
    const ok = await t.call<{ name: string; locale: string; timezone: string }>(
      p.token,
      'PATCH',
      `/api/users/${p.user.id}`,
      { name: 'Dora S.', locale: 'en', timezone: 'Europe/Lisbon' },
    );
    expect(ok.body).toMatchObject({ name: 'Dora S.', locale: 'en', timezone: 'Europe/Lisbon' });
    expect((await t.call(p.token, 'PATCH', `/api/users/${p.user.id}`, { role: 'admin' })).status).toBe(403);
    expect((await t.call(p.token, 'PATCH', `/api/users/${p.user.id}`, { email: 'x@y.z' })).status).toBe(403);
    expect((await t.call(p.token, 'PATCH', `/api/users/${admin.user.id}`, { name: 'Mallory' })).status).toBe(
      403,
    );
    const ev = (await types('app.tunako.id.user.updated')).find((d) => d.userId === p.user.id);
    expect(ev?.changed).toEqual(expect.arrayContaining(['name', 'locale', 'timezone']));
    // Admin makes an admin: the OpenFGA admin tuple follows.
    expect((await t.call(admin.token, 'PATCH', `/api/users/${p.user.id}`, { role: 'admin' })).status).toBe(
      200,
    );
    expect(await t.fga.check(`user:${p.user.id}`, 'admin', 'organization:acme')).toBe(true);
    expect((await t.call(admin.token, 'PATCH', `/api/users/${p.user.id}`, { role: 'member' })).status).toBe(
      200,
    );
    expect(await t.fga.check(`user:${p.user.id}`, 'admin', 'organization:acme')).toBe(false);
    expect(
      (await t.call(admin.token, 'PATCH', `/api/users/${admin.user.id}`, { role: 'member' })).status,
    ).toBe(403); // the last admin
    expect((await t.call(admin.token, 'POST', `/api/users/${admin.user.id}/disable`)).status).toBe(403);
  });

  it('the directory lists active people to everyone, other statuses to admins only', async () => {
    const p = await person(t, 'Eve Reader', 'eve@acme.example');
    const list = await t.get<Array<{ id: string; name: string; email: string }>>(p.token, '/api/users?q=EVE');
    expect(list.body.map((u) => u.id)).toEqual([p.user.id]);
    expect((await t.get(p.token, '/api/users?status=all')).status).toBe(403);
    expect((await t.get<unknown[]>(admin.token, '/api/users?status=all')).body.length).toBeGreaterThan(2);
    expect((await t.get(p.token, '/api/users/ghost')).status).toBe(404);
  });

  it('compromised: suspends, ends sessions, revokes passkeys and the fallback, tells Vault and Devices', async () => {
    const p = await person(t, 'Victor Hacked', 'victor@acme.example');
    await t.call(p.token, 'PUT', '/api/me/password', { newPassword: 'a very long password' });
    const r = await t.call<{ disabled: boolean; disabledReason: string }>(
      admin.token,
      'POST',
      `/api/users/${p.user.id}/compromised`,
    );
    expect(r.body).toMatchObject({ disabled: true, disabledReason: 'compromised' });
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    const left = await t.db.query(
      'SELECT (SELECT count(*) FROM passkeys WHERE user_id = $1) AS pk, (password_hash IS NULL) AS nopw FROM users WHERE id = $1',
      [p.user.id],
    );
    expect(left.rows[0]).toMatchObject({ pk: '0', nopw: true });
    const comp = (await types('app.tunako.id.user.compromised')).filter((d) => d.userId === p.user.id);
    expect(comp).toEqual([
      {
        userUrn: `urn:tunako:acme:id:user:${p.user.id}`,
        userId: p.user.id,
        declaredBy: admin.user.id,
        refs: [],
      },
    ]);
    expect((await types('app.tunako.id.user.disabled')).find((d) => d.userId === p.user.id)).toMatchObject({
      reason: 'compromised',
    });
    expect(await t.fga.check(`user:${p.user.id}`, 'member', 'organization:acme')).toBe(false);
    // Idempotent: no second event.
    await t.call(admin.token, 'POST', `/api/users/${p.user.id}/compromised`);
    expect(
      (await types('app.tunako.id.user.compromised')).filter((d) => d.userId === p.user.id),
    ).toHaveLength(1);
    // Re-enrolment is the admin's reset: enabling brings the account back, with a link to make a new passkey.
    await t.call(admin.token, 'POST', `/api/users/${p.user.id}/enable`);
    expect((await t.call(admin.token, 'POST', `/api/users/${p.user.id}/passkeys/reset`)).status).toBe(204);
    const link = await t.db.query(
      "SELECT purpose, expires_at - now() < interval '61 minutes' AS short FROM enrolments WHERE user_id = $1 AND purpose = 'reset'",
      [p.user.id],
    );
    expect(link.rows[0]).toMatchObject({ purpose: 'reset', short: true });
    expect(
      (await types('app.tunako.id.security.notice')).some(
        (d) => d.userId === p.user.id && d.notice === 'passkeys-reset',
      ),
    ).toBe(true);
    const log = await t.get<{ items: Array<{ type: string }> }>(
      admin.token,
      `/api/audit?subjectId=${p.user.id}`,
    );
    expect(log.body.items.map((i) => i.type)).toEqual(
      expect.arrayContaining(['account-compromised', 'passkeys-reset']),
    );
  });

  it('"this was not me" suspends the account and alerts the admins', async () => {
    const p = await person(t, 'Nina Notme', 'nina@acme.example');
    const notice = (await t.outbox('app.tunako.id.security.notice'))
      .map((e) => e.data)
      .find((d) => d.userId === p.user.id);
    const token = new URL(String(notice?.notMeUrl)).searchParams.get('token');
    expect((await t.call(null, 'POST', '/api/auth/not-me', { token })).status).toBe(204);
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    const alerts = (await t.get<Array<{ kind: string; userId: string }>>(admin.token, '/api/security/alerts'))
      .body;
    expect(alerts.some((a) => a.kind === 'account-to-disable' && a.userId === p.user.id)).toBe(true);
    expect((await t.call(null, 'POST', '/api/auth/not-me', { token })).status).toBe(400);
  });
});

describe('domains and aliases', () => {
  it('adds a domain, verifies it with a DNS record, then allows aliases on it', async () => {
    const records = new Map<string, string[]>();
    Object.assign(t.app.get(Domains), { resolver: async (n: string) => records.get(n) ?? [] });
    const d = await t.call<{
      id: string;
      status: string;
      verification: { type: string; name: string; value: string };
    }>(admin.token, 'POST', '/api/domains', { name: 'Delcourt-Atelier.fr' });
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({
      status: 'pending',
      verification: { type: 'TXT', name: '_tunako-id.delcourt-atelier.fr' },
    });
    expect((await t.call(admin.token, 'POST', '/api/domains', { name: 'delcourt-atelier.fr' })).status).toBe(
      409,
    );
    expect((await t.call(admin.token, 'POST', '/api/domains', { name: 'not a domain' })).status).toBe(400);
    const p = await person(t, 'Karim Alias', 'karim.alias@delcourt-atelier.fr');
    const alias = { aliases: ['k.alias@delcourt-atelier.fr'] };
    expect((await t.call(admin.token, 'PUT', `/api/users/${p.user.id}/aliases`, alias)).status).toBe(400); // not verified yet
    expect(
      (await t.call<{ status: string }>(admin.token, 'POST', `/api/domains/${d.body.id}/verify`)).body.status,
    ).toBe('pending');
    records.set('_tunako-id.delcourt-atelier.fr', [d.body.verification.value]);
    const v = await t.call<{ status: string; verifiedAt: string; primary: boolean }>(
      admin.token,
      'POST',
      `/api/domains/${d.body.id}/verify`,
    );
    expect(v.body).toMatchObject({ status: 'verified', primary: true });
    const ok = await t.call<{ aliases: string[] }>(
      admin.token,
      'PUT',
      `/api/users/${p.user.id}/aliases`,
      alias,
    );
    expect(ok.body.aliases).toEqual(['k.alias@delcourt-atelier.fr']);
    expect(
      (await types('app.tunako.id.user.updated')).some(
        (x) => x.userId === p.user.id && (x.changed as string[]).includes('aliases'),
      ),
    ).toBe(true);
    const other = await person(t, 'Other Person', 'other@delcourt-atelier.fr');
    expect((await t.call(admin.token, 'PUT', `/api/users/${other.user.id}/aliases`, alias)).status).toBe(409);
    expect(
      (
        await t.call(admin.token, 'PUT', `/api/users/${other.user.id}/aliases`, {
          aliases: ['x@elsewhere.example'],
        })
      ).status,
    ).toBe(400);
    // The alias signs in as the account: password sign-in finds the person by alias too.
    expect((await t.call(admin.token, 'DELETE', `/api/domains/${d.body.id}`)).status).toBe(409);
    expect((await t.get<unknown[]>(admin.token, '/api/domains')).body).toHaveLength(1);
  });
});

describe('policy, audit and retention', () => {
  it('validates the policy and writes every change to the audit log', async () => {
    const policy = (await t.get<Record<string, unknown>>(admin.token, '/api/policy')).body;
    expect(policy).toMatchObject({
      sessionHours: 168,
      passwordFallbackEnabled: true,
      maxFailedSignIns: 5,
      lockMinutes: 15,
      disabledAccountDeletionDays: 30,
    });
    expect((await t.call(admin.token, 'PUT', '/api/policy', { ...policy, sessionHours: 0 })).status).toBe(
      400,
    );
    expect(
      (await t.call(admin.token, 'PUT', '/api/policy', { ...policy, allowedCountries: ['FRA'] })).status,
    ).toBe(400);
    expect(
      (await t.call(admin.token, 'PUT', '/api/policy', { ...policy, secondFactorRequired: true })).status,
    ).toBe(200);
    const p = await person(t, 'Nonadmin P', 'nonadmin@acme.example');
    expect((await t.get(p.token, '/api/policy')).status).toBe(403);
    await t.call(admin.token, 'PUT', '/api/policy', policy);
    const log = await t.get<{
      items: Array<{ type: string; actorId: string; detail: { after?: { secondFactorRequired: boolean } } }>;
    }>(admin.token, '/api/audit?type=policy-changed');
    expect(log.body.items.length).toBe(2);
    expect(log.body.items.some((i) => i.detail.after?.secondFactorRequired === true)).toBe(true);
    expect(log.body.items[0].actorId).toBe(admin.user.id);
  });

  it('searches by person, type and date, pages with a cursor, and shows a person their own log', async () => {
    const p = await person(t, 'Audit Subject', 'auditsubject@acme.example');
    const all = await t.get<{
      items: Array<{ id: string; at: string; type: string }>;
      nextCursor: string | null;
    }>(admin.token, '/api/audit?limit=3');
    expect(all.body.items).toHaveLength(3);
    expect(all.body.nextCursor).toBeTruthy();
    const next = await t.get<{ items: Array<{ id: string }> }>(
      admin.token,
      `/api/audit?limit=3&cursor=${all.body.nextCursor}`,
    );
    expect(next.body.items[0].id).not.toBe(all.body.items[0].id);
    const mine = await t.get<{ items: Array<{ type: string; subjectId: string }> }>(p.token, '/api/me/audit');
    expect(mine.body.items.length).toBeGreaterThan(0);
    expect(
      mine.body.items.every(
        (i) => i.subjectId === p.user.id || (i as { actorId?: string }).actorId === p.user.id,
      ),
    ).toBe(true);
    const future = await t.get<{ items: unknown[] }>(
      admin.token,
      `/api/audit?from=${new Date(Date.now() + 86400_000).toISOString()}`,
    );
    expect(future.body.items).toEqual([]);
    expect((await t.get(admin.token, '/api/audit?from=nope')).status).toBe(400);
    expect((await t.get(p.token, '/api/audit')).status).toBe(403);
    const signIns = await t.get<{ items: Array<{ type: string }> }>(
      admin.token,
      `/api/audit?type=sign-in&subjectId=${p.user.id}`,
    );
    expect(signIns.body.items.length).toBeGreaterThan(0);
    expect(signIns.body.items.every((i) => i.type === 'sign-in')).toBe(true);
  });

  it('keeps the log twelve months by default, a duration the admin sets', async () => {
    expect(
      (await t.get<{ retentionMonths: number }>(admin.token, '/api/audit/settings')).body.retentionMonths,
    ).toBe(12);
    expect((await t.call(admin.token, 'PUT', '/api/audit/settings', { retentionMonths: 0 })).status).toBe(
      400,
    );
    await t.db.query(
      "INSERT INTO audit_events (type, at) VALUES ('old-thing', now() - interval '14 months'), ('recent-thing', now() - interval '2 months')",
    );
    await t.tick();
    const types2 = (
      await t.db.query<{ type: string }>(
        "SELECT type FROM audit_events WHERE type IN ('old-thing', 'recent-thing')",
      )
    ).rows.map((r) => r.type);
    expect(types2).toEqual(['recent-thing']);
    expect((await t.call(admin.token, 'PUT', '/api/audit/settings', { retentionMonths: 1 })).body).toEqual({
      retentionMonths: 1,
    });
    await t.tick();
    expect((await t.db.query("SELECT 1 FROM audit_events WHERE type = 'recent-thing'")).rowCount).toBe(0);
    await t.call(admin.token, 'PUT', '/api/audit/settings', { retentionMonths: 12 });
  });

  it('deletes an account disabled for too long and keeps its identifiers pseudonymized in the log', async () => {
    const p = await person(t, 'Gone Soon', 'gone@acme.example');
    await t.call(admin.token, 'POST', `/api/users/${p.user.id}/disable`);
    await t.db.query("UPDATE users SET disabled_at = now() - interval '31 days' WHERE id = $1", [p.user.id]);
    await t.tick();
    expect((await t.get(admin.token, `/api/users/${p.user.id}`)).status).toBe(404);
    const rows = await t.db.query<{ subject_id: string }>(
      "SELECT DISTINCT subject_id FROM audit_events WHERE type = 'user-disabled' AND subject_id LIKE 'deleted-%'",
    );
    expect(rows.rows.length).toBe(1);
    expect(
      (await t.db.query('SELECT 1 FROM audit_events WHERE subject_id = $1 OR actor_id = $1', [p.user.id]))
        .rowCount,
    ).toBe(0);
    expect((await t.outbox('app.tunako.id.user.deleted')).length).toBe(1);
  });
});

describe('third-party OIDC clients', () => {
  it('registers, changes and removes a client; the secret is shown once', async () => {
    const bad = await t.call(admin.token, 'POST', '/api/oidc/clients', {
      name: 'X',
      redirectUris: ['http://evil.example/cb'],
    });
    expect(bad.status).toBe(400);
    const made = await t.call<{ clientId: string; clientSecret?: string; kind: string }>(
      admin.token,
      'POST',
      '/api/oidc/clients',
      { name: 'Intranet ERP', redirectUris: ['https://erp.example/cb'] },
    );
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ kind: 'third-party' });
    expect(made.body.clientSecret?.length).toBeGreaterThan(20);
    const list = await t.get<Array<{ clientId: string; clientSecret?: string; kind: string }>>(
      admin.token,
      '/api/oidc/clients',
    );
    const mine = list.body.find((c) => c.clientId === made.body.clientId);
    expect(mine?.clientSecret).toBeUndefined();
    const up = await t.call<{ redirectUris: string[] }>(
      admin.token,
      'PATCH',
      `/api/oidc/clients/${made.body.clientId}`,
      { redirectUris: ['https://erp.example/cb', 'https://erp.example/cb2'] },
    );
    expect(up.body.redirectUris).toHaveLength(2);
    expect((await t.call(admin.token, 'PATCH', '/api/oidc/clients/ghost', { name: 'x' })).status).toBe(404);
    expect((await t.call(admin.token, 'DELETE', `/api/oidc/clients/${made.body.clientId}`)).status).toBe(204);
    const pub = await t.call<{ clientSecret?: string }>(admin.token, 'POST', '/api/oidc/clients', {
      name: 'Mobile',
      redirectUris: ['http://localhost:9000/cb'],
      confidential: false,
    });
    expect(pub.body.clientSecret).toBeUndefined();
  });
});

describe('cards', () => {
  it('describes users and teams for the hub, and refuses what it does not own', async () => {
    const p = await person(t, 'Card Person', 'card@acme.example');
    const user = await t.get<{ title: string; subtitle: string; url: string }>(
      p.token,
      `/api/refs/describe?urn=urn:tunako:acme:id:user:${p.user.id}`,
    );
    expect(user.status).toBe(200);
    expect(user.body).toMatchObject({ title: 'Card Person', subtitle: 'card@acme.example' });
    expect((await t.get(p.token, '/api/refs/describe?urn=urn:tunako:acme:id:team:ghost')).status).toBe(404);
    expect((await t.get(p.token, '/api/refs/describe?urn=urn:tunako:acme:drive:file:f1')).status).toBe(404);
    expect((await t.get(null, '/api/health')).body).toEqual({ status: 'ok', app: 'id' });
    expect((await t.get<{ clientId: string; issuer: string }>(null, '/config.json')).body).toMatchObject({
      clientId: 'id-web',
      issuer: t.url,
    });
  });
});
