import { HttpException, Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  Db,
  Events,
  Fga,
  isDeletedEvent,
  Outbox,
  TUNAKO_CONFIG,
  type TunakoConfig,
  type TunakoEvent,
} from '@tunako/nest';
import type { PoolClient } from 'pg';
import { lastSegment } from './common';
import { Keys } from './keys';
import { Teams } from './teams';
import { type After, runAfter, type UserRow, Users } from './users';

export const PEOPLE_DURABLE = 'id-people';

interface PeopleEmployee {
  name?: string;
  email?: string | null;
}

const SYSTEM = 'svc-id';

/**
 * Reads People's API as a service of ID: the `updated` events only say WHICH fields changed, so ID
 * fetches the record. The token is one ID signs for itself (it is the issuer), valid one minute.
 */
@Injectable()
export class PeopleClient {
  private granted = false;

  constructor(
    private readonly keys: Keys,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private async get<T>(path: string): Promise<T | null> {
    if (!this.granted) {
      // People's directory is open to the members of the organization: ID's service identity is one.
      await this.fga.write([
        { user: `user:${SYSTEM}`, relation: 'member', object: `organization:${this.cfg.org}` },
      ]);
      this.granted = true;
    }
    const { token } = await this.keys.signJwt(
      { name: 'Tunako ID', org: this.cfg.org, role: 'member', kind: 'service' },
      { issuer: this.cfg.oidcIssuer, audience: this.cfg.oidcResource, subject: SYSTEM, ttlSeconds: 60 },
    );
    const res = await fetch(`${this.cfg.appUrls.people.replace(/\/$/, '')}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`People answered ${res.status} for ${path}`);
    return (await res.json()) as T;
  }

  employee(urn: string) {
    return this.get<PeopleEmployee>(`/api/employees/${lastSegment(urn)}`);
  }

  team(urn: string) {
    return this.get<{ name?: string }>(`/api/teams/${lastSegment(urn)}`);
  }
}

/**
 * People is the source of accounts. One durable consumer (so the events of a person stay in order)
 * handles joined, updated, team.changed and left, and the teams. Each handler is idempotent per
 * employee or team URN: People retries by publishing the same fact again with a new event id.
 */
@Injectable()
export class PeopleConsumer implements OnModuleInit {
  private readonly log = new Logger('PeopleConsumer');

  constructor(
    private readonly events: Events,
    readonly _db: Db,
    private readonly users: Users,
    private readonly teams: Teams,
    private readonly outbox: Outbox,
    private readonly people: PeopleClient,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe({
      durable: PEOPLE_DURABLE,
      subjects: [
        'app.tunako.people.employee.joined',
        'app.tunako.people.employee.updated',
        'app.tunako.people.employee.team.changed',
        'app.tunako.people.employee.left',
        'app.tunako.people.team.created',
        'app.tunako.people.team.updated',
        'app.tunako.people.team.deleted',
      ],
      handler: (e, tx) => this.handle(e, tx),
    });
  }

  /** Exposed for tests that feed events without NATS. */
  async handle(e: TunakoEvent, tx: PoolClient): Promise<void> {
    const after: After = [];
    if (isDeletedEvent(e)) {
      if (e.type === 'app.tunako.people.team.deleted') {
        await this.teams.deleteFromPeople(tx, lastSegment(e.subject), e.tunakoactor, after);
      }
    } else {
      await this.dispatch(e, tx, after);
    }
    // After the handler's own writes, not after the commit (the kit commits when we return): the rights are
    // read from this very transaction. OpenFGA is idempotent and a failure is only logged, so a retried
    // event writes them again.
    await runAfter(after, tx);
  }

  private async dispatch(e: TunakoEvent, tx: PoolClient, after: After): Promise<void> {
    const actor = e.tunakoactor;
    switch (e.type) {
      case 'app.tunako.people.employee.joined': {
        const d = e.data;
        try {
          await this.users.fromEmployee(
            tx,
            {
              kind: d.type === 'guest' ? 'guest' : 'person',
              sponsorId: d.sponsorId ?? null,
              employeeUrn: d.employeeUrn,
              name: d.name,
              email: d.email ?? null,
              startDate: d.startDate,
              endsAt: d.endDate ? `${d.endDate}T23:59:59.999Z` : null,
              teamUrns: d.teamUrns ?? (d.teamUrn ? [d.teamUrn] : []),
            },
            actor,
            after,
          );
        } catch (err) {
          if (!(err instanceof HttpException)) throw err;
          // The account cannot be made (an email already used...): say so on People's tracking board.
          await this.outbox.add(
            tx,
            'app.tunako.id.lifecycle.reported',
            d.employeeUrn,
            {
              employeeUrn: d.employeeUrn,
              phase: 'arrival',
              status: 'failed',
              reason: errorText(err),
              refs: [],
            },
            actor,
          );
        }
        return;
      }
      case 'app.tunako.people.employee.updated':
        return this.updated(e.data.employeeUrn, tx, actor, after);
      case 'app.tunako.people.employee.team.changed': {
        const u = await this.byEmployee(tx, e.data.employeeUrn);
        const next = new Set(e.data.teamUrns.map(lastSegment));
        const prev = new Set(e.data.previousTeamUrns.map(lastSegment));
        for (const t of prev) if (!next.has(t) && u) await this.users.removeMember(tx, t, u.id, actor, after);
        for (const t of next) {
          if (u) await this.users.joinPeopleTeam(tx, t, u.id, e.data.employeeUrn, actor, after);
        }
        return;
      }
      case 'app.tunako.people.employee.left':
        return this.left(e.data, tx, actor, after);
      case 'app.tunako.people.team.created':
        return this.teams.fromPeopleTeam(tx, e.data.teamUrn, e.data.name, actor, after);
      case 'app.tunako.people.team.updated': {
        const t = await this.people.team(e.data.teamUrn);
        if (t?.name) await this.teams.renameFromPeople(tx, lastSegment(e.data.teamUrn), t.name, actor);
        return;
      }
    }
  }

  private async byEmployee(tx: PoolClient, employeeUrn: string): Promise<UserRow | null> {
    const { rows } = await tx.query<{ id: string }>('SELECT id FROM users WHERE employee_urn = $1', [
      employeeUrn,
    ]);
    return rows[0] ? this.users.row(rows[0].id, tx) : null;
  }

  private async updated(employeeUrn: string, tx: PoolClient, actor: string, after: After): Promise<void> {
    const u = await this.byEmployee(tx, employeeUrn);
    if (!u) return;
    const emp = await this.people.employee(employeeUrn);
    if (!emp) return;
    const patch: { name?: string; email?: string } = {};
    if (emp.name) patch.name = emp.name;
    if (emp.email) patch.email = emp.email;
    try {
      await this.users.applyChanges(tx, u, patch, actor, after);
    } catch (err) {
      // An address another account holds: keep ours, People's tracking board is not involved.
      if (!(err instanceof HttpException)) throw err;
      this.log.warn(`update of ${u.id} from People refused: ${errorText(err)}`);
    }
  }

  private async left(
    d: { employeeUrn: string; endDate: string; endsAt?: string; immediate?: boolean },
    tx: PoolClient,
    actor: string,
    after: After,
  ): Promise<void> {
    const u = await this.byEmployee(tx, d.employeeUrn);
    if (!u) return; // never had an account: nothing to disable
    const at = d.endsAt ? new Date(d.endsAt) : new Date(`${d.endDate}T23:59:59.999Z`);
    const now = d.immediate || at.getTime() <= Date.now();
    if (!now) {
      await tx.query('UPDATE users SET disable_at = $2 WHERE id = $1', [u.id, at]);
      return;
    }
    const did = await this.users.disableIn(tx, u.id, 'departed', actor, after);
    if (did) {
      await this.outbox.add(
        tx,
        'app.tunako.id.lifecycle.reported',
        this.users.urn(u.id),
        { employeeUrn: d.employeeUrn, phase: 'departure', status: 'done', reason: null, refs: [] },
        actor,
      );
    }
  }
}

function errorText(err: HttpException): string {
  const r = err.getResponse();
  return typeof r === 'string' ? r : ((r as { error?: string }).error ?? err.message);
}
