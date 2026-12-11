import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Apps, Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Audit } from './audit';
import {
  badRequest,
  conflict,
  forbidden,
  iso,
  lastSegment,
  notFound,
  type Q,
  sha256,
  slug,
  teamUrn,
  userUrn,
} from './common';
import { Rights } from './rights';
import { Sessions } from './sessions';

export type UserKind = 'person' | 'admin' | 'service' | 'guest';
export type DisabledReason = 'suspended' | 'compromised' | 'departed' | 'expired' | 'admin';

export interface UserRow {
  id: string;
  name: string;
  email: string;
  kind: UserKind;
  status: 'planned' | 'active' | 'disabled';
  role: 'member' | 'admin';
  disabled_reason: DisabledReason | null;
  employee_urn: string | null;
  owner_id: string | null;
  sponsor_id: string | null;
  starts_at: Date | null;
  expires_at: Date | null;
  disable_at: Date | null;
  last_sign_in_at: Date | null;
  locale: string;
  timezone: string;
  aliases: string[];
  team_ids: string[];
}

export interface User {
  id: string;
  urn: string;
  name: string;
  email: string;
  kind: UserKind;
  status: 'planned' | 'active' | 'disabled';
  role: 'member' | 'admin';
  disabled: boolean;
  disabledReason: DisabledReason | null;
  employeeUrn: string | null;
  ownerId: string | null;
  startsAt: string | null;
  expiresAt: string | null;
  lastSignInAt: string | null;
  locale: string;
  timezone: string;
  aliases: string[];
  sponsorId: string | null;
  teamIds: string[];
}

export interface EmployeeAccount {
  /** The id to give the account when free (the demo seed); the API never passes it. */
  preferredId?: string;
  kind?: 'person' | 'guest';
  sponsorId?: string | null;
  employeeUrn: string;
  name: string;
  email?: string | null;
  startDate: string;
  endsAt?: string | null;
  teamUrns?: string[];
  role?: 'member' | 'admin';
  locale?: string;
  timezone?: string;
}

/** Work to do once the transaction has committed (OpenFGA, session revocation). */
export type After = Array<(q?: Q) => Promise<unknown>>;
/** `q` is the open transaction when the caller has not committed yet (the event consumer), so reads see its writes. */
export const runAfter = async (after: After, q?: Q) => {
  for (const f of after) await f(q);
};

const SELECT = `
  SELECT u.*,
    COALESCE((SELECT array_agg(a.address ORDER BY a.address) FROM user_aliases a WHERE a.user_id = u.id), '{}') AS aliases,
    COALESCE((SELECT array_agg(m.team_id ORDER BY m.team_id) FROM team_members m WHERE m.user_id = u.id), '{}') AS team_ids
  FROM users u`;

