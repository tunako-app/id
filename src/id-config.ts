import type { TunakoConfig } from '@tunako/nest';

/** DI token of {@link IdConfig}. */
export const ID_CONFIG = 'ID_CONFIG';

/** ID's own settings, on top of the kit's `TunakoConfig`. Resolved once from env, localhost defaults. */
export interface IdConfig {
  /** Name shown on the sign-in page (the organization's, not the slug). */
  orgName: string;
  /** Apps whose SPA is declared as a public PKCE client (`<app>-web`), on top of the enabled apps. */
  webClientApps: string[];
  /** WebAuthn relying party: the id is the issuer's host, the origins are where the sign-in page lives. */
  rpId: string;
  rpName: string;
  webauthnOrigins: string[];
  /** Lifetime of access tokens, seconds. */
  accessTokenTtl: number;
  /** Milliseconds between two lifecycle ticks (activation, departures, expiry); 0 switches the timer off. */
  tickMs: number;
  /** The first admin, created by `npm run bootstrap-admin` from these. */
  admin: { id: string; name?: string; email?: string };
  /** Create the organization's demo accounts (`npm run seed`) only when this is set. */
  seedDemo: boolean;
  /** Let the provider call private and loopback addresses (back-channel logout to a lab app). Off by default. */
  allowPrivateFetch: boolean;
  /** Request headers a reverse proxy sets with the visitor's country, first one found wins. */
  countryHeaders: string[];
}

export function loadIdConfig(cfg: TunakoConfig, env: NodeJS.ProcessEnv = process.env): IdConfig {
  const issuer = new URL(cfg.oidcIssuer);
  const list = (v: string | undefined, d: string[]) =>
    v === undefined
      ? d
      : v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  return {
    orgName: env.ID_ORG_NAME ?? cfg.org,
    webClientApps: list(env.OIDC_WEB_CLIENTS, ['chat', 'tasks', 'drive', 'people', 'home', 'id']),
    rpId: env.WEBAUTHN_RP_ID ?? issuer.hostname,
    rpName: env.WEBAUTHN_RP_NAME ?? 'Tunako ID',
    webauthnOrigins: list(env.WEBAUTHN_ORIGINS, [issuer.origin]),
    accessTokenTtl: Number(env.ACCESS_TOKEN_TTL ?? 3600),
    tickMs: Number(env.ID_TICK_MS ?? 30_000),
    admin: {
      id: env.ID_ADMIN_ID ?? 'admin',
      name: env.ID_ADMIN_NAME,
      email: env.ID_ADMIN_EMAIL,
    },
    allowPrivateFetch: env.OIDC_ALLOW_PRIVATE_FETCH === '1',
    seedDemo: env.ID_SEED_DEMO === '1' || env.ID_SEED_DEMO === 'true',
    countryHeaders: list(env.COUNTRY_HEADERS, ['cf-ipcountry', 'x-vercel-ip-country', 'x-country-code']),
  };
}
