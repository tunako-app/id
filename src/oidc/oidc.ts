import type { IncomingMessage, ServerResponse } from 'node:http';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { NextFunction, Request, Response } from 'express';
import type Provider from 'oidc-provider';
import { Auth } from '../auth';
import { badRequest } from '../common';
import { ID_CONFIG, type IdConfig } from '../id-config';
import { Keys } from '../keys';
import { requestInfo } from '../request-context';
import { Sessions } from '../sessions';
import { Users } from '../users';
import { pgAdapter } from './adapter';
import { TUNAKO_SCOPE } from './clients';

/** What the provider answers: everything else (the API, the SPA) is not its business. */
const PROVIDER_PATHS = [
  /^\/auth(\/|$)/,
  /^\/token(\/|$)/,
  /^\/jwks$/,
  /^\/\.well-known\/openid-configuration$/,
  /^\/me$/,
  /^\/session\/end(\/|$)/,
];

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font:15px/22px system-ui,sans-serif;max-width:420px;margin:20vh auto;padding:24px"><h1 style="font-size:24px">${title}</h1>${body}</body>`;

export interface InteractionInfo {
  uid: string;
  clientId: string;
  clientName: string;
  app: string | null;
}

/**
 * node-oidc-provider, mounted in the Nest app: discovery, `/auth`, `/token`, `/jwks`, `/session/end`.
 * It decides nothing about people: `findAccount` reads our users, the sign-in itself is the pages and
 * API of ID (see AuthController), and storage is PostgreSQL.
 */
@Injectable()
export class Oidc implements OnModuleInit {
  private readonly log = new Logger('Oidc');
  provider!: Provider;
  private callback!: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  private started?: Promise<void>;

