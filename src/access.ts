import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { AuthUser } from '@tunako/nest';
import type { Request } from 'express';
import { forbidden } from './common';
import { Rights } from './rights';
import { Sessions } from './sessions';
import { type UserRow, Users } from './users';

// The kit's guard has verified the token and put its claims in `req.user`: nothing is decoded by hand here.
type Req = Request & { user?: AuthUser };

/**
 * Who is calling. The kit's guard has already verified the token's signature, issuer and audience; this
 * looks the person up (a disabled account is refused at once, whatever the token still says), checks the
 * session the token came from is alive, and answers the admin and hr questions.
 */
@Injectable()
export class Access {
  constructor(
    private readonly users: Users,
    private readonly sessions: Sessions,
    private readonly rights: Rights,
  ) {}

  /** The `sid` of the token: the session of this very request. */
  sid(req: Req): string | undefined {
    return req.user?.sid;
  }

  async user(req: Req): Promise<UserRow> {
    const claims = req.user;
    if (!claims) throw new UnauthorizedException('missing bearer token');
    // A step-up token is for the apps: ID's own API wants an ordinary token.
    if (claims.step_up) throw new UnauthorizedException('a step-up token does not open this API');
    const u = await this.users.row(claims.id);
    if (u?.status !== 'active') throw new UnauthorizedException('the account is not active');
    // ID's own check stays: it reads the sessions table, not the guard's event-fed memory.
    if (claims.sid && !(await this.sessions.live(claims.sid))) {
      throw new UnauthorizedException('the session has ended');
    }
    return u;
  }

  async admin(req: Req): Promise<UserRow> {
    const u = await this.user(req);
    if (u.role !== 'admin') throw forbidden('not an admin');
    return u;
  }

  /** `hr` is a People role, an OpenFGA tuple; an admin may do what hr does. */
  async hrOrAdmin(req: Req): Promise<UserRow> {
    const u = await this.user(req);
    if (u.role !== 'admin' && !(await this.rights.isHr(u.id))) throw forbidden('not hr or admin');
    return u;
  }
}
