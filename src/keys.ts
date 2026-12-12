import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { exportJWK, importJWK, type JWK, SignJWT } from 'jose';
import { generate } from 'selfsigned';

export interface SamlKey {
  cert: string;
  privateKey: string;
}

/**
 * The keys ID signs with, generated ONCE (the first start) and read from PostgreSQL ever after, so a
 * restart, a second replica or a worker never changes who the tokens are signed by. An advisory lock
 * keeps two first starts from each generating a set.
 */
@Injectable()
export class Keys {
  private loaded?: Promise<void>;
  private oidc!: { kid: string; privateJwk: JWK; publicJwk: JWK };
  private saml!: SamlKey;
  private cookieKeys!: string[];

  constructor(private readonly db: Db) {}

  ready(): Promise<void> {
    this.loaded ??= this.load();
    return this.loaded;
  }

  private async load(): Promise<void> {
    await this.db.ready();
    await this.db.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(727275)');
      const have = await c.query<{ kind: string }>('SELECT kind FROM keys WHERE active');
      const kinds = new Set(have.rows.map((r) => r.kind));
      if (!kinds.has('oidc')) {
        const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const kid = randomBytes(8).toString('hex');
        const pub = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
        const priv = { ...(await exportJWK(privateKey)), kid, alg: 'RS256', use: 'sig' };
        await c.query(
          "INSERT INTO keys (kid, kind, alg, public_jwk, private_jwk) VALUES ($1, 'oidc', 'RS256', $2, $3)",
          [kid, pub, priv],
        );
      }
      if (!kinds.has('saml')) {
        const pems = await generate([{ name: 'commonName', value: 'Tunako ID' }], {
          keySize: 2048,
          algorithm: 'sha256',
          notAfterDate: new Date(Date.now() + 10 * 365 * 86400_000),
        });
        await c.query(
          "INSERT INTO keys (kid, kind, alg, cert_pem, private_pem) VALUES ($1, 'saml', 'RS256', $2, $3)",
          [randomBytes(8).toString('hex'), pems.cert, pems.private],
        );
      }
      if (!kinds.has('cookie')) {
        await c.query("INSERT INTO keys (kid, kind, alg, secret) VALUES ($1, 'cookie', 'none', $2)", [
          randomBytes(8).toString('hex'),
          randomBytes(32).toString('hex'),
        ]);
      }
    });
    const { rows } = await this.db.query<{
      kind: string;
      kid: string;
      public_jwk: JWK;
      private_jwk: JWK;
      cert_pem: string;
      private_pem: string;
      secret: string;
    }>('SELECT * FROM keys WHERE active ORDER BY created_at DESC');
    const o = rows.find((r) => r.kind === 'oidc');
    const s = rows.find((r) => r.kind === 'saml');
    if (!o || !s) throw new Error('signing keys are missing');
    this.oidc = { kid: o.kid, privateJwk: o.private_jwk, publicJwk: o.public_jwk };
    this.saml = { cert: s.cert_pem, privateKey: s.private_pem };
    this.cookieKeys = rows.filter((r) => r.kind === 'cookie').map((r) => r.secret);
  }

  get kid(): string {
    return this.oidc.kid;
  }
  get oidcPrivateJwk(): JWK {
    return this.oidc.privateJwk;
  }
  get samlKey(): SamlKey {
    return this.saml;
  }
  get cookieSecrets(): string[] {
    return this.cookieKeys;
  }

  /** A token ID signs itself (the step-up one), checkable against `/jwks` like any other. */
  async signJwt(
    claims: Record<string, unknown>,
    o: { issuer: string; audience: string; subject: string; ttlSeconds: number },
  ): Promise<{ token: string; expiresAt: Date }> {
    await this.ready();
    const key = await importJWK(this.oidc.privateJwk, 'RS256');
    const exp = Math.floor(Date.now() / 1000) + o.ttlSeconds;
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: this.oidc.kid, typ: 'JWT' })
      .setIssuer(o.issuer)
      .setAudience(o.audience)
      .setSubject(o.subject)
      .setIssuedAt()
      .setExpirationTime(exp)
      .sign(key);
    return { token, expiresAt: new Date(exp * 1000) };
  }
}
