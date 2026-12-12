import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

let infra: Infra;
let t: TestId;
let admin: Awaited<ReturnType<typeof adminWithToken>>;

beforeAll(async () => {
  infra = await startInfra();
  t = await startId(infra);
  admin = await adminWithToken(t);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await infra?.drop();
});

interface SessionInfo {
  id: string;
  device?: string;
  country: string | null;
  current: boolean;
}

describe('sessions', () => {
  it('lists my sessions, the current one flagged, with device and country', async () => {
    const p = await person(t, 'Sam Sessions', 'sam@acme.example');
    const other = new Browser(t, {
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0',
      'x-country-code': 'FR',
    });
    await other.signInWithPasskey(p.soft);
    const list = await t.get<SessionInfo[]>(p.token, '/api/me/sessions');
    expect(list.status).toBe(200);
    expect(list.body.length).toBe(2);
    expect(list.body.filter((s) => s.current)).toHaveLength(1);
    const firefox = list.body.find((s) => s.device === 'Firefox on Linux');
    expect(firefox?.country).toBe('FR');
    expect(firefox?.current).toBe(false);
  });

  it('revokes one session: its token stops opening ID, the others live on', async () => {
    const p = await person(t, 'Rev One', 'revone@acme.example');
    const second = await new Browser(t).signInWithPasskey(p.soft);
    const tokenB = second.body.access_token;
    expect((await t.get(tokenB, '/api/me')).status).toBe(200);
    const list = await t.get<SessionInfo[]>(p.token, '/api/me/sessions');
    const sidB = decodeJwt(tokenB).sid as string;
    expect(list.body.some((s) => s.id === sidB)).toBe(true);
    expect((await t.call(p.token, 'DELETE', `/api/me/sessions/${sidB}`)).status).toBe(204);
    expect((await t.call(p.token, 'DELETE', `/api/me/sessions/${sidB}`)).status).toBe(204); // idempotent
    expect((await t.get(tokenB, '/api/me')).status).toBe(401);
    expect((await t.get(p.token, '/api/me')).status).toBe(200);
    expect((await t.call(p.token, 'DELETE', '/api/me/sessions/unknown')).status).toBe(404);
  });

  it('revokes every other session, but not the current one', async () => {
    const p = await person(t, 'Rev Others', 'revothers@acme.example');
    const b2 = (await new Browser(t).signInWithPasskey(p.soft)).body.access_token;
    const b3 = (await new Browser(t).signInWithPasskey(p.soft)).body.access_token;
    expect((await t.call(p.token, 'POST', '/api/me/sessions/revoke-others')).status).toBe(204);
    expect((await t.get(p.token, '/api/me')).status).toBe(200);
    expect((await t.get(b2, '/api/me')).status).toBe(401);
    expect((await t.get(b3, '/api/me')).status).toBe(401);
    expect((await t.get<SessionInfo[]>(p.token, '/api/me/sessions')).body).toHaveLength(1);
  });

  it('lets an admin list and end every session of a person; a normal user cannot', async () => {
    const p = await person(t, 'Rev Admin', 'revadmin@acme.example');
    await new Browser(t).signInWithPasskey(p.soft);
    expect((await t.get(p.token, `/api/users/${p.user.id}/sessions`)).status).toBe(403);
    const list = await t.get<SessionInfo[]>(admin.token, `/api/users/${p.user.id}/sessions`);
    expect(list.body.length).toBe(2);
    expect((await t.call(admin.token, 'DELETE', `/api/users/${p.user.id}/sessions`)).status).toBe(204);
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    expect((await t.get<SessionInfo[]>(admin.token, `/api/users/${p.user.id}/sessions`)).body).toEqual([]);
    // The ID cookie is dead too: the next sign-in asks for a passkey again.
    const b = new Browser(t);
    const flow = await b.authorize();
    expect(flow.location).toContain('/sign-in');
  });

  it('single sign-on: a live ID session signs the next app in without a prompt, a revoked one does not', async () => {
    const p = await person(t, 'Sso User', 'sso@acme.example');
    const b = new Browser(t);
    await b.signInWithPasskey(p.soft, 'id-web');
    // Another app, same browser: straight to a code.
    const flow = await b.authorize('chat-web', 'http://localhost:5101/callback');
    expect(flow.location.startsWith('http://localhost:5101/callback?code=')).toBe(true);
    await b.post('/api/auth/sign-out', {});
    expect((await b.authorize('chat-web', 'http://localhost:5101/callback')).location).toContain('/sign-in');
  });

  it('ends the sessions at once when the account is disabled, and refuses a new sign-in', async () => {
    const p = await person(t, 'Dis Abled', 'disabled@acme.example');
    expect(
      (await t.call(admin.token, 'POST', `/api/users/${p.user.id}/disable`, { reason: 'suspended' })).status,
    ).toBe(200);
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    const b = new Browser(t);
    const flow = await b.authorize();
    const uid = new URL(flow.location).searchParams.get('uid');
    const o = await b.post<{ challengeId: string; options: { challenge: string } }>(
      '/api/auth/passkey/options',
      {},
    );
    const v = await b.post('/api/auth/passkey/verify', {
      challengeId: o.body.challengeId,
      credential: p.soft.assert(o.body.options),
      uid,
    });
    expect(v.status).toBe(403);
    // OpenFGA: every right is gone.
    expect(await t.fga.check(`user:${p.user.id}`, 'member', 'organization:acme')).toBe(false);
    expect((await t.call(admin.token, 'POST', `/api/users/${p.user.id}/enable`)).status).toBe(200);
    expect(await t.fga.check(`user:${p.user.id}`, 'member', 'organization:acme')).toBe(true);
  });

  it('calls the back-channel logout URI of a client when its session ends (single logout)', async () => {
    const received: string[] = [];
    const rp = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        received.push(new URLSearchParams(raw).get('logout_token') ?? '');
        res.statusCode = 200;
        res.end();
      });
    });
    await new Promise<void>((r) => rp.listen(0, '127.0.0.1', r));
    const rpUrl = `http://127.0.0.1:${(rp.address() as AddressInfo).port}`;
    const created = await t.call<{ clientId: string; clientSecret: string }>(
      admin.token,
      'POST',
      '/api/oidc/clients',
      {
        name: 'ERP',
        redirectUris: [`${rpUrl}/cb`],
        backchannelLogoutUri: `${rpUrl}/logout`,
      },
    );
    expect(created.status).toBe(201);
    expect(created.body.clientSecret).toBeTruthy();
    const p = await person(t, 'Slo User', 'slo@acme.example');
    const b = new Browser(t);
    const tok = await b.signInWithPasskey(
      p.soft,
      created.body.clientId,
      `${rpUrl}/cb`,
      created.body.clientSecret,
    );
    expect(tok.status).toBe(200);
    expect(decodeJwt(tok.body.access_token).sub).toBe(p.user.id);
    const sid = decodeJwt(tok.body.access_token).sid as string;
    await t.call(admin.token, 'DELETE', `/api/users/${p.user.id}/sessions`);
    await waitFor(() => received.length > 0);
    const logout = decodeJwt(received[0]);
    expect(logout.sub).toBe(p.user.id);
    expect(logout.events).toHaveProperty('http://schemas.openid.net/event/backchannel-logout');
    expect(sid).toBeTruthy();
    await new Promise((r) => rp.close(r));
  });

  it('shortening the session duration ends the sessions that are older', async () => {
    const p = await person(t, 'Old Session', 'old@acme.example');
    await t.db.query("UPDATE sessions SET created_at = now() - interval '10 hours' WHERE user_id = $1", [
      p.user.id,
    ]);
    const policy = (await t.get<Record<string, unknown>>(admin.token, '/api/policy')).body;
    expect((await t.call(admin.token, 'PUT', '/api/policy', { ...policy, sessionHours: 6 })).status).toBe(
      200,
    );
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    await t.call(admin.token, 'PUT', '/api/policy', policy);
  });
});

