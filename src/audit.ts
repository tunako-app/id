import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { badRequest, type Q } from './common';

export interface AuditEvent {
  id: string;
  at: string;
  type: string;
  actorId: string | null;
  subjectId: string | null;
  country: string | null;
  detail: Record<string, unknown>;
}

export interface AuditFilter {
  actorId?: string;
  subjectId?: string;
  /** Either side: the log of one person (the right of access). */
  personId?: string;
  type?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

interface Row {
  id: string;
  at: Date;
  type: string;
  actor_id: string | null;
  subject_id: string | null;
  country: string | null;
  detail: Record<string, unknown>;
}

const toEvent = (r: Row): AuditEvent => ({
  id: r.id,
  at: r.at.toISOString(),
  type: r.type,
  actorId: r.actor_id,
  subjectId: r.subject_id,
  country: r.country,
  detail: r.detail,
});

/**
 * ID's own audit log. `add` takes the transaction of the change it records, so the log and the change
 * commit together; without one it writes on its own (sign-in failures have no other change).
 */
@Injectable()
export class Audit {
  constructor(private readonly db: Db) {}

  async add(
    q: Q | null,
    type: string,
    who: { actorId?: string | null; subjectId?: string | null; country?: string | null },
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    await (q ?? this.db).query(
      'INSERT INTO audit_events (type, actor_id, subject_id, country, detail) VALUES ($1, $2, $3, $4, $5)',
      [type, who.actorId ?? null, who.subjectId ?? null, who.country ?? null, JSON.stringify(detail)],
    );
  }

  async search(f: AuditFilter): Promise<{ items: AuditEvent[]; nextCursor: string | null }> {
    const where: string[] = [];
    const args: unknown[] = [];
    // `?` stands for the parameter just added, as many times as the clause needs it.
    const add = (sql: string, v: unknown) => {
      args.push(v);
      where.push(sql.replaceAll('?', `$${args.length}`));
    };
    if (f.actorId) add('actor_id = ?', f.actorId);
    if (f.subjectId) add('subject_id = ?', f.subjectId);
    if (f.personId) add('(actor_id = ? OR subject_id = ?)', f.personId);
    if (f.type) add('type = ?', f.type);
    if (f.from) add('at >= ?', f.from);
    if (f.to) add('at <= ?', f.to);
    if (f.cursor) {
      if (!/^\d+$/.test(f.cursor)) throw badRequest('invalid cursor');
      add('id < ?', f.cursor);
    }
    const limit = Math.min(Math.max(Number(f.limit) || 50, 1), 200);
    const { rows } = await this.db.query<Row>(
      `SELECT id, at, type, actor_id, subject_id, country, detail FROM audit_events
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${limit + 1}`,
      args,
    );
    const page = rows.slice(0, limit).map(toEvent);
    return { items: page, nextCursor: rows.length > limit ? page[page.length - 1].id : null };
  }

  /** Deletes what is older than the retention. Returns how many rows went. */
  async purge(retentionMonths: number): Promise<number> {
    const r = await this.db.query(
      'DELETE FROM audit_events WHERE at < now() - make_interval(months => $1::int)',
      [retentionMonths],
    );
    return r.rowCount ?? 0;
  }

  /** A deleted account keeps its identifiers in the log, replaced by a stable pseudonym. */
  async pseudonymize(q: Q, userId: string, pseudonym: string): Promise<void> {
    await q.query('UPDATE audit_events SET actor_id = $2 WHERE actor_id = $1', [userId, pseudonym]);
    await q.query('UPDATE audit_events SET subject_id = $2 WHERE subject_id = $1', [userId, pseudonym]);
  }
}
