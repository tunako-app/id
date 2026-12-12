import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminWithToken,
  type Infra,
  person,
  startId,
  startInfra,
  startPeople,
  type TestId,
  waitFor,
} from './helpers';

let infra: Infra;
let t: TestId;
let people: Awaited<ReturnType<typeof startPeople>>;
let admin: Awaited<ReturnType<typeof adminWithToken>>;

const ORG = 'urn:tunako:acme';
const emp = (id: string) => `${ORG}:people:employee:${id}`;
const team = (id: string) => `${ORG}:people:team:${id}`;
const today = () => new Date().toISOString().slice(0, 10);
const days = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  infra = await startInfra();
  people = await startPeople();
  t = await startId(infra, { env: { APP_URL_PEOPLE: people.url } });
  admin = await adminWithToken(t);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await people?.stop();
  await infra?.drop();
});

const joined = (id: string, extra: Record<string, unknown> = {}) =>
  t.event('app.tunako.people.employee.joined', emp(id), {
    employeeUrn: emp(id),
    userId: null,
    name: id,
    jobTitle: 'Accountant',
    teamUrn: null,
    managerId: null,
    startDate: today(),
    email: `${id}@acme.example`,
    type: 'employee',
    refs: [],
    ...extra,
  } as never);

const sync = async () => t.drained('id-people');
const userOf = async (employeeUrn: string) =>
  (
    await t.db.query<{ id: string; status: string; kind: string; disabled_reason: string | null }>(
      'SELECT * FROM users WHERE employee_urn = $1',
      [employeeUrn],
    )
  ).rows;
const types = async (type: string) => (await t.outbox(type)).map((e) => e.data);

