import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Access } from './access';
import { Audit } from './audit';
import { badRequest, notFound } from './common';
import { Factors } from './factors';
import { Passkeys } from './passkeys';
import { Policy } from './policy';
import { Sessions } from './sessions';
import { Users } from './users';

/** The signed-in person's own security: passkeys, password and TOTP, recovery codes, sessions, step-up. */
@Controller('me')
export class MeController {
  constructor(
    private readonly access: Access,
    private readonly users: Users,
    private readonly passkeys: Passkeys,
    private readonly factors: Factors,
    private readonly policy: Policy,
    private readonly sessions: Sessions,
    private readonly audit: Audit,
  ) {}

  @Get()
  async me(@Req() req: Request) {
    const u = await this.access.user(req);
    const { rows } = await this.users.db.query<{ totp_confirmed: boolean }>(
      'SELECT totp_confirmed FROM users WHERE id = $1',
      [u.id],
    );
    return {
      ...this.users.toUser(u),
      passkeyCount: await this.passkeys.count(u.id),
      passwordFallbackAvailable: await this.policy.fallbackAllowed(u.id),
      totpEnabled: rows[0]?.totp_confirmed === true,
    };
  }

  // ---- passkeys ----------------------------------------------------------------------------------

  @Get('passkeys')
  async listPasskeys(@Req() req: Request) {
    return this.passkeys.list((await this.access.user(req)).id);
  }

  @Post('passkeys/registration')
  @HttpCode(200)
  async beginPasskey(@Req() req: Request) {
    return this.passkeys.beginRegistration((await this.access.user(req)).id);
  }

  @Post('passkeys')
  async addPasskey(
    @Req() req: Request,
    @Body() body: { registrationId?: string; credential?: never; name?: string },
  ) {
    const u = await this.access.user(req);
    if (!body?.registrationId || !body.credential)
      throw badRequest('registrationId and credential are required');
    return this.passkeys.finishRegistration(u.id, body.registrationId, body.credential, body.name);
  }

  @Patch('passkeys/:id')
  async renamePasskey(@Req() req: Request, @Param('id') id: string, @Body() body: { name?: string }) {
    return this.passkeys.rename((await this.access.user(req)).id, id, String(body?.name ?? ''));
  }

  @Delete('passkeys/:id')
  @HttpCode(204)
  async deletePasskey(@Req() req: Request, @Param('id') id: string) {
    await this.passkeys.remove((await this.access.user(req)).id, id);
  }

  // ---- password, TOTP, recovery codes ------------------------------------------------------------

  @Put('password')
  @HttpCode(204)
  async setPassword(@Req() req: Request, @Body() body: { currentPassword?: string; newPassword?: string }) {
    await this.factors.setPassword(
      (await this.access.user(req)).id,
      body?.currentPassword,
      String(body?.newPassword ?? ''),
    );
  }

  @Post('totp')
  @HttpCode(200)
  async beginTotp(@Req() req: Request) {
    return this.factors.beginTotp((await this.access.user(req)).id);
  }

  @Post('totp/confirm')
  @HttpCode(204)
  async confirmTotp(@Req() req: Request, @Body() body: { code?: string }) {
    await this.factors.confirmTotp((await this.access.user(req)).id, String(body?.code ?? ''));
  }

  @Delete('totp')
  @HttpCode(204)
  async deleteTotp(@Req() req: Request) {
    await this.factors.deleteTotp((await this.access.user(req)).id);
  }

  @Get('recovery-codes')
  async remaining(@Req() req: Request) {
    return { remaining: await this.factors.remaining((await this.access.user(req)).id) };
  }

  @Post('recovery-codes')
  async regenerate(@Req() req: Request) {
    return { codes: await this.factors.regenerate((await this.access.user(req)).id) };
  }

  // ---- sessions ----------------------------------------------------------------------------------

  @Get('sessions')
  async listSessions(@Req() req: Request) {
    const u = await this.access.user(req);
    return this.sessions.list(u.id, this.access.sid(req));
  }

  @Post('sessions/revoke-others')
  @HttpCode(204)
  async revokeOthers(@Req() req: Request) {
    const u = await this.access.user(req);
    const n = await this.sessions.revokeAll(u.id, this.access.sid(req));
    if (n > 0)
      await this.audit.add(
        null,
        'session-revoked',
        { actorId: u.id, subjectId: u.id },
        { count: n, scope: 'others' },
      );
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  async revokeSession(@Req() req: Request, @Param('id') id: string) {
    const u = await this.access.user(req);
    const own = (await this.sessions.list(u.id)).some((s) => s.id === id);
    // Idempotent for a session that is already gone, but a stranger's session id is just unknown.
    if (!own) {
      const known = await this.users.db.query('SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2', [
        id,
        u.id,
      ]);
      if (!known.rowCount) throw notFound('unknown session');
      return;
    }
    await this.sessions.revokeOne(u.id, id);
    await this.audit.add(
      null,
      'session-revoked',
      { actorId: u.id, subjectId: u.id },
      { sessionId: id.slice(0, 6) },
    );
  }

  @Get('audit')
  async myAudit(@Req() req: Request, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    const u = await this.access.user(req);
    return this.audit.search({ personId: u.id, limit: Number(limit) || undefined, cursor });
  }

  // ---- step-up -----------------------------------------------------------------------------------

  @Post('step-up')
  @HttpCode(200)
  async beginStepUp(@Req() req: Request, @Body() body: { purpose?: string }) {
    return this.passkeys.beginStepUp((await this.access.user(req)).id, String(body?.purpose ?? ''));
  }

  @Post('step-up/verify')
  @HttpCode(200)
  async verifyStepUp(@Req() req: Request, @Body() body: { stepUpId?: string; credential?: never }) {
    const u = await this.access.user(req);
    if (!body?.stepUpId || !body.credential) throw badRequest('stepUpId and credential are required');
    return this.passkeys.finishStepUp(u.id, body.stepUpId, body.credential, this.access.sid(req));
  }
}
