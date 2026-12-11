import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { iso, type Q, randomToken } from './common';
import { Settings } from './settings';

export interface SessionInfo {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  device?: string;
  country: string | null;
  current: boolean;
}

interface Row {
  id: string;
  user_id: string;
  oidc_uid: string | null;
  device: string | null;
  country: string | null;
  created_at: Date;
  last_seen_at: Date;
}

export type RevokedSession = { id: string; userId: string; oidcUid: string | null };

/**
 * The sign-ins at ID (`sessions` table). One row per sign-in, its id is the `sid` of the tokens. A
 * session ends when it is revoked or when it is older than the policy's `sessionHours`. Whoever owns the
 * OIDC storage registers a hook to end what node-oidc-provider holds for a revoked session.
 */
@Injectable()
export class Sessions {
  private readonly hooks: Array<(revoked: RevokedSession[]) => Promise<void>> = [];

  constructor(
    private readonly db: Db,
    private readonly settings: Settings,
  ) {}

  onRevoked(fn: (revoked: RevokedSession[]) => Promise<void>): void {
    this.hooks.push(fn);
  }

  async create(
    q: Q,
    userId: string,
    meta: { method: string; device?: string; country?: string | null; ip?: string },
  ): Promise<string> {
    const id = randomToken(24);
    await q.query(
      'INSERT INTO sessions (id, user_id, method, device, country, ip) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, userId, meta.method, meta.device ?? null, meta.country ?? null, meta.ip ?? null],
    );
    return id;
  }

  /** The live session, or null when it is unknown, revoked or too old for the policy. */
  async live(id: string | undefined): Promise<{ id: string; userId: string } | null> {
    if (!id) return null;
    const hours = (await this.settings.policy()).sessionHours;
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM sessions WHERE id = $1 AND revoked_at IS NULL
       AND created_at > now() - make_interval(hours => $2::int)`,
      [id, hours],
    );
    return rows[0] ? { id: rows[0].id, userId: rows[0].user_id } : null;
  }

  async touch(id: string): Promise<void> {
    await this.db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [id]);
  }

  /** Called by the OIDC storage when it saves its session: ties it to the ID session of the request. */
  async linkOidc(sid: string, userId: string, oidcUid: string): Promise<void> {
    await this.db.query(
      'UPDATE sessions SET oidc_uid = $3 WHERE id = $1 AND user_id = $2 AND oidc_uid IS NULL',
      [sid, userId, oidcUid],
    );
  }

  async sidForOidcUid(uid: string | undefined): Promise<string | undefined> {
    if (!uid) return undefined;
    const { rows } = await this.db.query<{ id: string }>('SELECT id FROM sessions WHERE oidc_uid = $1', [
      uid,
    ]);
    return rows[0]?.id;
  }

  async list(userId: string, currentSid?: string): Promise<SessionInfo[]> {
    const hours = (await this.settings.policy()).sessionHours;
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM sessions WHERE user_id = $1 AND revoked_at IS NULL
       AND created_at > now() - make_interval(hours => $2::int) ORDER BY last_seen_at DESC`,
      [userId, hours],
    );
    return rows.map((r) => ({
      id: r.id,
      createdAt: iso(r.created_at) as string,
      lastSeenAt: iso(r.last_seen_at) as string,
      device: r.device ?? undefined,
      country: r.country,
      current: r.id === currentSid,
    }));
  }

  /** Ends one session of a user. Returns false when there was no such live session. */
  async revokeOne(userId: string, id: string): Promise<boolean> {
    return (await this.revoke('id = $2 AND user_id = $1', [userId, id])).length > 0;
  }

  /** Ends every live session of a user, except one. */
  async revokeAll(userId: string, exceptId?: string): Promise<number> {
    return (await this.revoke('user_id = $1 AND id IS DISTINCT FROM $2', [userId, exceptId ?? null])).length;
  }

  /** Ends the sessions the policy says are too old. */
  async revokeExpired(): Promise<number> {
    const hours = (await this.settings.policy()).sessionHours;
    return (await this.revoke('created_at <= now() - make_interval(hours => $1::int)', [hours])).length;
  }

  private async revoke(where: string, args: unknown[]): Promise<RevokedSession[]> {
    const { rows } = await this.db.query<Row>(
      `UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL AND ${where} RETURNING *`,
      args,
    );
    const revoked = rows.map((r) => ({ id: r.id, userId: r.user_id, oidcUid: r.oidc_uid }));
    if (revoked.length > 0) for (const h of this.hooks) await h(revoked).catch(() => undefined);
    return revoked;
  }
}
