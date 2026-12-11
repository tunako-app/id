import type { Db, TunakoConfig } from '@tunako/nest';
import type { IdConfig } from '../id-config';
import { requestInfo } from '../request-context';
import type { Sessions } from '../sessions';
import { type ClientRow, thirdPartyMetadata, tunakoClients } from './clients';

type Payload = Record<string, unknown> & {
  uid?: string;
  grantId?: string;
  userCode?: string;
  accountId?: string;
};

interface Row {
  payload: Payload;
  consumed_at: Date | null;
}

const epoch = (d: Date) => Math.floor(d.getTime() / 1000);

/**
 * node-oidc-provider's storage adapter, on PostgreSQL (table `oidc_models`): sessions, grants, codes,
 * interactions all survive a restart and are shared by replicas. The `Client` model is not stored there:
 * the Tunako clients come from config and the third-party ones from `oidc_clients`.
 */
export function pgAdapter(deps: { db: Db; sessions: Sessions; cfg: TunakoConfig; id: IdConfig }) {
  const { db, sessions } = deps;
  const tunako = new Map(tunakoClients(deps.cfg, deps.id).map((c) => [c.client_id as string, c]));

  return class PgAdapter {
    constructor(private readonly model: string) {}

    async upsert(id: string, payload: Payload, expiresIn: number): Promise<void> {
      await db.query(
        `INSERT INTO oidc_models (model, id, payload, uid, grant_id, user_code, account_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))
         ON CONFLICT (model, id) DO UPDATE SET payload = $3, uid = $4, grant_id = $5, user_code = $6,
           account_id = $7, expires_at = EXCLUDED.expires_at`,
        [
          this.model,
          id,
          JSON.stringify(payload),
          payload.uid ?? null,
          payload.grantId ?? null,
          payload.userCode ?? null,
          payload.accountId ?? null,
          expiresIn,
        ],
      );
      // The provider saves its session when the person comes back from the sign-in page, with the ID
      // cookie in hand: that is where the two sessions are tied together.
      if (this.model === 'Session' && payload.accountId && payload.uid) {
        const sid = requestInfo.getStore()?.sid;
        if (sid) await sessions.linkOidc(sid, payload.accountId, payload.uid);
      }
    }

    private async one(where: string, arg: string): Promise<Payload | undefined> {
      const { rows } = await db.query<Row>(
        `SELECT payload, consumed_at FROM oidc_models WHERE model = $1 AND ${where} AND (expires_at IS NULL OR expires_at > now())`,
        [this.model, arg],
      );
      const r = rows[0];
      return r ? { ...r.payload, ...(r.consumed_at ? { consumed: epoch(r.consumed_at) } : {}) } : undefined;
    }

    async find(id: string): Promise<Payload | undefined> {
      if (this.model === 'Client') return this.client(id);
      return this.one('id = $2', id);
    }

    private async client(id: string): Promise<Payload | undefined> {
      const t = tunako.get(id);
      if (t) return t as Payload;
      const { rows } = await db.query<ClientRow>('SELECT * FROM oidc_clients WHERE client_id = $1', [id]);
      return rows[0] ? (thirdPartyMetadata(rows[0]) as Payload) : undefined;
    }

    findByUid(uid: string) {
      return this.one('uid = $2', uid);
    }

    findByUserCode(code: string) {
      return this.one('user_code = $2', code);
    }

    async consume(id: string): Promise<void> {
      await db.query('UPDATE oidc_models SET consumed_at = now() WHERE model = $1 AND id = $2', [
        this.model,
        id,
      ]);
    }

    async destroy(id: string): Promise<void> {
      await db.query('DELETE FROM oidc_models WHERE model = $1 AND id = $2', [this.model, id]);
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      await db.query('DELETE FROM oidc_models WHERE grant_id = $1', [grantId]);
    }
  };
}
