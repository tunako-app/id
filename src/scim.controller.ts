import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Public } from '@tunako/nest';
import type { Request, Response } from 'express';
import { ScimTokens } from './integrations';
import { type Team, Teams } from './teams';
import { type User, type UserRow, Users } from './users';

const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';

const scimError = (status: number, detail: string, scimType?: string) =>
  new HttpException(
    { schemas: [ERROR], status: String(status), detail, ...(scimType ? { scimType } : {}) },
    status,
  );

interface PatchOp {
  op: string;
  path?: string;
  value?: unknown;
}

const truthy = (v: unknown) => v === true || String(v).toLowerCase() === 'true';

/**
 * SCIM 2.0 (RFC 7643, 7644) for an external directory (Entra ID, Okta, Google Workspace): the same users
 * and teams as the rest of ID. There is no way to create a person here (People is the source), and a user
 * is never erased: DELETE disables. Authenticated by a long-lived SCIM token, not an OIDC one.
 */
@Public()
@Controller('scim/v2')
export class ScimController {
  constructor(
    private readonly tokens: ScimTokens,
    private readonly users: Users,
    private readonly teams: Teams,
  ) {}

  /** Checks the bearer token; the returned string is the actor written in events and the audit log. */
  private async actor(req: Request): Promise<string> {
    const h = req.headers.authorization ?? '';
    const t = h.startsWith('Bearer ') ? await this.tokens.check(h.slice(7).trim()) : null;
    if (!t) throw scimError(401, 'invalid or expired SCIM token');
    return `scim:${t.name}`;
  }

  private json(res: Response) {
    res.type('application/scim+json');
  }

  private location = (req: Request, path: string) => `${req.protocol}://${req.get('host')}/scim/v2/${path}`;

  private user(req: Request, u: User, teams: Map<string, string>) {
    const [given, ...rest] = u.name.split(' ');
    return {
      schemas: [USER],
      id: u.id,
      userName: u.email,
      name: { formatted: u.name, givenName: given, familyName: rest.join(' ') },
      displayName: u.name,
      emails: [
        { value: u.email, primary: true, type: 'work' },
        ...u.aliases.map((a) => ({ value: a, type: 'other' })),
      ],
      active: u.status !== 'disabled',
      locale: u.locale,
      timezone: u.timezone,
      groups: u.teamIds.map((id) => ({ value: id, display: teams.get(id) ?? id })),
      meta: { resourceType: 'User', location: this.location(req, `Users/${u.id}`) },
    };
  }

  private async teamNames(): Promise<Map<string, string>> {
    return new Map((await this.teams.list()).map((t) => [t.id, t.name]));
  }

