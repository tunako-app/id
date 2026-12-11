import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Auth } from '../src/auth';
import { codeAt, stepNow } from '../src/totp';
import { Users } from '../src/users';
import {
  adminWithToken,
  Browser,
  type Infra,
  person as makePerson,
  RP_ID,
  startId,
  startInfra,
  type TestId,
} from './helpers';
import { SoftAuthenticator } from './soft-authenticator';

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

const person = (name: string, email: string) => makePerson(t, name, email);

describe('passkeys', () => {
  it('registers a second passkey with the bearer API, lists, renames and refuses to delete the last way in', async () => {
    const begin = await t.call<{
      registrationId: string;
      options: { challenge: string; user: { id: string }; rp: { id: string } };
    }>(admin.token, 'POST', '/api/me/passkeys/registration');
    expect(begin.status).toBe(200);
    expect(begin.body.options.rp.id).toBe(RP_ID);
    const phone = new SoftAuthenticator(RP_ID, t.url);
    const added = await t.call<{ id: string; name: string; kind: string }>(
      admin.token,
      'POST',
      '/api/me/passkeys',
      {
        registrationId: begin.body.registrationId,
        credential: phone.register(begin.body.options),
        name: 'iPhone',
      },
    );
    expect(added.status).toBe(201);
    expect(added.body.name).toBe('iPhone');
    // The challenge is single use.
    const again = await t.call(admin.token, 'POST', '/api/me/passkeys', {
      registrationId: begin.body.registrationId,
      credential: phone.register(begin.body.options),
    });
    expect(again.status).toBe(400);

    const list = await t.get<Array<{ id: string; name: string; lastUsedAt: string | null }>>(
      admin.token,
      '/api/me/passkeys',
    );
    expect(list.body.map((p) => p.name)).toEqual(['Test laptop', 'iPhone']);
    const renamed = await t.call<{ name: string }>(
      admin.token,
      'PATCH',
      `/api/me/passkeys/${added.body.id}`,
      { name: 'Work phone' },
    );
    expect(renamed.body.name).toBe('Work phone');
    expect((await t.call(admin.token, 'DELETE', `/api/me/passkeys/${added.body.id}`)).status).toBe(204);
    const only = list.body[0];
    expect((await t.call(admin.token, 'DELETE', `/api/me/passkeys/${only.id}`)).status).toBe(409);
  });

  it('writes security notices and audit events for each change', async () => {
    const notices = (await t.outbox('app.tunako.id.security.notice')).map((e) => e.data.notice);
    expect(notices.filter((n) => n === 'passkey-added').length).toBeGreaterThanOrEqual(2);
    expect(notices).toContain('passkey-removed');
    const e = (await t.outbox('app.tunako.id.security.notice'))[0].data;
    expect(String(e.notMeUrl)).toContain('/not-me?token=');
    const audit = await t.get<{ items: Array<{ type: string }> }>(
      admin.token,
      '/api/audit?type=passkey-added',
    );
    expect(audit.body.items.length).toBeGreaterThanOrEqual(2);
  });

  it('refuses an assertion made for another origin, and a passkey nobody registered', async () => {
    const stranger = new SoftAuthenticator(RP_ID, t.url);
    stranger.userHandle = Buffer.from('nobody');
    const b = new Browser(t);
    const o = await b.post<{ challengeId: string; options: { challenge: string } }>(
      '/api/auth/passkey/options',
      {},
    );
    const unknown = await b.post('/api/auth/passkey/verify', {
      challengeId: o.body.challengeId,
      credential: stranger.assert(o.body.options),
    });
    expect(unknown.status).toBe(403);

    const o2 = await b.post<{ challengeId: string; options: { challenge: string } }>(
      '/api/auth/passkey/options',
      {},
    );
    const phishing = await b.post('/api/auth/passkey/verify', {
      challengeId: o2.body.challengeId,
      credential: admin.soft.assert(o2.body.options, 'https://evil.example'),
    });
    expect(phishing.status).toBe(403);
    // A challenge answers once: it cannot be replayed.
    const o3 = await b.post<{ challengeId: string; options: { challenge: string } }>(
      '/api/auth/passkey/options',
      {},
    );
    const good = admin.soft.assert(o3.body.options);
    expect(
      (await b.post('/api/auth/passkey/verify', { challengeId: o3.body.challengeId, credential: good }))
        .status,
    ).toBe(200);
    expect(
      (await b.post('/api/auth/passkey/verify', { challengeId: o3.body.challengeId, credential: good }))
        .status,
    ).toBe(400);
  });

  it('step-up: a fresh passkey gives a five minute token that names the purpose', async () => {
    const begin = await t.call<{
      stepUpId: string;
      options: { challenge: string; allowCredentials: unknown[] };
    }>(admin.token, 'POST', '/api/me/step-up', { purpose: 'sign:request-42' });
    expect(begin.status).toBe(200);
    expect(begin.body.options.allowCredentials.length).toBe(1);
    const done = await t.call<{ token: string; expiresAt: string; purpose: string }>(
      admin.token,
      'POST',
      '/api/me/step-up/verify',
      {
        stepUpId: begin.body.stepUpId,
        credential: admin.soft.assert(begin.body.options),
      },
    );
    expect(done.status).toBe(200);
    expect(done.body.purpose).toBe('sign:request-42');
    const jwks = createRemoteJWKSet(new URL(`${t.url}/jwks`));
    const { payload } = await jwtVerify(done.body.token, jwks, { issuer: t.url, audience: 'urn:tunako:api' });
    expect(payload.step_up).toBe('sign:request-42');
    expect(payload.sub).toBe(admin.user.id);
    const life = (payload.exp as number) - (payload.iat as number);
    expect(life).toBe(300);
    // An app accepts it like any ID token; ID's own API wants an ordinary one.
    expect((await t.get(done.body.token, '/api/me')).status).toBe(401);
    // A wrong passkey, or a replay, does not give a token.
    const replay = await t.call(admin.token, 'POST', '/api/me/step-up/verify', {
      stepUpId: begin.body.stepUpId,
      credential: admin.soft.assert(begin.body.options),
    });
    expect(replay.status).toBe(400);
  });

  it('step-up needs a passkey: a person with a password only gets 403', async () => {
    const p = await person('Pascal NoKey', 'pascal@acme.example');
    // Make a second way in first, so the only passkey can be removed.
    const list = await t.get<Array<{ id: string }>>(p.token, '/api/me/passkeys');
    await t.db.query('DELETE FROM passkeys WHERE id = $1', [list.body[0].id]);
    const r = await t.call(p.token, 'POST', '/api/me/step-up', { purpose: 'x' });
    expect(r.status).toBe(403);
  });
});