  constructor(
    private readonly db: Db,
    private readonly keys: Keys,
    private readonly users: Users,
    private readonly sessions: Sessions,
    private readonly auth: Auth,
    @Inject(ID_CONFIG) private readonly id: IdConfig,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  onModuleInit(): Promise<void> {
    this.started ??= this.start();
    return this.started;
  }

  private async start(): Promise<void> {
    await this.keys.ready();
    const { default: ProviderClass, errors } = await import('oidc-provider');
    const resource = this.cfg.oidcResource;
    const origins = new Set(Object.values(this.cfg.appUrls).map((u) => new URL(u).origin));
    const ttl = this.id.accessTokenTtl;
    const adapter = pgAdapter({ db: this.db, sessions: this.sessions, cfg: this.cfg, id: this.id });

    const provider = new ProviderClass(this.cfg.oidcIssuer, {
      adapter: adapter as never,
      // The provider refuses to call loopback and private addresses (SSRF). A development or lab network
      // where an app sits on one can switch that off.
      ...(this.id.allowPrivateFetch
        ? ({
            fetch: (url: string | URL, o?: RequestInit) =>
              fetch(url, { ...o, dispatcher: undefined } as RequestInit),
          } as never)
        : {}),
      clients: [],
      jwks: { keys: [this.keys.oidcPrivateJwk as never] },
      cookies: { keys: this.keys.cookieSecrets },
      scopes: ['openid', 'profile', 'email'],
      claims: {
        openid: ['sub', 'sid'],
        profile: ['name', 'org', 'role', 'kind', 'app_roles'],
        email: ['email'],
      },
      // Name, email, org and roles go in the ID token itself: the SPAs read them from there.
      conformIdTokenClaims: false,
      pkce: { required: () => true },
      ttl: {
        AccessToken: ttl,
        AuthorizationCode: 60,
        IdToken: ttl,
        Session: 30 * 24 * 3600,
        Grant: 30 * 24 * 3600,
        Interaction: 600,
      },
      clientBasedCORS: (_ctx, origin, client) =>
        origins.has(origin) ||
        (client?.redirectUris ?? []).some((u: string) => {
          try {
            return new URL(u).origin === origin;
          } catch {
            return false;
          }
        }),
      interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
      findAccount: async (_ctx, accountId) => {
        const claims = await this.users.claims(accountId);
        if (!claims) return undefined;
        return { accountId, claims: async () => ({ sub: accountId, ...claims }) };
      },
      // First-party and admin-registered applications: no consent screen. The grant is made on the spot,
      // for the scopes the client is registered with and the one resource.
      loadExistingGrant: async (ctx) => {
        const existing =
          ctx.oidc.result?.consent?.grantId ||
          ctx.oidc.session?.grantIdFor(ctx.oidc.client?.clientId as string);
        if (existing) return ctx.oidc.provider.Grant.find(existing);
        if (ctx.oidc.session?.accountId && ctx.oidc.client) {
          const scope = (ctx.oidc.client.scope as string | undefined) ?? TUNAKO_SCOPE;
          const grant = new ctx.oidc.provider.Grant({
            clientId: ctx.oidc.client.clientId,
            accountId: ctx.oidc.session.accountId,
          });
          grant.addOIDCScope(scope);
          grant.addResourceScope(resource, scope);
          await grant.save();
          return grant;
        }
        return undefined;
      },
      extraTokenClaims: async (_ctx, token) => {
        const accountId = (token as { accountId?: string }).accountId;
        if (!accountId) return {};
        const claims = await this.users.claims(accountId);
        const sid = await this.sessions.sidForOidcUid((token as { sessionUid?: string }).sessionUid);
        return { ...(claims ?? {}), ...(sid ? { sid } : {}) };
      },
      features: {
        devInteractions: { enabled: false },
        backchannelLogout: { enabled: true },
        resourceIndicators: {
          enabled: true,
          defaultResource: async () => resource,
          useGrantedResource: async () => true,
          getResourceServerInfo: async (_ctx, indicator) => {
            if (indicator !== resource) throw new errors.InvalidTarget();
            return {
              scope: TUNAKO_SCOPE,
              audience: resource,
              accessTokenTTL: ttl,
              accessTokenFormat: 'jwt',
              jwt: { sign: { alg: 'RS256' } },
            };
          },
        },
        rpInitiatedLogout: {
          enabled: true,
          // Single sign-out with no extra click: the page posts its own form.
          logoutSource: async (ctx, form) => {
            ctx.type = 'html';
            ctx.body = page('Signing out', `${form}<script>document.forms[0].submit()</script>`);
          },
          postLogoutSuccessSource: async (ctx) => {
            ctx.type = 'html';
            ctx.body = page('Signed out', '<p>You are signed out of every Tunako app.</p>');
          },
        },
      },
      renderError: async (ctx, out) => {
        ctx.type = 'html';
        ctx.body = page('Sign-in error', `<p>${out.error_description ?? out.error}</p>`);
      },
    });
    if (this.cfg.oidcIssuer.startsWith('https:')) provider.proxy = true;
    this.provider = provider;
    this.callback = provider.callback() as never;
    this.sessions.onRevoked((revoked) => this.endSessions(revoked));
  }

  /** Express middleware: the provider's paths and the interaction redirect, nothing else. */
  handle = (req: Request, res: Response, next: NextFunction): void => {
    const path = req.path;
    const isInteraction = req.method === 'GET' && /^\/interaction\/[^/]+$/.test(path);
    const isProvider = PROVIDER_PATHS.some((re) => re.test(path));
    if (!isInteraction && !isProvider) {
      next();
      return;
    }
    const run = async () => {
      await this.onModuleInit();
      if (isInteraction) await this.interaction(req, res, path.split('/')[2]);
      else await this.delegate(req, res);
    };
    run().catch((err) => {
      this.log.error(`${path}: ${(err as Error).message}`);
      if (!res.headersSent) res.status(500).send(page('Error', '<p>Something went wrong.</p>'));
    });
  };

  private async delegate(req: Request, res: Response): Promise<void> {
    const client = this.auth.client(req);
    const sid = this.auth.sidOf(req);
    // Ending the session at an app ends the ID session too, and the cookie goes with it.
    if (req.method === 'POST' && req.path === '/session/end/confirm') {
      this.auth.clearCookie(res);
      res.once('finish', () => {
        if (sid) this.sessionsLogout(sid).catch((e) => this.log.warn(`logout: ${(e as Error).message}`));
      });
    }
    await requestInfo.run({ sid, ip: client.ip, userAgent: client.userAgent, country: client.country }, () =>
      this.callback(req, res),
    );
  }

  private async sessionsLogout(sid: string): Promise<void> {
    const live = await this.sessions.live(sid);
    if (live) await this.sessions.revokeOne(live.userId, sid);
  }

  /** The provider sent the browser here: straight through when the ID cookie is alive, else the sign-in page. */
  private async interaction(req: Request, res: Response, uid: string): Promise<void> {
    const interaction = await this.provider.Interaction.find(uid);
    if (!interaction) {
      res.status(400).send(page('Sign-in expired', '<p>Go back to the app and sign in again.</p>'));
      return;
    }
    const reasons = interaction.prompt.reasons ?? [];
    const forced = reasons.some((r: string) => r === 'login_prompt' || r === 'max_age');
    const current = forced ? null : await this.auth.current(req);
    if (current && interaction.prompt.name === 'login') {
      await this.sessions.touch(current.sid);
      res.redirect(303, await this.finish(uid, current.user.id));
      return;
    }
    res.redirect(302, `/sign-in?uid=${encodeURIComponent(uid)}`);
  }

  async interactionInfo(uid: string): Promise<InteractionInfo> {
    await this.onModuleInit();
    const interaction = await this.provider.Interaction.find(uid);
    if (!interaction) throw badRequest('the sign-in expired');
    const clientId = String(interaction.params.client_id);
    const client = await this.provider.Client.find(clientId);
    return {
      uid,
      clientId,
      clientName: (client?.clientName as string | undefined) ?? clientId,
      app: clientId.endsWith('-web') ? clientId.slice(0, -4) : null,
    };
  }

  /** Records the login on the interaction and returns where the browser goes next (the provider's resume URL). */
  async finish(uid: string, userId: string): Promise<string> {
    await this.onModuleInit();
    const interaction = await this.provider.Interaction.find(uid);
    if (!interaction) throw badRequest('the sign-in expired');
    interaction.result = { login: { accountId: userId, remember: true } };
    await interaction.save(Math.max(1, interaction.exp - Math.floor(Date.now() / 1000)));
    return interaction.returnTo;
  }

  /** A revoked ID session ends what the provider holds for it, and every client is told (back-channel logout). */
  private async endSessions(revoked: Array<{ userId: string; oidcUid: string | null }>): Promise<void> {
    await this.onModuleInit();
    for (const r of revoked) {
      if (!r.oidcUid) continue;
      const session = await this.provider.Session.findByUid(r.oidcUid);
      if (!session) continue;
      const auths = (
        session as unknown as { authorizations?: Record<string, { sid?: string; grantId?: string }> }
      ).authorizations;
      for (const [clientId, a] of Object.entries(auths ?? {})) {
        const client = await this.provider.Client.find(clientId);
        if (client?.backchannelLogoutUri) {
          (client as unknown as { backchannelLogout(sub: string, sid?: string): Promise<void> })
            .backchannelLogout(r.userId, a.sid)
            .catch((e: Error) => this.log.warn(`back-channel logout to ${clientId}: ${e.message}`));
        }
        if (a.grantId)
          await this.db.query('DELETE FROM oidc_models WHERE grant_id = $1 OR (model = $3 AND id = $2)', [
            a.grantId,
            a.grantId,
            'Grant',
          ]);
      }
      await session.destroy();
    }
  }
}
