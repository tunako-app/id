import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminWithToken, type Infra, person, startId, startInfra, type TestId } from './helpers';

let infra: Infra;
let t: TestId;
let admin: Awaited<ReturnType<typeof adminWithToken>>;
let scim: string;
let tokenId: string;

beforeAll(async () => {
  infra = await startInfra();
  t = await startId(infra);
  admin = await adminWithToken(t);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await infra?.drop();
});

const call = <T = Record<string, unknown>>(method: string, path: string, body?: unknown, token = scim) =>
  t.call<T>(token, method, `/scim/v2${path}`, body, { 'content-type': 'application/scim+json' });

describe('SCIM tokens', () => {
  it('are created once (value shown once), listed without value, revoked', async () => {
    const made = await t.call<{ id: string; token: string; name: string }>(
      admin.token,
      'POST',
      '/api/scim/tokens',
      { name: 'Entra provisioning' },
    );
    expect(made.status).toBe(201);
    expect(made.body.token).toMatch(/^scim_/);
    scim = made.body.token;
    tokenId = made.body.id;
    const list = await t.get<Array<Record<string, unknown>>>(admin.token, '/api/scim/tokens');
    expect(list.body).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(scim);
    expect(list.body[0]).toMatchObject({ id: tokenId, name: 'Entra provisioning', lastUsedAt: null });
    expect((await t.call(admin.token, 'POST', '/api/scim/tokens', { name: '' })).status).toBe(400);
    const p = await person(t, 'Plain P', 'plainp@acme.example');
    expect((await t.get(p.token, '/api/scim/tokens')).status).toBe(403);
    const audit = await t.get<{ items: Array<{ type: string }> }>(
      admin.token,
      '/api/audit?type=token-created',
    );
    expect(audit.body.items.length).toBe(1);
  });

  it('are refused as an OIDC token, and an OIDC token is refused by SCIM', async () => {
    expect((await t.get(scim, '/api/me')).status).toBe(401);
    expect((await call('GET', '/Users', undefined, admin.token)).status).toBe(401);
    expect((await call('GET', '/Users', undefined, 'scim_wrong')).status).toBe(401);
    const err = await call<{ schemas: string[]; status: string }>('GET', '/Users', undefined, 'scim_wrong');
    expect(err.body).toMatchObject({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '401',
    });
  });
});

