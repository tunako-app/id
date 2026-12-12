import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { randomToken } from './common';

export interface Challenge {
  id: string;
  userId: string | null;
  data: Record<string, unknown>;
}

/** One-shot values with an expiry (WebAuthn challenges, the step between password and TOTP), in PostgreSQL. */
@Injectable()
export class Challenges {
  constructor(private readonly db: Db) {}

  async create(
    kind: string,
    userId: string | null,
    data: Record<string, unknown>,
    ttlSeconds: number,
  ): Promise<string> {
    const id = randomToken(24);
    await this.db.query(
      `INSERT INTO challenges (id, kind, user_id, data, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
      [id, kind, userId, JSON.stringify(data), ttlSeconds],
    );
    return id;
  }

  /** Reads and deletes in one statement: a challenge answers once. */
  async take(id: string | undefined, kind: string): Promise<Challenge | null> {
    if (!id) return null;
    const { rows } = await this.db.query<{
      id: string;
      user_id: string | null;
      data: Record<string, unknown>;
    }>(
      'DELETE FROM challenges WHERE id = $1 AND kind = $2 AND expires_at > now() RETURNING id, user_id, data',
      [id, kind],
    );
    return rows[0] ? { id: rows[0].id, userId: rows[0].user_id, data: rows[0].data } : null;
  }

  /** Like `take` but leaves it for another try (a step that may be retried). */
  async peek(id: string | undefined, kind: string): Promise<Challenge | null> {
    if (!id) return null;
    const { rows } = await this.db.query<{
      id: string;
      user_id: string | null;
      data: Record<string, unknown>;
    }>('SELECT id, user_id, data FROM challenges WHERE id = $1 AND kind = $2 AND expires_at > now()', [
      id,
      kind,
    ]);
    return rows[0] ? { id: rows[0].id, userId: rows[0].user_id, data: rows[0].data } : null;
  }

  async drop(id: string): Promise<void> {
    await this.db.query('DELETE FROM challenges WHERE id = $1', [id]);
  }

  async purge(): Promise<void> {
    await this.db.query('DELETE FROM challenges WHERE expires_at < now()');
  }
}
