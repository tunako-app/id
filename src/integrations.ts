import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Audit } from './audit';
import { badRequest, conflict, forbidden, iso, newId, notFound, randomToken, sha256 } from './common';
import type { ClientRow } from './oidc/clients';

// ---- SCIM tokens ----------------------------------------------------------------------------------

export interface ScimToken {
  id: string;
  name: string;
  createdAt: string;
  createdBy?: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

interface ScimRow {
  id: string;
  name: string;
  created_at: Date;
  created_by: string | null;
  last_used_at: Date | null;
  expires_at: Date | null;
}

const toScim = (r: ScimRow): ScimToken => ({
  id: r.id,
  name: r.name,
  createdAt: iso(r.created_at) as string,
  createdBy: r.created_by ?? undefined,
  lastUsedAt: iso(r.last_used_at),
  expiresAt: iso(r.expires_at),
});

@Injectable()
export class ScimTokens {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
  ) {}

  async list(): Promise<ScimToken[]> {
    const { rows } = await this.db.query<ScimRow>(
      'SELECT id, name, created_at, created_by, last_used_at, expires_at FROM scim_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC',
    );
    return rows.map(toScim);
  }

  /** The value is shown once: only its hash is kept. */
  async create(
    actorId: string,
    name: string,
    expiresAt?: string | null,
  ): Promise<ScimToken & { token: string }> {
    if (!name?.trim()) throw badRequest('name is required');
    if (expiresAt && Number.isNaN(new Date(expiresAt).getTime())) throw badRequest('invalid expiresAt');
    const token = `scim_${randomToken(32)}`;
    const id = newId();
    return this.db.tx(async (c) => {
      const { rows } = await c.query<ScimRow>(
        `INSERT INTO scim_tokens (id, name, hash, created_by, expires_at) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, created_at, created_by, last_used_at, expires_at`,
        [id, name.trim(), sha256(token), actorId, expiresAt ?? null],
      );
      await this.audit.add(c, 'token-created', { actorId }, { kind: 'scim', name: name.trim() });
      return { ...toScim(rows[0]), token };
    });
  }

  async revoke(actorId: string, id: string): Promise<void> {
    const r = await this.db.query(
      'UPDATE scim_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
      [id],
    );
    if (r.rowCount) await this.audit.add(null, 'token-revoked', { actorId }, { kind: 'scim', id });
  }

  /** The token behind a bearer value, or null. */
  async check(bearer: string): Promise<{ id: string; name: string } | null> {
    const { rows } = await this.db.query<{ id: string; name: string }>(
      `UPDATE scim_tokens SET last_used_at = now() WHERE hash = $1 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now()) RETURNING id, name`,
      [sha256(bearer)],
    );
    return rows[0] ?? null;
  }
}

// ---- domains --------------------------------------------------------------------------------------

export interface Domain {
  id: string;
  name: string;
  status: 'pending' | 'verified';
  primary: boolean;
  verification: { type: 'TXT'; name: string; value: string };
  verifiedAt: string | null;
}

interface DomainRow {
  id: string;
  name: string;
  status: 'pending' | 'verified';
  verification_value: string;
  is_primary: boolean;
  verified_at: Date | null;
}

const toDomain = (r: DomainRow): Domain => ({
  id: r.id,
  name: r.name,
  status: r.status,
  primary: r.is_primary,
  verification: { type: 'TXT', name: `_tunako-id.${r.name}`, value: r.verification_value },
  verifiedAt: iso(r.verified_at),
});

/** Looks up TXT records; replaced in tests. */
export const DNS_TXT = 'DNS_TXT';
export type TxtResolver = (name: string) => Promise<string[]>;
export const defaultTxtResolver: TxtResolver = async (name) =>
  (await resolveTxt(name)).map((parts) => parts.join(''));

