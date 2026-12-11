import type { TunakoConfig } from '@tunako/nest';
import type { IdConfig } from '../id-config';

/** The OIDC client metadata node-oidc-provider wants. */
export type ClientMetadata = Record<string, unknown>;

const ACRONYMS = new Set(['id', 'ai', 'crm']);
const appName = (app: string) =>
  ACRONYMS.has(app) ? app.toUpperCase() : app.charAt(0).toUpperCase() + app.slice(1);

/** The scopes every Tunako app asks for. */
export const TUNAKO_SCOPE = 'openid profile email';

/**
 * The Tunako apps and the CLI are declared by ID itself, from config: public clients (no secret) doing the
 * authorization code flow with PKCE. Nothing here is stored, so an app that is turned off simply vanishes.
 */
export function tunakoClients(cfg: TunakoConfig, id: IdConfig): ClientMetadata[] {
  const apps = new Set<string>([...id.webClientApps, ...cfg.enabledApps]);
  const web = [...apps]
    .filter((app) => app in cfg.appUrls)
    .map((app) => ({
      client_id: `${app}-web`,
      client_name: appName(app),
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      redirect_uris: [`${(cfg.appUrls as Record<string, string>)[app].replace(/\/$/, '')}/callback`],
      post_logout_redirect_uris: [`${(cfg.appUrls as Record<string, string>)[app].replace(/\/$/, '')}/`],
      application_type: 'web',
      scope: TUNAKO_SCOPE,
    }));
  const cli = {
    client_id: 'tunako-cli',
    client_name: 'Tunako command line',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
    redirect_uris: [`${cfg.oidcIssuer.replace(/\/$/, '')}/cli/callback`],
    // `native` clients always get a consent prompt; the CLI is as first-party as the apps.
    application_type: 'web',
    scope: TUNAKO_SCOPE,
  };
  return [...web, cli];
}

export interface ClientRow {
  client_id: string;
  name: string;
  redirect_uris: string[];
  post_logout_redirect_uris: string[];
  scopes: string[];
  backchannel_logout_uri: string | null;
  confidential: boolean;
  client_secret: string | null;
}

export function thirdPartyMetadata(r: ClientRow): ClientMetadata {
  return {
    client_id: r.client_id,
    client_name: r.name,
    ...(r.confidential ? { client_secret: r.client_secret } : {}),
    token_endpoint_auth_method: r.confidential ? 'client_secret_basic' : 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
    redirect_uris: r.redirect_uris,
    post_logout_redirect_uris: r.post_logout_redirect_uris,
    application_type: 'web',
    scope: r.scopes.join(' '),
    ...(r.backchannel_logout_uri
      ? { backchannel_logout_uri: r.backchannel_logout_uri, backchannel_logout_session_required: true }
      : {}),
  };
}