/** Accounts: the directory, the lifecycle (planned, active, disabled), aliases, and their events. */
@Injectable()
export class Users {
  constructor(
    readonly db: Db,
    private readonly outbox: Outbox,
    readonly audit: Audit,
    private readonly rights: Rights,
    private readonly sessions: Sessions,
    private readonly apps: Apps,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  urn = (id: string) => userUrn(this.cfg.org, id);

  toUser(r: UserRow): User {
    return {
      id: r.id,
      urn: this.urn(r.id),
      name: r.name,
      email: r.email,
      kind: r.kind,
      status: r.status,
      role: r.role,
      disabled: r.status === 'disabled',
      disabledReason: r.disabled_reason,
      employeeUrn: r.employee_urn,
      ownerId: r.owner_id,
      startsAt: iso(r.starts_at),
      expiresAt: iso(r.expires_at),
      lastSignInAt: iso(r.last_sign_in_at),
      locale: r.locale,
      timezone: r.timezone,
      aliases: r.aliases,
      sponsorId: r.sponsor_id,
      teamIds: r.team_ids,
    };
  }

  async row(id: string, q: Q = this.db): Promise<UserRow | null> {
    const { rows } = await q.query<UserRow>(`${SELECT} WHERE u.id = $1`, [id]);
    return rows[0] ?? null;
  }

  async mustRow(id: string, q: Q = this.db): Promise<UserRow> {
    const r = await this.row(id, q);
    if (!r) throw notFound('unknown user');
    return r;
  }

  async rowByEmail(email: string, q: Q = this.db): Promise<UserRow | null> {
    const { rows } = await q.query<UserRow>(
      `${SELECT} WHERE lower(u.email) = lower($1)
       OR u.id = (SELECT user_id FROM user_aliases WHERE address = lower($1))`,
      [email],
    );
    return rows[0] ?? null;
  }

  async list(f: { q?: string; status?: string; kind?: string }): Promise<User[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    const status = f.status ?? 'active';
    if (status !== 'all') {
      args.push(status);
      where.push(`u.status = $${args.length}`);
    }
    if (f.kind) {
      args.push(f.kind);
      where.push(`u.kind = $${args.length}`);
    }
    if (f.q) {
      args.push(`%${f.q.replace(/[%_\\]/g, '\\$&')}%`);
      where.push(`(u.name ILIKE $${args.length} OR u.email ILIKE $${args.length})`);
    }
    const { rows } = await this.db.query<UserRow>(
      `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY lower(u.name), u.id`,
      args,
    );
    return rows.map((r) => this.toUser(r));
  }

  /** The claims of the tokens: what the apps read about the person. */
  async claims(id: string): Promise<Record<string, unknown> | null> {
    const r = await this.row(id);
    if (r?.status !== 'active') return null;
    const { rows } = await this.db.query<{ app: string; role: string }>(
      `SELECT DISTINCT r.app, r.role FROM team_app_roles r JOIN team_members m ON m.team_id = r.team_id
       WHERE m.user_id = $1 ORDER BY r.app, r.role`,
      [id],
    );
    return {
      name: r.name,
      email: r.email,
      org: this.cfg.org,
      role: r.role,
      kind: r.kind,
      // An app that is not enabled keeps its roles in the groups but they are not put in the token.
      app_roles: rows.filter((x) => this.apps.isEnabled(x.app)).map((x) => `${x.app}:${x.role}`),
    };
  }

  // ---- creation ----------------------------------------------------------------------------------

  private async freeId(q: Q, base: string): Promise<string> {
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      const { rowCount } = await q.query('SELECT 1 FROM users WHERE id = $1', [id]);
      if (!rowCount) return id;
    }
  }

  private async emailTaken(q: Q, email: string, exceptUser?: string): Promise<boolean> {
    const { rowCount } = await q.query(
      `SELECT 1 FROM users WHERE lower(email) = lower($1) AND id IS DISTINCT FROM $2
       UNION SELECT 1 FROM user_aliases WHERE address = lower($1) AND user_id IS DISTINCT FROM $2`,
      [email, exceptUser ?? null],
    );
    return (rowCount ?? 0) > 0;
  }

  /** The bootstrap admin or a service account: the only accounts with no People record. */
  async createManual(
    actorId: string | null,
    b: { kind?: string; id?: string; name?: string; email?: string; ownerId?: string },
  ): Promise<User> {
    if (b.kind !== 'admin' && b.kind !== 'service') {
      throw badRequest('kind must be admin or service: a person comes from People');
    }
    if (!b.name?.trim()) throw badRequest('name is required');
    const kind = b.kind;
    if (kind === 'admin' && !b.email) throw badRequest('email is required');
    if (kind === 'service' && !b.ownerId)
      throw badRequest('ownerId is required: a service account has an owner');
    const after: After = [];
    const user = await this.db.tx(async (c) => {
      if (kind === 'service') {
        const owner = await this.row(b.ownerId as string, c);
        if (!owner || owner.status === 'disabled') throw badRequest('ownerId is not an active user');
      }
      const id = await this.freeId(c, slug(b.id ?? b.name ?? 'user'));
      const email = b.email ?? `${id}@service.invalid`;
      if (await this.emailTaken(c, email)) throw conflict('the email is already used');
      await c.query(
        `INSERT INTO users (id, name, email, kind, status, role, owner_id)
         VALUES ($1, $2, $3, $4, 'active', $5, $6)`,
        [id, b.name, email, kind, kind === 'admin' ? 'admin' : 'member', b.ownerId ?? null],
      );
      await this.outbox.add(
        c,
        'app.tunako.id.user.created',
        this.urn(id),
        {
          userUrn: this.urn(id),
          userId: id,
          name: b.name as string,
          email,
          kind,
          status: 'active',
          employeeUrn: null,
          refs: [],
        },
        actorId ?? 'system',
      );
      await this.audit.add(c, 'user-created-manually', { actorId, subjectId: id }, { kind });
      after.push((q) => this.rights.grant(id, q));
      return this.toUser(await this.mustRow(id, c));
    });
    await runAfter(after);
    return user;
  }