@Injectable()
export class Domains {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    @Optional() @Inject(DNS_TXT) private readonly resolver: TxtResolver = defaultTxtResolver,
  ) {}

  async list(): Promise<Domain[]> {
    const { rows } = await this.db.query<DomainRow>('SELECT * FROM domains ORDER BY is_primary DESC, name');
    return rows.map(toDomain);
  }

  async add(actorId: string, name: string): Promise<Domain> {
    const n = String(name ?? '')
      .trim()
      .toLowerCase();
    if (!/^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(n)) throw badRequest('not a domain name');
    const exists = await this.db.query('SELECT 1 FROM domains WHERE name = $1', [n]);
    if (exists.rowCount) throw conflict('already added');
    const { rows } = await this.db.query<DomainRow>(
      'INSERT INTO domains (id, name, verification_value) VALUES ($1, $2, $3) RETURNING *',
      [newId(), n, `tunako-id-verification=${randomBytes(16).toString('hex')}`],
    );
    await this.audit.add(null, 'domain-added', { actorId }, { name: n });
    return toDomain(rows[0]);
  }

  async verify(actorId: string, id: string): Promise<Domain> {
    const { rows } = await this.db.query<DomainRow>('SELECT * FROM domains WHERE id = $1', [id]);
    const d = rows[0];
    if (!d) throw notFound('unknown domain');
    if (d.status === 'verified') return toDomain(d);
    const records = await this.resolver(`_tunako-id.${d.name}`).catch(() => [] as string[]);
    if (!records.includes(d.verification_value)) return toDomain(d);
    const first = !(await this.db.query("SELECT 1 FROM domains WHERE status = 'verified'")).rowCount;
    const up = await this.db.query<DomainRow>(
      "UPDATE domains SET status = 'verified', verified_at = now(), is_primary = $2 WHERE id = $1 RETURNING *",
      [id, first],
    );
    await this.audit.add(null, 'domain-verified', { actorId }, { name: d.name });
    return toDomain(up.rows[0]);
  }

  async remove(actorId: string, id: string): Promise<void> {
    const { rows } = await this.db.query<{ name: string }>('SELECT name FROM domains WHERE id = $1', [id]);
    if (!rows[0]) return;
    const used = await this.db.query(
      `SELECT 1 FROM users WHERE lower(email) LIKE '%@' || $1 UNION SELECT 1 FROM user_aliases WHERE address LIKE '%@' || $1`,
      [rows[0].name],
    );
    if (used.rowCount) throw conflict('addresses or aliases still use it');
    await this.db.query('DELETE FROM domains WHERE id = $1', [id]);
    await this.audit.add(null, 'domain-removed', { actorId }, { name: rows[0].name });
  }
}

// ---- third-party OIDC clients ---------------------------------------------------------------------

export interface OidcClient {
  clientId: string;
  name: string;
  kind: 'tunako' | 'third-party';
  app: string | null;
  redirectUris: string[];
  scopes: string[];
  backchannelLogoutUri: string | null;
  clientSecret?: string;
}

export interface NewOidcClient {
  name?: string;
  redirectUris?: string[];
  postLogoutRedirectUris?: string[];
  backchannelLogoutUri?: string | null;
  scopes?: string[];
  confidential?: boolean;
}

const ALLOWED_SCOPES = ['openid', 'profile', 'email'];

const toClient = (r: ClientRow, withSecret = false): OidcClient => ({
  clientId: r.client_id,
  name: r.name,
  kind: 'third-party',
  app: null,
  redirectUris: r.redirect_uris,
  scopes: r.scopes,
  backchannelLogoutUri: r.backchannel_logout_uri,
  ...(withSecret && r.client_secret ? { clientSecret: r.client_secret } : {}),
});

function validUri(u: unknown): boolean {
  try {
    const p = new URL(String(u));
    return (
      p.protocol === 'https:' || (p.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(p.hostname))
    );
  } catch {
    return false;
  }
}

