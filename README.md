<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="Tunako ID" src=".github/assets/logo.svg" height="48">
  </picture>
</p>

**One account for every app.** Tunako ID is one of the sixteen apps of [Tunako](https://tunako-app.github.io/landing/), a suite of business apps with one account, one look, and links between the apps instead of copies, made by the team behind [Invoicerr](https://invoicerr.app).

> [!NOTE]
> Tunako ID runs against the platform stack, version `2026.12.0`. Kerberos sign-in from a domain-joined computer is V2 and is not built.

## What works now

- **Single sign-on for every app.** An OpenID Connect provider (authorization code with PKCE, discovery, `/jwks`, single logout with back-channel logout). Access tokens are short RS256 JWTs for the audience `urn:tunako:api` with the claims `sub`, `name`, `email`, `org`, `role`, `kind`, `app_roles` and `sid`: exactly what `@tunako/nest`'s guard checks. The apps' SPAs (`chat-web`, `tasks-web`, `drive-web`, `people-web`, `home-web`, `id-web`, ...) and a command-line client are declared from config, public clients with no secret.
- **Passkeys first.** WebAuthn registration and sign-in (`@simplewebauthn/server`), several passkeys per person, security keys, the first-passkey assistant, a passkey from another device. Password (argon2id) plus TOTP is the fallback, on by default, switchable off for everybody or per group. Ten recovery codes, one-time and hashed.
- **Step-up.** `POST /api/me/step-up` asks for a fresh passkey and returns a five minute token with the claim `step_up`.
- **Sessions, policies, protection.** Live sessions listed and revoked one by one, all but this one, or by an admin; a session duration; lock after repeated failures; allowed countries; alerts for an unusual country, repeated failures and a "this was not me" link.
- **People is the source of accounts.** ID consumes `people.employee.joined | updated | team.changed | left` and `people.team.*`: accounts are created (planned until their start date), updated, moved between groups and disabled at the moment People gives, idempotently, and ID answers with `id.lifecycle.reported`. The only accounts made by hand are the bootstrap admin (`npm run bootstrap-admin`) and service accounts.
- **Groups.** Automatic groups mirror People teams (same id); manual groups are the admin's. Both are OpenFGA `team` objects. A group can give roles in apps, put in the token as `app_roles`.
- **Integrations.** SCIM 2.0 (Users and Groups) with tokens, third-party OIDC clients, SAML 2.0 identity provider with signed assertions, mail domains and aliases, the Entra coexistence settings and cut-over.
- **Security operations.** Account recovery (passkeys reset with a one-hour link), the compromised-account action, an audit log kept 12 months by default, `/api/todo` for Home, cards for users and teams, security notices (`id.security.notice`) for Mail.
- **The console and the account pages**, in French, as the mockups draw them: sign-in, first passkey, my account security, users, user file, groups, sources and sync, policies, audit log, and their narrow-screen layouts.

Everything lives in PostgreSQL: accounts, factors, sessions, the OIDC state, the signing keys (generated once at the first start), the policy and the audit log. Nothing is kept in memory, so a restart signs nobody out and tokens stay valid.

### Why node-oidc-provider, not better-auth

better-auth was evaluated first. Its OAuth/OIDC provider is a plugin on top of better-auth's own user, session and account tables: `sub` has to be our directory's id, accounts are created and disabled by People's events (not by sign-up), the access token carries our claims and `sid`, sessions are listed and revoked by admins and tied to back-channel logout, and sign-in is passkeys then TOTP with our own lock and country rules. Each of those means working around the library's model. `node-oidc-provider` is the opposite: a certified OIDC engine that knows nothing about people. It takes our `findAccount`, our storage adapter (PostgreSQL), our claims and our interaction pages, and gives code + PKCE, JWT access tokens by resource, discovery, JWKS and logout. ID mounts it in NestJS and owns everything else (accounts, factors, sessions, policy, SCIM, SAML) in plain SQL. A future Kerberos method is one more way to finish the interaction.

## Run it locally

You need Node 22.22+ or 24.15+, Docker, and the [platform](https://github.com/tunako-app/platform) next to this repository.

```sh
# the shared services: PostgreSQL :5132, NATS :5122, OpenFGA :5180
cd ../platform && npm ci && npm run stack:services && npm run seed && cd ../id

npm install
npm run build
ID_ADMIN_EMAIL=you@example.org ID_ADMIN_NAME="Your Name" npm run bootstrap-admin   # prints a link to create your passkey
ID_SEED_DEMO=1 npm run seed                                                         # optional: alice, bob, carol
npm start                                                                           # http://localhost:5100
```

`npm run dev:web` serves the SPA on :5173 against the running server. `npm run enrol -- <user>` is `node dist/cli.js enrol <user>`: it prints a one-hour link to create a passkey (an invitation or a recovery), because ID sends no mail itself.

`node dist/cli.js token <user>` prints an access token for an active account, signed by ID like a real one (same issuer, key, audience and claims, plus a real `sid`). It skips every sign-in factor, so it refuses to run unless `ID_SEED_DEMO=1`; it is meant for demo data and scripts, and whoever can run it already controls the database and the keys. `platform/e2e`'s `npm run demo` uses it.

A token for a demo user, through the real code + PKCE flow (password and TOTP, demo only; the seed generates them and writes them to the gitignored `.demo-credentials.json`, or set `DEMO_PASSWORD` and `DEMO_TOTP_SECRET`):

```sh
node scripts/token.mjs alice            # the access token
node scripts/token.mjs alice --json
```

## Configuration

| Variable | Default | What it is |
| --- | --- | --- |
| `PORT`, `HOST` | `5100`, `127.0.0.1` | Where the server listens (`HOST=0.0.0.0` in a container) |
| `OIDC_ISSUER` | `http://localhost:5100` | The public issuer, the `iss` of every token; WebAuthn's relying party id is its host |
| `DATABASE_URL` | `postgres://postgres@127.0.0.1:5132/id` | ID's database |
| `NATS_URL`, `OPENFGA_URL` | stack defaults | Events and rights |
| `TUNAKO_ORG` | `acme` | The organization slug in every URN |
| `TUNAKO_APPS` | all | Which apps are enabled (decides which `app_roles` reach the tokens) |
| `APP_URL_<APP>` | `http://localhost:<port>` | The public URL of each app (redirect URIs of the apps' clients) |
| `OIDC_WEB_CLIENTS` | `chat,tasks,drive,people,home,id` | Apps declared as `<app>-web` public clients, on top of the enabled ones |
| `ID_ORG_NAME` | the slug | The company name on the sign-in page |
| `ID_ADMIN_ID`, `ID_ADMIN_NAME`, `ID_ADMIN_EMAIL` | none | The first admin, made by `bootstrap-admin` when there is none |
| `ID_SEED_DEMO` | off | `1` lets `npm run seed` create the demo accounts |
| `ACCESS_TOKEN_TTL` | `3600` | Seconds an access token lives |
| `ID_TICK_MS` | `30000` | The clock that activates planned accounts, applies departures, expires guests; `0` turns it off |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS`, `WEBAUTHN_RP_NAME` | from the issuer | Override when the sign-in page is served elsewhere than the issuer |
| `COUNTRY_HEADERS` | `cf-ipcountry,x-vercel-ip-country,x-country-code` | Request headers a reverse proxy sets with the visitor's country (the policy and the alerts need it) |
| `TRUST_PROXY` | off | Express `trust proxy`, for the client address behind a proxy |
| `OIDC_ALLOW_PRIVATE_FETCH` | off | Let back-channel logout call private and loopback addresses (labs only) |
| `ENTRA_LOGIN_URL`, `ENTRA_GRAPH_URL` | Microsoft's | Where the Entra sync reads from |
| `OUTBOX_RELAY` | on | `off` stops publishing events (tests) |

## Tests

```sh
npm test      # vitest against the running shared services, each file on its own database, stream and OpenFGA store
npm run lint  # biome ci
```

The tests sign in through the real flow with a software WebAuthn authenticator, check the issued tokens with the kit's guard, and cover passkeys, step-up, password and TOTP, recovery codes, sessions, People events, groups, SCIM, SAML, Entra, audit and key persistence.

## What it replaces

Entra ID, Okta.

## Image

Pushing a tag `v*` (for example `git tag v2026.12.1 && git push origin v2026.12.1`) runs `.github/workflows/release.yml`,
which publishes `ghcr.io/tunako-app/id:<version>` and `:latest` for `linux/amd64` and `linux/arm64`, with a provenance
attestation. The image listens on port 5100.

## How it fits in the suite

- One account for every app, through [Tunako ID](https://github.com/tunako-app/id).
- One look, from the [Tunako brand](https://github.com/tunako-app/brand): the same type, colours and components in every app.
- Links instead of copies: what ID shares with another app is a link to the original, not a duplicate.

## The mark

<img src=".github/assets/mark.svg" width="64" height="64" alt="">

The photo on the badge. Every Tunako app cuts the same rounded plane along the same two faults, and the piece that says what the app does takes its family colour, here the Run family. The logos come from the [brand repository](https://github.com/tunako-app/brand).

## The sixteen apps

| | App | What it is |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/tunako-app/chat/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Chat](https://github.com/tunako-app/chat) | Team chat and video calls. |
| <img src="https://raw.githubusercontent.com/tunako-app/mail/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Mail](https://github.com/tunako-app/mail) | Mail, calendars, contacts and booking pages. |
| <img src="https://raw.githubusercontent.com/tunako-app/crm/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako CRM](https://github.com/tunako-app/crm) | Client accounts, contacts and the sales pipeline. |
| <img src="https://raw.githubusercontent.com/tunako-app/ai/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako AI](https://github.com/tunako-app/ai) | One AI chat for the whole company. |
| <img src="https://raw.githubusercontent.com/tunako-app/docs/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Docs](https://github.com/tunako-app/docs) | Documents, spreadsheets and presentations. |
| <img src="https://raw.githubusercontent.com/tunako-app/notes/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Notes](https://github.com/tunako-app/notes) | Collaborative pages, wiki and notes. |
| <img src="https://raw.githubusercontent.com/tunako-app/drive/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Drive](https://github.com/tunako-app/drive) | File storage, sharing and archiving. |
| <img src="https://raw.githubusercontent.com/tunako-app/tasks/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Tasks](https://github.com/tunako-app/tasks) | Tasks and projects. |
| <img src="https://raw.githubusercontent.com/tunako-app/forms/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Forms](https://github.com/tunako-app/forms) | Internal and public forms and surveys. |
| <img src="https://raw.githubusercontent.com/tunako-app/home/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Home](https://github.com/tunako-app/home) | The start page that links every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/expenses/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Expenses](https://github.com/tunako-app/expenses) | Expense reports. |
| <img src="https://raw.githubusercontent.com/tunako-app/people/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako People](https://github.com/tunako-app/people) | Simple HR. |
| <img src="https://raw.githubusercontent.com/tunako-app/vault/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Vault](https://github.com/tunako-app/vault) | A password manager for teams. |
| <img src="https://raw.githubusercontent.com/tunako-app/id/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako ID](https://github.com/tunako-app/id) | One account for every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/devices/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Devices](https://github.com/tunako-app/devices) | Company computers, set up and signed in with Tunako ID. |
| <img src="https://raw.githubusercontent.com/tunako-app/sign/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Sign](https://github.com/tunako-app/sign) | Electronic signature of documents. |

## Licence

Tunako ID is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). The Tunako name and logos are not licensed for reuse.
