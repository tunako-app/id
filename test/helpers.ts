import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { OpenFgaClient } from '@openfga/sdk';
import {
  buildEvent,
  Db,
  type EventType,
  Fga,
  Nats,
  subjectForType,
  TUNAKO_CONFIG,
  type TunakoConfig,
  TunakoModule,
} from '@tunako/nest';
import pg from 'pg';
import { Auth } from '../src/auth';
import { IdCards } from '../src/cards';
import { IdModule } from '../src/id.module';
import { Lifecycle } from '../src/lifecycle';
import { setupApp } from '../src/setup';
import { Users } from '../src/users';
import { SoftAuthenticator } from './soft-authenticator';

// Real PostgreSQL, NATS JetStream and OpenFGA (`npm run stack:services` in the platform). A test owns
// everything it creates: a database, a stream and subject prefix and an OpenFGA store, dropped at the end.
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5132/postgres';
const FGA_URL = process.env.TEST_OPENFGA_URL ?? 'http://127.0.0.1:5180';
// The platform repository: a sibling folder locally, a sub-folder in CI.
const PLATFORM =
  process.env.TUNAKO_PLATFORM_DIR ??
  [join(__dirname, '..', 'platform'), join(__dirname, '..', '..', 'platform')].find((d) =>
    existsSync(join(d, 'stack/openfga/model.json')),
  ) ??
  join(__dirname, '..', '..', 'platform');
const MODEL = JSON.parse(readFileSync(join(PLATFORM, 'stack/openfga/model.json'), 'utf8'), (_k, v) =>
  v === null ? undefined : v,
);

export const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

export interface Res<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

