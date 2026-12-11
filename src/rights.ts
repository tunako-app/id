import { Inject, Injectable, Logger } from '@nestjs/common';
import { Db, Fga, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import type { Q } from './common';

/**
 * What ID tells OpenFGA: who is a member of the organization, who is an admin, who is in which team.
 * Written AFTER the database commit (a failure is logged, never thrown, and the next change or boot
 * rewrites it: writes are idempotent). A suspended or disabled user has every tuple removed, which is
 * how a suspension cuts the rights in every app at once.
 */
@Injectable()
export class Rights {
  private readonly log = new Logger('Rights');

  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private org = () => `organization:${this.cfg.org}`;

  async tuplesOf(userId: string, q: Q = this.db): Promise<Tuple[]> {
    const { rows } = await q.query<{ role: string; team_id: string | null }>(
      `SELECT u.role, m.team_id FROM users u LEFT JOIN team_members m ON m.user_id = u.id WHERE u.id = $1`,
      [userId],
    );
    if (rows.length === 0) return [];
    const user = `user:${userId}`;
    const out: Tuple[] = [{ user, relation: 'member', object: this.org() }];
    if (rows[0].role === 'admin') out.push({ user, relation: 'admin', object: this.org() });
    for (const r of rows) if (r.team_id) out.push({ user, relation: 'member', object: `team:${r.team_id}` });
    return out;
  }

  private async safe(what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.log.error(`${what} failed: ${(err as Error).message}`);
    }
  }

  /** Writes everything an active user is entitled to. */
  grant(userId: string, q?: Q): Promise<void> {
    return this.safe(`grant ${userId}`, async () => this.fga.write(await this.tuplesOf(userId, q)));
  }

  /** Removes everything (suspension, departure). The database rows stay, so enabling restores them. */
  revoke(userId: string, q?: Q): Promise<void> {
    return this.safe(`revoke ${userId}`, async () => {
      const user = `user:${userId}`;
      const all = await this.tuplesOf(userId, q);
      // The admin tuple too, even if the role was just changed back to member.
      all.push({ user, relation: 'admin', object: this.org() });
      await this.fga.delete(all);
    });
  }

  addMember(teamId: string, userId: string): Promise<void> {
    return this.safe(`add ${userId} to ${teamId}`, () =>
      this.fga.write([{ user: `user:${userId}`, relation: 'member', object: `team:${teamId}` }]),
    );
  }

  removeMember(teamId: string, userId: string): Promise<void> {
    return this.safe(`remove ${userId} from ${teamId}`, () =>
      this.fga.delete([{ user: `user:${userId}`, relation: 'member', object: `team:${teamId}` }]),
    );
  }

  removeTeam(teamId: string, userIds: string[]): Promise<void> {
    return this.safe(`remove team ${teamId}`, () =>
      this.fga.delete(
        userIds.map((u) => ({ user: `user:${u}`, relation: 'member', object: `team:${teamId}` })),
      ),
    );
  }

  setAdmin(userId: string, admin: boolean): Promise<void> {
    const t = { user: `user:${userId}`, relation: 'admin', object: this.org() };
    return this.safe(`admin ${userId}`, () => (admin ? this.fga.write([t]) : this.fga.delete([t])));
  }

  /** The "hr" role is written by People; ID only reads it. */
  isHr(userId: string): Promise<boolean> {
    return this.fga.check(`user:${userId}`, 'hr', this.org()).catch(() => false);
  }
}