describe('SCIM Users', () => {
  it('describes the server and lists users, with the userName filter', async () => {
    const cfg = await call<{ patch: { supported: boolean }; bulk: { supported: boolean } }>(
      'GET',
      '/ServiceProviderConfig',
    );
    expect(cfg.body.patch.supported).toBe(true);
    expect(cfg.body.bulk.supported).toBe(false);
    const p = await person(t, 'Sue Scim', 'sue@acme.example');
    const all = await call<{
      totalResults: number;
      Resources: Array<{ id: string; userName: string; active: boolean; schemas: string[] }>;
    }>('GET', '/Users');
    expect(all.status).toBe(200);
    expect(all.headers.get('content-type')).toContain('application/scim+json');
    expect(all.body.totalResults).toBeGreaterThanOrEqual(2);
    expect(all.body.Resources[0].schemas).toEqual(['urn:ietf:params:scim:schemas:core:2.0:User']);
    const one = await call<{ totalResults: number; Resources: Array<{ id: string }> }>(
      'GET',
      `/Users?filter=${encodeURIComponent('userName eq "SUE@acme.example"')}`,
    );
    expect(one.body.totalResults).toBe(1);
    expect(one.body.Resources[0].id).toBe(p.user.id);
    expect((await call('GET', `/Users?filter=${encodeURIComponent('emails co "x"')}`)).status).toBe(400);
    const page = await call<{ itemsPerPage: number; Resources: unknown[] }>(
      'GET',
      '/Users?count=1&startIndex=2',
    );
    expect(page.body.Resources).toHaveLength(1);
    const got = await call<{
      userName: string;
      name: { formatted: string };
      emails: Array<{ value: string }>;
    }>('GET', `/Users/${p.user.id}`);
    expect(got.body).toMatchObject({ userName: 'sue@acme.example', name: { formatted: 'Sue Scim' } });
    expect((await call('GET', '/Users/ghost')).status).toBe(404);
  });

  it('cannot create a person: People is the source', async () => {
    const r = await call<{ scimType: string; detail: string }>('POST', '/Users', {
      userName: 'new@acme.example',
    });
    expect(r.status).toBe(403);
    expect(r.body.detail).toContain('People');
  });

  it('active false disables (PATCH, PUT, DELETE), active true enables; a user is never erased', async () => {
    const p = await person(t, 'Dis Able', 'disable@acme.example');
    const off = await call<{ active: boolean }>('PATCH', `/Users/${p.user.id}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
    });
    expect(off.body.active).toBe(false);
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    expect(
      (await t.outbox('app.tunako.id.user.disabled')).some(
        (e) => e.data.userId === p.user.id && e.tunakoactor === 'scim:Entra provisioning',
      ),
    ).toBe(true);
    expect(await t.fga.check(`user:${p.user.id}`, 'member', 'organization:acme')).toBe(false);
    const on = await call<{ active: boolean }>('PUT', `/Users/${p.user.id}`, {
      active: true,
      displayName: 'Dis Able',
    });
    expect(on.body.active).toBe(true);
    expect((await call('DELETE', `/Users/${p.user.id}`)).status).toBe(204);
    expect((await t.get<{ disabled: boolean }>(admin.token, `/api/users/${p.user.id}`)).body.disabled).toBe(
      true,
    );
    // Replace the name with the no-path form some directories send.
    const named = await call<{ displayName: string }>('PATCH', `/Users/${p.user.id}`, {
      Operations: [{ op: 'replace', value: { displayName: 'Dis Abled' } }],
    });
    expect(named.body.displayName).toBe('Dis Abled');
    expect((await t.get<{ name: string }>(admin.token, `/api/users/${p.user.id}`)).body.name).toBe(
      'Dis Abled',
    );
  });
});

describe('SCIM Groups', () => {
  it('creates a manual group with members, patches members and name, deletes it', async () => {
    const a = await person(t, 'Gil A', 'gila@acme.example');
    const b = await person(t, 'Gil B', 'gilb@acme.example');
    const made = await call<{ id: string; displayName: string; members: Array<{ value: string }> }>(
      'POST',
      '/Groups',
      {
        displayName: 'Cabinet Delmas',
        members: [{ value: a.user.id }],
      },
    );
    expect(made.status).toBe(201);
    expect(made.body.members.map((m) => m.value)).toEqual([a.user.id]);
    expect(await t.fga.check(`user:${a.user.id}`, 'member', `team:${made.body.id}`)).toBe(true);
    expect((await call('POST', '/Groups', { displayName: 'cabinet delmas' })).status).toBe(409);
    const add = await call<{ members: Array<{ value: string }> }>('PATCH', `/Groups/${made.body.id}`, {
      Operations: [{ op: 'add', path: 'members', value: [{ value: b.user.id }] }],
    });
    expect(add.body.members).toHaveLength(2);
    const rm = await call<{ members: Array<{ value: string }> }>('PATCH', `/Groups/${made.body.id}`, {
      Operations: [{ op: 'remove', path: `members[value eq "${a.user.id}"]` }],
    });
    expect(rm.body.members.map((m) => m.value)).toEqual([b.user.id]);
    expect(await t.fga.check(`user:${a.user.id}`, 'member', `team:${made.body.id}`)).toBe(false);
    const renamed = await call<{ displayName: string }>('PATCH', `/Groups/${made.body.id}`, {
      Operations: [{ op: 'replace', path: 'displayName', value: 'Cabinet Delmas SA' }],
    });
    expect(renamed.body.displayName).toBe('Cabinet Delmas SA');
    const u = await call<{ groups: Array<{ value: string; display: string }> }>('GET', `/Users/${b.user.id}`);
    expect(u.body.groups).toEqual([{ value: made.body.id, display: 'Cabinet Delmas SA' }]);
    const list = await call<{ Resources: unknown[] }>('GET', '/Groups');
    expect(list.body.Resources.length).toBeGreaterThanOrEqual(1);
    expect((await call('DELETE', `/Groups/${made.body.id}`)).status).toBe(204);
    expect((await call('GET', `/Groups/${made.body.id}`)).status).toBe(404);
    expect(
      (await t.outbox('app.tunako.id.team.created')).some((e) => e.tunakoactor === 'scim:Entra provisioning'),
    ).toBe(true);
  });

  it('refuses to change an automatic group: it follows People', async () => {
    await t.db.query("INSERT INTO teams (id, name, origin) VALUES ('compta', 'Comptabilité', 'people')");
    const a = await person(t, 'Gil C', 'gilc@acme.example');
    const add = await call('PATCH', '/Groups/compta', {
      Operations: [{ op: 'add', path: 'members', value: [{ value: a.user.id }] }],
    });
    expect(add.status).toBe(409);
    expect((await call('DELETE', '/Groups/compta')).status).toBe(409);
  });
});

describe('revoked tokens', () => {
  it('stop working at once', async () => {
    expect((await t.call(admin.token, 'DELETE', `/api/scim/tokens/${tokenId}`)).status).toBe(204);
    expect((await t.call(admin.token, 'DELETE', `/api/scim/tokens/${tokenId}`)).status).toBe(204); // idempotent
    expect((await call('GET', '/Users')).status).toBe(401);
    expect((await t.get<unknown[]>(admin.token, '/api/scim/tokens')).body).toHaveLength(0);
  });

  it('expired tokens do not work', async () => {
    const made = await t.call<{ token: string }>(admin.token, 'POST', '/api/scim/tokens', {
      name: 'Short',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect((await call('GET', '/Users', undefined, made.body.token)).status).toBe(200);
    await t.db.query("UPDATE scim_tokens SET expires_at = now() - interval '1 second' WHERE name = 'Short'");
    expect((await call('GET', '/Users', undefined, made.body.token)).status).toBe(401);
    expect(
      (await t.get<Array<{ lastUsedAt: string | null }>>(admin.token, '/api/scim/tokens')).body[0].lastUsedAt,
    ).toBeTruthy();
  });
});
