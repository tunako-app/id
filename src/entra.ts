import { Inject, Injectable, Logger } from '@nestjs/common';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Audit } from './audit';
import { badRequest, conflict, fail } from './common';
import { Keys } from './keys';
import { type EntraSettings, Settings } from './settings';

const KEY = 'entra';

export interface EntraSyncView extends Omit<EntraSettings, 'clientSecret'> {
  clientSecretSet: boolean;
}

interface GraphUser {
  id: string;
  displayName?: string;
  mail?: string | null;
  userPrincipalName?: string;
  jobTitle?: string | null;
  department?: string | null;
  employeeHireDate?: string | null;
  accountEnabled?: boolean;
}

const EMPTY: EntraSettings = {
  enabled: false,
  tenantId: '',
  clientId: '',
  intervalMinutes: 60,
  coexistenceUntil: null,
  lastRunAt: null,
  lastImportId: null,
  cutOverAt: null,
};

/**
 * Coexistence with Entra ID. While it lasts, ID reads the accounts of the Entra tenant (Microsoft Graph,
 * client credentials) every few minutes and hands them to People's import, which creates the records and
 * then, through the usual events, the accounts. The cut-over stops it for good and keeps a report.
 */
@Injectable()
export class Entra {
  private readonly log = new Logger('Entra');