@Injectable()
export class OidcClients {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
  ) {}

  async list(): Promise<ClientRow[]> {
    const { rows } = await this.db.query<ClientRow>('SELECT * FROM oidc_clients ORDER BY lower(name)');
    return rows;
  }

  listThirdParty = async () => (await this.list()).map((r) => toClient(r));

  private check(b: NewOidcClient, partial = false) {
    if (!partial && !b.name?.trim()) throw badRequest('name is required');
    if (!partial || b.redirectUris) {
      if (!Array.isArray(b.redirectUris) || b.redirectUris.length === 0 || !b.redirectUris.every(validUri)) {
        throw badRequest('redirectUris must be https URLs (http only for localhost)');
      }
    }
    if (b.postLogoutRedirectUris && !b.postLogoutRedirectUris.every(validUri))
      throw badRequest('invalid postLogoutRedirectUris');
    if (b.backchannelLogoutUri && !validUri(b.backchannelLogoutUri))
      throw badRequest('invalid backchannelLogoutUri');
    if (b.scopes && (!b.scopes.includes('openid') || !b.scopes.every((s) => ALLOWED_SCOPES.includes(s)))) {
      throw badRequest(`scopes are among ${ALLOWED_SCOPES.join(', ')} and include openid`);
    }
  }

  async create(actorId: string, b: NewOidcClient): Promise<OidcClient> {
    this.check(b);
    const confidential = b.confidential !== false;
    const clientId = `app-${randomToken(9)}`;
    const secret = confidential ? randomToken(32) : null;
    const { rows } = await this.db.query<ClientRow>(
      `INSERT INTO oidc_clients (client_id, name, redirect_uris, post_logout_redirect_uris, scopes, backchannel_logout_uri, confidential, client_secret)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        clientId,
        (b.name as string).trim(),
        b.redirectUris,
        b.postLogoutRedirectUris ?? [],
        b.scopes ?? ALLOWED_SCOPES,
        b.backchannelLogoutUri ?? null,
        confidential,
        secret,
      ],
    );
    await this.audit.add(null, 'token-created', { actorId }, { kind: 'oidc-client', clientId });
    return toClient(rows[0], true);
  }

  async update(actorId: string, clientId: string, b: NewOidcClient): Promise<OidcClient> {
    this.check(b, true);
    const { rows } = await this.db.query<ClientRow>('SELECT * FROM oidc_clients WHERE client_id = $1', [
      clientId,
    ]);
    const cur = rows[0];
    if (!cur) throw notFound('unknown client');
    const up = await this.db.query<ClientRow>(
      `UPDATE oidc_clients SET name = $2, redirect_uris = $3, post_logout_redirect_uris = $4, scopes = $5, backchannel_logout_uri = $6
       WHERE client_id = $1 RETURNING *`,
      [
        clientId,
        b.name?.trim() || cur.name,
        b.redirectUris ?? cur.redirect_uris,
        b.postLogoutRedirectUris ?? cur.post_logout_redirect_uris,
        b.scopes ?? cur.scopes,
        b.backchannelLogoutUri === undefined ? cur.backchannel_logout_uri : b.backchannelLogoutUri,
      ],
    );
    await this.audit.add(null, 'oidc-client-changed', { actorId }, { clientId });
    return toClient(up.rows[0]);
  }

  async remove(actorId: string, clientId: string): Promise<void> {
    const r = await this.db.query('DELETE FROM oidc_clients WHERE client_id = $1', [clientId]);
    if (!r.rowCount) return;
    // Its tokens stop working: the grants and codes it holds go.
    await this.db.query("DELETE FROM oidc_models WHERE payload->>'clientId' = $1", [clientId]);
    await this.audit.add(null, 'oidc-client-removed', { actorId }, { clientId });
  }

  forbiddenForTunako(clientId: string, tunakoIds: Set<string>): void {
    if (tunakoIds.has(clientId)) throw forbidden('a Tunako client is read only');
  }
}
