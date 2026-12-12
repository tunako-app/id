import { Inject, Injectable } from '@nestjs/common';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Audit } from './audit';
import { Challenges } from './challenges';
import { badRequest, conflict, forbidden, iso, notFound } from './common';
import { Factors } from './factors';
import { ID_CONFIG, type IdConfig } from './id-config';
import { Keys } from './keys';
import { Notices } from './notices';
import { Policy } from './policy';
import { Users } from './users';

export interface Passkey {
  id: string;
  name: string;
  kind: 'platform' | 'security-key' | 'synced';
  createdAt: string;
  lastUsedAt: string | null;
}

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: Buffer;
  counter: string;
  transports: string[];
  name: string;
  kind: Passkey['kind'];
  created_at: Date;
  last_used_at: Date | null;
}

const toPasskey = (r: PasskeyRow): Passkey => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  createdAt: iso(r.created_at) as string,
  lastUsedAt: iso(r.last_used_at),
});

/** WebAuthn: register passkeys, sign in with one, and the step-up confirmation. @simplewebauthn/server does the crypto. */
@Injectable()
export class Passkeys {
  constructor(
    private readonly db: Db,
    private readonly users: Users,
    private readonly challenges: Challenges,
    private readonly factors: Factors,
    private readonly policy: Policy,
    private readonly audit: Audit,
    private readonly notices: Notices,
    private readonly keys: Keys,
    @Inject(ID_CONFIG) private readonly id: IdConfig,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async list(userId: string): Promise<Passkey[]> {
    const { rows } = await this.db.query<PasskeyRow>(
      'SELECT * FROM passkeys WHERE user_id = $1 ORDER BY created_at',
      [userId],
    );
    return rows.map(toPasskey);
  }

  async count(userId: string): Promise<number> {
    const { rows } = await this.db.query<{ n: string }>(
      'SELECT count(*) AS n FROM passkeys WHERE user_id = $1',
      [userId],
    );
    return Number(rows[0].n);
  }

  // ---- registration ------------------------------------------------------------------------------

  async beginRegistration(userId: string) {
    const u = await this.users.mustRow(userId);
    const existing = await this.db.query<{ id: string; transports: string[] }>(
      'SELECT id, transports FROM passkeys WHERE user_id = $1',
      [userId],
    );
    const options = await generateRegistrationOptions({
      rpName: this.id.rpName,
      rpID: this.id.rpId,
      userName: u.email,
      userDisplayName: u.name,
      userID: new TextEncoder().encode(u.id),
      attestationType: 'none',
      excludeCredentials: existing.rows.map((r) => ({
        id: r.id,
        transports: r.transports as AuthenticatorTransport[],
      })),
      // A discoverable credential: the person is recognised without typing anything.
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
    const registrationId = await this.challenges.create('reg', userId, { challenge: options.challenge }, 300);
    return { registrationId, options };
  }

  async finishRegistration(
    userId: string,
    registrationId: string,
    credential: RegistrationResponseJSON,
    name?: string,
  ): Promise<Passkey> {
    const ch = await this.challenges.take(registrationId, 'reg');
    if (!ch || ch.userId !== userId) throw badRequest('the registration expired');
    let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verified = await verifyRegistrationResponse({
        response: credential,
        expectedChallenge: ch.data.challenge as string,
        expectedOrigin: this.id.webauthnOrigins,
        expectedRPID: this.id.rpId,
        requireUserVerification: false,
      });
    } catch (err) {
      throw badRequest(`the credential does not verify: ${(err as Error).message}`);
    }
    if (!verified.verified || !verified.registrationInfo) throw badRequest('the credential does not verify');
    const info = verified.registrationInfo;
    const transports = (credential.response.transports ?? []) as string[];
    const kind: Passkey['kind'] = transports.some((t) => ['usb', 'nfc', 'ble'].includes(t))
      ? 'security-key'
      : info.credentialDeviceType === 'multiDevice'
        ? 'synced'
        : 'platform';
    const u = await this.users.mustRow(userId);
    return this.db.tx(async (c) => {
      const count = (
        await c.query<{ n: string }>('SELECT count(*) AS n FROM passkeys WHERE user_id = $1', [userId])
      ).rows[0].n;
      const label = name?.trim() || `Passkey ${Number(count) + 1}`;
      const ins = await c.query<PasskeyRow>(
        `INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING RETURNING *`,
        [
          info.credential.id,
          userId,
          Buffer.from(info.credential.publicKey),
          info.credential.counter,
          transports,
          label,
          kind,
        ],
      );
      if (!ins.rows[0]) throw conflict('this passkey is already registered');
      await this.audit.add(c, 'passkey-added', { actorId: userId, subjectId: userId }, { name: label, kind });
      await this.notices.send(c, u, 'passkey-added', userId);
      return toPasskey(ins.rows[0]);
    });
  }

  async rename(userId: string, id: string, name: string): Promise<Passkey> {
    if (!name?.trim()) throw badRequest('name is required');
    const { rows } = await this.db.query<PasskeyRow>(
      'UPDATE passkeys SET name = $3 WHERE id = $2 AND user_id = $1 RETURNING *',
      [userId, id, name.trim()],
    );
    if (!rows[0]) throw notFound('unknown passkey');
    return toPasskey(rows[0]);
  }

  async remove(userId: string, id: string): Promise<void> {
    const mine = await this.list(userId);
    if (!mine.some((p) => p.id === id)) throw notFound('unknown passkey');
    const lastPasskey = mine.length === 1;
    const fallback =
      (await this.policy.fallbackAllowed(userId)) && (await this.factors.fallbackReady(userId));
    if (lastPasskey && !fallback) throw conflict('it is the last way to sign in');
    const u = await this.users.mustRow(userId);
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM passkeys WHERE id = $1 AND user_id = $2', [id, userId]);
      await this.audit.add(c, 'passkey-removed', { actorId: userId, subjectId: userId });
      await this.notices.send(c, u, 'passkey-removed', userId);
    });
  }

