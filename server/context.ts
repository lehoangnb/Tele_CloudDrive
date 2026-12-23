import type { FastifyBaseLogger } from 'fastify';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { Auth } from './auth.ts';
import { Backup } from './backup.ts';
import type { Config } from './config.ts';
import { Db } from './db.ts';
import { External } from './external.ts';
import { Jobs } from './jobs.ts';
import { Nodes } from './nodes.ts';
import { Settings } from './settings.ts';
import { Storage } from './storage.ts';
import { Telegram } from './telegram.ts';
import { Uploads } from './uploads.ts';
import { Worker } from './worker.ts';

export interface Ctx {
  config: Config;
  log: FastifyBaseLogger;
  db: Db;
  settings: Settings;
  telegram: Telegram;
  storage: Storage;
  worker: Worker;
  auth: Auth;
  nodes: Nodes;
  external: External;
  jobs: Jobs;
  uploads: Uploads;
  backup: Backup;
}

export function createContext(config: Config, log: FastifyBaseLogger): Ctx {
  mkdirSync(config.dataDir, { recursive: true });
  const ctx = { config, log } as Ctx;
  ctx.db = new Db(path.join(config.dataDir, 'clouddrive.db'));
  ctx.settings = new Settings(ctx.db, config.defaults);
  ctx.telegram = new Telegram(ctx.settings);
  ctx.storage = new Storage(ctx);
  ctx.worker = new Worker(ctx);
  ctx.auth = new Auth(ctx);
  ctx.nodes = new Nodes(ctx);
  ctx.external = new External(ctx);
  ctx.jobs = new Jobs();
  ctx.uploads = new Uploads(ctx);
  ctx.backup = new Backup(ctx);
  return ctx;
}