describe('People is the source of accounts', () => {
  it('creates the automatic group of a People team, with the same id', async () => {
    await t.publish(
      t.event('app.tunako.people.team.created', team('compta'), {
        teamUrn: team('compta'),
        name: 'Comptabilité',
        parentUrn: null,
        leadId: null,
        refs: [],
      } as never),
    );
    await sync();
    const teams = await t.get<Array<{ id: string; origin: string; peopleTeamUrn: string; urn: string }>>(
      admin.token,
      '/api/teams?origin=people',
    );
    expect(teams.body).toHaveLength(1);
    expect(teams.body[0]).toMatchObject({
      id: 'compta',
      origin: 'people',
      peopleTeamUrn: team('compta'),
      urn: `${ORG}:id:team:compta`,
    });
    const created = await types('app.tunako.id.team.created');
    expect(created.find((d) => d.origin === 'people')).toMatchObject({
      teamUrn: `${ORG}:id:team:compta`,
      peopleTeamUrn: team('compta'),
      name: 'Comptabilité',
    });
  });

  it('joined creates the account, puts it in its groups and reports back', async () => {
    await t.publish(
      joined('karim', { name: 'Karim Haddad', teamUrn: team('compta'), teamUrns: [team('compta')] }),
    );
    await sync();
    const rows = await userOf(emp('karim'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'karim-haddad', status: 'active', kind: 'person' });
    const user = await t.get<{ teamIds: string[]; email: string; employeeUrn: string; urn: string }>(
      admin.token,
      '/api/users/karim-haddad',
    );
    expect(user.body).toMatchObject({
      teamIds: ['compta'],
      email: 'karim@acme.example',
      employeeUrn: emp('karim'),
      urn: `${ORG}:id:user:karim-haddad`,
    });
    expect(await t.fga.check('user:karim-haddad', 'member', 'organization:acme')).toBe(true);
    expect(await t.fga.check('user:karim-haddad', 'member', 'team:compta')).toBe(true);
    const ev = await types('app.tunako.id.user.created');
    expect(ev.find((d) => d.userId === 'karim-haddad')).toMatchObject({
      status: 'active',
      kind: 'person',
      employeeUrn: emp('karim'),
    });
    const added = await types('app.tunako.id.team.member.added');
    expect(added.find((d) => d.userId === 'karim-haddad')).toMatchObject({
      teamUrn: `${ORG}:id:team:compta`,
    });
    const report = (await types('app.tunako.id.lifecycle.reported')).find(
      (d) => d.employeeUrn === emp('karim'),
    );
    expect(report).toMatchObject({ phase: 'arrival', status: 'done', reason: null });
  });

  it('is idempotent: the same person published again (new event id) changes nothing', async () => {
    const before = (await types('app.tunako.id.user.created')).length;
    await t.publish(joined('karim', { name: 'Karim Haddad', teamUrns: [team('compta')] }));
    await t.publish(joined('karim', { name: 'Karim Haddad', teamUrns: [team('compta')] }));
    await sync();
    expect(await userOf(emp('karim'))).toHaveLength(1);
    expect((await types('app.tunako.id.user.created')).length).toBe(before);
    // The very same event id (a double publish) is dropped by the stream and the inbox.
    const e = joined('dup');
    await t.publish(e, 'a');
    await t.publish(e, 'b');
    await sync();
    expect(await userOf(emp('dup'))).toHaveLength(1);
  });

  it('plans an account for a future start date and enables it on that day', async () => {
    await t.publish(joined('lea', { name: 'Léa Fontaine', startDate: days(5), teamUrns: [team('compta')] }));
    await sync();
    const [u] = await userOf(emp('lea'));
    expect(u.status).toBe('planned');
    expect(await t.fga.check(`user:${u.id}`, 'member', 'organization:acme')).toBe(false);
    expect((await types('app.tunako.id.user.created')).find((d) => d.userId === u.id)).toMatchObject({
      status: 'planned',
    });
    await t.tick();
    expect((await userOf(emp('lea')))[0].status).toBe('planned');
    await t.db.query("UPDATE users SET starts_at = now() - interval '1 minute' WHERE id = $1", [u.id]);
    await t.tick();
    expect((await userOf(emp('lea')))[0].status).toBe('active');
    expect((await types('app.tunako.id.user.enabled')).some((d) => d.userId === u.id)).toBe(true);
    expect(await t.fga.check(`user:${u.id}`, 'member', 'organization:acme')).toBe(true);
    expect(await t.fga.check(`user:${u.id}`, 'member', 'team:compta')).toBe(true);
    // Once, not on every tick.
    await t.tick();
    expect((await types('app.tunako.id.user.enabled')).filter((d) => d.userId === u.id)).toHaveLength(1);
  });

  it('a planned account cannot sign in before its start date', async () => {
    await t.publish(joined('futur', { name: 'Fred Futur', startDate: days(3) }));
    await sync();
    const [u] = await userOf(emp('futur'));
    const status = await t.get<{ status: string }>(admin.token, `/api/users/${u.id}`);
    expect(status.body.status).toBe('planned');
    const list = await t.get<Array<{ id: string }>>(admin.token, '/api/users');
    expect(list.body.some((x) => x.id === u.id)).toBe(false);
    const planned = await t.get<Array<{ id: string }>>(admin.token, '/api/users?status=planned');
    expect(planned.body.some((x) => x.id === u.id)).toBe(true);
  });

  it('remembers a person who joined before their team existed', async () => {
    await t.publish(joined('early', { name: 'Early Bird', teamUrns: [team('atelier')] }));
    await sync();
    expect((await t.get<{ teamIds: string[] }>(admin.token, '/api/users/early-bird')).body.teamIds).toEqual(
      [],
    );
    await t.publish(
      t.event('app.tunako.people.team.created', team('atelier'), {
        teamUrn: team('atelier'),
        name: 'Atelier',
        parentUrn: null,
        leadId: null,
        refs: [],
      } as never),
    );
    await sync();
    expect((await t.get<{ teamIds: string[] }>(admin.token, '/api/users/early-bird')).body.teamIds).toEqual([
      'atelier',
    ]);
    expect(await t.fga.check('user:early-bird', 'member', 'team:atelier')).toBe(true);
  });

  it('updated: reads the record in People, keeps the old address as an alias', async () => {
    people.employees.set('karim', { name: 'Karim Haddad-Roux', email: 'karim.roux@acme.example' });
    await t.publish(
      t.event('app.tunako.people.employee.updated', emp('karim'), {
        employeeUrn: emp('karim'),
        changed: ['name', 'email'],
        refs: [],
      } as never),
    );
    await sync();
    const u = await t.get<{ name: string; email: string; aliases: string[] }>(
      admin.token,
      '/api/users/karim-haddad',
    );
    expect(u.body).toMatchObject({
      name: 'Karim Haddad-Roux',
      email: 'karim.roux@acme.example',
      aliases: ['karim@acme.example'],
    });
    const ev = (await types('app.tunako.id.user.updated')).find((d) => d.userId === 'karim-haddad');
    expect(ev?.changed).toEqual(expect.arrayContaining(['name', 'email', 'aliases']));
  });

  it('team.changed moves the person between automatic groups, with events and rights', async () => {
    await t.publish(
      t.event('app.tunako.people.employee.team.changed', emp('karim'), {
        employeeUrn: emp('karim'),
        userId: 'karim-haddad',
        teamUrns: [team('atelier')],
        previousTeamUrns: [team('compta')],
        jobTitle: 'Foreman',
        refs: [],
      } as never),
    );
    await sync();
    expect((await t.get<{ teamIds: string[] }>(admin.token, '/api/users/karim-haddad')).body.teamIds).toEqual(
      ['atelier'],
    );
    expect(await t.fga.check('user:karim-haddad', 'member', 'team:atelier')).toBe(true);
    expect(await t.fga.check('user:karim-haddad', 'member', 'team:compta')).toBe(false);
    expect((await types('app.tunako.id.team.member.removed')).some((d) => d.userId === 'karim-haddad')).toBe(
      true,
    );
  });

  it('a People team renamed or deleted follows', async () => {
    people.teams.set('atelier', { name: 'Atelier et maintenance' });
    await t.publish(
      t.event('app.tunako.people.team.updated', team('atelier'), {
        teamUrn: team('atelier'),
        changed: ['name'],
        refs: [],
      } as never),
    );
    await sync();
    expect((await t.get<{ name: string }>(admin.token, '/api/teams/atelier')).body.name).toBe(
      'Atelier et maintenance',
    );
    expect(
      (await types('app.tunako.id.team.updated')).some((d) => d.teamUrn === `${ORG}:id:team:atelier`),
    ).toBe(true);
    const del = t.event('app.tunako.people.team.deleted' as never, team('atelier'), {} as never);
    await t.publish(del);
    await sync();
    expect((await t.get(admin.token, '/api/teams/atelier')).status).toBe(404);
    expect((await t.outbox('app.tunako.id.team.deleted')).length).toBe(1);
    expect(await t.fga.check('user:karim-haddad', 'member', 'team:atelier')).toBe(false);
  });

  it('left (immediate) disables the account, ends sessions, reports, and cuts the rights', async () => {
    const p = await person(t, 'Leaver Now', 'leaver@acme.example');
    expect(await t.fga.check(`user:${p.user.id}`, 'member', 'organization:acme')).toBe(true);
    const urn = p.user.employee_urn as string;
    const left = t.event('app.tunako.people.employee.left', urn, {
      employeeUrn: urn,
      userId: p.user.id,
      endDate: today(),
      immediate: true,
      refs: [],
    } as never);
    await t.publish(left);
    await sync();
    const [u] = await userOf(urn);
    expect(u).toMatchObject({ status: 'disabled', disabled_reason: 'departed' });
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    expect(await t.fga.check(`user:${p.user.id}`, 'member', 'organization:acme')).toBe(false);
    expect((await types('app.tunako.id.user.disabled')).find((d) => d.userId === p.user.id)).toMatchObject({
      reason: 'departed',
    });
    expect(
      (await types('app.tunako.id.lifecycle.reported')).find(
        (d) => d.employeeUrn === urn && d.phase === 'departure',
      ),
    ).toMatchObject({ status: 'done' });
    // Idempotent: again, nothing new.
    const n = (await t.outbox('app.tunako.id.user.disabled')).length;
    await t.publish(
      t.event('app.tunako.people.employee.left', urn, {
        employeeUrn: urn,
        userId: p.user.id,
        endDate: today(),
        immediate: true,
        refs: [],
      } as never),
    );
    await sync();
    expect((await t.outbox('app.tunako.id.user.disabled')).length).toBe(n);
    // And People owns it: enabling from ID is refused.
    expect((await t.call(admin.token, 'POST', `/api/users/${p.user.id}/enable`)).status).toBe(409);
  });

  it('left (scheduled) disables at the moment People gave, not before', async () => {
    const p = await person(t, 'Leaver Later', 'later@acme.example');
    const urn = p.user.employee_urn as string;
    const endsAt = new Date(Date.now() + 3600_000).toISOString();
    await t.publish(
      t.event('app.tunako.people.employee.left', urn, {
        employeeUrn: urn,
        userId: p.user.id,
        endDate: today(),
        endsAt,
        refs: [],
      } as never),
    );
    await sync();
    await t.tick();
    expect((await userOf(urn))[0].status).toBe('active');
    expect((await t.get(p.token, '/api/me')).status).toBe(200);
    await t.db.query("UPDATE users SET disable_at = now() - interval '1 second' WHERE id = $1", [p.user.id]);
    await t.tick();
    expect((await userOf(urn))[0]).toMatchObject({ status: 'disabled', disabled_reason: 'departed' });
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
    expect(
      (await types('app.tunako.id.lifecycle.reported')).some(
        (d) => d.employeeUrn === urn && d.phase === 'departure' && d.status === 'done',
      ),
    ).toBe(true);
  });

  it('reports a failed arrival when the address belongs to another account', async () => {
    await t.publish(joined('clash', { name: 'Clash Two', email: 'karim.roux@acme.example' }));
    await sync();
    expect(await userOf(emp('clash'))).toHaveLength(0);
    const r = (await types('app.tunako.id.lifecycle.reported')).find((d) => d.employeeUrn === emp('clash'));
    expect(r).toMatchObject({ phase: 'arrival', status: 'failed' });
    expect(String(r?.reason)).toContain('email');
  });

  it('a guest has an end date: the account expires by itself, an admin can extend it', async () => {
    await t.publish(
      joined('guest1', {
        name: 'Gina Guest',
        type: 'guest',
        sponsorId: 'karim',
        endDate: days(1),
        email: 'gina@client.example',
      }),
    );
    await sync();
    const g = await t.get<{ kind: string; sponsorId: string; expiresAt: string; id: string }>(
      admin.token,
      '/api/users/gina-guest',
    );
    expect(g.body).toMatchObject({ kind: 'guest', sponsorId: 'karim' });
    expect(g.body.expiresAt).toBeTruthy();
    expect(
      (await t.get<Array<{ id: string }>>(admin.token, '/api/users?kind=guest')).body.map((x) => x.id),
    ).toContain('gina-guest');
    const soon = (await t.get<Array<{ kind: string; userId: string }>>(admin.token, '/api/security/alerts'))
      .body;
    expect(soon.some((a) => a.kind === 'guest-expiring' && a.userId === 'gina-guest')).toBe(true);
    // Extending: later than today only.
    expect(
      (
        await t.call(admin.token, 'POST', '/api/users/gina-guest/extend', {
          expiresAt: '2020-01-01T00:00:00Z',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.call(admin.token, 'POST', '/api/users/gina-guest/extend', {
          expiresAt: new Date(Date.now() + 40 * 86400_000).toISOString(),
        })
      ).status,
    ).toBe(200);
    await t.db.query("UPDATE users SET expires_at = now() - interval '1 second' WHERE id = 'gina-guest'");
    await t.tick();
    expect((await userOf(emp('guest1')))[0]).toMatchObject({
      status: 'disabled',
      disabled_reason: 'expired',
    });
    expect((await types('app.tunako.id.user.disabled')).find((d) => d.userId === 'gina-guest')).toMatchObject(
      { reason: 'expired' },
    );
  });
});

describe('POST /api/users/from-employee', () => {
  const body = (id: string) => ({
    employeeUrn: emp(id),
    name: `Emp ${id}`,
    email: `${id}@acme.example`,
    startDate: today(),
  });

  it('is idempotent per employeeUrn: 201 then 200, one account, one created event', async () => {
    const first = await t.call<{ id: string }>(admin.token, 'POST', '/api/users/from-employee', body('api1'));
    expect(first.status).toBe(201);
    const second = await t.call<{ id: string }>(
      admin.token,
      'POST',
      '/api/users/from-employee',
      body('api1'),
    );
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(
      (await types('app.tunako.id.user.created')).filter((d) => d.employeeUrn === emp('api1')),
    ).toHaveLength(1);
    expect(
      (await types('app.tunako.id.lifecycle.reported')).filter((d) => d.employeeUrn === emp('api1')),
    ).toHaveLength(1);
  });

  it("needs hr or admin, validates the body and refuses another account's address", async () => {
    const member = await person(t, 'Plain Member', 'plain@acme.example');
    expect((await t.call(member.token, 'POST', '/api/users/from-employee', body('api2'))).status).toBe(403);
    expect((await t.call(admin.token, 'POST', '/api/users/from-employee', { name: 'x' })).status).toBe(400);
    expect(
      (
        await t.call(admin.token, 'POST', '/api/users/from-employee', {
          ...body('api3'),
          email: 'plain@acme.example',
        })
      ).status,
    ).toBe(409);
    // hr is a People role, an OpenFGA tuple: People's service identity has it.
    await t.fga.write([{ user: `user:${member.user.id}`, relation: 'hr', object: 'organization:acme' }]);
    expect((await t.call(member.token, 'POST', '/api/users/from-employee', body('api2'))).status).toBe(201);
  });

  it('never creates a person by hand: POST /api/users is for the admin and service accounts only', async () => {
    const r = await t.call(admin.token, 'POST', '/api/users', {
      kind: 'person',
      name: 'Hand Made',
      email: 'hand@acme.example',
    });
    expect(r.status).toBe(400);
    const svc = await t.call<{ kind: string; ownerId: string }>(admin.token, 'POST', '/api/users', {
      kind: 'service',
      name: 'Invoicerr robot',
      ownerId: admin.user.id,
    });
    expect(svc.status).toBe(201);
    expect(svc.body).toMatchObject({ kind: 'service', ownerId: admin.user.id });
    expect(
      (await t.call(admin.token, 'POST', '/api/users', { kind: 'service', name: 'No owner' })).status,
    ).toBe(400);
    const log = await t.get<{ items: Array<{ type: string }> }>(
      admin.token,
      '/api/audit?type=user-created-manually',
    );
    expect(log.body.items.length).toBeGreaterThanOrEqual(2); // the bootstrap admin and the service account
  });
});

it('waits for the stream: nothing is lost if ID starts after People published', async () => {
  const late = joined('late', { name: 'Late Arrival' });
  await t.publish(late);
  await waitFor(async () => (await userOf(emp('late'))).length === 1);
});

describe('privacy requests from Home', () => {
  const request = (kind: 'access' | 'erasure', userId: string, n: string) =>
    t.event(
      'app.tunako.home.privacy.requested',
      `${ORG}:home:request:${n}`,
      { requestUrn: `${ORG}:home:request:${n}`, kind, subjectUserId: userId, refs: [] } as never,
      'admin',
    );

  it('answers an access request with a summary of what ID holds', async () => {
    const p = await person(t, 'Priv Access', 'privaccess@acme.example');
    await t.publish(request('access', p.user.id, 'r1'));
    await t.drained('id-privacy');
    const r = (await types('app.tunako.id.privacy.reported')).find(
      (d) => d.requestUrn === `${ORG}:home:request:r1`,
    );
    expect(r).toMatchObject({ app: 'id', status: 'done', exportFileUrn: null });
    expect(String(r?.summary)).toContain('privaccess@acme.example');
    expect(String(r?.summary)).toContain('1 passkeys');
  });

  it('erasure disables the account and says it is partial; an unknown person fails', async () => {
    const p = await person(t, 'Priv Erase', 'priverase@acme.example');
    await t.publish(request('erasure', p.user.id, 'r2'));
    await t.publish(request('access', 'ghost', 'r3'));
    await t.drained('id-privacy');
    const all = await types('app.tunako.id.privacy.reported');
    expect(all.find((d) => String(d.requestUrn).endsWith('r2'))).toMatchObject({ status: 'partial' });
    expect(all.find((d) => String(d.requestUrn).endsWith('r3'))).toMatchObject({ status: 'failed' });
    expect((await t.get(p.token, '/api/me')).status).toBe(401);
  });
});
