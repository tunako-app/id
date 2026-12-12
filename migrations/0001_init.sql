-- Tunako ID. Everything a restart must not lose lives here: accounts, factors, sessions, OIDC state,
-- signing keys, policy, audit. No state is kept in memory.

CREATE TABLE users (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  kind text NOT NULL DEFAULT 'person' CHECK (kind IN ('person', 'admin', 'service', 'guest')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('planned', 'active', 'disabled')),
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  disabled_reason text CHECK (disabled_reason IN ('suspended', 'compromised', 'departed', 'expired', 'admin')),
  disabled_at timestamptz,
  employee_urn text UNIQUE,
  owner_id text,
  sponsor_id text,
  starts_at timestamptz,
  expires_at timestamptz,
  -- A scheduled departure: the account is disabled when this moment comes (People gave it).
  disable_at timestamptz,
  last_sign_in_at timestamptz,
  locale text NOT NULL DEFAULT 'fr',
  timezone text NOT NULL DEFAULT 'Europe/Paris',
  password_hash text,
  totp_secret text,
  totp_confirmed boolean NOT NULL DEFAULT false,
  -- The last TOTP time step accepted: a code works once.
  totp_last_step bigint NOT NULL DEFAULT 0,
  passkey_prompt_skipped boolean NOT NULL DEFAULT false,
  failed_sign_ins integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  password_changed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE user_aliases (
  address text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE teams (
  id text PRIMARY KEY,
  name text NOT NULL,
  origin text NOT NULL DEFAULT 'manual' CHECK (origin IN ('people', 'manual')),
  people_team_urn text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX teams_name_key ON teams (lower(name));

-- The members of a team. OpenFGA holds the same fact for the other apps; this table is what ID itself
-- reads (tokens, lists), so a slow OpenFGA never blocks a sign-in.
CREATE TABLE team_members (
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (team_id, user_id)
);

CREATE TABLE team_app_roles (
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  app text NOT NULL,
  role text NOT NULL,
  PRIMARY KEY (team_id, app, role)
);

-- A person's People teams before the account exists (joined and team.created can arrive in any order).
CREATE TABLE pending_memberships (
  employee_urn text NOT NULL,
  team_id text NOT NULL,
  PRIMARY KEY (employee_urn, team_id)
);

CREATE TABLE passkeys (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'synced' CHECK (kind IN ('platform', 'security-key', 'synced')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX passkeys_user ON passkeys (user_id);

CREATE TABLE recovery_codes (
  id bigserial PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  hash text NOT NULL,
  used_at timestamptz
);
CREATE INDEX recovery_codes_user ON recovery_codes (user_id);

-- Short-lived WebAuthn challenges, password-then-TOTP steps and similar one-shot values.
CREATE TABLE challenges (
  id text PRIMARY KEY,
  kind text NOT NULL,
  user_id text,
  data jsonb NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL
);

-- Invitation and re-enrolment links. Only the hash of the token is stored.
CREATE TABLE enrolments (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('invite', 'reset')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

-- A sign-in at ID. Its id is the `sid` claim of the access tokens it leads to.
CREATE TABLE sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  oidc_uid text,
  method text NOT NULL DEFAULT 'passkey',
  device text,
  country text,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_oidc ON sessions (oidc_uid);

-- node-oidc-provider's storage (sessions, grants, codes, tokens, interactions).
CREATE TABLE oidc_models (
  model text NOT NULL,
  id text NOT NULL,
  payload jsonb NOT NULL,
  uid text,
  grant_id text,
  user_code text,
  account_id text,
  expires_at timestamptz,
  consumed_at timestamptz,
  PRIMARY KEY (model, id)
);
CREATE INDEX oidc_models_uid ON oidc_models (uid);
CREATE INDEX oidc_models_grant ON oidc_models (grant_id);
CREATE INDEX oidc_models_account ON oidc_models (account_id);
CREATE INDEX oidc_models_expires ON oidc_models (expires_at);

-- Generated once, at the first start: the RS256 signing key, the SAML certificate, the cookie keys.
CREATE TABLE keys (
  kid text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('oidc', 'saml', 'cookie')),
  alg text NOT NULL,
  public_jwk jsonb,
  private_jwk jsonb,
  cert_pem text,
  private_pem text,
  secret text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL,
  actor_id text,
  subject_id text,
  country text,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_at ON audit_events (at DESC, id DESC);
CREATE INDEX audit_actor ON audit_events (actor_id);
CREATE INDEX audit_subject ON audit_events (subject_id);
CREATE INDEX audit_type ON audit_events (type);

CREATE TABLE security_alerts (
  id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN
    ('unusual-country', 'repeated-failures', 'account-to-disable', 'no-second-device', 'guest-expiring')),
  user_id text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  dismissed_at timestamptz
);

CREATE TABLE scim_tokens (
  id text PRIMARY KEY,
  name text NOT NULL,
  hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text,
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz
);

-- Third-party OIDC applications. The Tunako apps are declared in code, from the config, not here.
CREATE TABLE oidc_clients (
  client_id text PRIMARY KEY,
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  post_logout_redirect_uris text[] NOT NULL DEFAULT '{}',
  scopes text[] NOT NULL DEFAULT '{openid,profile,email}',
  backchannel_logout_uri text,
  confidential boolean NOT NULL DEFAULT true,
  -- node-oidc-provider compares the secret it is given with the stored one, so it has to be readable.
  client_secret text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE saml_clients (
  id text PRIMARY KEY,
  name text NOT NULL,
  entity_id text NOT NULL UNIQUE,
  acs_url text NOT NULL,
  slo_url text,
  metadata_xml text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE domains (
  id text PRIMARY KEY,
  name text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified')),
  verification_value text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
