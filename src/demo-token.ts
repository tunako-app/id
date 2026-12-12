import type { TunakoConfig } from '@tunako/nest';
import type { IdConfig } from './id-config';
import type { Keys } from './keys';
import type { Sessions } from './sessions';
import type { Users } from './users';

/**
 * An access token for one active account, minted without a sign-in, for the demo-data script and nothing
 * else. It has what a token of the real code + PKCE flow has: the issuer and audience of the organization,
 * the RS256 key published at `/jwks`, the claims of `Users.claims` (name, email, org, role, kind, app_roles)
 * and a `sid` that points at a real ID session, so the apps' guard accepts it and a revocation of the
 * session or of the account ends it like any other token.
 *
 * Refused unless ID_SEED_DEMO=1: this is a way around every factor, so a production install must not
 * have it. The refusal is the only barrier, and it is a configuration flag, not a permission: the command
 * runs next to the database and the signing keys, so whoever can run it already controls the server.
 */
export async function mintDemoToken(
  deps: { users: Users; sessions: Sessions; keys: Keys; id: IdConfig; cfg: TunakoConfig },
  userId: string,
): Promise<string> {
  const { users, sessions, keys, id, cfg } = deps;
  if (!id.seedDemo) {
    throw new Error(
      'token is refused: it signs a person in without any factor, so it exists for demo and development only. Set ID_SEED_DEMO=1 to allow it.',
    );
  }
  const user = await users.mustRow(userId);
  const claims = await users.claims(user.id);
  if (!claims) throw new Error(`${user.id} is not active (status ${user.status}): it cannot hold a token`);
  const sid = await sessions.create(users.db, user.id, { method: 'demo-cli', device: 'ID command line' });
  const { token } = await keys.signJwt(
    { ...claims, sid },
    { issuer: cfg.oidcIssuer, audience: cfg.oidcResource, subject: user.id, ttlSeconds: id.accessTokenTtl },
  );
  return token;
}
