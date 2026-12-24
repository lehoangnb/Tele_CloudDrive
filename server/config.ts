import path from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  webDir: string;
  trustProxy: boolean;
  /** Bytes the browser sends per upload request. Must stay below any proxy body limit. */
  uploadChunk: number;
  /** Bytes per Telegram message. Bots can only download files up to 20 MB. */
  tgChunk: number;
  /** Segments of 1 MiB per message sent over MTProto, where files may have up to 2000 MiB. */
  tgSegments: number;
  /** Budget for decrypted Telegram chunks kept for streaming. */
  cacheBytes: number;
  /** Where to keep them instead of the data folder, such as a tmpfs to spare the disk. */
  cacheDir: string | null;
  /** Free disk space that uploads may never eat into. */
  reserveBytes: number;
  admin: { username: string; password: string } | null;
  defaults: Record<string, string>;
  version: string;
  logLevel: string;
}

const MB = 1024 * 1024;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const num = (key: string, fallback: number) => {
    const raw = env[key];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number, got "${raw}"`);
    return n;
  };
  const defaults: Record<string, string> = {};
  const seed = (key: string, envKey: string) => {
    if (env[envKey]) defaults[key] = env[envKey]!;
  };
  seed('app_name', 'APP_NAME');
  seed('tg_token', 'TELEGRAM_BOT_TOKEN');
  seed('tg_chat_id', 'TELEGRAM_CHAT_ID');
  seed('tg_api_base', 'TELEGRAM_API_BASE');
  seed('tg_proxy', 'TELEGRAM_PROXY');
  seed('tg_mtproto', 'TELEGRAM_MTPROTO');
  seed('tg_api_id', 'TELEGRAM_API_ID');
  seed('tg_api_hash', 'TELEGRAM_API_HASH');

  return {
    host: env.HOST || '0.0.0.0',
    port: num('PORT', 8080),
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    webDir: path.resolve(env.WEB_DIR || path.join(path.dirname(process.argv[1] || '.'), 'web')),
    trustProxy: ['1', 'true', 'yes'].includes((env.TRUST_PROXY || '').toLowerCase()),
    uploadChunk: Math.max(1, num('UPLOAD_CHUNK_MB', 8)) * MB,
    tgChunk: 19 * MB,
    tgSegments: 2000,
    cacheBytes: num('TELEGRAM_CACHE_MB', 1024) * MB,
    cacheDir: env.TELEGRAM_CACHE_DIR ? path.resolve(env.TELEGRAM_CACHE_DIR) : null,
    reserveBytes: num('DISK_RESERVE_MB', 512) * MB,
    admin:
      env.ADMIN_USERNAME && env.ADMIN_PASSWORD
        ? { username: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD }
        : null,
    defaults,
    version: process.env.APP_VERSION || 'dev',
    logLevel: env.LOG_LEVEL || 'info',
  };
}
