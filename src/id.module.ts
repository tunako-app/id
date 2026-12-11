import { Module } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Access } from './access';
import { AdminController } from './admin.controller';
import { Alerts } from './alerts';
import { Audit } from './audit';
import { Auth } from './auth';
import { AuthController } from './auth.controller';
import { Challenges } from './challenges';
import { Entra } from './entra';
import { Factors } from './factors';
import { ID_CONFIG, loadIdConfig } from './id-config';
import { Domains, OidcClients, ScimTokens } from './integrations';
import { IntegrationsController } from './integrations.controller';
import { Keys } from './keys';
import { Lifecycle } from './lifecycle';
import { MeController } from './me.controller';
import { Notices } from './notices';
import { Oidc } from './oidc/oidc';
import { Passkeys } from './passkeys';
import { PeopleClient, PeopleConsumer } from './people';
import { Policy } from './policy';
import { Privacy } from './privacy';
import { Rights } from './rights';
import { Saml, SamlClientsController, SamlController } from './saml';
import { ScimController } from './scim.controller';
import { Sessions } from './sessions';
import { Settings } from './settings';
import { Teams } from './teams';
import { TeamsController } from './teams.controller';
import { Users } from './users';
import { UsersController } from './users.controller';

@Module({
  controllers: [
    AuthController,
    UsersController,
    MeController,
    TeamsController,
    AdminController,
    IntegrationsController,
    SamlController,
    SamlClientsController,
    ScimController,
  ],
  providers: [
    { provide: ID_CONFIG, inject: [TUNAKO_CONFIG], useFactory: (cfg: TunakoConfig) => loadIdConfig(cfg) },
    Keys,
    Settings,
    Audit,
    Alerts,
    Challenges,
    Sessions,
    Rights,
    Notices,
    Users,
    Teams,
    Policy,
    Factors,
    Passkeys,
    Auth,
    Access,
    Oidc,
    Saml,
    Domains,
    ScimTokens,
    OidcClients,
    Entra,
    PeopleClient,
    PeopleConsumer,
    Privacy,
    Lifecycle,
  ],
  exports: [Users, Teams, Auth, Oidc, Keys, Sessions, Factors, Passkeys, Lifecycle, Settings, Domains],
})
export class IdModule {}
