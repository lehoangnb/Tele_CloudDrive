import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { buildApp } from './app.ts';
import { checkPassword, hashPassword } from './auth.ts';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';

const config = loadConfig();
const [command, ...args] = process.argv.slice(2);

async function resetPassword(username?: string) {
  if (!username) throw new Error('Usage: reset-password <username>   (reads NEW_PASSWORD, or generates one)');
  const password = checkPassword(process.env.NEW_PASSWORD || randomBytes(9).toString('base64url'));
  const db = new Db(path.join(config.dataDir, 'clouddrive.db'));
  const hash = await hashPassword(password);
  const changed = db.run('UPDATE users SET password_hash=?, disabled=0 WHERE username=?', hash, username);
  db.run('DELETE FROM sessions WHERE user_id=(SELECT id FROM users WHERE username=?)', username);
  db.close();
  if (!changed) throw new Error(`No user named "${username}"`);
  console.log(process.env.NEW_PASSWORD ? 'Password updated.' : `New password for ${username}: ${password}`);
}

/** Consistent copy of the database, safe to take while the server is running. */
function backupDb(file?: string) {
  if (!file) throw new Error('Usage: backup-db <file>');
  process.umask(0o077); // the copy contains password hashes and Telegram keys
  const target = path.resolve(file);
  const db = new Db(path.join(config.dataDir, 'clouddrive.db'));
  db.run('VACUUM INTO ?', target);
  db.close();
  console.log(`Database copied to ${target}`);
}

async function serve() {
  const { app } = await buildApp(config);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      // Open downloads must not hold up a restart forever.
      setTimeout(() => process.exit(0), 10_000).unref();
      app.server.closeAllConnections();
      app.close().then(() => process.exit(0), () => process.exit(1));
    });
  }
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`CloudDrive ${config.version} · data in ${config.dataDir}`);
}

async function run() {
  switch (command) {
    case undefined:
      return serve();
    case 'reset-password':
      return resetPassword(args[0]);
    case 'backup-db':
      return backupDb(args[0]);
    case 'version':
      return console.log(config.version);
    default:
      throw new Error(`Unknown command "${command}". Commands: reset-password, backup-db, version`);
  }
}

run().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
