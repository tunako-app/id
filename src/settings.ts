import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import type { Q } from './common';

export interface Policy {
  sessionHours: number;
  passwordFallbackEnabled: boolean;
  passwordFallbackDisabledTeamIds: string[];
  secondFactorRequired: boolean;
  allowedCountries: string[];
  maxFailedSignIns: number;
  lockMinutes: number;
  disabledAccountDeletionDays: number;
  alertRecipientIds?: string[];
}

export const DEFAULT_POLICY: Policy = {
  sessionHours: 168,
  passwordFallbackEnabled: true,
  passwordFallbackDisabledTeamIds: [],
  secondFactorRequired: false,
  allowedCountries: [],
  maxFailedSignIns: 5,
  lockMinutes: 15,
  disabledAccountDeletionDays: 30,
  alertRecipientIds: [],
};

export interface EntraSettings {
  enabled: boolean;
  tenantId: string;
  clientId: string;
  clientSecret?: string;
  intervalMinutes: number;
  coexistenceUntil: string | null;
  lastRunAt: string | null;
  lastImportId: string | null;
  cutOverAt: string | null;
}

/** Key-value settings in PostgreSQL (the policy, the audit retention, the Entra sync). */
@Injectable()
export class Settings {
  constructor(private readonly db: Db) {}

  async get<T>(key: string, fallback: T, q: Q = this.db): Promise<T> {
    const { rows } = await q.query<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0] ? rows[0].value : fallback;
  }

  async set(key: string, value: unknown, q: Q = this.db): Promise<void> {
    await q.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }

  async policy(q: Q = this.db): Promise<Policy> {
    return { ...DEFAULT_POLICY, ...(await this.get<Partial<Policy>>('policy', {}, q)) };
  }
}