  @Get('ServiceProviderConfig')
  async config(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.actor(req);
    this.json(res);
    return {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        { type: 'oauthbearertoken', name: 'SCIM token', description: 'A token created in ID' },
      ],
    };
  }

  // ---- Users -------------------------------------------------------------------------------------

  @Get('Users')
  async listUsers(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('filter') filter?: string,
    @Query('startIndex') startIndex?: string,
    @Query('count') count?: string,
  ) {
    await this.actor(req);
    this.json(res);
    let all = await this.users.list({ status: 'all' });
    if (filter) {
      const m = /^userName\s+eq\s+"([^"]+)"$/i.exec(filter.trim());
      if (!m) throw scimError(400, 'only filter=userName eq "..." is supported', 'invalidFilter');
      all = all.filter((u) => u.email.toLowerCase() === m[1].toLowerCase());
    }
    const start = Math.max(Number(startIndex) || 1, 1);
    const n = Math.min(Math.max(count === undefined ? 100 : Number(count), 0), 200);
    const names = await this.teamNames();
    return {
      schemas: [LIST],
      totalResults: all.length,
      startIndex: start,
      itemsPerPage: Math.min(n, Math.max(all.length - (start - 1), 0)),
      Resources: all.slice(start - 1, start - 1 + n).map((u) => this.user(req, u, names)),
    };
  }

  @Post('Users')
  async createUser(@Req() req: Request) {
    await this.actor(req);
    throw scimError(
      403,
      'a person account is created from a People record: use the People import',
      'mutability',
    );
  }

  private async one(id: string): Promise<UserRow> {
    const u = await this.users.row(id);
    if (!u) throw scimError(404, 'unknown user');
    return u;
  }

  @Get('Users/:id')
  async getUser(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param('id') id: string) {
    await this.actor(req);
    this.json(res);
    return this.user(req, this.users.toUser(await this.one(id)), await this.teamNames());
  }

  /** `active` and the name are all an external directory may change. */
  private async apply(actor: string, id: string, change: { active?: unknown; name?: string }): Promise<void> {
    const u = await this.one(id);
    if (change.name && change.name !== u.name) {
      await this.users.update({ id: actor, role: 'admin' } as UserRow, id, { name: change.name });
    }
    if (change.active !== undefined) {
      const on = truthy(change.active);
      if (on && u.status === 'disabled') await this.users.enable(actor, id);
      if (!on && u.status !== 'disabled') await this.users.disable(actor, id, 'admin');
    }
  }

  @Put('Users/:id')
  async replaceUser(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Body() body: { active?: unknown; displayName?: string; name?: { formatted?: string } },
  ) {
    const actor = await this.actor(req);
    this.json(res);
    await this.apply(actor, id, { active: body?.active, name: body?.name?.formatted ?? body?.displayName });
    return this.user(req, this.users.toUser(await this.one(id)), await this.teamNames());
  }

  @Patch('Users/:id')
  async patchUser(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Body() body: { Operations?: PatchOp[] },
  ) {
    const actor = await this.actor(req);
    this.json(res);
    const change: { active?: unknown; name?: string } = {};
    for (const op of body?.Operations ?? []) {
      const path = (op.path ?? '').toLowerCase();
      const v = op.value as Record<string, unknown> | string | boolean | undefined;
      if (path === 'active') change.active = v;
      else if (path === 'displayname' || path === 'name.formatted') change.name = String(v);
      else if (!path && v && typeof v === 'object') {
        if ('active' in v) change.active = v.active;
        if (typeof v.displayName === 'string') change.name = v.displayName;
        const nm = v.name as { formatted?: string } | undefined;
        if (nm?.formatted) change.name = nm.formatted;
      }
    }
    await this.apply(actor, id, change);
    return this.user(req, this.users.toUser(await this.one(id)), await this.teamNames());
  }

  @Delete('Users/:id')
  @HttpCode(204)
  async deleteUser(@Req() req: Request, @Param('id') id: string) {
    const actor = await this.actor(req);
    await this.one(id);
    await this.users.disable(actor, id, 'admin');
  }

  // ---- Groups ------------------------------------------------------------------------------------

  private async group(req: Request, t: Team) {
    const members = await this.teams.members(t.id);
    return {
      schemas: [GROUP],
      id: t.id,
      displayName: t.name,
      members: members.map((m) => ({ value: m.id, display: m.name })),
      meta: { resourceType: 'Group', location: this.location(req, `Groups/${t.id}`) },
    };
  }

  @Get('Groups')
  async listGroups(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.actor(req);
    this.json(res);
    const all = await this.teams.list();
    return {
      schemas: [LIST],
      totalResults: all.length,
      startIndex: 1,
      itemsPerPage: all.length,
      Resources: await Promise.all(all.map((t) => this.group(req, t))),
    };
  }

  @Post('Groups')
  async createGroup(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: { displayName?: string; members?: Array<{ value: string }> },
  ) {
    const actor = await this.actor(req);
    this.json(res);
    if (!body?.displayName) throw scimError(400, 'displayName is required', 'invalidValue');
    const t = await this.teams.create(actor, body.displayName).catch((e) => {
      throw e instanceof HttpException && e.getStatus() === 409
        ? scimError(409, 'the name is already used', 'uniqueness')
        : e;
    });
    for (const m of body.members ?? []) await this.teams.addMember(actor, t.id, m.value);
    res.status(HttpStatus.CREATED);
    return this.group(req, await this.teams.get(t.id));
  }

  private async team(id: string): Promise<Team> {
    try {
      return await this.teams.get(id);
    } catch {
      throw scimError(404, 'unknown group');
    }
  }

  @Get('Groups/:id')
  async getGroup(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param('id') id: string) {
    await this.actor(req);
    this.json(res);
    return this.group(req, await this.team(id));
  }

  @Patch('Groups/:id')
  async patchGroup(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Body() body: { Operations?: PatchOp[] },
  ) {
    const actor = await this.actor(req);
    this.json(res);
    const t = await this.team(id);
    const guard = <T>(p: Promise<T>) =>
      p.catch((e) => {
        throw e instanceof HttpException && e.getStatus() === 409
          ? scimError(409, 'an automatic group follows People: change the team there', 'mutability')
          : e;
      });
    for (const op of body?.Operations ?? []) {
      const name = op.op.toLowerCase();
      const path = (op.path ?? '').toLowerCase();
      const members = (Array.isArray(op.value) ? op.value : []) as Array<{ value: string }>;
      if (
        path === 'displayname' ||
        (!path && name === 'replace' && (op.value as { displayName?: string })?.displayName)
      ) {
        const dn = path ? String(op.value) : String((op.value as { displayName: string }).displayName);
        await guard(this.teams.rename(actor, t.id, dn));
      } else if (path === 'members' && name !== 'remove') {
        for (const m of members) await guard(this.teams.addMember(actor, t.id, m.value));
      } else if (path.startsWith('members')) {
        // `members[value eq "x"]` (Entra) or `members` with a list.
        const one = /value\s+eq\s+"([^"]+)"/i.exec(op.path ?? '')?.[1];
        for (const uid of one ? [one] : members.map((m) => m.value))
          await guard(this.teams.removeMember(actor, t.id, uid));
      }
    }
    return this.group(req, await this.teams.get(t.id));
  }

  @Delete('Groups/:id')
  @HttpCode(204)
  async deleteGroup(@Req() req: Request, @Param('id') id: string) {
    const actor = await this.actor(req);
    await this.team(id);
    await this.teams.remove(actor, id).catch((e) => {
      throw e instanceof HttpException && e.getStatus() === 409
        ? scimError(409, 'an automatic group goes with its team in People', 'mutability')
        : e;
    });
  }
}
