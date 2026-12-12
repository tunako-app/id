import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Access } from './access';
import { Alerts } from './alerts';
import { Audit } from './audit';
import { badRequest } from './common';
import { Policy } from './policy';
import { type Policy as PolicyData, Settings } from './settings';
import { Users } from './users';

@Controller()
export class AdminController {
  constructor(
    private readonly access: Access,
    private readonly policy: Policy,
    private readonly audit: Audit,
    private readonly settings: Settings,
    private readonly alerts: Alerts,
    private readonly users: Users,
  ) {}

  @Get('policy')
  async getPolicy(@Req() req: Request) {
    await this.access.admin(req);
    return this.policy.get();
  }

  @Put('policy')
  async setPolicy(@Req() req: Request, @Body() body: PolicyData) {
    const me = await this.access.admin(req);
    return this.policy.set(me.id, body);
  }

  @Get('audit')
  async searchAudit(
    @Req() req: Request,
    @Query('actorId') actorId?: string,
    @Query('subjectId') subjectId?: string,
    @Query('type') type?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.admin(req);
    for (const d of [from, to])
      if (d && Number.isNaN(new Date(d).getTime())) throw badRequest('invalid date');
    return this.audit.search({
      actorId,
      subjectId,
      type,
      from,
      to,
      limit: Number(limit) || undefined,
      cursor,
    });
  }

  @Get('audit/settings')
  async getAuditSettings(@Req() req: Request) {
    await this.access.admin(req);
    return this.settings.get('audit', { retentionMonths: 12 });
  }

  @Put('audit/settings')
  async setAuditSettings(@Req() req: Request, @Body() body: { retentionMonths?: number }) {
    const me = await this.access.admin(req);
    if (!Number.isInteger(body?.retentionMonths) || (body.retentionMonths as number) < 1) {
      throw badRequest('retentionMonths is a whole number of months, at least 1');
    }
    const saved = { retentionMonths: body.retentionMonths as number };
    await this.settings.set('audit', saved);
    await this.audit.add(null, 'audit-settings-changed', { actorId: me.id }, saved);
    return saved;
  }

  @Get('security/alerts')
  async listAlerts(@Req() req: Request) {
    await this.access.admin(req);
    return this.alerts.list();
  }

  @Post('security/alerts/:id/dismiss')
  @HttpCode(204)
  async dismiss(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    await this.alerts.dismiss(id);
    await this.audit.add(null, 'alert-dismissed', { actorId: me.id }, { alertId: id });
  }

  /** The "To do" widget of `todo.yaml`, for admins: what waits for them in ID. */
  @Get('todo')
  async todo(@Req() req: Request, @Query('limit') limit?: string) {
    const me = await this.access.user(req);
    if (me.role !== 'admin') return { count: 0, items: [] };
    const max = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const alerts = await this.alerts.list();
    const names = new Map((await this.users.list({ status: 'all' })).map((u) => [u.id, u.name]));
    const items = alerts.map((a) => {
      const who = names.get(a.userId) ?? a.userId;
      const urn = this.users.urn(a.userId);
      const suspend = {
        id: 'suspend',
        label: 'Suspendre le compte',
        method: 'POST' as const,
        path: `/api/users/${a.userId}/disable`,
        body: { reason: 'suspended' },
        style: 'danger' as const,
      };
      const dismiss = {
        id: 'dismiss',
        label: 'Ignorer',
        method: 'POST' as const,
        path: `/api/security/alerts/${encodeURIComponent(a.id)}/dismiss`,
        style: 'neutral' as const,
      };
      const titles: Record<string, string> = {
        'unusual-country': `Connexion depuis un pays inhabituel pour ${who}${a.detail.country ? ` (${a.detail.country})` : ''}`,
        'repeated-failures': `Échecs de connexion répétés pour ${who}`,
        'account-to-disable': `${who} dit ne pas être à l'origine d'un changement : vérifier le compte`,
        'no-second-device': `${who} n'a qu'une seule clé d'accès`,
        'guest-expiring': `Le compte de ${who} se termine bientôt`,
      };
      const actions =
        a.kind === 'no-second-device' || a.kind === 'guest-expiring' ? [dismiss] : [suspend, dismiss];
      return {
        urn,
        title: titles[a.kind],
        due: a.kind === 'guest-expiring' ? (a.detail.expiresAt as string) : null,
        actions,
      };
    });
    return { count: items.length, items: items.slice(0, max) };
  }
}