describe('password and TOTP fallback', () => {
  let me: Awaited<ReturnType<typeof person>>;
  let secret = '';
  const PASSWORD = 'correct horse battery';

  const signIn = async (email: string, password: string, code: string, b = new Browser(t)) => {
    const flow = await b.authorize();
    const uid = new URL(flow.location).searchParams.get('uid');
    const pw = await b.post<{ challengeId: string }>('/api/auth/password', { email, password });
    if (pw.status !== 200) return { stage: 'password', status: pw.status, body: pw.body };
    const second = await b.post<{ redirectTo: string | null; next: string | null }>(
      '/api/auth/second-factor',
      {
        challengeId: pw.body.challengeId,
        code,
        uid,
      },
    );
    return { stage: 'second', status: second.status, body: second.body, flow, b };
  };

  it('sets a password (argon2id) and confirms a TOTP; neither is a way in alone', async () => {
    me = await person('Marie Fallback', 'marie@acme.example');
    expect((await t.call(me.token, 'PUT', '/api/me/password', { newPassword: 'short' })).status).toBe(400);
    expect((await t.call(me.token, 'PUT', '/api/me/password', { newPassword: PASSWORD })).status).toBe(204);
    const hash = await t.db.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [me.user.id],
    );
    expect(hash.rows[0].password_hash.startsWith('$argon2id$')).toBe(true);
    // Changing it needs the current one.
    expect(
      (await t.call(me.token, 'PUT', '/api/me/password', { newPassword: `${PASSWORD} two` })).status,
    ).toBe(403);

    // Password without a confirmed TOTP: refused.
    expect((await signIn('marie@acme.example', PASSWORD, '000000')).status).toBe(403);

    const begin = await t.call<{ secret: string; otpauthUrl: string }>(me.token, 'POST', '/api/me/totp');
    secret = begin.body.secret;
    expect(begin.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    expect((await t.call(me.token, 'POST', '/api/me/totp/confirm', { code: '000000' })).status).toBe(400);
    expect(
      (await t.call(me.token, 'POST', '/api/me/totp/confirm', { code: codeAt(secret, stepNow()) })).status,
    ).toBe(204);
    const user = await t.get<{ totpEnabled: boolean; passwordFallbackAvailable: boolean }>(
      me.token,
      '/api/me',
    );
    expect(user.body).toMatchObject({ totpEnabled: true, passwordFallbackAvailable: true });
  });

  it('signs in with password then code, once per code, through the real OIDC flow', async () => {
    const step = stepNow();
    // The confirm used the current step: the next valid one is the following step (clock drift window).
    const ok = await signIn('marie@acme.example', PASSWORD, codeAt(secret, step + 1));
    expect(ok.status).toBe(200);
    const tok = await ok.b?.tokenFrom((ok.body as { redirectTo: string }).redirectTo, ok.flow as never);
    expect(decodeJwt(tok?.body.access_token as string).sub).toBe(me.user.id);
    // The same code again: refused (replay).
    expect((await signIn('marie@acme.example', PASSWORD, codeAt(secret, step + 1))).status).toBe(403);
    // Wrong password and unknown address answer the same way.
    const bad = await signIn('marie@acme.example', 'wrong wrong wrong', '000000');
    const unknown = await signIn('nobody@acme.example', 'wrong wrong wrong', '000000');
    expect(bad).toMatchObject({ stage: 'password', status: 403 });
    expect(unknown).toMatchObject({ stage: 'password', status: 403 });
    expect(JSON.stringify(bad.body)).toBe(JSON.stringify(unknown.body));
  });

  it('locks after five failures, writes the audit log and raises an alert', async () => {
    const lockee = await person('Luc Locked', 'luc@acme.example');
    await t.call(lockee.token, 'PUT', '/api/me/password', { newPassword: PASSWORD });
    const sec = (await t.call<{ secret: string }>(lockee.token, 'POST', '/api/me/totp')).body.secret;
    await t.call(lockee.token, 'POST', '/api/me/totp/confirm', { code: codeAt(sec, stepNow()) });
    for (let i = 0; i < 5; i++)
      expect((await signIn('luc@acme.example', 'bad bad bad bad', '000000')).status).toBe(403);
    const locked = await signIn('luc@acme.example', PASSWORD, '000000');
    expect(locked.status).toBe(429);
    const audit = await t.get<{ items: Array<{ type: string }> }>(
      admin.token,
      `/api/audit?subjectId=${lockee.user.id}`,
    );
    const types = audit.body.items.map((i) => i.type);
    expect(types).toContain('sign-in-failed');
    expect(types).toContain('sign-in-locked');
    const alerts = await t.get<Array<{ kind: string; userId: string }>>(admin.token, '/api/security/alerts');
    expect(alerts.body.some((a) => a.kind === 'repeated-failures' && a.userId === lockee.user.id)).toBe(true);
    // The admin's unlock: enabling the account again clears the lock.
    expect((await t.call(admin.token, 'POST', `/api/users/${lockee.user.id}/enable`)).status).toBe(200);
    const after = await signIn('luc@acme.example', PASSWORD, codeAt(sec, stepNow() + 1));
    expect(after.status).toBe(200);
  });

  it('can be turned off for everybody or for one group', async () => {
    const policy = (await t.get<Record<string, unknown>>(admin.token, '/api/policy')).body;
    const team = await t.call<{ id: string }>(admin.token, 'POST', '/api/teams', { name: 'Direction' });
    await t.call(admin.token, 'PUT', `/api/teams/${team.body.id}/members/${me.user.id}`);
    const off = await t.call(admin.token, 'PUT', '/api/policy', {
      ...policy,
      passwordFallbackDisabledTeamIds: [team.body.id],
    });
    expect(off.status).toBe(200);
    expect((await signIn('marie@acme.example', PASSWORD, '000000')).status).toBe(403);
    expect(
      (
        await t.call(me.token, 'PUT', '/api/me/password', {
          currentPassword: PASSWORD,
          newPassword: 'another long password',
        })
      ).status,
    ).toBe(403);
    expect(
      (await t.get<{ passwordFallbackAvailable: boolean }>(me.token, '/api/me')).body
        .passwordFallbackAvailable,
    ).toBe(false);
    await t.call(admin.token, 'PUT', '/api/policy', policy);
    await t.call(admin.token, 'DELETE', `/api/teams/${team.body.id}`);
  });
});

