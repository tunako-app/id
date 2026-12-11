import { Inject, Injectable } from '@nestjs/common';
import { Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Audit } from './audit';
import { badRequest, conflict, lastSegment, notFound, type Q, slug, teamUrn } from './common';
import { Rights } from './rights';
import { type After, runAfter, type User, Users } from './users';

export interface Team {
  id: string;
  urn: string;
  name: string;
  origin: 'people' | 'manual';
  peopleTeamUrn: string | null;
  memberCount: number;
}

interface TeamRow {
  id: string;
  name: string;
  origin: 'people' | 'manual';
  people_team_urn: string | null;
  member_count: string;
}

export interface AppRole {
  app: string;
  role: string;
}

const SELECT = `SELECT t.*, (SELECT count(*) FROM team_members m WHERE m.team_id = t.id) AS member_count FROM teams t`;

/** Groups: automatic ones mirror People teams, manual ones are the admin's. Both are OpenFGA `team` objects. */
@Injectable()
export class Teams {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly audit: Audit,
    private readonly rights: Rights,
    private readonly users: Users,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private toTeam(r: TeamRow): Team {
    return {
      id: r.id,
      urn: teamUrn(this.cfg.org, r.id),
      name: r.name,
      origin: r.origin,
      peopleTeamUrn: r.people_team_urn,
      memberCount: Number(r.member_count),
    };
  }

  async list(origin?: string): Promise<Team[]> {
    const { rows } = await this.db.query<TeamRow>(
      `${SELECT} ${origin ? 'WHERE t.origin = $1' : ''} ORDER BY lower(t.name)`,
      origin ? [origin] : [],
    );
    return rows.map((r) => this.toTeam(r));
  }

  async get(id: string, q: Q = this.db): Promise<Team> {
    const { rows } = await q.query<TeamRow>(`${SELECT} WHERE t.id = $1`, [id]);
    if (!rows[0]) throw notFound('unknown team');
    return this.toTeam(rows[0]);
  }