/** The shared infrastructure of one test file: its database, stream and OpenFGA store. */
export async function startInfra() {
  const id = randomBytes(4).toString('hex');
  const dbName = `id_test_${id}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const fgaAdmin = new OpenFgaClient({ apiUrl: FGA_URL });
  const storeName = `id-test-${id}`;
  const storeId = (await fgaAdmin.createStore({ name: storeName })).id;
  await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).writeAuthorizationModel(MODEL);
  return {
    id,
    dbName,
    storeName,
    databaseUrl: ADMIN_URL.replace(/\/postgres$/, `/${dbName}`),
    stream: `TEST_${id}`,
    prefix: `tunakotest${id}`,
    async drop() {
      await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).deleteStore();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

export type Infra = Awaited<ReturnType<typeof startInfra>>;

/** A fake People: answers `GET /api/employees/:id` and `/api/teams/:id` from what the test put in it. */
export async function startPeople() {
  const employees = new Map<string, { name?: string; email?: string }>();
  const teams = new Map<string, { name: string }>();
  const imports: unknown[] = [];
  const server: Server = createServer((req, res) => {
    const m = /^\/api\/(employees|teams)\/([^/]+)$/.exec(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/api/imports') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        imports.push({ body: JSON.parse(raw), auth: req.headers.authorization });
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 'imp-1' }));
      });
      return;
    }
    if (req.method === 'POST' && /^\/api\/imports\/[^/]+\/apply$/.test(req.url ?? '')) {
      res.end(JSON.stringify({ id: 'imp-1', status: 'applied' }));
      return;
    }
    const found = m && (m[1] === 'employees' ? employees : teams).get(m[2]);
    res.statusCode = found ? 200 : 404;
    res.end(JSON.stringify(found ?? { error: 'not found' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    employees,
    teams,
    imports,
    stop: () => new Promise((r) => server.close(r)),
  };
}

export type TestId = Awaited<ReturnType<typeof startId>>;

/** ID as a real HTTP server on a free port, on the infrastructure of `infra`. */
export async function startId(
  infra: Infra,
  opts: { config?: Partial<TunakoConfig>; env?: Record<string, string> } = {},
) {
  const port = await freePort();
  const issuer = `http://localhost:${port}`;
  Object.assign(process.env, {
    ID_TICK_MS: '0',
    OIDC_ALLOW_PRIVATE_FETCH: '1',
    APP_URL_ID: issuer,
    ...opts.env,
  });
  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'id',
        migrationsDir: join(__dirname, '..', 'migrations'),
        cards: IdCards,
        config: {
          databaseUrl: infra.databaseUrl,
          natsStream: infra.stream,
          natsSubjectPrefix: infra.prefix,
          openfgaUrl: FGA_URL,
          openfgaStoreName: infra.storeName,
          oidcIssuer: issuer,
          oidcJwksUrl: `${issuer}/jwks`,
          port,
          relay: false,
          ...opts.config,
        },
      }),
      IdModule,
    ],
  }).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  app.setGlobalPrefix('api');
  setupApp(app);
  await app.listen(port, '127.0.0.1');
  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const nats = app.get(Nats);
  const fga = app.get(Fga);
  const db = new pg.Pool({ connectionString: infra.databaseUrl, max: 2 });

  const self = {
    app: app as INestApplication,
    url: issuer,
    cfg,
    nats,
    fga,
    db,
    get: <T>(token: string | null, path: string, headers: Record<string, string> = {}) =>
      self.call<T>(token, 'GET', path, undefined, headers),
    async call<T = unknown>(
      token: string | null,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<Res<T>> {
      const res = await fetch(`${issuer}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        // not JSON
      }
      return { status: res.status, body: parsed as T, headers: res.headers };
    },
    async publish(event: ReturnType<typeof buildEvent>, msgID = event.id) {
      const { js } = await nats.ready();
      await js.publish(subjectForType(event.type, cfg.natsSubjectPrefix), JSON.stringify(event), { msgID });
    },
    event<T extends EventType>(type: T, subject: string, data: never, actor = 'people') {
      return buildEvent({ org: 'acme', app: type.split('.')[2], type, subject, actor, data });
    },
    /** The durable has handled everything published so far. */
    async drained(durable = 'id-people') {
      const { jsm } = await nats.ready();
      const last = (await jsm.streams.info(cfg.natsStream)).state.last_seq;
      await waitFor(async () => {
        const i = await jsm.consumers.info(cfg.natsStream, durable);
        return i.num_pending === 0 && i.num_ack_pending === 0 && i.delivered.stream_seq >= last;
      });
    },
    outbox: async (type?: string) =>
      (
        await db.query<{
          envelope: { type: string; subject: string; tunakoactor: string; data: Record<string, unknown> };
        }>(`SELECT envelope FROM outbox ${type ? 'WHERE type = $1' : ''} ORDER BY seq`, type ? [type] : [])
      ).rows.map((r) => r.envelope),
    tick: () => app.get(Lifecycle).tick(),
    async stop() {
      await app.close();
      await db.end();
    },
  };
  return self;
}

// ---- signing in, the way a browser does ----------------------------------------------------------

const b64url = (b: Buffer) => b.toString('base64url');
export const RP_ID = 'localhost';

/** A cookie jar and the redirects of an authorization code + PKCE flow, by hand. */
export class Browser {
  jar = new Map<string, string>();
  constructor(
    private readonly t: TestId,
    readonly headers: Record<string, string> = {},
  ) {}

  private cookie = () => [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: { ...(init.headers as Record<string, string>), cookie: this.cookie(), ...this.headers },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === '' || attrs.some((a) => /max-age=0/i.test(a))) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }

  async post<T = Record<string, unknown>>(path: string, body: unknown): Promise<Res<T>> {
    const res = await this.fetch(`${this.t.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T, headers: res.headers };
  }

  /** Starts the flow for `clientId`: returns the sign-in `uid` and the PKCE verifier. */
  async authorize(clientId = 'id-web', redirect = `${this.t.url}/callback`) {
    const verifier = b64url(randomBytes(32));
    const url = new URL(`${this.t.url}/auth`);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      response_type: 'code',
      scope: 'openid profile email',
      resource: this.t.cfg.oidcResource,
      state: 'xyz',
      code_challenge: b64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
    }).toString();
    const { location } = await this.follow(await this.fetch(url.toString()), url.toString(), redirect);
    return { verifier, clientId, redirect, location };
  }

  /** Follows redirects by hand until one leaves for `stopAt` (a callback nothing listens on) or a page. */
  async follow(res: Response, from: string, stopAt: string): Promise<{ location: string; res: Response }> {
    for (let i = 0; i < 12; i++) {
      if (res.status < 300 || res.status > 399) return { location: from, res };
      const next = new URL(res.headers.get('location') as string, from).toString();
      if (next.startsWith(stopAt) || next.includes('/sign-in')) return { location: next, res };
      from = next;
      res = await this.fetch(next);
    }
    throw new Error('too many redirects');
  }

  async exchange(code: string, verifier: string, clientId: string, redirect: string, secret?: string) {
    const res = await fetch(`${this.t.url}/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(secret
          ? { authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}` }
          : {}),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
        resource: this.t.cfg.oidcResource,
      }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  }

  /** From the `redirectTo` a sign-in step answered: the resume URL, then the code, then the token. */
  async tokenFrom(
    redirectTo: string,
    flow: { verifier: string; clientId: string; redirect: string },
    secret?: string,
  ) {
    const first = new URL(redirectTo, this.t.url).toString();
    const { location } = await this.follow(await this.fetch(first), first, flow.redirect);
    const cb = new URL(location);
    const code = cb.searchParams.get('code');
    if (!code) throw new Error(`no code in ${location}`);
    return this.exchange(code, flow.verifier, flow.clientId, flow.redirect, secret);
  }

  /** Full sign-in with a passkey. Returns the token response. */
  async signInWithPasskey(soft: SoftAuthenticator, clientId = 'id-web', redirect?: string, secret?: string) {
    const flow = await this.authorize(clientId, redirect);
    const uid = new URL(flow.location).searchParams.get('uid');
    const opts = await this.post<{ challengeId: string; options: { challenge: string } }>(
      '/api/auth/passkey/options',
      {},
    );
    const verify = await this.post<{ redirectTo: string | null; next: string | null }>(
      '/api/auth/passkey/verify',
      {
        challengeId: opts.body.challengeId,
        credential: soft.assert(opts.body.options),
        uid,
      },
    );
    if (verify.status !== 200)
      throw new Error(`passkey sign-in refused: ${verify.status} ${JSON.stringify(verify.body)}`);
    return this.tokenFrom(verify.body.redirectTo as string, flow, secret);
  }
}