  // ---- sign-in -----------------------------------------------------------------------------------

  /** Options for a sign-in with no username: the authenticator offers the passkeys it holds for ID. */
  async beginAuthentication() {
    const options = await generateAuthenticationOptions({ rpID: this.id.rpId, userVerification: 'required' });
    const challengeId = await this.challenges.create('auth', null, { challenge: options.challenge }, 300);
    return { challengeId, options };
  }

  /** The user a valid assertion belongs to. */
  async finishAuthentication(challengeId: string, credential: AuthenticationResponseJSON): Promise<string> {
    const ch = await this.challenges.take(challengeId, 'auth');
    if (!ch) throw badRequest('the sign-in expired');
    return this.verifyAssertion(credential, ch.data.challenge as string);
  }

  private async verifyAssertion(
    credential: AuthenticationResponseJSON,
    challenge: string,
    onlyUser?: string,
  ): Promise<string> {
    const { rows } = await this.db.query<PasskeyRow>('SELECT * FROM passkeys WHERE id = $1', [
      credential?.id ?? '',
    ]);
    const row = rows[0];
    if (!row || (onlyUser && row.user_id !== onlyUser)) throw forbidden('unknown passkey');
    try {
      const v = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: challenge,
        expectedOrigin: this.id.webauthnOrigins,
        expectedRPID: this.id.rpId,
        requireUserVerification: true,
        credential: {
          id: row.id,
          publicKey: new Uint8Array(row.public_key),
          counter: Number(row.counter),
          transports: row.transports as AuthenticatorTransport[],
        },
      });
      if (!v.verified) throw new Error('not verified');
      await this.db.query('UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1', [
        row.id,
        v.authenticationInfo.newCounter,
      ]);
    } catch (err) {
      throw forbidden(`the passkey does not verify: ${(err as Error).message}`);
    }
    return row.user_id;
  }

  // ---- step-up -----------------------------------------------------------------------------------

  async beginStepUp(userId: string, purpose: string) {
    if (!purpose?.trim()) throw badRequest('purpose is required');
    const mine = await this.db.query<{ id: string; transports: string[] }>(
      'SELECT id, transports FROM passkeys WHERE user_id = $1',
      [userId],
    );
    // A recovery code or a password does not count: the point is a fresh passkey.
    if (mine.rows.length === 0) throw forbidden('you have no passkey');
    const options = await generateAuthenticationOptions({
      rpID: this.id.rpId,
      userVerification: 'required',
      allowCredentials: mine.rows.map((r) => ({
        id: r.id,
        transports: r.transports as AuthenticatorTransport[],
      })),
    });
    const stepUpId = await this.challenges.create(
      'stepup',
      userId,
      { challenge: options.challenge, purpose },
      120,
    );
    return { stepUpId, options };
  }

  async finishStepUp(userId: string, stepUpId: string, credential: AuthenticationResponseJSON, sid?: string) {
    const ch = await this.challenges.take(stepUpId, 'stepup');
    if (!ch || ch.userId !== userId) throw badRequest('the confirmation expired');
    try {
      await this.verifyAssertion(credential, ch.data.challenge as string, userId);
    } catch (err) {
      throw badRequest(
        (err as { response?: { error?: string } }).response?.error ?? 'the passkey does not verify',
      );
    }
    const u = await this.users.mustRow(userId);
    const purpose = ch.data.purpose as string;
    const { token, expiresAt } = await this.keys.signJwt(
      {
        name: u.name,
        email: u.email,
        org: this.cfg.org,
        role: u.role,
        kind: u.kind,
        step_up: purpose,
        ...(sid ? { sid } : {}),
      },
      { issuer: this.cfg.oidcIssuer, audience: this.cfg.oidcResource, subject: u.id, ttlSeconds: 300 },
    );
    await this.audit.add(null, 'step-up', { actorId: userId, subjectId: userId }, { purpose });
    return { token, expiresAt: expiresAt.toISOString(), purpose };
  }
}
