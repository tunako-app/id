import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Audit } from './audit';
import { badRequest } from './common';
import { Sessions } from './sessions';
import { type Policy as PolicyData, Settings } from './settings';

const isCount = (n: unknown, min = 1) => Number.isInteger(n) && (n as number) >= min;

/** The security policy: what is read at every sign-in, and what the admin changes. */
@Injectable()
export class Policy {
  constructor(
    private readonly db: Db,
    private readonly settings: Settings,
    private readonly audit: Audit,
    private readonly sessions: Sessions,
  ) {}

  get(): Promise<PolicyData> {
    return this.settings.policy();
  }

  /** May this person sign in with password and TOTP? Off globally, or for one of their groups. */
  async fallbackAllowed(userId: string): Promise<boolean> {
    const p = await this.get();
    if (!p.passwordFallbackEnabled) return false;
    if (p.passwordFallbackDisabledTeamIds.length === 0) return true;
    const { rowCount } = await this.db.query(
      'SELECT 1 FROM team_members WHERE user_id = $1 AND team_id = ANY($2)',
      [userId, p.passwordFallbackDisabledTeamIds],
    );
    return !rowCount;
  }

  async set(actorId: string, next: PolicyData): Promise<PolicyData> {
    const bad = (m: string) => badRequest(`invalid policy: ${m}`);
    if (!isCount(next?.sessionHours)) throw bad('sessionHours');
    if (typeof next.passwordFallbackEnabled !== 'boolean') throw bad('passwordFallbackEnabled');
    if (!Array.isArray(next.passwordFallbackDisabledTeamIds)) throw bad('passwordFallbackDisabledTeamIds');
    if (typeof next.secondFactorRequired !== 'boolean') throw bad('secondFactorRequired');
    if (
      !Array.isArray(next.allowedCountries) ||
      next.allowedCountries.some((c) => !/^[A-Za-z]{2}$/.test(c))
    ) {
      throw bad('allowedCountries');
    }
    if (!isCount(next.maxFailedSignIns)) throw bad('maxFailedSignIns');
    if (!isCount(next.lockMinutes)) throw bad('lockMinutes');
    if (!isCount(next.disabledAccountDeletionDays)) throw bad('disabledAccountDeletionDays');
    const saved: PolicyData = {
      ...next,
      allowedCountries: next.allowedCountries.map((c) => c.toUpperCase()),
      alertRecipientIds: next.alertRecipientIds ?? [],
    };
    const before = await this.get();
    await this.db.tx(async (c) => {
      await this.settings.set('policy', saved, c);
      await this.audit.add(c, 'policy-changed', { actorId }, { before, after: saved });
    });
    // A shorter session ends the sessions older than it.
    if (saved.sessionHours < before.sessionHours) await this.sessions.revokeExpired();
    return saved;
  }
}
