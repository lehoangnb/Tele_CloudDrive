import type { FastifyInstance } from 'fastify';
import { checkPassword, hashPassword } from './auth.ts';
import type { Ctx } from './context.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import type { RemoteConfig } from './remote.ts';
import type { TgOptions } from './telegram.ts';
import { asBody, cleanName, now, optInt, storageKind, str } from './util.ts';

export function registerAdmin(parent: FastifyInstance, ctx: Ctx) {
  const { auth, db, external, nodes, settings, storage, telegram, worker } = ctx;

  parent.register(async (api) => {
    api.addHook('onRequest', async (req) => {
      if (req.user.role !== 'admin') throw forbidden();
    });

    api.get('/api/admin/overview', async () => {
      const kinds = db.all<{ kind: 'local' | 'telegram'; bytes: number; files: number }>(
        'SELECT storage kind, SUM(size) bytes, COUNT(*) files FROM blobs GROUP BY storage',
      );
      const pick = (k: string) => kinds.find((r) => r.kind === k) ?? { kind: k, bytes: 0, files: 0 };
      return {
        version: ctx.config.version,
        disk: await storage.disk(),
        local: pick('local'),
        telegram: pick('telegram'),
        users: auth.userCount(),
        transfers: db.all<{ id: string; sent: number }>(
          `SELECT b.id, b.size, b.target, b.last_error error, b.attempts,
             (SELECT COALESCE(SUM(size),0) FROM blob_chunks WHERE blob_id=b.id) sent,
             (SELECT u.name FROM nodes n JOIN users u ON u.id=n.owner_id WHERE n.blob_id=b.id LIMIT 1) ownerName
           FROM blobs b WHERE b.target IS NOT NULL ORDER BY b.created_at LIMIT 50`,
        ).map((x) => ({ ...x, sent: worker.sent(x.id, x.sent) })),
        waiting: db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs WHERE target IS NOT NULL')!.n,
      };
    });

    api.post('/api/admin/transfers/retry', async () => {
      db.run('UPDATE blobs SET next_attempt_at=0, attempts=0 WHERE target IS NOT NULL');
      worker.kick();
      return { ok: true };
    });

    // ---- users ----

    api.get('/api/admin/users', async () =>
      db
        .all<{ id: string; username: string; name: string; role: string; quota: number; disabled: number; created_at: number; seen: number | null }>(
          `SELECT u.*, (SELECT MAX(seen_at) FROM sessions WHERE user_id=u.id) seen FROM users u ORDER BY u.created_at`,
        )
        .map((u) => ({
          id: u.id,
          username: u.username,
          name: u.name,
          role: u.role,
          quota: u.quota,
          disabled: !!u.disabled,
          createdAt: u.created_at,
          seenAt: u.seen,
          usage: nodes.usage(u.id),
        })),
    );

    api.post('/api/admin/users', async (req) => {
      const b = asBody(req.body);
      const u = await auth.createUser({
        username: str(b, 'username'),
        name: str(b, 'name'),
        password: str(b, 'password'),
        role: b.role === 'admin' ? 'admin' : 'user',
        quota: optInt(b, 'quota', 0, Number.MAX_SAFE_INTEGER) ?? undefined,
      });
      return { id: u.id };
    });

    api.patch<{ Params: { id: string } }>('/api/admin/users/:id', async (req) => {
      const b = asBody(req.body);
      const u = auth.user(req.params.id);
      if (!u) throw notFound();
      // Admins cannot lock themselves out, so at least one working admin always remains.
      if (u.id === req.user.id && (b.disabled === true || b.role === 'user')) throw conflict('own_account');
      const hash = b.password === undefined ? u.password_hash : await hashPassword(checkPassword(b.password));
      const name = b.name === undefined ? u.name : str(b, 'name', 80).trim();
      if (!name) throw badRequest('invalid_name');
      db.run(
        'UPDATE users SET name=?, role=?, quota=?, disabled=?, password_hash=? WHERE id=?',
        name,
        b.role === 'admin' || b.role === 'user' ? b.role : u.role,
        optInt(b, 'quota', 0, Number.MAX_SAFE_INTEGER) ?? u.quota,
        typeof b.disabled === 'boolean' ? Number(b.disabled) : u.disabled,
        hash,
        u.id,
      );
      if (b.disabled === true || (b.password !== undefined && u.id !== req.user.id)) {
        db.run('DELETE FROM sessions WHERE user_id=?', u.id);
      }
      return { ok: true };
    });

    api.delete<{ Params: { id: string } }>('/api/admin/users/:id', async (req) => {
      if (req.params.id === req.user.id) throw conflict('own_account');
      if (!auth.user(req.params.id)) throw notFound();
      nodes.deleteUser(req.params.id);
      external.prune();
      return { ok: true };
    });

    // ---- folders on other machines ----

    const mountInput = (body: unknown) => {
      const b = asBody(body);
      const kind = b.kind === 'smb' ? 'smb' : 'sftp';
      const host = str(b, 'host', 255).trim();
      if (!/^[\w.:-]+$/.test(host)) throw badRequest('external_bad_host');
      const username = str(b, 'username', 200).trim();
      if (!username) throw badRequest('external_no_user');
      let path = str(b, 'path', 1000).trim();
      if (kind === 'smb') path = path.replace(/\\/g, '/');
      const parts = path.split('/').filter(Boolean);
      if (parts.includes('..') || path.includes('\0') || (kind === 'smb' && !parts.length)) throw badRequest('external_bad_path');
      const config: RemoteConfig = {
        kind,
        host,
        port: optInt(b, 'port', 1, 65535) ?? (kind === 'smb' ? 445 : 22),
        username,
        domain: kind === 'smb' ? str(b, 'domain', 200).trim() : '',
        path: kind === 'smb' ? parts.join('/') : path,
        hostKey: '',
      };
      const secret = { password: str(b, 'password', 1000), privateKey: str(b, 'privateKey', 20_000).trim(), passphrase: str(b, 'passphrase', 1000) };
      if (secret.privateKey) secret.privateKey += '\n';
      if (kind === 'smb') secret.privateKey = secret.passphrase = '';
      const name = cleanName(b.name || parts.at(-1) || host);
      return [name, config, secret, b.trustKey ? str(b, 'trustKey', 200) : ''] as const;
    };

    api.get('/api/admin/mounts', async () => external.list());
    api.post('/api/admin/mounts', async (req) => external.save(req.user, null, ...mountInput(req.body)));
    api.put<{ Params: { id: string } }>('/api/admin/mounts/:id', async (req) => external.save(req.user, req.params.id, ...mountInput(req.body)));
    api.delete<{ Params: { id: string } }>('/api/admin/mounts/:id', async (req) => {
      external.disconnect(req.params.id);
      return { ok: true };
    });

    // ---- backup ----

    api.post('/api/admin/backup', async (req, reply) => {
      const b = asBody(req.body);
      const data = await ctx.backup.create(b.password ? str(b, 'password', 200) : '');
      const day = new Date().toISOString().slice(0, 10);
      return reply
        .type('application/octet-stream')
        .header('cache-control', 'no-store')
        .header('content-disposition', `attachment; filename="clouddrive-${day}.cdbackup"`)
        .send(data);
    });

    /** The backup file arrives through the normal chunked upload, so proxy body limits do not matter. */
    api.post('/api/admin/restore', async (req) => {
      const b = asBody(req.body);
      const password = b.password ? str(b, 'password', 200) : '';
      const result = await ctx.uploads.consume(req.user, str(b, 'uploadId', 64), (file) => ctx.backup.restore(file, password));
      ctx.log.warn({ by: req.user.username, ...result }, 'database restored from backup');
      return result;
    });

    // ---- settings ----

    const view = () => ({
      appName: settings.get('app_name'),
      registrationOpen: settings.bool('registration_open'),
      trashDays: settings.int('trash_days'),
      maxVersions: settings.int('max_versions'),
      defaultQuota: settings.int('default_quota'),
      defaultStorage: settings.get('default_storage'),
      telegram: {
        ready: settings.telegramReady,
        // The token itself never leaves the server; the bot id is enough to recognise it.
        botId: settings.get('tg_token').split(':')[0],
        chatId: settings.get('tg_chat_id'),
        apiBase: settings.get('tg_api_base'),
        proxy: settings.get('tg_proxy'),
        encrypt: settings.bool('tg_encrypt'),
        mtproto: telegram.mtproto,
        apiId: settings.get('tg_api_id'),
        hasApiHash: !!settings.get('tg_api_hash'),
        files: db.get<{ n: number }>('SELECT COUNT(DISTINCT blob_id) n FROM blob_chunks')!.n,
      },
    });

    api.get('/api/admin/settings', async () => view());

    api.patch('/api/admin/settings', async (req) => {
      const b = asBody(req.body);
      const save: [string, string][] = [];
      if (b.appName !== undefined) {
        const name = str(b, 'appName', 40).trim();
        if (!name) throw badRequest('invalid_name');
        save.push(['app_name', name]);
      }
      if (typeof b.registrationOpen === 'boolean') save.push(['registration_open', b.registrationOpen ? '1' : '0']);
      const number = (field: string, key: string, max: number) => {
        const v = optInt(b, field, 0, max);
        if (v !== undefined && v !== null) save.push([key, String(v)]);
      };
      number('trashDays', 'trash_days', 3650);
      number('maxVersions', 'max_versions', 1000);
      number('defaultQuota', 'default_quota', Number.MAX_SAFE_INTEGER);
      if (b.defaultStorage !== undefined) save.push(['default_storage', storageKind(b.defaultStorage)]);
      db.tx(() => save.forEach(([k, v]) => settings.set(k, v)));
      return view();
    });

    const tgOptions = (body: unknown): TgOptions => {
      const b = asBody(body);
      const o = {
        token: (b.token ? str(b, 'token', 200) : settings.get('tg_token')).trim(),
        chatId: str(b, 'chatId', 100).trim(),
        apiBase: str(b, 'apiBase', 300).trim().replace(/\/+$/, '') || 'https://api.telegram.org',
        proxy: str(b, 'proxy', 300).trim(),
        mtproto: typeof b.mtproto === 'boolean' ? b.mtproto : settings.bool('tg_mtproto'),
        apiId: (b.apiId === undefined ? settings.get('tg_api_id') : str(b, 'apiId', 20)).trim(),
        apiHash: (b.apiHash ? str(b, 'apiHash', 100) : settings.get('tg_api_hash')).trim(),
      };
      if (!/^\d+:[\w-]{20,}$/.test(o.token)) throw badRequest('telegram_bad_token');
      if (!/^https?:\/\/[^\s]+$/.test(o.apiBase)) throw badRequest('telegram_bad_url');
      if (o.proxy && !/^(https?|socks5?):\/\/[^\s]+$/.test(o.proxy)) throw badRequest('telegram_bad_proxy');
      return o;
    };

    api.post('/api/admin/telegram/chats', async (req) => telegram.findChats(tgOptions(req.body)));

    /** Verifies the configuration with a real upload and download before saving it. */
    api.put('/api/admin/telegram', async (req) => {
      const o = tgOptions(req.body);
      if (!o.chatId) throw badRequest('telegram_no_chat');
      if (!o.apiId) o.apiHash = '';
      if (o.apiId || o.mtproto) {
        if (!/^[1-9]\d{0,9}$/.test(o.apiId) || !/^[0-9a-f]{32}$/i.test(o.apiHash)) throw badRequest('telegram_bad_api');
      } else if (db.get("SELECT 1 FROM blob_chunks WHERE file_id='' UNION ALL SELECT 1 FROM upload_chunks WHERE file_id='' LIMIT 1")) {
        // Only this connection can read what was sent through it.
        throw conflict('telegram_api_in_use');
      }
      const stored = db.get('SELECT 1 FROM blob_chunks LIMIT 1');
      if (stored && settings.get('tg_token') && o.token.split(':')[0] !== settings.get('tg_token').split(':')[0]) {
        // Telegram file ids only work for the bot that created them.
        throw conflict('telegram_other_bot');
      }
      const result = await telegram.test(o);
      db.tx(() => {
        // Neither can a new bot finish what the old one started.
        if (o.token.split(':')[0] !== settings.get('tg_token').split(':')[0]) ctx.uploads.dropAll('direct=1');
        settings.set('tg_token', o.token);
        settings.set('tg_chat_id', o.chatId);
        settings.set('tg_api_base', o.apiBase);
        settings.set('tg_proxy', o.proxy);
        settings.set('tg_mtproto', o.mtproto ? '1' : '0');
        settings.set('tg_api_id', o.apiId);
        settings.set('tg_api_hash', o.apiHash);
        settings.set('tg_encrypt', asBody(req.body).encrypt === false ? '0' : '1');
        db.run('UPDATE blobs SET next_attempt_at=0 WHERE target IS NOT NULL AND next_attempt_at>?', now());
      });
      worker.kick();
      return { ...result, settings: view() };
    });

    api.delete('/api/admin/telegram', async () => {
      if (db.get('SELECT 1 FROM blob_chunks LIMIT 1')) throw conflict('telegram_in_use');
      db.tx(() => {
        settings.set('tg_token', '');
        settings.set('tg_chat_id', '');
        for (const key of ['tg_mtproto', 'tg_api_id', 'tg_api_hash', 'tg_session']) settings.set(key, '');
        settings.set('default_storage', 'local');
        db.run("UPDATE blobs SET target=NULL, last_error=NULL WHERE target='telegram'");
        ctx.uploads.dropAll('direct=1');
        db.run('DELETE FROM tg_deletions');
      });
      return view();
    });
  });
}
