import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { Public } from '@tunako/nest';
import type { Request, Response } from 'express';
import { Auth } from './auth';
import { badRequest, forbidden } from './common';
import { Factors } from './factors';
import { ID_CONFIG, type IdConfig } from './id-config';
import { Oidc } from './oidc/oidc';
import { Passkeys } from './passkeys';
import { Policy } from './policy';
import type { UserRow } from './users';

interface Where {
  uid?: string;
  returnTo?: string;
}

/**
 * The sign-in pages' API: public, session-cookie based (the person has no access token yet). Every
 * successful step answers `{ next, redirectTo }`: `welcome` while the person still has to create a
 * passkey, else where the browser goes (the provider's resume URL, or ID's own pages).
 */
@Public()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: Auth,
    private readonly oidc: Oidc,
    private readonly passkeys: Passkeys,
    private readonly factors: Factors,
    private readonly policy: Policy,
    @Inject(ID_CONFIG) private readonly id: IdConfig,
  ) {}

  private safeReturn(to: string | undefined): string | null {
    return to && /^\/(?![/\\])/.test(to) ? to : null;
  }

  private async destination(where: Where, userId: string): Promise<string> {
    if (where.uid) return this.oidc.finish(where.uid, userId);
    return this.safeReturn(where.returnTo) ?? '/account';
  }

  private async signedIn(
    user: UserRow,
    method: 'passkey' | 'password' | 'enrolment',
    where: Where,
    req: Request,
    res: Response,
  ) {
    const { next } = await this.auth.start(user, method, this.auth.client(req), res);
    return { next, redirectTo: next ? null : await this.destination(where, user.id) };
  }

  private async me(req: Request) {
    const cur = await this.auth.current(req);
    if (!cur) throw forbidden('you are not signed in');
    return cur;
  }

  @Get('config')
  async config() {
    const p = await this.policy.get();
    return { orgName: this.id.orgName, passwordFallbackEnabled: p.passwordFallbackEnabled };
  }

  @Get('interaction/:uid')
  interaction(@Param('uid') uid: string) {
    return this.oidc.interactionInfo(uid);
  }

  @Post('passkey/options')
  @HttpCode(200)
  passkeyOptions() {
    return this.passkeys.beginAuthentication();
  }

  @Post('passkey/verify')
  @HttpCode(200)
  async passkeyVerify(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: Where & { challengeId?: string; credential?: AuthenticationResponseJSON },
  ) {
    if (!body?.challengeId || !body.credential) throw badRequest('challengeId and credential are required');
    const user = await this.auth.withPasskey(
      body.challengeId,
      body.credential as never,
      this.auth.client(req),
    );
    return this.signedIn(user, 'passkey', body, req, res);
  }

  @Post('password')
  @HttpCode(200)
  password(@Req() req: Request, @Body() body: { email?: string; password?: string }) {
    return this.auth.withPassword(
      String(body?.email ?? ''),
      String(body?.password ?? ''),
      this.auth.client(req),
    );
  }

  @Post('second-factor')
  @HttpCode(200)
  async secondFactor(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: Where & { challengeId?: string; code?: string; recoveryCode?: string },
  ) {
    const user = await this.auth.withSecondFactor(
      String(body?.challengeId ?? ''),
      { code: body?.code, recoveryCode: body?.recoveryCode },
      this.auth.client(req),
    );
    return this.signedIn(user, 'password', body, req, res);
  }

  /** An invitation or re-enrolment link: the person is let in once, to create their passkey. */
  @Post('redeem')
  @HttpCode(200)
  async redeem(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: Where & { token?: string },
  ) {
    const user = await this.auth.redeem(String(body?.token ?? ''));
    const out = await this.signedIn(user, 'enrolment', body, req, res);
    // A link is for creating a passkey: that is always the next step, even if one exists.
    return { ...out, next: 'welcome' as const, redirectTo: null };
  }

  @Get('session')
  async session(@Req() req: Request) {
    const cur = await this.auth.current(req);
    if (!cur) return { signedIn: false };
    return {
      signedIn: true,
      name: cur.user.name,
      email: cur.user.email,
      passkeyCount: await this.passkeys.count(cur.user.id),
      canSkip: !(await this.policy.get()).secondFactorRequired,
    };
  }

  /** After the first-passkey wizard: carry on to the app that asked. */
  @Post('continue')
  @HttpCode(200)
  async carryOn(@Req() req: Request, @Body() body: Where) {
    const { user } = await this.me(req);
    return { redirectTo: await this.destination(body ?? {}, user.id) };
  }

  @Post('enrol/options')
  @HttpCode(200)
  async enrolOptions(@Req() req: Request) {
    return this.passkeys.beginRegistration((await this.me(req)).user.id);
  }

  @Post('enrol/verify')
  async enrolVerify(
    @Req() req: Request,
    @Body() body: { registrationId?: string; credential?: RegistrationResponseJSON; name?: string },
  ) {
    const { user } = await this.me(req);
    if (!body?.registrationId || !body.credential)
      throw badRequest('registrationId and credential are required');
    return this.passkeys.finishRegistration(user.id, body.registrationId, body.credential, body.name);
  }

  @Post('enrol/recovery-codes')
  async enrolCodes(@Req() req: Request) {
    return { codes: await this.factors.regenerate((await this.me(req)).user.id) };
  }

  @Post('enrol/skip')
  @HttpCode(204)
  async skip(@Req() req: Request) {
    await this.auth.skipPasskeyPrompt((await this.me(req)).user.id);
  }

  @Post('sign-out')
  @HttpCode(204)
  async signOut(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const cur = await this.auth.current(req);
    await this.auth.signOut(cur?.sid, cur?.user.id, res);
  }

  @Post('not-me')
  @HttpCode(204)
  async notMe(@Body() body: { token?: string }) {
    await this.auth.notMe(String(body?.token ?? ''));
  }
}