/**
 * A person who can sign in with a passkey: the account is made as the bootstrap admin, or by People's
 * path, then an invitation link is redeemed and a software passkey registered through the wizard API.
 */
export async function enrol(t: TestId, userId: string) {
  const link = await t.app.get(Auth).createEnrolment(userId, 'invite');
  const token = new URL(link).searchParams.get('token');
  const browser = new Browser(t);
  const redeem = await browser.post('/api/auth/redeem', { token });
  if (redeem.status !== 200) throw new Error(`redeem failed: ${redeem.status}`);
  const soft = new SoftAuthenticator(RP_ID, t.url);
  const begin = await browser.post<{
    registrationId: string;
    options: { challenge: string; user: { id: string } };
  }>('/api/auth/enrol/options', {});
  const done = await browser.post('/api/auth/enrol/verify', {
    registrationId: begin.body.registrationId,
    credential: soft.register(begin.body.options),
    name: 'Test laptop',
  });
  if (done.status !== 201)
    throw new Error(`registration failed: ${done.status} ${JSON.stringify(done.body)}`);
  await browser.post('/api/auth/sign-out', {});
  return { soft, browser };
}

/** An admin with a token: the bootstrap path, then a real sign-in through the OIDC flow. */
export async function adminWithToken(t: TestId, name = 'Alice Martin', email = 'alice@acme.example') {
  const user = await t.app.get(Users).createManual(null, { kind: 'admin', name, email });
  const { soft } = await enrol(t, user.id);
  const fresh = new Browser(t);
  const token = (await fresh.signInWithPasskey(soft)).body.access_token;
  return { user, soft, token, browser: fresh };
}

/** An account made the way People's call makes it, with a working passkey and a bearer token. */
export async function person(t: TestId, name: string, email: string, startDate = '2026-01-01') {
  const users = t.app.get(Users);
  const after: Array<() => Promise<unknown>> = [];
  const { user } = await t.app.get(Db).tx((c) =>
    users.fromEmployee(
      c,
      {
        employeeUrn: `urn:tunako:acme:people:employee:${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        name,
        email,
        startDate,
      },
      'test',
      after,
    ),
  );
  for (const f of after) await f();
  const { soft } = await enrol(t, user.id);
  const token = (await new Browser(t).signInWithPasskey(soft)).body.access_token;
  return { user, soft, token };
}
