import { renameSync, rmSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

const MIGRATIONS = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','user')),
    quota INTEGER NOT NULL DEFAULT 0,
    default_storage TEXT NOT NULL DEFAULT 'local',
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    storage TEXT NOT NULL CHECK (storage IN ('local','telegram')),
    target TEXT CHECK (target IN ('local','telegram')),
    has_thumb INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX blobs_target ON blobs(target, next_attempt_at) WHERE target IS NOT NULL;

  CREATE TABLE blob_chunks (
    blob_id TEXT NOT NULL REFERENCES blobs(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    size INTEGER NOT NULL,
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    file_id TEXT NOT NULL,
    key BLOB,
    PRIMARY KEY (blob_id, idx)
  ) WITHOUT ROWID;

  CREATE TABLE tg_deletions (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    parent_id TEXT,
    type TEXT NOT NULL CHECK (type IN ('folder','file')),
    name TEXT NOT NULL,
    search_name TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    blob_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    trashed_at INTEGER,
    trash_root TEXT
  );
  CREATE INDEX nodes_parent ON nodes(parent_id, name);
  CREATE INDEX nodes_owner ON nodes(owner_id, parent_id);
  CREATE INDEX nodes_recent ON nodes(owner_id, type, updated_at);
  CREATE INDEX nodes_blob ON nodes(blob_id);
  CREATE INDEX nodes_trash ON nodes(trash_root) WHERE trash_root IS NOT NULL;

  CREATE TABLE versions (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    blob_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX versions_node ON versions(node_id, created_at);
  CREATE INDEX versions_blob ON versions(blob_id);

  CREATE TABLE stars (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, node_id)
  ) WITHOUT ROWID;
  CREATE INDEX stars_node ON stars(node_id);

  CREATE TABLE shares (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('viewer','editor')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX shares_user ON shares(user_id);

  CREATE TABLE links (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    password_hash TEXT,
    expires_at INTEGER,
    max_downloads INTEGER,
    downloads INTEGER NOT NULL DEFAULT 0,
    views INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX links_node ON links(node_id);

  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id TEXT,
    replace_id TEXT,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    received INTEGER NOT NULL DEFAULT 0,
    storage TEXT NOT NULL,
    conflict TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE activity (
    id INTEGER PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    user_name TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX activity_node ON activity(node_id, id);
  `,
  /*
   * Folders on other machines. Everything inside one is mirrored in `nodes` with mount_id set and no blob: names, sizes
   * and dates are copies of what the other machine last reported, while the content is only ever read from there.
   */
  `
  CREATE TABLE mounts (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL UNIQUE REFERENCES nodes(id) ON DELETE CASCADE,
    config TEXT NOT NULL,
    secret TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  ALTER TABLE nodes ADD COLUMN mount_id TEXT;
  ALTER TABLE nodes ADD COLUMN thumb TEXT;
  CREATE INDEX nodes_mount ON nodes(mount_id) WHERE mount_id IS NOT NULL;
  `,
  /*
   * Uploads passed straight on to Telegram (direct=1) have no file on the server disk. Their pieces wait here until the
   * upload is complete and they become `blob_chunks`. For such uploads `received` counts only what Telegram confirmed.
   * `encrypt` is what the uploader chose; without a choice (NULL) the setting of the server applies.
   */
  `
  ALTER TABLE uploads ADD COLUMN direct INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE uploads ADD COLUMN encrypt INTEGER;
  ALTER TABLE blobs ADD COLUMN encrypt INTEGER;
  CREATE TABLE upload_chunks (
    upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    size INTEGER NOT NULL,
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    file_id TEXT NOT NULL,
    key BLOB,
    PRIMARY KEY (upload_id, idx)
  ) WITHOUT ROWID;
  `,
  /*
   * One account may own millions of mirrored items, so what is asked for often must not go through all it owns: the
   * files that take up storage here, and what is in the trash.
   */
  `
  CREATE INDEX nodes_stored ON nodes(owner_id, blob_id) WHERE blob_id IS NOT NULL;
  CREATE INDEX nodes_trashed ON nodes(owner_id, trashed_at) WHERE trash_root=id;
  `,
];

/** What the thread behind `Db.slow` runs. Kept as text because the server is bundled into a single file. */
const READER = `
  const { parentPort, workerData } = require('node:worker_threads');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(workerData, { readOnly: true });
  db.exec('PRAGMA busy_timeout=5000');
  parentPort.on('message', ({ id, sql, params }) => {
    try {
      parentPort.postMessage({ id, rows: db.prepare(sql).all(...params) });
    } catch (e) {
      parentPort.postMessage({ id, error: e.message });
    }
  });
`;

export class Db {
  raw!: DatabaseSync;
  private file: string;
  private cache = new Map<string, StatementSync>();
  private depth = 0;
  private pending: (() => void)[] = [];
  private reader: Worker | undefined;
  private waiting = new Map<number, { resolve: (rows: never[]) => void; reject: (e: Error) => void }>();
  private asked = 0;
  private held: Promise<void> | undefined;

  constructor(file: string) {
    this.file = file;
    this.open();
  }

  private open() {
    this.raw = new DatabaseSync(this.file);
    try {
      this.migrate();
    } catch (e) {
      this.raw.close();
      throw e;
    }
  }

  private migrate() {
    this.raw.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;',
    );
    const { user_version } = this.raw.prepare('PRAGMA user_version').get() as { user_version: number };
    if (user_version > MIGRATIONS.length) {
      throw new Error('This database was created by a newer version of CloudDrive.');
    }
    for (let v = user_version; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        this.raw.exec(MIGRATIONS[v]);
        this.raw.exec(`PRAGMA user_version=${v + 1}`);
      });
    }
    this.tx(() => this.complete());
  }

  /**
   * Adds whatever the schema has and this database lacks. The version number alone does not tell: a build made while a
   * migration was still being written leaves a database that counts as migrated but misses what was added to it later.
   */
  private complete() {
    const model = new DatabaseSync(':memory:');
    try {
      for (const sql of MIGRATIONS) model.exec(sql);
      const parts = "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type='index'";
      const columns = 'SELECT name, type, "notnull" AS required, dflt_value AS preset FROM pragma_table_info(?)';
      const have = new Set(this.raw.prepare(parts).all().map((x) => x.name));
      for (const { type, name, sql } of model.prepare(parts).all()) {
        if (!have.has(name)) this.raw.exec(String(sql));
        else if (type === 'table') {
          const present = new Set(this.raw.prepare(columns).all(name).map((c) => c.name));
          for (const c of model.prepare(columns).all(name)) {
            if (present.has(c.name)) continue;
            this.raw.exec(`ALTER TABLE ${name} ADD COLUMN ${c.name} ${c.type}${c.required ? ' NOT NULL' : ''}${c.preset === null ? '' : ` DEFAULT ${c.preset}`}`);
          }
        }
      }
    } finally {
      model.close();
    }
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) this.cache.set(sql, (s = this.raw.prepare(sql)));
    return s;
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.stmt(sql).run(...params).changes);
  }

  /**
   * Like `all`, for reads that may go through millions of rows. Those run on a thread of their own, because everyone
   * else would have to wait for them here. It sees only what is committed.
   */
  async slow<T>(sql: string, ...params: SQLInputValue[]): Promise<T[]> {
    while (this.held) await this.held;
    const reader = (this.reader ??= this.startReader());
    return new Promise<T[]>((resolve, reject) => {
      const id = ++this.asked;
      this.waiting.set(id, { resolve, reject });
      reader.ref();
      reader.postMessage({ id, sql, params });
    });
  }

  private startReader(): Worker {
    const reader = new Worker(READER, { eval: true, workerData: this.file });
    const gone = (e: Error) => {
      if (this.reader !== reader) return;
      this.reader = undefined;
      for (const w of this.waiting.values()) w.reject(e);
      this.waiting.clear();
    };
    reader.on('message', ({ id, rows, error }: { id: number; rows: never[]; error?: string }) => {
      const w = this.waiting.get(id);
      this.waiting.delete(id);
      // An idle thread must not keep the process alive.
      if (!this.waiting.size) reader.unref();
      if (error === undefined) w?.resolve(rows);
      else w?.reject(new Error(error));
    });
    reader.on('error', gone);
    reader.on('exit', () => gone(new Error('The database is closing.')));
    return reader;
  }

  /** Runs `job`, which must be synchronous, while nothing else has the database file open. Slow reads wait meanwhile. */
  async alone<T>(job: () => T): Promise<T> {
    while (this.held) await this.held;
    let release!: () => void;
    this.held = new Promise((resolve) => (release = resolve));
    try {
      while (this.waiting.size) await new Promise((r) => setTimeout(r, 20));
      await this.reader?.terminate();
      return job();
    } finally {
      this.held = undefined;
      release();
    }
  }

  /** Runs `fn` atomically. `fn` must be synchronous; nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      this.depth--;
      for (const job of this.pending.splice(0)) job();
      return out;
    } catch (e) {
      if (this.raw.isTransaction) {
        this.depth--;
        this.pending.length = 0;
        this.raw.exec('ROLLBACK');
      }
      throw e;
    }
  }

  /** Defers an irreversible side effect (deleting files) until the transaction is safely committed. */
  afterCommit(job: () => void) {
    if (this.depth > 0) this.pending.push(job);
    else job();
  }

  /** Swaps the database file for `other` in one synchronous step, so no request sees it half done. Call within `alone`. */
  replaceWith(other: string) {
    this.close();
    try {
      for (const suffix of ['-wal', '-shm']) rmSync(this.file + suffix, { force: true });
      renameSync(other, this.file);
    } finally {
      this.open();
    }
  }

  /** Ends the thread for slow reads, along with whatever it is doing. */
  async stopReader() {
    await this.reader?.terminate();
  }

  close() {
    this.cache.clear();
    this.raw.close();
  }
}
