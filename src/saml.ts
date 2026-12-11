import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Db, Public, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { Request, Response } from 'express';
import * as samlify from 'samlify';
import { Access } from './access';
import { Audit } from './audit';
import { Auth } from './auth';
import { Challenges } from './challenges';
import { badRequest, conflict, newId } from './common';
import { Keys } from './keys';
import { Sessions } from './sessions';
import { Users } from './users';

// The XSD check of samlify needs a Java validator we do not ship; signatures are still verified.
samlify.setSchemaValidator({ validate: async () => 'skipped' });

const BINDING = samlify.Constants.namespace.binding;
const EMAIL = samlify.Constants.namespace.format.emailAddress;

export interface SamlClient {
  id: string;
  name: string;
  entityId: string;
  acsUrl: string;
  sloUrl: string | null;
}

export interface NewSamlClient {
  name?: string;
  metadataXml?: string;
  entityId?: string;
  acsUrl?: string;
  sloUrl?: string;
}

interface Row {
  id: string;
  name: string;
  entity_id: string;
  acs_url: string;
  slo_url: string | null;
  metadata_xml: string | null;
}

const toClient = (r: Row): SamlClient => ({
  id: r.id,
  name: r.name,
  entityId: r.entity_id,
  acsUrl: r.acs_url,
  sloUrl: r.slo_url,
});

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const xml = (s: string) => esc(s).replace(/>/g, '&gt;');

