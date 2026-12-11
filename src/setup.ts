import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TunakoConfig } from '@tunako/nest';
import { TUNAKO_CONFIG } from '@tunako/nest';
import { Oidc } from './oidc/oidc';

/**
 * What `main.ts` and the tests both do to a fresh app. The kit's `bootstrap` puts everything under
 * `/api` and serves the SPA for every other GET: ID also answers `/auth`, `/token`, `/jwks`, `/saml/*` and
 * `/scim/v2/*` at the root, so it sets itself up (a candidate for an option of `bootstrap`).
 */
export function setupApp(app: NestExpressApplication): void {
  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  app.setGlobalPrefix('api', {
    exclude: ['config.json', 'saml/metadata', 'saml/sso', 'saml/slo', 'scim/v2/{*path}'],
  });
  if (process.env.TRUST_PROXY)
    app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : process.env.TRUST_PROXY);
  app.enableCors({
    origin: Object.values(cfg.appUrls).map((u) => new URL(u).origin),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    credentials: true,
  });
  // The provider reads its own request bodies: it goes first, before any body parser.
  app.use(app.get(Oidc).handle);
  app.useBodyParser('json', { limit: '2mb', type: ['application/json', 'application/scim+json'] });
  app.useBodyParser('urlencoded', { extended: false });
}
