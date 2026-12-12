import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Access } from './access';
import { badRequest } from './common';
import { type AppRole, Teams } from './teams';

@Controller('teams')
export class TeamsController {
  constructor(
    private readonly access: Access,
    private readonly teams: Teams,
  ) {}

  @Get()
  async list(@Req() req: Request, @Query('origin') origin?: string) {
    await this.access.user(req);
    if (origin && origin !== 'people' && origin !== 'manual') throw badRequest('origin is people or manual');
    return this.teams.list(origin);
  }

  @Post()
  async create(@Req() req: Request, @Body() body: { name?: string }) {
    const me = await this.access.admin(req);
    return this.teams.create(me.id, String(body?.name ?? ''));
  }

  @Get(':id')
  async get(@Req() req: Request, @Param('id') id: string) {
    await this.access.user(req);
    return this.teams.get(id);
  }

  @Patch(':id')
  async rename(@Req() req: Request, @Param('id') id: string, @Body() body: { name?: string }) {
    const me = await this.access.admin(req);
    return this.teams.rename(me.id, id, String(body?.name ?? ''));
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Req() req: Request, @Param('id') id: string) {
    const me = await this.access.admin(req);
    await this.teams.remove(me.id, id);
  }

  @Get(':id/members')
  async members(@Req() req: Request, @Param('id') id: string) {
    await this.access.user(req);
    return this.teams.members(id);
  }

  @Put(':id/members/:userId')
  @HttpCode(204)
  async addMember(@Req() req: Request, @Param('id') id: string, @Param('userId') userId: string) {
    const me = await this.access.admin(req);
    await this.teams.addMember(me.id, id, userId);
  }

  @Delete(':id/members/:userId')
  @HttpCode(204)
  async removeMember(@Req() req: Request, @Param('id') id: string, @Param('userId') userId: string) {
    const me = await this.access.admin(req);
    await this.teams.removeMember(me.id, id, userId);
  }

  @Get(':id/app-roles')
  async appRoles(@Req() req: Request, @Param('id') id: string) {
    await this.access.user(req);
    return this.teams.appRoles(id);
  }

  @Put(':id/app-roles')
  async setAppRoles(@Req() req: Request, @Param('id') id: string, @Body() body: AppRole[]) {
    const me = await this.access.admin(req);
    return this.teams.setAppRoles(me.id, id, body);
  }
}
