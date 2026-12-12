import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { Request } from 'express';
import { Access } from './access';
import { notFound } from './common';
import { Entra } from './entra';
import { ID_CONFIG, type IdConfig } from './id-config';
import { Domains, type NewOidcClient, OidcClients, ScimTokens } from './integrations';
import { tunakoClients } from './oidc/clients';
import type { EntraSettings } from './settings';

/** Domains, SCIM tokens, OIDC clients and the Entra coexistence: what the admin wires ID to. */
@Controller()
export class IntegrationsController {
  constructor(
    private readonly access: Access,
    private readonly domains: Domains,
    private readonly scim: ScimTokens,
    private readonly clients: OidcClients,
    private readonly entra: Entra,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
    @Inject(ID_CONFIG) private readonly id: IdConfig,
  ) {}

  // ---- domains -----------------------------------------------------------------------------------

  @Get('domains')
  async listDomains(@Req() req: Request) {
    await this.access.admin(req);
    return this.domains.list();
  }

  @Post('domains')
  async addDomain(@Req() req: Request, @Body() body: { name?: string }) {
    const me = await this.access.admin(req);
    return this.domains.add(me.id, String(body?.name ?? ''));
  }

  @Delete('domains/:id')
  @HttpCode(204)
  async deleteDomain(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    await this.domains.remove(me.id, id);
  }

  @Post('domains/:id/verify')
  @HttpCode(200)
  async verifyDomain(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    return this.domains.verify(me.id, id);
  }

  // ---- SCIM tokens -------------------------------------------------------------------------------

  @Get('scim/tokens')
  async listTokens(@Req() req: Request) {
    await this.access.admin(req);
    return this.scim.list();
  }

  @Post('scim/tokens')
  async createToken(@Req() req: Request, @Body() body: { name?: string; expiresAt?: string | null }) {
    const me = await this.access.admin(req);
    return this.scim.create(me.id, String(body?.name ?? ''), body?.expiresAt);
  }

  @Delete('scim/tokens/:id')
  @HttpCode(204)
  async revokeToken(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    await this.scim.revoke(me.id, id);
  }

  // ---- OIDC clients ------------------------------------------------------------------------------

  private tunako() {
    return tunakoClients(this.cfg, this.id).map((m) => ({
      clientId: m.client_id as string,
      name: m.client_name as string,
      kind: 'tunako' as const,
      app: m.client_id === 'tunako-cli' ? null : (m.client_id as string).replace(/-web$/, ''),
      redirectUris: m.redirect_uris as string[],
      scopes: String(m.scope).split(' '),
      backchannelLogoutUri: null,
    }));
  }

  @Get('oidc/clients')
  async listClients(@Req() req: Request) {
    await this.access.admin(req);
    return [...this.tunako(), ...(await this.clients.listThirdParty())].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  @Post('oidc/clients')
  async createClient(@Req() req: Request, @Body() body: NewOidcClient) {
    const me = await this.access.admin(req);
    return this.clients.create(me.id, body ?? {});
  }

  @Patch('oidc/clients/:clientId')
  async updateClient(@Req() req: Request, @Param('clientId') clientId: string, @Body() body: NewOidcClient) {
    const me = await this.access.admin(req);
    this.clients.forbiddenForTunako(clientId, new Set(this.tunako().map((c) => c.clientId)));
    return this.clients.update(me.id, clientId, body ?? {});
  }

  @Delete('oidc/clients/:clientId')
  @HttpCode(204)
  async deleteClient(@Req() req: Request, @Param('clientId') clientId: string) {
    const me = await this.access.admin(req);
    this.clients.forbiddenForTunako(clientId, new Set(this.tunako().map((c) => c.clientId)));
    await this.clients.remove(me.id, clientId);
  }

  // ---- Entra -------------------------------------------------------------------------------------

  @Get('entra/sync')
  async entraSync(@Req() req: Request) {
    await this.access.admin(req);
    return this.entra.status();
  }

  @Put('entra/sync')
  async setEntraSync(@Req() req: Request, @Body() body: Partial<EntraSettings>) {
    const me = await this.access.admin(req);
    return this.entra.configure(me.id, body ?? {});
  }

  @Post('entra/sync/run')
  @HttpCode(200)
  async runEntra(@Req() req: Request, @Body() body?: { dryRun?: boolean }) {
    await this.access.admin(req);
    const bearer = (req.headers.authorization ?? '').slice(7).trim();
    return this.entra.run(bearer, body?.dryRun === true);
  }

  @Get('entra/cutover')
  async getCutover(@Req() req: Request) {
    await this.access.admin(req);
    const r = await this.entra.report();
    if (!r) throw notFound('the cut-over has not been done');
    return r;
  }

  @Post('entra/cutover')
  @HttpCode(200)
  async cutOver(@Req() req: Request) {
    const me = await this.access.admin(req);
    return this.entra.cutOver(me.id);
  }
}