describe('country policy and alerts', () => {
  it('blocks a sign-in from a country that is not allowed and tells the admins', async () => {
    const p = await person(t, 'Country Man', 'country@acme.example');
    const policy = (await t.get<Record<string, unknown>>(admin.token, '/api/policy')).body;
    await t.call(admin.token, 'PUT', '/api/policy', { ...policy, allowedCountries: ['fr', 'be'] });
    const abroad = new Browser(t, { 'x-country-code': 'RO' });
    await expect(abroad.signInWithPasskey(p.soft)).rejects.toThrow(/403/);
    const home = new Browser(t, { 'x-country-code': 'FR' });
    expect((await home.signInWithPasskey(p.soft)).status).toBe(200);
    const alerts = await t.get<
      Array<{ id: string; kind: string; userId: string; detail: { country?: string } }>
    >(admin.token, '/api/security/alerts');
    const a = alerts.body.find((x) => x.kind === 'unusual-country' && x.userId === p.user.id);
    expect(a?.detail.country).toBe('RO');
    // The To do list offers the suspend button.
    const todo = await t.get<{
      count: number;
      items: Array<{
        urn: string;
        title: string;
        actions: Array<{ id: string; label: string; path: string; body?: unknown }>;
      }>;
    }>(admin.token, '/api/todo');
    const item = todo.body.items.find((i) => i.urn.endsWith(`:${p.user.id}`));
    // Home shows these in its "À faire": French.
    expect(item?.title).toMatch(/^Connexion depuis un pays inhabituel/);
    expect(item?.actions.map((x) => x.label)).toEqual(['Suspendre le compte', 'Ignorer']);
    expect(item?.actions.find((x) => x.id === 'suspend')).toMatchObject({
      path: `/api/users/${p.user.id}/disable`,
      body: { reason: 'suspended' },
    });
    expect((await t.get<{ count: number }>(p.token, '/api/todo')).body.count).toBe(0);
    await t.call(admin.token, 'PUT', '/api/policy', policy);
    const dismiss = await t.call(admin.token, 'POST', `/api/security/alerts/${a?.id}/dismiss`);
    expect(dismiss.status).toBe(204);
  });

  it('raises an alert for a sign-in from a country the person never used', async () => {
    const p = await person(t, 'Roaming Rita', 'roam@acme.example');
    await new Browser(t, { 'x-country-code': 'FR' }).signInWithPasskey(p.soft);
    await new Browser(t, { 'x-country-code': 'JP' }).signInWithPasskey(p.soft);
    const alerts = await t.get<Array<{ kind: string; userId: string; detail: { country?: string } }>>(
      admin.token,
      '/api/security/alerts',
    );
    expect(
      alerts.body.some(
        (x) => x.kind === 'unusual-country' && x.userId === p.user.id && x.detail.country === 'JP',
      ),
    ).toBe(true);
  });
});
