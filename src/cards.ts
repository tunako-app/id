import { Inject, Injectable } from '@nestjs/common';
import {
  type Card,
  type CardProvider,
  Db,
  MissingRefError,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
} from '@tunako/nest';

/**
 * The card of an ID object. The directory is open to every member of the organization (`GET /api/users`
 * and `/api/teams` say so), so a card needs no further right than a valid token.
 */
@Injectable()
export class IdCards implements CardProvider {
  constructor(
    private readonly db: Db,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async describe(urn: string): Promise<Card> {
    const p = parseUrn(urn);
    const url = `${this.cfg.appUrls.id}/r/${urn}`;
    if (p?.type === 'user') {
      const { rows } = await this.db.query<{ name: string; email: string; status: string; kind: string }>(
        'SELECT name, email, status, kind FROM users WHERE id = $1',
        [p.id],
      );
      if (!rows[0]) throw new MissingRefError();
      return {
        urn,
        app: 'id',
        type: 'user',
        title: rows[0].name,
        subtitle: rows[0].email,
        state: rows[0].status,
        url,
      };
    }
    if (p?.type === 'team') {
      const { rows } = await this.db.query<{ name: string; origin: string; n: string }>(
        `SELECT t.name, t.origin, (SELECT count(*) FROM team_members m WHERE m.team_id = t.id) AS n FROM teams t WHERE t.id = $1`,
        [p.id],
      );
      if (!rows[0]) throw new MissingRefError();
      return {
        urn,
        app: 'id',
        type: 'team',
        title: rows[0].name,
        subtitle: `${rows[0].n} members`,
        state: rows[0].origin === 'people' ? 'automatic' : 'manual',
        url,
      };
    }
    throw new MissingRefError();
  }
}
