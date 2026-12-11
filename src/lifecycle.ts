import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Audit } from './audit';
import { Challenges } from './challenges';
import { Entra } from './entra';
import { ID_CONFIG, type IdConfig } from './id-config';
import { Sessions } from './sessions';
import { Settings } from './settings';
import { Users } from './users';

/**
 * ID's clock. Nothing waits in memory for a date: this runs every `tickMs` and reads PostgreSQL, so a
 * restart loses nothing and a second replica doing the same is harmless (every step is idempotent).
 */
@Injectable()
export class Lifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Lifecycle');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly users: Users,
    private readonly sessions: Sessions,
    private readonly challenges: Challenges,
    private readonly audit: Audit,
    private readonly settings: Settings,
    private readonly entra: Entra,
    @Inject(ID_CONFIG) private readonly id: IdConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.id.tickMs <= 0) return;
    this.timer = setInterval(() => void this.tick(), this.id.tickMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.db.ready();
      await this.users.tick();
      await this.sessions.revokeExpired();
      await this.challenges.purge();
      await this.db.query('DELETE FROM oidc_models WHERE expires_at < now()');
      await this.db.query("DELETE FROM enrolments WHERE expires_at < now() - interval '1 day'");
      const policy = await this.settings.policy();
      await this.users.purgeDisabled(policy.disabledAccountDeletionDays);
      const audit = await this.settings.get('audit', { retentionMonths: 12 });
      await this.audit.purge(audit.retentionMonths);
      await this.entra.tick();
    } catch (err) {
      this.log.error(`tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
