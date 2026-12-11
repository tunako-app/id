import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Db } from '@tunako/nest';
import type { Request, Response } from 'express';
import { Access } from './access';
import { Auth } from './auth';
import { badRequest, forbidden } from './common';
import { Sessions } from './sessions';
import { type After, type EmployeeAccount, runAfter, Users } from './users';

@Controller('users')
export class UsersController {
  constructor(
    private readonly access: Access,
    private readonly users: Users,
    private readonly auth: Auth,
    private readonly sessions: Sessions,
    private readonly db: Db,
  ) {}

  @Get()
  async list(
    @Req() req: Request,
    @Query('q') q?: string,
    @Query('status') status?: string,
    @Query('kind') kind?: string,
  ) {
    const me = await this.access.user(req);
    if (status && status !== 'active' && me.role !== 'admin') throw forbidden('status needs the admin role');
    if (status && !['active', 'planned', 'disabled', 'all'].includes(status))
      throw badRequest('invalid status');
    return this.users.list({ q, status, kind });
  }

  @Post()
  async create(@Req() req: Request, @Body() body: Record<string, string>) {
    const me = await this.access.admin(req);
    const user = await this.users.createManual(me.id, body ?? {});
    // The first admin gets a link to create their passkey. ID has no mail: it is logged (and `npm run enrol` prints one).
    if (user.kind === 'admin') await this.auth.createEnrolment(user.id, 'invite');
    return user;
  }

  @Post('from-employee')
  async fromEmployee(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: EmployeeAccount,
  ) {
    const me = await this.access.hrOrAdmin(req);
    for (const f of ['employeeUrn', 'name', 'email', 'startDate'] as const) {
      if (!body?.[f] || typeof body[f] !== 'string') throw badRequest(`${f} is required`);
    }
    if (!/^[^@\s]+@[^@\s]+$/.test(body.email as string)) throw badRequest('invalid email');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.startDate)) throw badRequest('startDate is a date: YYYY-MM-DD');
    const after: After = [];
    // Only the fields of the contract: no `preferredId` from the outside.
    const { preferredId: _ignored, ...account } = body;
    const { user, created } = await this.db.tx((c) => this.users.fromEmployee(c, account, me.id, after));
    await runAfter(after);
    res.status(created ? 201 : 200);
    return this.users.toUser(user);
  }

  @Get(':id')
  async get(@Req() req: Request, @Param('id') id: string) {
    await this.access.user(req);
    return this.users.toUser(await this.users.mustRow(id));
  }

  @Patch(':id')
  async patch(@Req() req: Request, @Param('id') id: string, @Body() body: Record<string, string>) {
    const me = await this.access.user(req);
    return this.users.update(me, id, body ?? {});
  }

  @Post(':id/disable')
  @HttpCode(200)
  async disable(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body?: { reason?: 'suspended' | 'admin' },
  ) {
    const me = await this.access.admin(req);
    return this.users.disable(me.id, id, body?.reason ?? 'admin');
  }

  @Post(':id/enable')
  @HttpCode(200)
  async enable(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    return this.users.enable(me.id, id);
  }

  @Post(':id/passkeys/reset')
  @HttpCode(204)
  async resetPasskeys(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    await this.users.mustRow(id);
    await this.auth.resetPasskeys(me.id, id);
  }

  @Get(':id/sessions')
  async userSessions(@Req() req: Request, @Param('id') id: string) {
    await this.access.admin(req);
    await this.users.mustRow(id);
    return this.sessions.list(id);
  }

  @Delete(':id/sessions')
  @HttpCode(204)
  async revokeSessions(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    await this.users.mustRow(id);
    const n = await this.sessions.revokeAll(id);
    if (n > 0)
      await this.users.audit.add(null, 'session-revoked', { actorId: me.id, subjectId: id }, { count: n });
  }

  @Post(':id/extend')
  @HttpCode(200)
  async extend(@Req() req: Request, @Param('id') id: string, @Body() body: { expiresAt?: string }) {
    const me = await this.access.admin(req);
    return this.users.extend(me.id, id, String(body?.expiresAt ?? ''));
  }

  @Post(':id/compromised')
  @HttpCode(200)
  async compromised(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    return this.users.compromised(me.id, id);
  }

  @Put(':id/aliases')
  async aliases(@Req() req: Request, @Param('id') id: string, @Body() body: { aliases?: string[] }) {
    const me = await this.access.admin(req);
    if (!Array.isArray(body?.aliases)) throw badRequest('aliases must be a list');
    return this.users.setAliases(me.id, id, body.aliases);
  }
}
