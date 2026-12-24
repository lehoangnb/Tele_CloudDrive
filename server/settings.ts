import { randomBytes } from 'node:crypto';
import type { Db } from './db.ts';

const FALLBACK: Record<string, string> = {
  app_name: 'CloudDrive',
  registration_open: '0',
  trash_days: '30',
  max_versions: '10',
  default_quota: '0',
  default_storage: 'local',
  tg_token: '',
  tg_chat_id: '',
  tg_api_base: 'https://api.telegram.org',
  tg_proxy: '',
  tg_encrypt: '1',
  tg_mtproto: '0',
  tg_api_id: '',
  tg_api_hash: '',
};

/** Precedence: value saved in the admin page, then environment variable, then built-in default. */
export class Settings {
  private db: Db;
  private defaults: Record<string, string>;
  private values = new Map<string, string>();

  constructor(db: Db, envDefaults: Record<string, string>) {
    this.db = db;
    this.defaults = { ...FALLBACK, ...envDefaults };
    this.reload();
  }

  reload() {
    this.values.clear();
    for (const r of this.db.all<{ key: string; value: string }>('SELECT key, value FROM settings')) {
      this.values.set(r.key, r.value);
    }
    if (!this.values.has('secret')) this.set('secret', randomBytes(32).toString('hex'));
  }

  get(key: string): string {
    return this.values.get(key) ?? this.defaults[key] ?? '';
  }
  int(key: string): number {
    return Number(this.get(key)) || 0;
  }
  bool(key: string): boolean {
    return this.get(key) === '1';
  }
  set(key: string, value: string) {
    this.db.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
    this.values.set(key, value);
  }
  get telegramReady(): boolean {
    return !!this.get('tg_token') && !!this.get('tg_chat_id');
  }
}
