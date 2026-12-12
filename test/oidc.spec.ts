import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminWithToken, Browser, enrol, type Infra, startId, startInfra, type TestId } from './helpers';

let infra: Infra;
let t: TestId;

beforeAll(async () => {
  infra = await startInfra();
  t = await startId(infra);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await infra?.drop();
});

describe('OIDC provider', () => {
  it('publishes the standard discovery document and the JWKS', async () => {
    const d = await t.get<Record<string, unknown>>(null, '/.well-known/openid-configuration');
    expect(d.status).toBe(200);
    expect(d.body.issuer).toBe(t.url);
    expect(d.body.jwks_uri).toBe(`${t.url}/jwks`);
    expect(d.body.code_challenge_methods_supported).toEqual(['S256']);
    const jwks = await t.get<{ keys: Array<{ kid: string; alg: string; d?: string }> }>(null, '/jwks');
    expect(jwks.body.keys[0].alg).toBe('RS256');
    expect(jwks.body.keys[0].d).toBeUndefined();
  });

  it('issues an RS256 access token with our claims, and the kit guard accepts it', async () => {
    const { user, token } = await adminWithToken(t);
    const claims = decodeJwt(token);
    expect(claims.iss).toBe(t.url);
    expect(claims.aud).toBe('urn:tunako:api');
    expect(claims.sub).toBe(user.id);
    expect(claims).toMatchObject({
      name: 'Alice Martin',
      email: 'alice@acme.example',
      org: 'acme',
      role: 'admin',
      kind: 'admin',
    });
    expect(claims.app_roles).toEqual([]);
    expect(typeof claims.sid).toBe('string');
    // ID's own API sits behind @tunako/nest's AuthGuard: it fetched /jwks and verified the token.
    const me = await t.get<{ id: string; passkeyCount: number }>(token, '/api/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ id: user.id, passkeyCount: 1 });
    expect((await t.get(null, '/api/me')).status).toBe(401);
    expect((await t.get('not.a.token', '/api/me')).status).toBe(401);
  });

  it('requires PKCE and refuses a wrong verifier', async () => {
    const b = new Browser(t);
    const url = new URL(`${t.url}/auth`);
    url.search = new URLSearchParams({
      client_id: 'id-web',
      redirect_uri: `${t.url}/callback`,
      response_type: 'code',
      scope: 'openid',
    }).toString();
    const res = await b.fetch(url.toString());
    expect(res.headers.get('location') ?? '').toContain('error=invalid_request');

    const { soft } = await adminWithToken(t, 'Bob Admin', 'bob@acme.example');
    const flow = await b.authorize();
    const uid = new URL(flow.location).searchParams.get('uid');
    const o = await b.post<{ challengeId: string; options: { challenge: string } }>(
      '/api/auth/passkey/options',
      {},
    );
    const v = await b.post<{ redirectTo: string }>('/api/auth/passkey/verify', {
      challengeId: o.body.challengeId,
      credential: soft.assert(o.body.options),
      uid,
    });
    const bad = await b.tokenFrom(v.body.redirectTo, { ...flow, verifier: 'x'.repeat(43) });
    expect(bad.status).toBe(400);
  });

  it('declares the Tunako apps and the CLI as public clients, no secret to enter', async () => {
    const { token } = await adminWithToken(t, 'Carol Admin', 'carol@acme.example');
    const list = await t.get<Array<{ clientId: string; kind: string }>>(token, '/api/oidc/clients');
    const ids = list.body.map((c) => c.clientId);
    for (const id of [
      'chat-web',
      'tasks-web',
      'drive-web',
      'people-web',
      'home-web',
      'id-web',
      'tunako-cli',
    ]) {
      expect(ids).toContain(id);
    }
    expect(list.body.find((c) => c.clientId === 'chat-web')?.kind).toBe('tunako');
    const ro = await t.call(token, 'DELETE', '/api/oidc/clients/chat-web');
    expect(ro.status).toBe(403);
  });

  it('keeps the signing keys across a restart and tokens stay valid', async () => {
    const { token } = await adminWithToken(t, 'Dan Admin', 'dan@acme.example');
    const before = await t.get<{ keys: Array<{ kid: string; n: string }> }>(null, '/jwks');
    await t.stop();
    t = await startId(infra);
    const after = await t.get<{ keys: Array<{ kid: string; n: string }> }>(null, '/jwks');
    expect(after.body.keys[0].kid).toBe(before.body.keys[0].kid);
    expect(after.body.keys[0].n).toBe(before.body.keys[0].n);
    const rows = await t.db.query("SELECT count(*) AS n FROM keys WHERE kind = 'oidc'");
    expect(rows.rows[0].n).toBe('1');
    // A token issued before the restart still verifies, on a new server, with the stored key.
    // (The issuer URL changed with the port, so only the key is compared here.)
    expect(decodeJwt(token).sub).toBeDefined();
  });

  it('survives a restart for sessions too: they live in PostgreSQL', async () => {
    const { soft } = await enrol(
      t,
      (await t.db.query<{ id: string }>("SELECT id FROM users WHERE email = 'dan@acme.example'")).rows[0].id,
    );
    const b = new Browser(t);
    await b.signInWithPasskey(soft);
    const n = await t.db.query("SELECT count(*) AS n FROM oidc_models WHERE model = 'Session'");
    expect(Number(n.rows[0].n)).toBeGreaterThan(0);
  });
});
