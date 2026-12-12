import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminWithToken, type Infra, person, startId, startInfra, startPeople, type TestId } from './helpers';

let infra: Infra;
let t: TestId;
let people: Awaited<ReturnType<typeof startPeople>>;
let entra: Server;
let admin: Awaited<ReturnType<typeof adminWithToken>>;

const graphUsers = [
  {
    id: 'e1',
    displayName: 'Ana Entra',
    mail: 'ana@acme.example',
    jobTitle: 'Accountant',
    department: 'Comptabilité',
    accountEnabled: true,
  },
  { id: 'e2', displayName: 'Ben Entra', userPrincipalName: 'ben@acme.example', accountEnabled: true },
  { id: 'e3', displayName: 'Old Leaver', mail: 'old@acme.example', accountEnabled: false },
];

beforeAll(async () => {
  infra = await startInfra();
  people = await startPeople();
  // A stand-in for login.microsoftonline.com and graph.microsoft.com.
  entra = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.includes('/oauth2/v2.0/token')) res.end(JSON.stringify({ access_token: 'graph-token' }));
    else if (req.headers.authorization === 'Bearer graph-token')
      res.end(JSON.stringify({ value: graphUsers }));
    else {
      res.statusCode = 401;
      res.end('{}');
    }
  });
  await new Promise<void>((r) => entra.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(entra.address() as AddressInfo).port}`;
  t = await startId(infra, {
    env: { APP_URL_PEOPLE: people.url, ENTRA_LOGIN_URL: base, ENTRA_GRAPH_URL: base },
  });
  admin = await adminWithToken(t);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await people?.stop();
  await new Promise((r) => entra.close(r));
  await infra?.drop();
});

const settings = {
  enabled: true,
  tenantId: 'tenant-1',
  clientId: 'client-1',
  clientSecret: 's3cret',
  intervalMinutes: 30,
  coexistenceUntil: '2099-01-31',
};

describe('Entra coexistence', () => {
  it('keeps the settings, never reads the secret back', async () => {
    const empty = await t.get<{ enabled: boolean; clientSecretSet: boolean }>(admin.token, '/api/entra/sync');
    expect(empty.body).toMatchObject({ enabled: false, clientSecretSet: false });
    expect(
      (await t.call(admin.token, 'PUT', '/api/entra/sync', { ...settings, intervalMinutes: 1 })).status,
    ).toBe(400);
    const saved = await t.call<Record<string, unknown>>(admin.token, 'PUT', '/api/entra/sync', settings);
    expect(saved.body).toMatchObject({
      enabled: true,
      tenantId: 'tenant-1',
      intervalMinutes: 30,
      clientSecretSet: true,
    });
    expect(JSON.stringify(saved.body)).not.toContain('s3cret');
    expect(JSON.stringify((await t.get(admin.token, '/api/entra/sync')).body)).not.toContain('s3cret');
    // Omitting the secret keeps the current one.
    const { clientSecret: _s, ...noSecret } = settings;
    expect(
      (await t.call<{ clientSecretSet: boolean }>(admin.token, 'PUT', '/api/entra/sync', noSecret)).body
        .clientSecretSet,
    ).toBe(true);
    const member = await person(t, 'Not Admin', 'notadmin@acme.example');
    expect((await t.get(member.token, '/api/entra/sync')).status).toBe(403);
  });

  it("run: reads Entra and hands the accounts to People's import (preview, then apply)", async () => {
    const dry = await t.call<{ importId: string; dryRun: boolean }>(
      admin.token,
      'POST',
      '/api/entra/sync/run',
      { dryRun: true },
    );
    expect(dry.body).toEqual({ importId: 'imp-1', dryRun: true });
    expect(people.imports).toHaveLength(1);
    const sent = people.imports[0] as {
      body: { source: string; records: Array<Record<string, unknown>> };
      auth: string;
    };
    expect(sent.body.source).toBe('entra');
    // The disabled Entra account is left out; the others carry what Entra knows.
    expect(sent.body.records.map((r) => r.sourceId)).toEqual(['e1', 'e2']);
    expect(sent.body.records[0]).toMatchObject({
      name: 'Ana Entra',
      email: 'ana@acme.example',
      jobTitle: 'Accountant',
      teamNames: ['Comptabilité'],
    });
    expect(sent.body.records[1].email).toBe('ben@acme.example');
    expect(decodeJwt(sent.auth.slice(7)).sub).toBe(admin.user.id);
    const real = await t.call<{ dryRun: boolean }>(admin.token, 'POST', '/api/entra/sync/run', {});
    expect(real.body.dryRun).toBe(false);
    expect(
      (await t.get<{ lastImportId: string; lastRunAt: string }>(admin.token, '/api/entra/sync')).body
        .lastImportId,
    ).toBe('imp-1');
  });

  it('runs by itself when due, and stops after the coexistence date', async () => {
    const before = people.imports.length;
    await t.tick(); // just ran: not due
    expect(people.imports.length).toBe(before);
    await t.db.query(
      `UPDATE settings SET value = jsonb_set(value, '{lastRunAt}', to_jsonb((now() - interval '2 hours')::text)) WHERE key = 'entra'`,
    );
    await t.tick();
    expect(people.imports.length).toBe(before + 1); // one import preview (the apply is a second call)
    await t.db.query(
      `UPDATE settings SET value = jsonb_set(jsonb_set(value, '{coexistenceUntil}', '"2020-01-01"'), '{lastRunAt}', 'null') WHERE key = 'entra'`,
    );
    await t.tick();
    expect(people.imports.length).toBe(before + 1);
    expect((await t.get<{ enabled: boolean }>(admin.token, '/api/entra/sync')).body.enabled).toBe(false);
    await t.call(admin.token, 'PUT', '/api/entra/sync', settings);
  });

  it('cut-over: stops the sync for good, lists the accounts not migrated, keeps the report', async () => {
    expect((await t.get(admin.token, '/api/entra/cutover')).status).toBe(404);
    await person(t, 'Ana Entra', 'ana@acme.example'); // Ana is migrated, Ben is not
    const done = await t.call<{
      cutOverAt: string;
      doneBy: string;
      unmigrated: Array<{ entraId: string; email: string }>;
    }>(admin.token, 'POST', '/api/entra/cutover');
    expect(done.status).toBe(200);
    expect(done.body.doneBy).toBe(admin.user.id);
    expect(done.body.unmigrated.map((u) => u.entraId)).toEqual(['e2']);
    expect(done.body.unmigrated[0].email).toBe('ben@acme.example');
    expect((await t.call(admin.token, 'POST', '/api/entra/cutover')).status).toBe(409);
    const report = await t.get<{ unmigrated: unknown[] }>(admin.token, '/api/entra/cutover');
    expect(report.body.unmigrated).toHaveLength(1);
    expect((await t.call(admin.token, 'PUT', '/api/entra/sync', settings)).status).toBe(409);
    expect((await t.call(admin.token, 'POST', '/api/entra/sync/run', {})).status).toBe(409);
    expect(
      (await t.get<{ cutOverAt: string; enabled: boolean }>(admin.token, '/api/entra/sync')).body,
    ).toMatchObject({ enabled: false });
    const audit = await t.get<{ items: unknown[] }>(admin.token, '/api/audit?type=entra-cutover');
    expect(audit.body.items).toHaveLength(1);
  });
});