  async members(id: string): Promise<User[]> {
    await this.get(id);
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM team_members WHERE team_id = $1',
      [id],
    );
    const all = await this.users.list({ status: 'all' });
    const ids = new Set(rows.map((r) => r.user_id));
    return all.filter((u) => ids.has(u.id));
  }

  async create(actorId: string, name: string): Promise<Team> {
    if (!name?.trim()) throw badRequest('name is required');
    return this.db.tx(async (c) => {
      const taken = await c.query('SELECT 1 FROM teams WHERE lower(name) = lower($1)', [name]);
      if (taken.rowCount) throw conflict('the name is already used');
      let id = slug(name);
      for (let n = 2; (await c.query('SELECT 1 FROM teams WHERE id = $1', [id])).rowCount; n++)
        id = `${slug(name)}-${n}`;
      await c.query("INSERT INTO teams (id, name, origin) VALUES ($1, $2, 'manual')", [id, name.trim()]);
      await this.outbox.add(
        c,
        'app.tunako.id.team.created',
        teamUrn(this.cfg.org, id),
        {
          teamUrn: teamUrn(this.cfg.org, id),
          name: name.trim(),
          origin: 'manual',
          peopleTeamUrn: null,
          refs: [],
        },
        actorId,
      );
      await this.audit.add(c, 'group-created', { actorId }, { teamId: id, name: name.trim() });
      return this.get(id, c);
    });
  }

  private async manual(c: Q, id: string, what: string): Promise<Team> {
    const t = await this.get(id, c);
    if (t.origin === 'people') throw conflict(`an automatic group: ${what}`);
    return t;
  }

  async rename(actorId: string, id: string, name: string): Promise<Team> {
    if (!name?.trim()) throw badRequest('name is required');
    return this.db.tx(async (c) => {
      await this.manual(c, id, 'rename the team in People');
      const taken = await c.query('SELECT 1 FROM teams WHERE lower(name) = lower($1) AND id <> $2', [
        name,
        id,
      ]);
      if (taken.rowCount) throw conflict('the name is already used');
      await c.query('UPDATE teams SET name = $2 WHERE id = $1', [id, name.trim()]);
      await this.outbox.add(
        c,
        'app.tunako.id.team.updated',
        teamUrn(this.cfg.org, id),
        { teamUrn: teamUrn(this.cfg.org, id), changed: ['name'], refs: [] },
        actorId,
      );
      await this.audit.add(c, 'group-changed', { actorId }, { teamId: id, change: 'renamed' });
      return this.get(id, c);
    });
  }

  async remove(actorId: string, id: string): Promise<void> {
    const after: After = [];
    await this.db.tx(async (c) => {
      await this.manual(c, id, 'it goes with its team in People');
      await this.dropTeam(c, id, actorId, after);
    });
    await runAfter(after);
  }

  private async dropTeam(c: Q, id: string, actorId: string, after: After): Promise<void> {
    const { rows } = await c.query<{ user_id: string }>(
      'SELECT user_id FROM team_members WHERE team_id = $1',
      [id],
    );
    await c.query('DELETE FROM teams WHERE id = $1', [id]);
    await this.outbox.addDeleted(c as never, teamUrn(this.cfg.org, id), actorId);
    await this.audit.add(c, 'group-deleted', { actorId }, { teamId: id });
    after.push(() =>
      this.rights.removeTeam(
        id,
        rows.map((r) => r.user_id),
      ),
    );
  }

  async addMember(actorId: string, teamId: string, userId: string): Promise<void> {
    const after: After = [];
    await this.db.tx(async (c) => {
      await this.manual(c, teamId, 'its members follow People');
      await this.users.mustRow(userId, c);
      await this.users.addMember(c, teamId, userId, actorId, after);
    });
    await runAfter(after);
  }

  async removeMember(actorId: string, teamId: string, userId: string): Promise<void> {
    const after: After = [];
    await this.db.tx(async (c) => {
      await this.manual(c, teamId, 'its members follow People');
      await this.users.removeMember(c, teamId, userId, actorId, after);
    });
    await runAfter(after);
  }

  // ---- roles a group gives in apps ---------------------------------------------------------------

  async appRoles(teamId: string): Promise<AppRole[]> {
    await this.get(teamId);
    const { rows } = await this.db.query<AppRole>(
      'SELECT app, role FROM team_app_roles WHERE team_id = $1 ORDER BY app, role',
      [teamId],
    );
    return rows;
  }

  async setAppRoles(actorId: string, teamId: string, roles: AppRole[]): Promise<AppRole[]> {
    if (!Array.isArray(roles)) throw badRequest('a list of { app, role } is expected');
    const names = new Set(this.cfg.appUrls ? Object.keys(this.cfg.appUrls) : []);
    for (const r of roles) {
      if (!r?.app || !r?.role) throw badRequest('each entry needs app and role');
      if (!names.has(r.app)) throw badRequest(`unknown app ${r.app}`);
    }
    const unique = [...new Map(roles.map((r) => [`${r.app}:${r.role}`, r])).values()];
    await this.db.tx(async (c) => {
      await this.get(teamId, c);
      await c.query('DELETE FROM team_app_roles WHERE team_id = $1', [teamId]);
      for (const r of unique) {
        await c.query('INSERT INTO team_app_roles (team_id, app, role) VALUES ($1, $2, $3)', [
          teamId,
          r.app,
          r.role,
        ]);
      }
      await this.outbox.add(
        c,
        'app.tunako.id.team.approles.changed',
        teamUrn(this.cfg.org, teamId),
        { teamUrn: teamUrn(this.cfg.org, teamId), appRoles: unique, refs: [] },
        actorId,
      );
      await this.audit.add(c, 'role-changed', { actorId }, { teamId, appRoles: unique });
    });
    return this.appRoles(teamId);
  }

  // ---- what People says --------------------------------------------------------------------------

  /** `people.team.created`: the automatic group with the same id as the People team. Idempotent. */
  async fromPeopleTeam(
    c: Q,
    peopleTeamUrn: string,
    name: string,
    actorId: string,
    after: After,
  ): Promise<void> {
    const id = lastSegment(peopleTeamUrn);
    let finalName = name;
    // Group names are unique: a manual group already called the same keeps its name, the mirror gets a suffix.
    if (
      (await c.query('SELECT 1 FROM teams WHERE lower(name) = lower($1) AND id <> $2', [name, id])).rowCount
    ) {
      finalName = `${name} (People)`;
    }
    const ins = await c.query(
      `INSERT INTO teams (id, name, origin, people_team_urn) VALUES ($1, $2, 'people', $3) ON CONFLICT (id) DO NOTHING`,
      [id, finalName, peopleTeamUrn],
    );
    if (!ins.rowCount) return;
    await this.outbox.add(
      c as never,
      'app.tunako.id.team.created',
      teamUrn(this.cfg.org, id),
      { teamUrn: teamUrn(this.cfg.org, id), name: finalName, origin: 'people', peopleTeamUrn, refs: [] },
      actorId,
    );
    await this.audit.add(c, 'group-created', { actorId }, { teamId: id, origin: 'people' });
    // People who joined before their team existed.
    const pending = await c.query<{ employee_urn: string; user_id: string }>(
      `SELECT p.employee_urn, u.id AS user_id FROM pending_memberships p JOIN users u ON u.employee_urn = p.employee_urn WHERE p.team_id = $1`,
      [id],
    );
    for (const p of pending.rows) await this.users.addMember(c, id, p.user_id, actorId, after);
    await c.query('DELETE FROM pending_memberships WHERE team_id = $1', [id]);
  }

  async renameFromPeople(c: Q, teamId: string, name: string, actorId: string): Promise<void> {
    const t = await c.query<{ name: string }>('SELECT name FROM teams WHERE id = $1 AND origin = $2', [
      teamId,
      'people',
    ]);
    if (!t.rows[0] || t.rows[0].name === name) return;
    await c.query('UPDATE teams SET name = $2 WHERE id = $1', [teamId, name]);
    await this.outbox.add(
      c as never,
      'app.tunako.id.team.updated',
      teamUrn(this.cfg.org, teamId),
      { teamUrn: teamUrn(this.cfg.org, teamId), changed: ['name'], refs: [] },
      actorId,
    );
    await this.audit.add(c, 'group-changed', { actorId }, { teamId, change: 'renamed' });
  }

  async deleteFromPeople(c: Q, teamId: string, actorId: string, after: After): Promise<void> {
    const t = await c.query('SELECT 1 FROM teams WHERE id = $1', [teamId]);
    if (!t.rowCount) return;
    await this.dropTeam(c, teamId, actorId, after);
  }
}