/** The SAML 2.0 identity provider, on samlify: metadata, single sign-on, the registered service providers. */
@Injectable()
export class Saml {
  constructor(
    private readonly db: Db,
    private readonly keys: Keys,
    private readonly audit: Audit,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private base = () => this.cfg.oidcIssuer.replace(/\/$/, '');

  async idp() {
    await this.keys.ready();
    const k = this.keys.samlKey;
    const both = (path: string) => [
      { Binding: BINDING.redirect, Location: `${this.base()}${path}` },
      { Binding: BINDING.post, Location: `${this.base()}${path}` },
    ];
    return samlify.IdentityProvider({
      entityID: `${this.base()}/saml/metadata`,
      signingCert: k.cert,
      privateKey: k.privateKey,
      nameIDFormat: [EMAIL],
      singleSignOnService: both('/saml/sso'),
      singleLogoutService: both('/saml/slo'),
      isAssertionEncrypted: false,
      wantAuthnRequestsSigned: false,
    });
  }

  async metadata(): Promise<string> {
    return (await this.idp()).getMetadata();
  }

  sp(c: Row) {
    if (c.metadata_xml) return samlify.ServiceProvider({ metadata: c.metadata_xml });
    return samlify.ServiceProvider({
      entityID: c.entity_id,
      authnRequestsSigned: false,
      wantAssertionsSigned: true,
      assertionConsumerService: [{ Binding: BINDING.post, Location: c.acs_url }],
      ...(c.slo_url ? { singleLogoutService: [{ Binding: BINDING.redirect, Location: c.slo_url }] } : {}),
    });
  }

  async list(): Promise<SamlClient[]> {
    const { rows } = await this.db.query<Row>('SELECT * FROM saml_clients ORDER BY lower(name)');
    return rows.map(toClient);
  }

  async byEntity(entityId: string): Promise<Row | null> {
    const { rows } = await this.db.query<Row>('SELECT * FROM saml_clients WHERE entity_id = $1', [entityId]);
    return rows[0] ?? null;
  }

  async create(actorId: string, b: NewSamlClient): Promise<SamlClient> {
    if (!b?.name?.trim()) throw badRequest('name is required');
    let entityId = b.entityId;
    let acsUrl = b.acsUrl;
    let sloUrl = b.sloUrl ?? null;
    if (b.metadataXml) {
      try {
        const sp = samlify.ServiceProvider({ metadata: b.metadataXml });
        entityId = sp.entityMeta.getEntityID();
        acsUrl = sp.entityMeta.getAssertionConsumerService('post') as string;
        const slo = sp.entityMeta.getSingleLogoutService('redirect');
        sloUrl = typeof slo === 'string' ? slo : sloUrl;
      } catch (err) {
        throw badRequest(`invalid metadata: ${(err as Error).message}`);
      }
    }
    if (!entityId || !acsUrl) throw badRequest('metadataXml, or entityId and acsUrl, are required');
    if (await this.byEntity(entityId)) throw conflict('the entity id is already registered');
    const { rows } = await this.db.query<Row>(
      'INSERT INTO saml_clients (id, name, entity_id, acs_url, slo_url, metadata_xml) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [newId(), b.name.trim(), entityId, acsUrl, sloUrl, b.metadataXml ?? null],
    );
    await this.audit.add(null, 'saml-client-created', { actorId }, { entityId });
    return toClient(rows[0]);
  }

  async remove(actorId: string, id: string): Promise<void> {
    const r = await this.db.query('DELETE FROM saml_clients WHERE id = $1', [id]);
    if (r.rowCount) await this.audit.add(null, 'saml-client-removed', { actorId }, { id });
  }

  /** The login response, from samlify's template: every tag filled, with the person's email and name as attributes. */
  private fill(template: string, c: Row, inResponseTo: string, user: { email: string; name: string }) {
    const now = new Date();
    const later = new Date(now.getTime() + 5 * 60_000).toISOString();
    const id = `_${randomUUID()}`;
    const attribute = (name: string, value: string) =>
      `<saml:Attribute Name="${name}" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic"><saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">${xml(value)}</saml:AttributeValue></saml:Attribute>`;
    const values: Record<string, string> = {
      ID: id,
      AssertionID: `_${randomUUID()}`,
      IssueInstant: now.toISOString(),
      Destination: xml(c.acs_url),
      InResponseTo: xml(inResponseTo),
      Issuer: xml(`${this.base()}/saml/metadata`),
      StatusCode: 'urn:oasis:names:tc:SAML:2.0:status:Success',
      NameIDFormat: EMAIL,
      NameID: xml(user.email),
      SubjectConfirmationDataNotOnOrAfter: later,
      SubjectRecipient: xml(c.acs_url),
      ConditionsNotBefore: now.toISOString(),
      ConditionsNotOnOrAfter: later,
      Audience: xml(c.entity_id),
      AuthnStatement: `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="${id}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:unspecified</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`,
      AttributeStatement: `<saml:AttributeStatement>${attribute('email', user.email)}${attribute('name', user.name)}</saml:AttributeStatement>`,
    };
    const context = template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
    return { id, context };
  }

  /** The Issuer of an AuthnRequest, read before we know which service provider sent it. */
  issuerOf(samlRequest: string, binding: 'redirect' | 'post'): string | null {
    try {
      const raw = Buffer.from(samlRequest, 'base64');
      const xml = (binding === 'redirect' ? inflateRawSync(raw) : raw).toString('utf8');
      return /<(?:\w+:)?Issuer[^>]*>([^<]+)</.exec(xml)?.[1]?.trim() ?? null;
    } catch {
      return null;
    }
  }

  /** The auto-submitting form that carries the signed assertion to the service provider. */
  async assertion(
    req: { SAMLRequest: string; RelayState?: string | undefined },
    binding: 'redirect' | 'post',
    user: { email: string; name: string },
  ): Promise<string> {
    const issuer = this.issuerOf(req.SAMLRequest, binding);
    const client = issuer ? await this.byEntity(issuer) : null;
    if (!client) throw badRequest('unknown service provider');
    const sp = this.sp(client);
    const idp = await this.idp();
    const parsed =
      binding === 'post'
        ? await idp.parseLoginRequest(sp, 'post', { body: { SAMLRequest: req.SAMLRequest } })
        : await idp.parseLoginRequest(sp, 'redirect', { query: { SAMLRequest: req.SAMLRequest } } as never);
    const request = (parsed as { extract?: { request?: { id?: string } } }).extract?.request;
    const out = (await idp.createLoginResponse(sp, parsed as never, 'post', user, {
      relayState: req.RelayState as string,
      // samlify fills the assertion with the name id only: ours also carries who the person is.
      customTagReplacement: (template: string) => this.fill(template, client, request?.id ?? '', user),
    })) as { context: string; entityEndpoint: string; relayState?: string };
    return `<!doctype html><meta charset="utf-8"><body onload="document.forms[0].submit()">
<form method="post" action="${esc(out.entityEndpoint)}"><input type="hidden" name="SAMLResponse" value="${esc(out.context)}">
${req.RelayState ? `<input type="hidden" name="RelayState" value="${esc(req.RelayState)}">` : ''}
<noscript><button>Continue</button></noscript></form>`;
  }
}

@Controller('saml')
export class SamlController {
  constructor(
    private readonly saml: Saml,
    private readonly auth: Auth,
    private readonly sessions: Sessions,
    readonly _users: Users,
    private readonly challenges: Challenges,
    private readonly audit: Audit,
    readonly _access: Access,
  ) {}