  /**
   * The account of a People record. Idempotent per `employeeUrn`. Used by the `joined` event and by
   * `POST /api/users/from-employee`, inside the caller's transaction so the event dedupe and the account
   * commit together. Emits `id.user.created`, then `id.lifecycle.reported`.
   */
  async fromEmployee(
    c: PoolClient,
    b: EmployeeAccount,
    actorId: string,
    after: After,
  ): Promise<{ user: UserRow; created: boolean }> {
    const existing = await c.query<{ id: string }>('SELECT id FROM users WHERE employee_urn = $1', [
      b.employeeUrn,
    ]);
    if (existing.rows[0]) return { user: await this.mustRow(existing.rows[0].id, c), created: false };

    const id = await this.freeId(c, b.preferredId ?? slug(b.name));
    const email = b.email || (await this.fallbackEmail(c, id));
    if (await this.emailTaken(c, email)) throw conflict('the email belongs to another account');
    const startsAt = new Date(`${b.startDate}T00:00:00.000Z`);
    if (Number.isNaN(startsAt.getTime())) throw badRequest('startDate is not a date');
    const status = startsAt.getTime() <= Date.now() ? 'active' : 'planned';
    const kind = b.kind === 'guest' ? 'guest' : 'person';
    if (kind === 'guest' && !b.sponsorId) throw badRequest('sponsorId is required for a guest');
    await c.query(
      `INSERT INTO users (id, name, email, kind, status, role, employee_urn, sponsor_id, starts_at, expires_at, locale, timezone)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11, 'fr'), COALESCE($12, 'Europe/Paris'))`,
      [
        id,
        b.name,
        email,
        kind,
        status,
        b.role ?? 'member',
        b.employeeUrn,
        b.sponsorId ?? null,
        startsAt,
        b.endsAt ?? null,
        b.locale ?? null,
        b.timezone ?? null,
      ],
    );
    await this.outbox.add(
      c,
      'app.tunako.id.user.created',
      this.urn(id),
      {
        userUrn: this.urn(id),
        userId: id,
        name: b.name,
        email,
        kind,
        status,
        employeeUrn: b.employeeUrn,
        refs: [],
      },
      actorId,
    );
    await this.audit.add(
      c,
      'user-created',
      { actorId, subjectId: id },
      { employeeUrn: b.employeeUrn, status },
    );
    for (const t of b.teamUrns ?? [])
      await this.joinPeopleTeam(c, lastSegment(t), id, b.employeeUrn, actorId, after);
    await this.outbox.add(
      c,
      'app.tunako.id.lifecycle.reported',
      this.urn(id),
      {
        employeeUrn: b.employeeUrn,
        phase: 'arrival',
        status: 'done',
        reason: null,
        urns: { user: this.urn(id) },
        refs: [],
      },
      actorId,
    );
    if (status === 'active') after.push((q) => this.rights.grant(id, q));
    return { user: await this.mustRow(id, c), created: true };
  }

  private async fallbackEmail(q: Q, id: string): Promise<string> {
    const { rows } = await q.query<{ name: string }>(
      "SELECT name FROM domains WHERE status = 'verified' ORDER BY is_primary DESC, created_at LIMIT 1",
    );
    return `${id}@${rows[0]?.name ?? `${this.cfg.org}.invalid`}`;
  }

