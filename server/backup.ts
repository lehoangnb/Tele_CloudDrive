import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { createGunzip, gzip } from 'node:zlib';
import type { Ctx } from './context.ts';
import { Db } from './db.ts';
import { ApiError, badRequest } from './errors.ts';
import { newId } from './util.ts';

/*
 * Backup file: "CDBACKUP" | version 1 | encrypted 0/1 | [salt 16 | nonce 12 | tag 16] | gzipped SQLite database.
 * A bare SQLite file, as written by `clouddrive backup-db`, is accepted too.
 */
const MAGIC = Buffer.from('CDBACKUP');
const SQLITE = Buffer.from('SQLite format 3\0');
const MAX_DB = 2 * 1024 ** 3 - 1;

const keyFor = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))),
  );

async function pack(db: Buffer, password: string): Promise<Buffer> {
  const body = await promisify(gzip)(db);
  if (!password) return Buffer.concat([MAGIC, Buffer.from([1, 0]), body]);
  const [salt, nonce] = [randomBytes(16), randomBytes(12)];
  const c = createCipheriv('aes-256-gcm', await keyFor(password, salt), nonce);
  const sealed = Buffer.concat([c.update(body), c.final()]);
  return Buffer.concat([MAGIC, Buffer.from([1, 1]), salt, nonce, c.getAuthTag(), sealed]);
}

async function unpack(file: Buffer, password: string): Promise<Buffer> {
  if (file.subarray(0, 16).equals(SQLITE)) return file;
  if (!file.subarray(0, 8).equals(MAGIC) || file[8] !== 1) throw badRequest('backup_invalid');
  let body = file.subarray(10);
  if (file[9] === 1) {
    if (!password) throw badRequest('backup_password_required');
    const d = createDecipheriv('aes-256-gcm', await keyFor(password, body.subarray(0, 16)), body.subarray(16, 28), { authTagLength: 16 });
    d.setAuthTag(body.subarray(28, 44));
    try {
      body = Buffer.concat([d.update(body.subarray(44)), d.final()]);
    } catch {
      throw badRequest('backup_wrong_password');
    }
  }
  try {
    const out: Buffer[] = [];
    let size = 0;
    const gz = createGunzip();
    gz.end(body);
    for await (const chunk of gz) {
      if ((size += chunk.length) > MAX_DB) throw new Error('too large');
      out.push(chunk);
    }
    return Buffer.concat(out);
  } catch {
    throw badRequest('backup_invalid');
  }
}

/** Refuses anything that is not a healthy CloudDrive database with someone able to manage it. */
function inspect(file: string): { takenAt: number } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    const one = (sql: string) => Object.values(db!.prepare(sql).get() ?? {})[0];
    if (one('PRAGMA integrity_check') !== 'ok') throw new Error('damaged');
    if (one("SELECT COUNT(*) FROM sqlite_master WHERE type IN ('trigger','view')") !== 0) throw new Error('unexpected objects');
    if (!one("SELECT COUNT(*) FROM users WHERE role='admin' AND disabled=0")) throw new Error('no admin');
    // Ids become file names, so they must look exactly like the ones we generate.
    for (const table of ['blobs', 'nodes']) {
      if (one(`SELECT COUNT(*) FROM ${table} WHERE length(id)<>16 OR id GLOB '*[^A-Za-z0-9_-]*'`)) throw new Error(`bad id in ${table}`);
    }
    return { takenAt: Number(one("SELECT value FROM settings WHERE key='backup_taken_at'") ?? 0) };
  } catch {
    throw badRequest('backup_invalid');
  } finally {
    db?.close();
  }
}

export class Backup {
  private ctx: Ctx;
  private busy = false;
  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  async create(password: string): Promise<Buffer> {
    const { db, storage } = this.ctx;
    const tmp = storage.tmpPath(`backup-${newId()}`);
    try {
      await db.slow('VACUUM INTO ?', tmp);
      const copy = new DatabaseSync(tmp);
      // Telegram revokes a sign-in used from two places. Signed-in devices and half-finished uploads mean nothing on another day.
      copy.exec('PRAGMA journal_mode=DELETE; DELETE FROM sessions; DELETE FROM uploads; DELETE FROM settings WHERE key=\'tg_session\';');
      copy.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('backup_taken_at',?)").run(String(Date.now()));
      copy.close();
      return await pack(await readFile(tmp), password);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /** Swaps in the database from `file`. The current one is kept in the data folder under backups/. */
  async restore(file: string, password: string): Promise<{ users: number; files: number; missing: number; takenAt: number; previous: string }> {
    const { db, external, jobs, storage, settings, worker, config } = this.ctx;
    if (this.busy) throw new ApiError(409, 'backup_busy');
    jobs.requireIdle();
    this.busy = true;
    const next = storage.tmpPath(`restore-${newId()}`);
    try {
      await writeFile(next, await unpack(await readFile(file), password), { mode: 0o600 });
      const { takenAt } = inspect(next);
      try {
        // Opening it applies any schema updates added since the backup was made.
        const prepared = new Db(next);
        prepared.run('DELETE FROM sessions');
        prepared.run('DELETE FROM uploads');
        prepared.run("UPDATE nodes SET thumb=NULL WHERE length(thumb)<>16 OR thumb GLOB '*[^A-Za-z0-9_-]*'");
        prepared.raw.exec('PRAGMA journal_mode=DELETE');
        prepared.close();
      } catch {
        throw badRequest('backup_newer');
      }
      const previous = path.join('backups', `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
      await mkdir(path.join(config.dataDir, 'backups'), { recursive: true, mode: 0o700 });

      await worker.stop();
      try {
        await db.alone(() => {
          jobs.requireIdle();
          db.run('VACUUM INTO ?', path.join(config.dataDir, previous));
          db.replaceWith(next);
          settings.reload();
          external.prune(true);
        });
      } finally {
        worker.start();
      }
      return {
        users: db.get<{ n: number }>('SELECT COUNT(*) n FROM users')!.n,
        files: db.get<{ n: number }>("SELECT COUNT(*) n FROM nodes WHERE type='file'")!.n,
        missing: this.missingFiles(),
        takenAt,
        previous,
      };
    } finally {
      this.busy = false;
      await rm(next, { force: true });
    }
  }

  /** Files the database expects on the server disk that are not there. */
  private missingFiles(): number {
    const { db, storage } = this.ctx;
    const present = new Set<string>();
    for (const dir of readdirSync(storage.dir('blobs'), { withFileTypes: true })) {
      if (dir.isDirectory()) for (const f of readdirSync(path.join(storage.dir('blobs'), dir.name))) present.add(f);
    }
    return db
      .all<{ id: string }>("SELECT b.id FROM nodes n JOIN blobs b ON b.id=n.blob_id WHERE b.storage='local'")
      .filter((b) => !present.has(b.id)).length;
  }
}