  constructor(
    private readonly db: Db,
    private readonly settings: Settings,
    private readonly audit: Audit,
    private readonly keys: Keys,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private get = () => this.settings.get<EntraSettings>(KEY, EMPTY);

  private view(s: EntraSettings): EntraSyncView {
    const { clientSecret, ...rest } = s;
    return { ...rest, clientSecretSet: !!clientSecret };
  }

  async status(): Promise<EntraSyncView> {
    return this.view(await this.get());
  }

  async configure(actorId: string, b: Partial<EntraSettings>): Promise<EntraSyncView> {
    const cur = await this.get();
    if (cur.cutOverAt) throw conflict('the cut-over is done, the sync cannot be turned on again');
    if (typeof b?.enabled !== 'boolean') throw badRequest('enabled is required');
    if (!b.tenantId || !b.clientId) throw badRequest('tenantId and clientId are required');
    const interval = b.intervalMinutes ?? 60;
    if (!Number.isInteger(interval) || interval < 5) throw badRequest('intervalMinutes is at least 5');
    if (b.coexistenceUntil && Number.isNaN(new Date(b.coexistenceUntil).getTime()))
      throw badRequest('invalid coexistenceUntil');
    const next: EntraSettings & { configuredBy?: string } = {
      ...cur,
      enabled: b.enabled,
      tenantId: b.tenantId,
      clientId: b.clientId,
      // Written, never read back: no secret keeps the current one.
      clientSecret: b.clientSecret || cur.clientSecret,
      intervalMinutes: interval,
      coexistenceUntil: b.coexistenceUntil ?? null,
    };
    (next as { configuredBy?: string }).configuredBy = actorId;
    await this.settings.set(KEY, next);
    await this.audit.add(
      null,
      'entra-sync-changed',
      { actorId },
      { enabled: next.enabled, intervalMinutes: interval },
    );
    return this.view(next);
  }

  // ---- Microsoft Graph ---------------------------------------------------------------------------

  private loginUrl = () => process.env.ENTRA_LOGIN_URL ?? 'https://login.microsoftonline.com';
  private graphUrl = () => process.env.ENTRA_GRAPH_URL ?? 'https://graph.microsoft.com';

  private async users(s: EntraSettings): Promise<GraphUser[]> {
    if (!s.tenantId || !s.clientId || !s.clientSecret)
      throw conflict('the Entra connection is not configured');
    const tokenRes = await fetch(`${this.loginUrl()}/${encodeURIComponent(s.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: s.clientId,
        client_secret: s.clientSecret,
        scope: 'https://graph.microsoft.com/.default',
      }),
    });
    if (!tokenRes.ok) throw fail(502, `Entra refused the connection (${tokenRes.status})`);
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    const all: GraphUser[] = [];
    let url: string | undefined =
      `${this.graphUrl()}/v1.0/users?$select=id,displayName,mail,userPrincipalName,jobTitle,department,employeeHireDate,accountEnabled&$top=200`;
    while (url) {
      const res: Response = await fetch(url, { headers: { Authorization: `Bearer ${access_token}` } });
      if (!res.ok) throw fail(502, `Entra answered ${res.status}`);
      const page = (await res.json()) as { value: GraphUser[]; '@odata.nextLink'?: string };
      all.push(...page.value);
      url = page['@odata.nextLink'];
    }
    return all;
  }

  /** Reads Entra, previews (and unless `dryRun` applies) the import in People, with the caller's token. */
  async run(bearer: string, dryRun: boolean): Promise<{ importId: string; dryRun: boolean }> {
    const s = await this.get();
    if (s.cutOverAt) throw conflict('the cut-over is done');
    if (!s.tenantId || !s.clientSecret) throw conflict('the sync is not configured');
    const users = (await this.users(s)).filter((u) => u.accountEnabled !== false);
    const records = users.map((u) => ({
      sourceId: u.id,
      name: u.displayName ?? u.userPrincipalName ?? u.id,
      email: u.mail ?? u.userPrincipalName,
      ...(u.jobTitle ? { jobTitle: u.jobTitle } : {}),
      ...(u.department ? { teamNames: [u.department] } : {}),
      ...(u.employeeHireDate ? { startDate: u.employeeHireDate.slice(0, 10) } : {}),
    }));
    const people = this.cfg.appUrls.people.replace(/\/$/, '');
    const headers = { Authorization: `Bearer ${bearer}`, 'content-type': 'application/json' };
    const preview = await fetch(`${people}/api/imports`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source: 'entra', records }),
    });
    if (!preview.ok) throw fail(502, `People refused the import (${preview.status})`);
    const { id } = (await preview.json()) as { id: string };
    if (!dryRun) {
      const apply = await fetch(`${people}/api/imports/${id}/apply`, { method: 'POST', headers });
      if (!apply.ok) throw fail(502, `People could not apply the import (${apply.status})`);
    }
    await this.settings.set(KEY, { ...s, lastRunAt: new Date().toISOString(), lastImportId: id });
    await this.audit.add(null, 'entra-sync-run', {}, { importId: id, dryRun, records: records.length });
    return { importId: id, dryRun };
  }

  /** The repeated sync: runs when it is due, stops by itself after the coexistence date. */
  async tick(): Promise<void> {
    const s = (await this.get()) as EntraSettings & { configuredBy?: string };
    if (!s.enabled || s.cutOverAt || !s.configuredBy) return;
    const today = new Date().toISOString().slice(0, 10);
    if (s.coexistenceUntil && today > s.coexistenceUntil) {
      await this.settings.set(KEY, { ...s, enabled: false });
      await this.audit.add(null, 'entra-sync-changed', {}, { enabled: false, reason: 'coexistence ended' });
      return;
    }
    if (s.lastRunAt && Date.now() - new Date(s.lastRunAt).getTime() < s.intervalMinutes * 60_000) return;
    try {
      const { token } = await this.keys.signJwt(
        { role: 'admin', org: this.cfg.org },
        {
          issuer: this.cfg.oidcIssuer,
          audience: this.cfg.oidcResource,
          subject: s.configuredBy,
          ttlSeconds: 120,
        },
      );
      await this.run(token, false);
    } catch (err) {
      this.log.warn(`scheduled Entra sync failed: ${(err as Error).message}`);
      await this.settings.set(KEY, { ...s, lastRunAt: new Date().toISOString() });
    }
  }

  // ---- cut-over ----------------------------------------------------------------------------------

  async report() {
    const s = await this.get();
    if (!s.cutOverAt) return null;
    return (await this.settings.get<unknown>('entra-cutover-report', null)) as {
      cutOverAt: string;
      doneBy?: string;
      unmigrated: Array<{ entraId: string; name: string; email: string | null; reason?: string }>;
    } | null;
  }

  async cutOver(actorId: string) {
    const s = await this.get();
    if (s.cutOverAt) throw conflict('already done');
    let unmigrated: Array<{ entraId: string; name: string; email: string | null; reason?: string }> = [];
    if (s.tenantId && s.clientSecret) {
      // Entra accounts that have no account in ID: nobody can sign in for them after the switch.
      const have = new Set(
        (
          await this.db.query<{ e: string }>(
            'SELECT lower(email) AS e FROM users UNION SELECT address FROM user_aliases',
          )
        ).rows.map((r) => r.e),
      );
      unmigrated = (await this.users(s))
        .filter((u) => u.accountEnabled !== false)
        .filter((u) => !have.has((u.mail ?? u.userPrincipalName ?? '').toLowerCase()))
        .map((u) => ({
          entraId: u.id,
          name: u.displayName ?? u.userPrincipalName ?? u.id,
          email: u.mail ?? u.userPrincipalName ?? null,
          reason: 'no People record and no account in ID',
        }));
    }
    const cutOverAt = new Date().toISOString();
    await this.settings.set(KEY, { ...s, enabled: false, cutOverAt });
    const report = { cutOverAt, doneBy: actorId, unmigrated };
    await this.settings.set('entra-cutover-report', report);
    await this.audit.add(null, 'entra-cutover', { actorId }, { unmigrated: unmigrated.length });
    return report;
  }
}