  /** Adds a person to the automatic group of a People team, or remembers it until the team exists. */
  async joinPeopleTeam(
    c: Q,
    teamId: string,
    userId: string,
    employeeUrn: string,
    actorId: string,
    after: After,
  ): Promise<void> {
    const team = await c.query('SELECT 1 FROM teams WHERE id = $1', [teamId]);
    if (!team.rowCount) {
      await c.query(
        'INSERT INTO pending_memberships (employee_urn, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [employeeUrn, teamId],
      );
      return;
    }
    await this.addMember(c, teamId, userId, actorId, after);
  }

  async addMember(c: Q, teamId: string, userId: string, actorId: string, after: After): Promise<boolean> {
    const ins = await c.query(
      'INSERT INTO team_members (team_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [teamId, userId],
    );
    if (!ins.rowCount) return false;
    await this.outbox.add(
      c as PoolClient,
      'app.tunako.id.team.member.added',
      teamUrn(this.cfg.org, teamId),
      { teamUrn: teamUrn(this.cfg.org, teamId), userId, refs: [] },
      actorId,
    );
    await this.audit.add(c, 'group-changed', { actorId, subjectId: userId }, { teamId, change: 'added' });
    after.push(async (q) => {
      const u = await this.row(userId, q);
      if (u?.status === 'active') await this.rights.addMember(teamId, userId);
    });
    return true;
  }