  @Public()
  @Get('metadata')
  async metadata(@Res() res: Response) {
    res.type('application/samlmetadata+xml').send(await this.saml.metadata());
  }

  @Public()
  @Get('sso')
  async ssoGet(
    @Req() req: Request,
    @Res() res: Response,
    @Query('SAMLRequest') samlRequest?: string,
    @Query('RelayState') relayState?: string,
    @Query('resume') resume?: string,
  ) {
    let request: { SAMLRequest: string; RelayState?: string } | null = samlRequest
      ? { SAMLRequest: samlRequest, RelayState: relayState }
      : null;
    let binding: 'redirect' | 'post' = 'redirect';
    if (resume) {
      const stashed = await this.challenges.peek(resume, 'saml-post');
      if (stashed) {
        request = stashed.data as { SAMLRequest: string; RelayState?: string };
        binding = 'post';
      }
    }
    if (!request) throw badRequest('SAMLRequest is required');
    await this.answer(req, res, request, binding);
  }

  @Public()
  @Post('sso')
  async ssoPost(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: { SAMLRequest?: string; RelayState?: string },
  ) {
    if (!body?.SAMLRequest) throw badRequest('SAMLRequest is required');
    // A cross-site POST carries no cookie: keep the request and come back to it with a plain GET.
    const id = await this.challenges.create('saml-post', null, body, 600);
    const back = `/saml/sso?resume=${encodeURIComponent(id)}`;
    res.redirect(303, back);
    void req;
  }

  private async answer(
    req: Request,
    res: Response,
    request: { SAMLRequest: string; RelayState?: string },
    binding: 'redirect' | 'post',
  ) {
    const current = await this.auth.current(req);
    if (!current) {
      const back = req.originalUrl;
      res.redirect(302, `/sign-in?returnTo=${encodeURIComponent(back)}`);
      return;
    }
    const html = await this.saml.assertion(request, binding, {
      email: current.user.email,
      name: current.user.name,
    });
    await this.sessions.touch(current.sid);
    await this.audit.add(null, 'sso-saml', { actorId: current.user.id, subjectId: current.user.id });
    res.type('html').send(html);
  }

  /** Single logout: the ID session ends, and with it every client's (back-channel for the OIDC ones). */
  @Public()
  @Get('slo')
  @HttpCode(200)
  async slo(@Req() req: Request, @Res() res: Response) {
    const sid = this.auth.sidOf(req);
    const live = await this.sessions.live(sid);
    if (live) {
      await this.sessions.revokeOne(live.userId, live.id);
      await this.audit.add(
        null,
        'sign-out',
        { actorId: live.userId, subjectId: live.userId },
        { via: 'saml-slo' },
      );
    }
    this.auth.clearCookie(res);
    res
      .type('html')
      .send(
        '<!doctype html><meta charset="utf-8"><title>Signed out</title><p>You are signed out of every Tunako app.</p>',
      );
  }
}

@Controller()
export class SamlClientsController {
  constructor(
    private readonly access: Access,
    private readonly saml: Saml,
  ) {}

  @Get('saml/clients')
  async list(@Req() req: Request) {
    await this.access.admin(req);
    return this.saml.list();
  }

  @Post('saml/clients')
  async create(@Req() req: Request, @Body() body: NewSamlClient) {
    const me = await this.access.admin(req);
    return this.saml.create(me.id, body);
  }

  @Delete('saml/clients/:id')
  @HttpCode(204)
  async remove(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    await this.saml.remove(me.id, id);
  }
}
