import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { AppModule } from './app.module';
import { Auth } from './auth';
import { mintDemoToken } from './demo-token';
import { ID_CONFIG, type IdConfig } from './id-config';
import { Keys } from './keys';
import { seedDemo } from './seed';
import { Sessions } from './sessions';
import { Teams } from './teams';
import { Users } from './users';

/**
 * The commands of ID, run once and not as a server:
 *   bootstrap-admin   creates the first admin from ID_ADMIN_EMAIL / ID_ADMIN_NAME (the only account that has
 *                     no People record, apart from service accounts); does nothing when an admin exists
 *   enrol <user>      prints a one-hour link to create a passkey (an invitation, or a recovery)
 *   seed              creates the demo organization's accounts, only when ID_SEED_DEMO=1
 *   token <user>      prints an access token for an active account, only when ID_SEED_DEMO=1 (demo and
 *                     development: it skips every sign-in factor). Whoever can run this command already has
 *                     the database and the signing keys, so it grants nothing they did not hold
 */
const [command, ...args] = process.argv.slice(2);

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const out = (s: string) => process.stdout.write(`${s}\n`);
  try {
    const users = app.get(Users);
    const auth = app.get(Auth);
    const id = app.get<IdConfig>(ID_CONFIG);
    const db = app.get(Db);
    if (command === 'bootstrap-admin') {
      const exists = await db.query("SELECT 1 FROM users WHERE kind = 'admin' LIMIT 1");
      if (exists.rowCount) return out('an admin already exists: nothing to do');
      if (!id.admin.email || !id.admin.name) {
        // Not fatal: an install that provisions its admins another way must still start.
        return out(
          'no admin yet and ID_ADMIN_EMAIL / ID_ADMIN_NAME are not set: nobody can open the console',
        );
      }
      const admin = await users.createManual(null, {
        kind: 'admin',
        id: id.admin.id,
        name: id.admin.name,
        email: id.admin.email,
      });
      out(
        `admin ${admin.id} created. Open this link to create a passkey:\n${await auth.createEnrolment(admin.id, 'invite')}`,
      );
    } else if (command === 'enrol') {
      const user = await users.mustRow(args[0] ?? '');
      out(await auth.createEnrolment(user.id, args[1] === 'invite' ? 'invite' : 'reset'));
    } else if (command === 'seed') {
      if (!id.seedDemo) return out('skipped: set ID_SEED_DEMO=1 to create the demo accounts');
      await seedDemo(app.get(Teams), users, db, out);
    } else if (command === 'token') {
      const sessions = app.get(Sessions);
      const keys = app.get(Keys);
      const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
      // The one line on stdout is the token: scripts read it as is.
      out(await mintDemoToken({ users, sessions, keys, id, cfg }, args[0] ?? ''));
    } else {
      throw new Error('usage: cli <bootstrap-admin | enrol <user> | seed | token <user>>');
    }
    // The events written by the command leave before the process does.
    await app.get(Outbox).relayOnce();
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(1);
});
