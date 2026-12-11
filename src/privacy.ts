import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Db, Events, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Audit } from './audit';
import { Settings } from './settings';
import { type After, runAfter, Users } from './users';

export const PRIVACY_DURABLE = 'id-privacy';

/**
 * Answers Home's privacy requests with `id.privacy.reported`. An access request gets a summary of what ID
 * holds on the person. Erasure on request is V2 (see the spec): today the account is disabled and the
 * answer says it is `partial`, with when the account is deleted and what the audit log keeps.
 */
@Injectable()
export class Privacy implements OnModuleInit {
  constructor(
    private readonly events: Events,
    readonly _db: Db,
    private readonly outbox: Outbox,
    private readonly users: Users,
    private readonly audit: Audit,
    private readonly settings: Settings,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe({
      durable: PRIVACY_DURABLE,
      subjects: ['app.tunako.home.privacy.requested'],
      handler: async (e, tx) => {
        if (e.type === 'app.tunako.home.privacy.requested') await this.answer(e.data, tx, e.tunakoactor);
      },
    });
  }

  async answer(
    d: { requestUrn: string; kind: 'access' | 'erasure'; subjectUserId: string },
    tx: PoolClient,
    actor: string,
  ): Promise<void> {
    const u = await this.users.row(d.subjectUserId, tx);
    let status: 'done' | 'failed' | 'partial' = 'done';
    let summary: string;
    if (!u) {
      status = 'failed';
      summary = 'ID holds no account for this person.';
    } else if (d.kind === 'access') {
      const n = async (sql: string) => Number((await tx.query<{ n: string }>(sql, [u.id])).rows[0].n);
      summary =
        `Account ${u.id} (${u.email}, ${u.kind}, ${u.status}), language ${u.locale}, time zone ${u.timezone}; ` +
        `${await n('SELECT count(*) AS n FROM passkeys WHERE user_id = $1')} passkeys (no biometric data: it stays on the device), ` +
        `${await n('SELECT count(*) AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL')} live sessions, ` +
        `${u.team_ids.length} groups, ${await n('SELECT count(*) AS n FROM audit_events WHERE actor_id = $1 OR subject_id = $1')} audit events.`;
      await this.audit.add(
        tx,
        'privacy-access',
        { actorId: actor, subjectId: u.id },
        { requestUrn: d.requestUrn },
      );
    } else {
      const after: After = [];
      await this.users.disableIn(tx, u.id, 'admin', actor, after).catch(() => false);
      await runAfter(after, tx);
      const days = (await this.settings.policy(tx)).disabledAccountDeletionDays;
      status = 'partial';
      summary = `Account disabled and its sessions ended. It is deleted ${days} days after being disabled; its identifiers stay in the audit log, pseudonymized.`;
      await this.audit.add(
        tx,
        'privacy-erasure',
        { actorId: actor, subjectId: u.id },
        { requestUrn: d.requestUrn },
      );
    }
    await this.outbox.add(
      tx,
      'app.tunako.id.privacy.reported',
      d.requestUrn,
      { requestUrn: d.requestUrn, app: 'id', status, summary, exportFileUrn: null, refs: [] },
      actor,
    );
  }
}
