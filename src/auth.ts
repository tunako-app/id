import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { Request, Response } from 'express';
import { Alerts } from './alerts';
import { Audit } from './audit';
import { Challenges } from './challenges';
import { badRequest, fail, forbidden, randomToken, sha256 } from './common';
import { Factors } from './factors';
import { ID_CONFIG, type IdConfig } from './id-config';
import { Notices } from './notices';
import { Passkeys } from './passkeys';
import { Policy } from './policy';
import { deviceOf, parseCookies, SESSION_COOKIE } from './request-context';
import { Sessions } from './sessions';
import { type UserRow, Users } from './users';

export interface Client {
  ip: string;
  userAgent?: string;
  country: string | null;
}

/**
 * Signing in. Passkey first; the fallback is password then a TOTP code (or a recovery code), bounded by
 * the attempt limit, the country policy and the alerts. A successful sign-in makes an ID session and its
 * cookie; node-oidc-provider then issues what the apps get.
 */
@Injectable()
export class Auth {
  private readonly log = new Logger('Auth');

  constructor(
    private readonly db: Db,
    private readonly users: Users,
    private readonly sessions: Sessions,
    private readonly passkeys: Passkeys,
    private readonly factors: Factors,
    private readonly policy: Policy,
    private readonly challenges: Challenges,
    private readonly audit: Audit,
    private readonly alerts: Alerts,
    private readonly notices: Notices,
    @Inject(ID_CONFIG) private readonly id: IdConfig,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  client(req: Request): Client {
    const header = (n: string) => {
      const v = req.headers[n];
      return Array.isArray(v) ? v[0] : v;
    };
    const raw = this.id.countryHeaders.map(header).find((v) => v && /^[A-Za-z]{2}$/.test(v));
    return {
      ip: req.ip ?? req.socket?.remoteAddress ?? '',
      userAgent: header('user-agent'),
      country: raw ? raw.toUpperCase() : null,
    };
  }

  sidOf(req: Request): string | undefined {
    return parseCookies(req.headers.cookie)[SESSION_COOKIE];
  }

  /** The signed-in person of the ID cookie, or null. */
  async current(req: Request): Promise<{ sid: string; user: UserRow } | null> {
    const live = await this.sessions.live(this.sidOf(req));
    if (!live) return null;
    const user = await this.users.row(live.userId);
    if (user?.status !== 'active') return null;
    return { sid: live.id, user };
  }

  // ---- gates and failures ------------------------------------------------------------------------

  /** Throws when this person may not sign in right now. */
  private async gate(u: UserRow, client: Client): Promise<void> {
    if (u.status === 'planned') throw forbidden('your account is not active yet');
    if (u.status === 'disabled') throw forbidden('your account is disabled');
    if (u.kind === 'service') throw forbidden('a service account does not sign in');
    const { rows } = await this.db.query<{ locked: boolean }>(
      'SELECT (locked_until IS NOT NULL AND locked_until > now()) AS locked FROM users WHERE id = $1',
      [u.id],
    );
    if (rows[0]?.locked)
      throw fail(HttpStatus.TOO_MANY_REQUESTS, 'too many attempts: try again later or ask an admin');
    const p = await this.policy.get();
    if (client.country && p.allowedCountries.length > 0 && !p.allowedCountries.includes(client.country)) {
      await this.audit.add(
        null,
        'sign-in-blocked',
        { actorId: u.id, subjectId: u.id, country: client.country },
        { reason: 'country' },
      );
      await this.alerts.raise('unusual-country', u.id, { country: client.country, blocked: true });
      throw forbidden('sign-in is not allowed from your country');
    }
  }

  /** A failed password, TOTP or recovery code: counts toward the lock. */
  private async failed(u: UserRow | null, client: Client, reason: string): Promise<never> {
    await this.audit.add(
      null,
      'sign-in-failed',
      { actorId: u?.id ?? null, subjectId: u?.id ?? null, country: client.country },
      { reason },
    );
    if (u) {
      const p = await this.policy.get();
      const { rows } = await this.db.query<{ failed_sign_ins: number }>(
        'UPDATE users SET failed_sign_ins = failed_sign_ins + 1 WHERE id = $1 RETURNING failed_sign_ins',
        [u.id],
      );
      if (rows[0] && rows[0].failed_sign_ins >= p.maxFailedSignIns) {
        await this.db.query(
          'UPDATE users SET failed_sign_ins = 0, locked_until = now() + make_interval(mins => $2::int) WHERE id = $1',
          [u.id, p.lockMinutes],
        );
        await this.audit.add(
          null,
          'sign-in-locked',
          { subjectId: u.id, country: client.country },
          { minutes: p.lockMinutes },
        );
        await this.alerts.raise('repeated-failures', u.id, {
          country: client.country,
          at: new Date().toISOString().slice(0, 13),
        });
      }
    }
    throw forbidden('wrong credentials');
  }

  // ---- the steps ---------------------------------------------------------------------------------

  /** Passkey: the whole sign-in. */
  async withPasskey(challengeId: string, credential: never, client: Client): Promise<UserRow> {
    const userId = await this.passkeys.finishAuthentication(challengeId, credential);
    const u = await this.users.mustRow(userId);
    await this.gate(u, client);
    return u;
  }

  /** Password: the first half of the fallback. Answers with a challenge for the TOTP step. */
  async withPassword(email: string, password: string, client: Client): Promise<{ challengeId: string }> {
    const u = typeof email === 'string' && email ? await this.users.rowByEmail(email) : null;
    if (!u) {
      await this.factors.dummyCheck();
      return this.failed(null, client, 'unknown account');
    }
    await this.gate(u, client);
    if (!(await this.policy.fallbackAllowed(u.id)))
      throw forbidden('the password fallback is turned off for you');
    if (!(await this.factors.fallbackReady(u.id)) || typeof password !== 'string') {
      return this.failed(u, client, 'fallback not set up');
    }
    if (!(await this.factors.checkPassword(u.id, password))) return this.failed(u, client, 'wrong password');
    return { challengeId: await this.challenges.create('second', u.id, {}, 300) };
  }

  /** The TOTP code (or a recovery code) that completes the fallback. */
  async withSecondFactor(
    challengeId: string,
    proof: { code?: string; recoveryCode?: string },
    client: Client,
  ): Promise<UserRow> {
    const ch = await this.challenges.peek(challengeId, 'second');
    if (!ch?.userId) throw badRequest('the sign-in expired');
    const u = await this.users.mustRow(ch.userId);
    await this.gate(u, client);
    const ok = proof.recoveryCode
      ? await this.factors.consumeCode(u.id, proof.recoveryCode)
      : await this.factors.checkTotp(u.id, String(proof.code ?? ''));
    if (!ok) return this.failed(u, client, proof.recoveryCode ? 'wrong recovery code' : 'wrong code');
    await this.challenges.drop(challengeId);
    if (proof.recoveryCode)
      await this.audit.add(null, 'recovery-code-used', { actorId: u.id, subjectId: u.id });
    return u;
  }

  // ---- the session -------------------------------------------------------------------------------

  /** Makes the ID session and sets its cookie. `next` is `welcome` while the person has no passkey. */
  async start(
    u: UserRow,
    method: 'passkey' | 'password' | 'enrolment',
    client: Client,
    res: Response,
  ): Promise<{ sid: string; next: 'welcome' | null }> {
    const previous = await this.db.query<{ country: string | null }>(
      'SELECT DISTINCT country FROM sessions WHERE user_id = $1 AND country IS NOT NULL',
      [u.id],
    );
    const sid = await this.db.tx(async (c) => {
      await c.query(
        'UPDATE users SET failed_sign_ins = 0, locked_until = NULL, last_sign_in_at = now() WHERE id = $1',
        [u.id],
      );
      const id = await this.sessions.create(c, u.id, {
        method,
        device: deviceOf(client.userAgent),
        country: client.country,
        ip: client.ip,
      });
      await this.audit.add(
        c,
        'sign-in',
        { actorId: u.id, subjectId: u.id, country: client.country },
        { method, device: deviceOf(client.userAgent) },
      );
      return id;
    });
    const seen = previous.rows.map((r) => r.country);
    if (client.country && seen.length > 0 && !seen.includes(client.country)) {
      await this.alerts.raise('unusual-country', u.id, { country: client.country });
    }
    this.setCookie(res, sid);
    const needsPasskey = (await this.passkeys.count(u.id)) === 0 && !(await this.skipped(u.id));
    return { sid, next: needsPasskey ? 'welcome' : null };
  }

  private async skipped(userId: string): Promise<boolean> {
    const p = await this.policy.get();
    if (p.secondFactorRequired) return false;
    const { rows } = await this.db.query<{ passkey_prompt_skipped: boolean }>(
      'SELECT passkey_prompt_skipped FROM users WHERE id = $1',
      [userId],
    );
    return rows[0]?.passkey_prompt_skipped === true;
  }

  async skipPasskeyPrompt(userId: string): Promise<void> {
    if ((await this.policy.get()).secondFactorRequired) throw forbidden('a passkey is required');
    await this.db.query('UPDATE users SET passkey_prompt_skipped = true WHERE id = $1', [userId]);
  }

  setCookie(res: Response, sid: string): void {
    const hours = 24 * 30;
    const secure = this.cfg.oidcIssuer.startsWith('https:') ? '; Secure' : '';
    res.append(
      'Set-Cookie',
      `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${hours * 3600}${secure}`,
    );
  }

  async signOut(sid: string | undefined, userId: string | undefined, res: Response): Promise<void> {
    if (sid && userId && (await this.sessions.revokeOne(userId, sid))) {
      await this.audit.add(null, 'sign-out', { actorId: userId, subjectId: userId });
    }
    this.clearCookie(res);
  }

  clearCookie(res: Response): void {
    res.append('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }

  // ---- invitation and re-enrolment links ---------------------------------------------------------

  /**
   * A link that lets a person in once, to create their passkey: the invitation of a new account (seven
   * days) or the re-enrolment after a reset (one hour). Only the hash is stored. ID has no mail of its
   * own: the link is logged, and `npm run enrol` prints one for an admin to hand over.
   */
  async createEnrolment(userId: string, purpose: 'invite' | 'reset'): Promise<string> {
    const token = randomToken(32);
    await this.db.query(
      `INSERT INTO enrolments (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4::int))`,
      [sha256(token), userId, purpose, purpose === 'reset' ? 60 : 7 * 24 * 60],
    );
    const url = `${this.cfg.oidcIssuer}/welcome?token=${token}`;
    this.log.log(`enrolment link (${purpose}) for ${userId}: ${url}`);
    return url;
  }

  /** Spends a link. The person is then signed in by the caller. */
  async redeem(token: string): Promise<UserRow> {
    const { rows } = await this.db.query<{ user_id: string }>(
      `UPDATE enrolments SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [sha256(String(token ?? ''))],
    );
    if (!rows[0]) throw badRequest('this link is not valid any more');
    return this.users.mustRow(rows[0].user_id);
  }

  /** Account recovery: every passkey revoked, a one-hour link to enrol again. */
  async resetPasskeys(actorId: string, userId: string): Promise<string> {
    const u = await this.users.mustRow(userId);
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM passkeys WHERE user_id = $1', [userId]);
      await c.query('UPDATE users SET passkey_prompt_skipped = false WHERE id = $1', [userId]);
      await this.audit.add(c, 'passkeys-reset', { actorId, subjectId: userId });
      await this.notices.send(c, u, 'passkeys-reset', actorId);
    });
    await this.sessions.revokeAll(userId);
    return this.createEnrolment(userId, 'reset');
  }

  /** The "this was not me" link of a security notice: suspends the account and tells the admins. */
  async notMe(token: string): Promise<void> {
    const ch = await this.challenges.take(sha256(String(token ?? '')), 'not-me');
    if (!ch?.userId) throw badRequest('this link is not valid any more');
    const u = await this.users.mustRow(ch.userId);
    if (u.status === 'active') await this.users.disable('system', u.id, 'suspended');
    await this.alerts.raise('account-to-disable', u.id, { reason: 'not-me', notice: ch.data.notice });
    await this.audit.add(null, 'not-me', { actorId: u.id, subjectId: u.id }, { notice: ch.data.notice });
  }
}
