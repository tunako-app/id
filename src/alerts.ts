import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { iso, newId } from './common';

export interface SecurityAlert {
  id: string;
  at: string;
  kind:
    | 'unusual-country'
    | 'repeated-failures'
    | 'account-to-disable'
    | 'no-second-device'
    | 'guest-expiring';
  userId: string;
  detail: Record<string, unknown>;
}

interface Row {
  id: string;
  at: Date;
  kind: SecurityAlert['kind'];
  user_id: string;
  detail: Record<string, unknown>;
}

const toAlert = (r: Row): SecurityAlert => ({
  id: r.id,
  at: iso(r.at) as string,
  kind: r.kind,
  userId: r.user_id,
  detail: r.detail,
});

/**
 * Security alerts for the admins. Some are recorded when they happen (a sign-in from an unusual country,
 * repeated failures, a "this was not me"); two are read from the directory each time (a passkey with no
 * second device, a guest about to expire) and stay closed once dismissed.
 */
@Injectable()
export class Alerts {
  constructor(private readonly db: Db) {}

  async raise(
    kind: SecurityAlert['kind'],
    userId: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    // The same open alert is not raised twice.
    const open = await this.db.query(
      `SELECT 1 FROM security_alerts WHERE kind = $1 AND user_id = $2 AND dismissed_at IS NULL AND detail = $3::jsonb`,
      [kind, userId, JSON.stringify(detail)],
    );
    if (open.rowCount) return;
    await this.db.query('INSERT INTO security_alerts (id, kind, user_id, detail) VALUES ($1, $2, $3, $4)', [
      newId(),
      kind,
      userId,
      JSON.stringify(detail),
    ]);
  }

  async list(): Promise<SecurityAlert[]> {
    const stored = await this.db.query<Row>(
      'SELECT id, at, kind, user_id, detail FROM security_alerts WHERE dismissed_at IS NULL ORDER BY at DESC',
    );
    const one = await this.db.query<Row>(
      `SELECT 'computed:no-second-device:' || u.id AS id, u.created_at AS at, 'no-second-device' AS kind, u.id AS user_id, '{}'::jsonb AS detail
       FROM users u WHERE u.status = 'active' AND u.kind IN ('person', 'admin')
         AND (SELECT count(*) FROM passkeys p WHERE p.user_id = u.id) = 1
         AND NOT EXISTS (SELECT 1 FROM security_alerts a WHERE a.id = 'computed:no-second-device:' || u.id)`,
    );
    const expiring = await this.db.query<Row>(
      `SELECT 'computed:guest-expiring:' || u.id AS id, u.expires_at AS at, 'guest-expiring' AS kind, u.id AS user_id,
              jsonb_build_object('expiresAt', u.expires_at) AS detail
       FROM users u WHERE u.status = 'active' AND u.expires_at IS NOT NULL AND u.expires_at < now() + interval '7 days'
         AND NOT EXISTS (SELECT 1 FROM security_alerts a WHERE a.id = 'computed:guest-expiring:' || u.id)`,
    );
    return [...stored.rows, ...one.rows, ...expiring.rows]
      .map(toAlert)
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  async dismiss(id: string): Promise<void> {
    if (id.startsWith('computed:')) {
      const [, kind, userId] = id.split(':');
      await this.db.query(
        `INSERT INTO security_alerts (id, kind, user_id, dismissed_at) VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
        [id, kind, userId],
      );
      return;
    }
    await this.db.query(
      'UPDATE security_alerts SET dismissed_at = now() WHERE id = $1 AND dismissed_at IS NULL',
      [id],
    );
  }
}