  async removeMember(c: Q, teamId: string, userId: string, actorId: string, after: After): Promise<boolean> {
    const del = await c.query('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [
      teamId,
      userId,
    ]);
    if (!del.rowCount) return false;
    await this.outbox.add(
      c as PoolClient,
      'app.tunako.id.team.member.removed',
      teamUrn(this.cfg.org, teamId),
      { teamUrn: teamUrn(this.cfg.org, teamId), userId, refs: [] },
      actorId,
    );
    await this.audit.add(c, 'group-changed', { actorId, subjectId: userId }, { teamId, change: 'removed' });
    after.push(() => this.rights.removeMember(teamId, userId));
    return true;
  }

  // ---- changes -----------------------------------------------------------------------------------

  async update(
    actor: UserRow,
    id: string,
    patch: { name?: string; email?: string; role?: string; locale?: string; timezone?: string },
  ): Promise<User> {
    const own = actor.id === id;
    const admin = actor.role === 'admin';
    if (!own && !admin) throw forbidden('not allowed');
    const adminOnly = patch.email !== undefined || patch.role !== undefined;
    if (adminOnly && !admin) throw forbidden('only an admin changes the email or the role');
    if (patch.role !== undefined && patch.role !== 'member' && patch.role !== 'admin')
      throw badRequest('invalid role');
    if (patch.name !== undefined && !patch.name.trim()) throw badRequest('name is required');
    if (patch.email !== undefined && !/^[^@\s]+@[^@\s]+$/.test(patch.email))
      throw badRequest('invalid email');
    const after: After = [];
    const result = await this.db.tx(async (c) => {
      const before = await this.mustRow(id, c);
      const changed = await this.applyChanges(c, before, patch, actor.id, after);
      return { user: this.toUser(await this.mustRow(id, c)), changed };
    });
    await runAfter(after);
    return result.user;
  }

  /** Writes the differing fields, emits `id.user.updated` once, and keeps the old address as an alias. */
  async applyChanges(
    c: PoolClient,
    before: UserRow,
    patch: { name?: string; email?: string; role?: string; locale?: string; timezone?: string },
    actorId: string,
    after: After,
  ): Promise<string[]> {
    const changed: string[] = [];
    const sets: string[] = [];
    const args: unknown[] = [before.id];
    const set = (col: string, val: unknown, key = col) => {
      args.push(val);
      sets.push(`${col} = $${args.length}`);
      changed.push(key);
    };
    if (patch.name !== undefined && patch.name !== before.name) set('name', patch.name);
    if (patch.locale !== undefined && patch.locale !== before.locale) set('locale', patch.locale);
    if (patch.timezone !== undefined && patch.timezone !== before.timezone) set('timezone', patch.timezone);
    if (patch.role !== undefined && patch.role !== before.role) {
      if (
        before.role === 'admin' &&
        before.status === 'active' &&
        (await this.otherAdmins(c, before.id)) === 0
      ) {
        throw forbidden('this is the last admin');
      }
      set('role', patch.role);
      await this.audit.add(
        c,
        'role-changed',
        { actorId, subjectId: before.id },
        { from: before.role, to: patch.role },
      );
      after.push(() => this.rights.setAdmin(before.id, patch.role === 'admin' && before.status === 'active'));
    }
    if (patch.email !== undefined && patch.email.toLowerCase() !== before.email.toLowerCase()) {
      if (await this.emailTaken(c, patch.email, before.id)) throw conflict('the email is already used');
      set('email', patch.email);
      // The old address keeps working as an alias.
      await c.query(
        'INSERT INTO user_aliases (address, user_id) VALUES (lower($1), $2) ON CONFLICT DO NOTHING',
        [before.email, before.id],
      );
      changed.push('aliases');
    }
    if (changed.length === 0) return [];
    await c.query(`UPDATE users SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, args);
    await this.outbox.add(
      c,
      'app.tunako.id.user.updated',
      this.urn(before.id),
      { userUrn: this.urn(before.id), userId: before.id, changed, refs: [] },
      actorId,
    );
    await this.audit.add(c, 'user-updated', { actorId, subjectId: before.id }, { changed });
    return changed;
  }

  private async otherAdmins(q: Q, exceptId: string): Promise<number> {
    const { rows } = await q.query<{ n: string }>(
      "SELECT count(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND id <> $1",
      [exceptId],
    );
    return Number(rows[0].n);
  }

  /**
   * Disables an account inside the caller's transaction: no sign-in, no tuples, no live session.
   * Idempotent (returns false, emits nothing, when already disabled).
   */
  async disableIn(
    c: PoolClient,
    id: string,
    reason: DisabledReason,
    actorId: string,
    after: After,
  ): Promise<boolean> {
    const u = await this.mustRow(id, c);
    if (u.status === 'disabled') return false;
    if (u.role === 'admin' && u.status === 'active' && (await this.otherAdmins(c, id)) === 0) {
      throw forbidden('this is the last admin');
    }
    await c.query(
      "UPDATE users SET status = 'disabled', disabled_reason = $2, disabled_at = now(), updated_at = now() WHERE id = $1",
      [id, reason],
    );
    await this.outbox.add(
      c,
      'app.tunako.id.user.disabled',
      this.urn(id),
      { userUrn: this.urn(id), userId: id, reason, refs: [] },
      actorId,
    );
    await this.audit.add(c, 'user-disabled', { actorId, subjectId: id }, { reason });
    after.push(
      () => this.sessions.revokeAll(id),
      (q) => this.rights.revoke(id, q),
    );
    return true;
  }

  async disable(actorId: string, id: string, reason: 'suspended' | 'admin' = 'admin'): Promise<User> {
    if (reason !== 'suspended' && reason !== 'admin') throw badRequest('reason is suspended or admin');
    const after: After = [];
    const user = await this.db.tx(async (c) => {
      await this.mustRow(id, c);
      await this.disableIn(c, id, reason, actorId, after);
      return this.toUser(await this.mustRow(id, c));
    });
    await runAfter(after);
    return user;
  }

  async enable(actorId: string, id: string): Promise<User> {
    const after: After = [];
    const user = await this.db.tx(async (c) => {
      const u = await this.mustRow(id, c);
      if (u.status === 'disabled') {
        if (u.disabled_reason === 'departed') throw conflict('the user left: People owns that');
        const status = u.starts_at && u.starts_at.getTime() > Date.now() ? 'planned' : 'active';
        await c.query(
          'UPDATE users SET status = $2, disabled_reason = NULL, disabled_at = NULL, failed_sign_ins = 0, locked_until = NULL, updated_at = now() WHERE id = $1',
          [id, status],
        );
        await this.outbox.add(
          c,
          'app.tunako.id.user.enabled',
          this.urn(id),
          { userUrn: this.urn(id), userId: id, refs: [] },
          actorId,
        );
        await this.audit.add(c, 'user-enabled', { actorId, subjectId: id });
        if (status === 'active') after.push((q) => this.rights.grant(id, q));
      } else {
        // An active account that is locked after too many failures: enabling it is the admin's unlock.
        await c.query('UPDATE users SET failed_sign_ins = 0, locked_until = NULL WHERE id = $1', [id]);
        await this.audit.add(c, 'user-unlocked', { actorId, subjectId: id });
      }
      return this.toUser(await this.mustRow(id, c));
    });
    await runAfter(after);
    return user;
  }

  /** Suspends, ends sessions, revokes every factor, tells Vault and Devices. Idempotent. */
  async compromised(actorId: string, id: string): Promise<User> {
    const after: After = [];
    const user = await this.db.tx(async (c) => {
      const u = await this.mustRow(id, c);
      if (u.status === 'disabled' && u.disabled_reason === 'compromised') return this.toUser(u);
      if (u.status !== 'disabled') await this.disableIn(c, id, 'compromised', actorId, after);
      else await c.query("UPDATE users SET disabled_reason = 'compromised' WHERE id = $1", [id]);
      await c.query('DELETE FROM passkeys WHERE user_id = $1', [id]);
      await c.query('DELETE FROM recovery_codes WHERE user_id = $1', [id]);
      await c.query('DELETE FROM enrolments WHERE user_id = $1', [id]);
      await c.query(
        'UPDATE users SET password_hash = NULL, totp_secret = NULL, totp_confirmed = false WHERE id = $1',
        [id],
      );
      await this.outbox.add(
        c,
        'app.tunako.id.user.compromised',
        this.urn(id),
        { userUrn: this.urn(id), userId: id, declaredBy: actorId, refs: [] },
        actorId,
      );
      await this.audit.add(c, 'account-compromised', { actorId, subjectId: id });
      return this.toUser(await this.mustRow(id, c));
    });
    await runAfter(after);
    return user;
  }

  async extend(actorId: string, id: string, expiresAt: string): Promise<User> {
    const when = new Date(expiresAt);
    if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now())
      throw badRequest('expiresAt must be later than today');
    return this.db.tx(async (c) => {
      const u = await this.mustRow(id, c);
      if (!u.expires_at) throw badRequest('this account does not expire');
      await c.query('UPDATE users SET expires_at = $2, updated_at = now() WHERE id = $1', [id, when]);
      await this.audit.add(c, 'user-extended', { actorId, subjectId: id }, { expiresAt: when.toISOString() });
      // A guest that already expired is brought back by an extension.
      if (u.status === 'disabled' && u.disabled_reason === 'expired') {
        await c.query(
          "UPDATE users SET status = 'active', disabled_reason = NULL, disabled_at = NULL WHERE id = $1",
          [id],
        );
        await this.outbox.add(
          c,
          'app.tunako.id.user.enabled',
          this.urn(id),
          { userUrn: this.urn(id), userId: id, refs: [] },
          actorId,
        );
        void this.rights.grant(id);
      }
      return this.toUser(await this.mustRow(id, c));
    });
  }

  async setAliases(actorId: string, id: string, aliases: string[]): Promise<User> {
    const clean = [...new Set(aliases.map((a) => a.trim().toLowerCase()))];
    return this.db.tx(async (c) => {
      const u = await this.mustRow(id, c);
      for (const a of clean) {
        if (!/^[^@\s]+@[^@\s]+$/.test(a)) throw badRequest(`${a} is not an address`);
        const domain = a.split('@')[1];
        const ok = await c.query("SELECT 1 FROM domains WHERE name = $1 AND status = 'verified'", [domain]);
        if (!ok.rowCount) throw badRequest(`${domain} is not a verified domain`);
        if (await this.emailTaken(c, a, id)) throw conflict(`${a} is already used`);
      }
      await c.query('DELETE FROM user_aliases WHERE user_id = $1', [id]);
      for (const a of clean)
        await c.query('INSERT INTO user_aliases (address, user_id) VALUES ($1, $2)', [a, id]);
      await this.outbox.add(
        c,
        'app.tunako.id.user.updated',
        this.urn(id),
        { userUrn: this.urn(u.id), userId: id, changed: ['aliases'], refs: [] },
        actorId,
      );
      await this.audit.add(c, 'aliases-changed', { actorId, subjectId: id }, { aliases: clean });
      return this.toUser(await this.mustRow(id, c));
    });
  }

  // ---- the clock: what happens at a date ---------------------------------------------------------

  /**
   * Planned accounts whose start date came are enabled; scheduled departures and expired guests are
   * disabled; a departure reports back to People. Run by the timer (and by tests). Idempotent.
   */
  async tick(): Promise<{ enabled: number; disabled: number }> {
    let enabled = 0;
    let disabled = 0;
    const planned = await this.db.query<{ id: string }>(
      "SELECT id FROM users WHERE status = 'planned' AND starts_at <= now()",
    );
    for (const { id } of planned.rows) {
      const after: After = [];
      const did = await this.db.tx(async (c) => {
        const r = await c.query(
          "UPDATE users SET status = 'active', updated_at = now() WHERE id = $1 AND status = 'planned'",
          [id],
        );
        if (!r.rowCount) return false;
        await this.outbox.add(
          c,
          'app.tunako.id.user.enabled',
          this.urn(id),
          { userUrn: this.urn(id), userId: id, refs: [] },
          'system',
        );
        await this.audit.add(c, 'user-enabled', { subjectId: id }, { reason: 'start-date' });
        after.push((q) => this.rights.grant(id, q));
        return true;
      });
      await runAfter(after);
      if (did) enabled++;
    }
    const due = await this.db.query<{
      id: string;
      reason: 'departed' | 'expired';
      employee_urn: string | null;
    }>(
      `SELECT id, employee_urn, CASE WHEN disable_at IS NOT NULL AND disable_at <= now() THEN 'departed' ELSE 'expired' END AS reason
       FROM users WHERE status <> 'disabled' AND ((disable_at <= now()) OR (expires_at <= now()))`,
    );
    for (const { id, reason, employee_urn } of due.rows) {
      const after: After = [];
      const did = await this.db.tx(async (c) => {
        let done = false;
        try {
          done = await this.disableIn(c, id, reason, 'system', after);
        } catch (err) {
          // The last admin is never disabled by the clock: the admins are told instead.
          if ((err as { status?: number }).status !== HttpStatus.FORBIDDEN) throw err;
        }
        if (done && reason === 'departed' && employee_urn) {
          await this.outbox.add(
            c,
            'app.tunako.id.lifecycle.reported',
            this.urn(id),
            { employeeUrn: employee_urn, phase: 'departure', status: 'done', reason: null, refs: [] },
            'system',
          );
        }
        return done;
      });
      await runAfter(after);
      if (did) disabled++;
    }
    return { enabled, disabled };
  }

  /** Deletes accounts disabled for longer than the policy, keeping their identifiers pseudonymized in the log. */
  async purgeDisabled(days: number): Promise<number> {
    const { rows } = await this.db.query<{ id: string }>(
      "SELECT id FROM users WHERE status = 'disabled' AND disabled_at < now() - make_interval(days => $1::int)",
      [days],
    );
    for (const { id } of rows) {
      await this.db.tx(async (c) => {
        await this.audit.pseudonymize(c, id, `deleted-${sha256(id).slice(0, 10)}`);
        await c.query('DELETE FROM users WHERE id = $1', [id]);
        await this.outbox.addDeleted(c, this.urn(id), 'system');
      });
    }
    return rows.length;
  }
}
