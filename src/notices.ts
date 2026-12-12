import { Inject, Injectable } from '@nestjs/common';
import { Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { randomToken, sha256, userUrn } from './common';

export type Notice =
  | 'passkey-added'
  | 'passkey-removed'
  | 'password-changed'
  | 'totp-changed'
  | 'recovery-codes-regenerated'
  | 'passkeys-reset'
  | 'new-device-sign-in';

/**
 * `id.security.notice`: every change to a person's sign-in methods is announced, Mail sends the message
 * with its "this was not me" link (Home shows it as a notification without Mail). The link carries a
 * random token, only its hash is stored.
 */
@Injectable()
export class Notices {
  constructor(
    private readonly outbox: Outbox,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async send(
    c: PoolClient,
    user: { id: string; email: string },
    notice: Notice,
    actorId: string,
  ): Promise<void> {
    const token = randomToken(24);
    await c.query(
      `INSERT INTO challenges (id, kind, user_id, data, expires_at)
       VALUES ($1, 'not-me', $2, $3, now() + interval '7 days')`,
      [sha256(token), user.id, JSON.stringify({ notice })],
    );
    const urn = userUrn(this.cfg.org, user.id);
    await this.outbox.add(
      c,
      'app.tunako.id.security.notice',
      urn,
      {
        userUrn: urn,
        userId: user.id,
        email: user.email,
        notice,
        notMeUrl: `${this.cfg.oidcIssuer}/not-me?token=${token}`,
        refs: [],
      },
      actorId,
    );
  }
}