describe('recovery codes', () => {
  it('gives ten one-time codes, shown once, each usable once', async () => {
    const p = await person('Rita Codes', 'rita@acme.example');
    expect((await t.get<{ remaining: number }>(p.token, '/api/me/recovery-codes')).body.remaining).toBe(0);
    const made = await t.call<{ codes: string[] }>(p.token, 'POST', '/api/me/recovery-codes');
    expect(made.status).toBe(201);
    expect(made.body.codes).toHaveLength(10);
    expect(new Set(made.body.codes).size).toBe(10);
    expect(made.body.codes[0]).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect((await t.get<{ remaining: number }>(p.token, '/api/me/recovery-codes')).body.remaining).toBe(10);
    const stored = await t.db.query<{ hash: string }>('SELECT hash FROM recovery_codes WHERE user_id = $1', [
      p.user.id,
    ]);
    expect(stored.rows.every((r) => r.hash.startsWith('$argon2id$'))).toBe(true);
    expect(JSON.stringify(stored.rows)).not.toContain(made.body.codes[0].replace('-', ''));

    await t.call(p.token, 'PUT', '/api/me/password', { newPassword: 'a long enough password' });
    const sec = (await t.call<{ secret: string }>(p.token, 'POST', '/api/me/totp')).body.secret;
    await t.call(p.token, 'POST', '/api/me/totp/confirm', { code: codeAt(sec, stepNow()) });
    const signInWithRecovery = async (recoveryCode: string) => {
      const b = new Browser(t);
      const flow = await b.authorize();
      const uid = new URL(flow.location).searchParams.get('uid');
      const pw = await b.post<{ challengeId: string }>('/api/auth/password', {
        email: 'rita@acme.example',
        password: 'a long enough password',
      });
      return (
        await b.post('/api/auth/second-factor', { challengeId: pw.body.challengeId, recoveryCode, uid })
      ).status;
    };
    expect(await signInWithRecovery(made.body.codes[3])).toBe(200);
    expect(await signInWithRecovery(made.body.codes[3])).toBe(403);
    expect((await t.get<{ remaining: number }>(p.token, '/api/me/recovery-codes')).body.remaining).toBe(9);
    // New codes replace the old set.
    const second = await t.call<{ codes: string[] }>(p.token, 'POST', '/api/me/recovery-codes');
    expect(await signInWithRecovery(made.body.codes[0])).toBe(403);
    expect(await signInWithRecovery(second.body.codes[0])).toBe(200);
  });
});

describe('first connection', () => {
  it('lets an invited person in once, to create a passkey; the wizard can be skipped', async () => {
    const users = t.app.get(Users);
    const svc = await users.createManual(admin.user.id, {
      kind: 'service',
      name: 'Robot',
      ownerId: admin.user.id,
    });
    expect(svc.kind).toBe('service');
    const link = await t.app.get(Auth).createEnrolment(admin.user.id, 'reset');
    const token = new URL(link).searchParams.get('token');
    const b = new Browser(t);
    const r = await b.post<{ next: string }>('/api/auth/redeem', { token });
    expect(r.body.next).toBe('welcome');
    expect((await b.post('/api/auth/redeem', { token })).status).toBe(400);
    const s = await t.get<{ signedIn: boolean }>(null, '/api/auth/session', {
      cookie: `tk_session=${b.jar.get('tk_session')}`,
    });
    expect(s.body.signedIn).toBe(true);
    expect((await b.post('/api/auth/enrol/skip', {})).status).toBe(204);
    // Service accounts never sign in.
    const robot = await t.call(null, 'POST', '/api/auth/password', { email: svc.email, password: 'x' });
    expect(robot.status).toBe(403);
  });
});
