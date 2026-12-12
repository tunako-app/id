import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { Db } from '@tunako/nest';
import { Audit } from './audit';
import { badRequest, forbidden, type Q } from './common';
import { Notices } from './notices';
import { Policy } from './policy';
import { matchStep, newSecret, otpauthUrl } from './totp';
import { Users } from './users';

const ISSUER_LABEL = 'Tunako ID';
// Recovery codes carry about 40 bits: a slow hash makes a stolen table costly to attack.
const CODE_HASH = { algorithm: Algorithm.Argon2id, memoryCost: 4096, timeCost: 2, parallelism: 1 };
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function newCode(): string {
  const raw = [...randomBytes(8)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** The fallback factors: password (argon2id), TOTP, and the ten recovery codes. */
@Injectable()
export class Factors {
  constructor(
    private readonly db: Db,
    private readonly users: Users,
    private readonly policy: Policy,
    private readonly audit: Audit,
    private readonly notices: Notices,
  ) {}

  // ---- password ----------------------------------------------------------------------------------

  async setPassword(userId: string, current: string | undefined, next: string): Promise<void> {
    if (!(await this.policy.fallbackAllowed(userId)))
      throw forbidden('the password fallback is turned off for you');
    if (typeof next !== 'string' || next.length < 12)
      throw badRequest('the password needs at least 12 characters');
    if (next.length > 200) throw badRequest('the password is too long');
    const { rows } = await this.db.query<{ password_hash: string | null }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [userId],
    );
    if (rows[0]?.password_hash) {
      if (!current || !(await verify(rows[0].password_hash, current).catch(() => false))) {
        throw forbidden('the current password is wrong');
      }
    }
    const h = await hash(next, { algorithm: Algorithm.Argon2id });
    await this.db.tx(async (c) => {
      await c.query('UPDATE users SET password_hash = $2, password_changed_at = now() WHERE id = $1', [
        userId,
        h,
      ]);
      await this.audit.add(c, 'password-changed', { actorId: userId, subjectId: userId });
      await this.notices.send(c, await this.users.mustRow(userId, c), 'password-changed', userId);
    });
  }

  async checkPassword(userId: string, password: string): Promise<boolean> {
    const { rows } = await this.db.query<{ password_hash: string | null }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [userId],
    );
    return !!rows[0]?.password_hash && (await verify(rows[0].password_hash, password).catch(() => false));
  }

  /** Burns about the time of a real check so an unknown address answers as slowly as a known one. */
  async dummyCheck(): Promise<void> {
    await hash('not-a-real-password', { algorithm: Algorithm.Argon2id }).catch(() => undefined);
  }

  // ---- TOTP --------------------------------------------------------------------------------------

  async beginTotp(userId: string): Promise<{ secret: string; otpauthUrl: string }> {
    if (!(await this.policy.fallbackAllowed(userId)))
      throw forbidden('the password fallback is turned off for you');
    const u = await this.users.mustRow(userId);
    const secret = newSecret();
    // Nothing is active until confirm: a half-done setup never replaces a working TOTP.
    await this.db.query(
      `INSERT INTO challenges (id, kind, user_id, data, expires_at) VALUES ($1, 'totp-setup', $2, $3, now() + interval '15 minutes')
       ON CONFLICT (id) DO UPDATE SET data = $3, expires_at = EXCLUDED.expires_at`,
      [`totp-setup:${userId}`, userId, JSON.stringify({ secret })],
    );
    return { secret, otpauthUrl: otpauthUrl(secret, u.email, ISSUER_LABEL) };
  }

  async confirmTotp(userId: string, code: string): Promise<void> {
    const { rows } = await this.db.query<{ data: { secret: string } }>(
      "SELECT data FROM challenges WHERE id = $1 AND kind = 'totp-setup' AND expires_at > now()",
      [`totp-setup:${userId}`],
    );
    const secret = rows[0]?.data.secret;
    const step = secret ? matchStep(secret, String(code ?? '')) : null;
    if (!secret || step === null) throw badRequest('wrong code');
    await this.db.tx(async (c) => {
      await c.query(
        'UPDATE users SET totp_secret = $2, totp_confirmed = true, totp_last_step = $3 WHERE id = $1',
        [userId, secret, step],
      );
      await c.query('DELETE FROM challenges WHERE id = $1', [`totp-setup:${userId}`]);
      await this.audit.add(c, 'totp-changed', { actorId: userId, subjectId: userId }, { change: 'enabled' });
      await this.notices.send(c, await this.users.mustRow(userId, c), 'totp-changed', userId);
    });
  }

  async deleteTotp(userId: string): Promise<void> {
    await this.db.tx(async (c) => {
      await c.query('UPDATE users SET totp_secret = NULL, totp_confirmed = false WHERE id = $1', [userId]);
      await this.audit.add(c, 'totp-changed', { actorId: userId, subjectId: userId }, { change: 'removed' });
      await this.notices.send(c, await this.users.mustRow(userId, c), 'totp-changed', userId);
    });
  }

  /** A TOTP code is accepted once: the step it matched is remembered. */
  async checkTotp(userId: string, code: string): Promise<boolean> {
    const { rows } = await this.db.query<{
      totp_secret: string | null;
      totp_confirmed: boolean;
      totp_last_step: string;
    }>('SELECT totp_secret, totp_confirmed, totp_last_step FROM users WHERE id = $1', [userId]);
    const r = rows[0];
    if (!r?.totp_secret || !r.totp_confirmed) return false;
    const step = matchStep(r.totp_secret, code);
    if (step === null || step <= Number(r.totp_last_step)) return false;
    const upd = await this.db.query(
      'UPDATE users SET totp_last_step = $2 WHERE id = $1 AND totp_last_step < $2',
      [userId, step],
    );
    return (upd.rowCount ?? 0) > 0;
  }

  /** Password AND a confirmed TOTP: the fallback is only a way to sign in with both. */
  async fallbackReady(userId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ ok: boolean }>(
      'SELECT (password_hash IS NOT NULL AND totp_confirmed) AS ok FROM users WHERE id = $1',
      [userId],
    );
    return rows[0]?.ok === true;
  }

  // ---- recovery codes ----------------------------------------------------------------------------

  async remaining(userId: string): Promise<number> {
    const { rows } = await this.db.query<{ n: string }>(
      'SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL',
      [userId],
    );
    return Number(rows[0].n);
  }

  /** Ten new codes, shown once. The old set stops working. */
  async regenerate(userId: string, actorId: string = userId): Promise<string[]> {
    const codes = Array.from({ length: 10 }, newCode);
    const hashes = await Promise.all(codes.map((c) => hash(c.replace('-', ''), CODE_HASH)));
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
      for (const h of hashes)
        await c.query('INSERT INTO recovery_codes (user_id, hash) VALUES ($1, $2)', [userId, h]);
      await this.audit.add(c, 'recovery-codes-regenerated', { actorId, subjectId: userId });
      await this.notices.send(c, await this.users.mustRow(userId, c), 'recovery-codes-regenerated', actorId);
    });
    return codes;
  }

  /** Uses one code up. */
  async consumeCode(userId: string, code: string, q: Q = this.db): Promise<boolean> {
    const plain = String(code ?? '')
      .replace(/[\s-]/g, '')
      .toUpperCase();
    if (plain.length !== 8) return false;
    const { rows } = await q.query<{ id: string; hash: string }>(
      'SELECT id, hash FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL',
      [userId],
    );
    for (const r of rows) {
      if (await verify(r.hash, plain).catch(() => false)) {
        const upd = await q.query(
          'UPDATE recovery_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL',
          [r.id],
        );
        return (upd.rowCount ?? 0) > 0;
      }
    }
    return false;
  }
}
