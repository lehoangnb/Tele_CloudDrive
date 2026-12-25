import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from 'fastify';
import { createReadStream, existsSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { registerAdmin } from './admin.ts';
import { listArchive } from './archive.ts';
import { checkPassword, hashPassword, verifyPassword, type User } from './auth.ts';
import type { Config } from './config.ts';
import { createContext, type Ctx } from './context.ts';
import { ApiError, badRequest, forbidden, notFound } from './errors.ts';
import { Links } from './links.ts';
import type { NodeRow } from './nodes.ts';
import { mimeOf, nodeSource, sendBlob, sendNode, sendZip } from './send.ts';
import { asBody, idList, newId, now, storageKind, str } from './util.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user: User;
    sessionId: string;
  }
}

type P<K extends string> = { Params: Record<K, string> };
type Q<K extends string> = { Querystring: Partial<Record<K, string>> };

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

export async function buildApp(config: Config): Promise<{ app: FastifyInstance; ctx: Ctx }> {
  const app = Fastify({
    logger: { level: config.logLevel },
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    // Uploads and streaming downloads can legitimately take a long time.
    requestTimeout: 0,
    routerOptions: { maxParamLength: 200 },
  });
  const ctx = createContext(config, app.log);
  const { auth, nodes, settings, storage, db, uploads, external, jobs } = ctx;
  const links = new Links(ctx);

  if (config.admin && auth.userCount() === 0) {
    await auth.createUser({ ...config.admin, role: 'admin', quota: 0 });
    app.log.info(`created admin account "${config.admin.username}"`);
  }

  await app.register(cookie);
  app.decorateRequest('user', null as unknown as User);
  app.decorateRequest('sessionId', '');
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  app.addHook('onRequest', async (req, reply) => {
    reply
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'same-origin')
      .header('x-frame-options', 'SAMEORIGIN');
    // Browsers cannot attach this header cross-site without a CORS preflight, which we never grant.
    if (!['GET', 'HEAD'].includes(req.method) && !req.headers['x-clouddrive']) throw forbidden();
  });

  // Listings of large folders shrink to about a tenth. Files are streams and pass unchanged.
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string' || payload.length < 16_384 || !/\bgzip\b/.test(String(req.headers['accept-encoding']))) return payload;
    reply.header('content-encoding', 'gzip').header('vary', 'accept-encoding').removeHeader('content-length');
    return promisify(gzip)(payload, { level: 1 });
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof ApiError) {
      // Problems with other machines name hosts and accounts, which only admins should see.
      const details = err.code.startsWith('external_') && req.user?.role !== 'admin' ? {} : err.details;
      return reply.code(err.status).type('application/json').send({ error: err.code, ...details });
    }
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error(err);
    return reply.code(status).type('application/json').send({ error: status === 500 ? 'server_error' : 'bad_request' });
  });

  // ---- sign-in ----

  app.get('/api/status', async (req) => ({
    appName: settings.get('app_name'),
    needsSetup: auth.userCount() === 0,
    registrationOpen: settings.bool('registration_open'),
    signedIn: !!auth.current(req),
  }));

  app.get('/api/health', async () => {
    db.get('SELECT 1');
    return { ok: true };
  });

  app.post('/api/setup', async (req, reply) => {
    const b = asBody(req.body);
    if (auth.userCount() > 0) throw forbidden();
    const input = { username: str(b, 'username'), name: str(b, 'name'), password: str(b, 'password') };
    const user = await auth.createUser({ ...input, role: 'admin', quota: 0 });
    // Hashing yields to other requests; if two setups raced, only the first account stands.
    if (auth.userCount() > 1) {
      db.run('DELETE FROM users WHERE id=?', user.id);
      throw forbidden();
    }
    auth.startSession(req, reply, user.id);
    return { ok: true };
  });

  app.post('/api/register', async (req, reply) => {
    if (!settings.bool('registration_open') || auth.userCount() === 0) throw forbidden();
    const key = `register:${req.ip}`;
    auth.throttle.check(key, 10);
    auth.throttle.fail(key);
    const b = asBody(req.body);
    const user = await auth.createUser({ username: str(b, 'username'), name: str(b, 'name'), password: str(b, 'password'), role: 'user' });
    auth.startSession(req, reply, user.id);
    return { ok: true };
  });

  app.post('/api/login', async (req, reply) => {
    const b = asBody(req.body);
    const user = await auth.login(req, str(b, 'username', 100), str(b, 'password', 200));
    auth.startSession(req, reply, user.id);
    return { ok: true };
  });

  app.post('/api/logout', async (req, reply) => {
    auth.endSession(req, reply);
    return { ok: true };
  });

  // ---- public links ----

  const thumbOf = (n: NodeRow) => n.thumb ?? (n.blob_id && storage.blob(n.blob_id)?.has_thumb ? n.blob_id : null);
  const publicItem = (n: NodeRow) => ({
    id: n.id,
    type: n.type,
    name: n.name,
    mime: n.mime,
    size: n.size,
    updatedAt: n.updated_at,
    thumb: thumbOf(n),
  });

  app.get<P<'token'> & Q<'folder'>>('/api/public/:token', async (req) => {
    const { link, node: root } = links.open(req.params.token);
    if (!links.unlocked(req, link)) return { locked: true };
    const before = links.item(req, req.params.token, req.query.folder).node;
    // Only folders can be listed. A file is brought up to date along with the folder it is in.
    await external.refresh(before.type === 'folder' ? before.id : before.parent_id);
    const { node } = links.item(req, req.params.token, req.query.folder);
    if (node === root || node.id === root.id) links.countView(link);
    const crumbs: { id: string; name: string }[] = [];
    for (let n = node; ; n = nodes.row(n.parent_id!)!) {
      crumbs.unshift({ id: n.id, name: n.name });
      if (n.id === root.id) break;
    }
    return {
      locked: false,
      ownerName: auth.user(root.owner_id)!.name,
      expiresAt: link.expires_at,
      preview: link.max_downloads === null,
      item: publicItem(node),
      crumbs,
      items:
        node.type === 'folder'
          ? db.all<NodeRow>('SELECT * FROM nodes WHERE parent_id=? AND trashed_at IS NULL', node.id).map(publicItem)
          : [],
    };
  });

  app.post<P<'token'>>('/api/public/:token/unlock', async (req, reply) => {
    const { link } = links.open(req.params.token);
    const key = `link:${req.ip}|${link.id}`;
    auth.throttle.check(key, 10);
    const password = str(asBody(req.body), 'password', 200);
    if (link.password_hash && !(await verifyPassword(password, link.password_hash))) {
      auth.throttle.fail(key);
      throw new ApiError(401, 'wrong_password');
    }
    if (link.password_hash) links.grant(req, reply, link);
    return { ok: true };
  });

  app.get<P<'token' | 'id'> & Q<'dl'>>('/api/public/:token/files/:id', async (req, reply) => {
    const { link, node } = links.item(req, req.params.token, req.params.id);
    if (node.type !== 'file') throw badRequest();
    const limited = link.max_downloads !== null;
    const download = req.query.dl === '1';
    if (limited && !download) throw forbidden();
    if (download && req.method !== 'HEAD' && (limited || !req.headers.range)) links.countDownload(link);
    // Partial requests would let one visitor use up (or dodge) a download limit.
    return sendNode(ctx, req, reply, node, { download, ranges: !limited });
  });

  app.get<P<'token' | 'id'>>('/api/public/:token/files/:id/archive', async (req) => {
    const { link, node } = links.item(req, req.params.token, req.params.id);
    if (node.type !== 'file') throw badRequest();
    if (link.max_downloads !== null) throw forbidden();
    return listArchive(node.name, await nodeSource(ctx, node));
  });

  app.get<P<'token' | 'id'>>('/api/public/:token/thumb/:id', async (req, reply) => {
    const { node } = links.item(req, req.params.token, req.params.id);
    return sendThumb(node, reply);
  });

  app.get<P<'token'> & Q<'folder'>>('/api/public/:token/zip', { exposeHeadRoute: false }, async (req, reply) => {
    const { link, node } = links.item(req, req.params.token, req.query.folder);
    await external.scan([node.id]);
    links.countDownload(link);
    return sendZip(ctx, reply, nodes.archiveEntries([node.id]), node.name);
  });

  function sendThumb(node: NodeRow, reply: import('fastify').FastifyReply) {
    const id = thumbOf(node);
    // After a restore the thumbnail may exist only in the database.
    if (!id || !existsSync(storage.thumbPath(id))) throw notFound();
    return reply
      .header('cache-control', 'private, max-age=31536000, immutable')
      .type('image/webp')
      .send(createReadStream(storage.thumbPath(id)));
  }

  // ---- everything below needs a session ----

  await app.register(async (api) => {
    api.addHook('onRequest', async (req) => {
      const session = auth.current(req);
      if (!session) throw new ApiError(401, 'not_signed_in');
      req.user = session.user;
      req.sessionId = session.sessionId;
    });

    const parentOf = (b: Record<string, unknown>) => (b.parentId === null || b.parentId === undefined ? null : str(b, 'parentId', 64));

    // account
    api.get('/api/me', async ({ user }) => ({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      quota: user.quota,
      defaultStorage: settings.telegramReady ? user.default_storage : 'local',
      usage: nodes.usage(user.id),
      telegram: settings.telegramReady,
      encrypt: settings.bool('tg_encrypt'),
      trashDays: settings.int('trash_days'),
      disk: user.role === 'admin' || !user.quota ? await storage.disk() : null,
    }));

    api.patch('/api/me', async (req) => {
      const b = asBody(req.body);
      if (b.name !== undefined) {
        const name = str(b, 'name', 80).trim();
        if (!name) throw badRequest('invalid_name');
        db.run('UPDATE users SET name=? WHERE id=?', name, req.user.id);
      }
      if (b.defaultStorage !== undefined) {
        db.run('UPDATE users SET default_storage=? WHERE id=?', storageKind(b.defaultStorage), req.user.id);
      }
      return { ok: true };
    });

    api.post('/api/me/password', async (req) => {
      const b = asBody(req.body);
      const key = `pw:${req.user.id}`;
      auth.throttle.check(key, 10);
      if (!(await verifyPassword(str(b, 'current', 200), req.user.password_hash))) {
        auth.throttle.fail(key);
        throw new ApiError(400, 'wrong_password');
      }
      const hash = await hashPassword(checkPassword(b.next));
      db.run('UPDATE users SET password_hash=? WHERE id=?', hash, req.user.id);
      db.run('DELETE FROM sessions WHERE user_id=? AND id<>?', req.user.id, req.sessionId);
      return { ok: true };
    });

    api.get('/api/me/sessions', async (req) =>
      db
        .all<{ id: string; ip: string; user_agent: string; seen_at: number }>(
          'SELECT id,ip,user_agent,seen_at FROM sessions WHERE user_id=? AND expires_at>? ORDER BY seen_at DESC',
          req.user.id, now(),
        )
        .map((s) => ({ id: s.id, ip: s.ip, userAgent: s.user_agent, seenAt: s.seen_at, current: s.id === req.sessionId })),
    );

    api.delete<P<'id'>>('/api/me/sessions/:id', async (req) => {
      db.run('DELETE FROM sessions WHERE id=? AND user_id=?', req.params.id, req.user.id);
      return { ok: true };
    });

    api.get('/api/drives', async (req) => external.drives(req.user));

    // browsing
    api.get<Q<'parent' | 'on'>>('/api/nodes', async (req) => {
      const id = req.query.parent || null;
      if (id) nodes.need(req.user, id);
      await external.refresh(id);
      return nodes.list(req.user, id, req.query.on ? storageKind(req.query.on) : null);
    });
    api.get<P<'view'>>('/api/view/:view', async (req) => nodes.view(req.user, req.params.view));
    api.get<Q<'q' | 'type'>>('/api/search', async (req) => nodes.search(req.user, (req.query.q || '').slice(0, 200), req.query.type || ''));

    api.get<P<'id'>>('/api/nodes/:id', async (req) => {
      const row = nodes.row(req.params.id);
      const node = nodes.one(req.user, req.params.id, { trashed: !!row?.trashed_at });
      return {
        ...node,
        stats: node.type === 'folder' ? await nodes.stats(node.id) : null,
        versions: node.type === 'file' ? nodes.versions(node.id) : [],
        activity: db.all(
          'SELECT user_name userName, action, detail, created_at createdAt FROM activity WHERE node_id=? ORDER BY id DESC LIMIT 30',
          node.id,
        ),
      };
    });

    // organising
    api.post('/api/folders', async (req) => {
      const b = asBody(req.body);
      const parent = parentOf(b);
      return { id: external.touches([], parent) ? await external.createFolder(req.user, parent!, b.name) : nodes.createFolder(req.user, parent, b.name) };
    });
    api.post('/api/folders/ensure', async (req) => {
      const b = asBody(req.body);
      if (!Array.isArray(b.path) || b.path.length > 100) throw badRequest();
      const parent = parentOf(b);
      return { id: external.touches([], parent) ? await external.ensurePath(req.user, parent!, b.path) : nodes.ensurePath(req.user, parent, b.path) };
    });
    api.patch<P<'id'>>('/api/nodes/:id', async (req) => {
      const { name } = asBody(req.body);
      if (external.touches([req.params.id])) await external.rename(req.user, req.params.id, name);
      else nodes.rename(req.user, req.params.id, name, mimeOf);
      return { ok: true };
    });
    api.put<P<'id'>>('/api/nodes/:id/star', async (req) => {
      nodes.star(req.user, req.params.id, asBody(req.body).starred === true);
      return { ok: true };
    });
    api.post<P<'action'>>('/api/actions/:action', async (req) => {
      const b = asBody(req.body);
      const ids = idList(b);
      const { action } = req.params;
      if (action === 'star') {
        db.tx(() => ids.forEach((id) => nodes.star(req.user, id, b.starred === true)));
        return { ok: true };
      }
      if (action === 'storage') {
        const to = storageKind(b.storage);
        if (to === 'local') await storage.requireDisk(0);
        return { changed: nodes.setStorage(req.user, ids, to) };
      }
      const parentId = parentOf(b);
      const away = (id: string) => external.touches([id]);
      const work = async () => {
        switch (action) {
          case 'move':
          case 'copy':
            if (external.touches(ids, parentId)) await external.transfer(req.user, ids, parentId, action === 'move');
            else nodes[action](req.user, ids, parentId);
            break;
          case 'trash':
            nodes.trash(req.user, ids.filter((id) => !away(id)));
            for (const id of ids.filter(away)) await external.trash(req.user, id);
            break;
          case 'restore':
            nodes.restore(req.user, ids.filter((id) => !away(id)));
            for (const id of ids.filter(away)) await external.restore(req.user, id);
            break;
          case 'delete':
            if (b.skipTrash === true) await external.erase(req.user, ids);
            else await external.purge(ids.map((id) => nodes.needTrashed(req.user, id)));
            break;
          default:
            throw notFound();
        }
        return { ok: true };
      };
      return jobs.run(req.user.id, work);
    });
    api.delete('/api/trash', async (req) =>
      jobs.run(req.user.id, async () => {
        await external.purge(nodes.trashOf(req.user.id));
        return { ok: true };
      }),
    );
    api.get<P<'id'>>('/api/jobs/:id', async (req) => jobs.wait(req.user.id, req.params.id));

    // file content
    api.get<P<'id'> & Q<'dl'>>('/api/files/:id', async (req, reply) => {
      const n = nodes.need(req.user, req.params.id);
      if (n.type !== 'file') throw badRequest();
      return sendNode(ctx, req, reply, n, { download: req.query.dl === '1' });
    });
    api.get<P<'id'>>('/api/files/:id/archive', async (req) => {
      const n = nodes.need(req.user, req.params.id);
      if (n.type !== 'file') throw badRequest();
      return listArchive(n.name, await nodeSource(ctx, n));
    });
    api.get<P<'id' | 'vid'>>('/api/files/:id/versions/:vid', async (req, reply) => {
      const n = nodes.need(req.user, req.params.id);
      const v = nodes.version(n.id, req.params.vid);
      return sendBlob(ctx, req, reply, v.blob_id, { name: n.name, mime: n.mime, download: true });
    });
    api.post<P<'id' | 'vid'>>('/api/files/:id/versions/:vid/restore', async (req) => {
      const { id, vid } = req.params;
      const n = nodes.need(req.user, id, 'editor');
      return jobs.run(req.user.id, async () => {
        if (n.mount_id) await external.restoreVersion(req.user, n, vid);
        else nodes.restoreVersion(req.user, id, vid);
        return { ok: true };
      });
    });
    api.delete<P<'id' | 'vid'>>('/api/files/:id/versions/:vid', async (req) => {
      nodes.deleteVersion(req.user, req.params.id, req.params.vid);
      return { ok: true };
    });

    api.get<P<'id'>>('/api/files/:id/thumb', async (req, reply) => {
      const row = nodes.row(req.params.id);
      const n = nodes.need(req.user, req.params.id, 'viewer', { trashed: !!row?.trashed_at });
      return sendThumb(n, reply);
    });
    // Thumbnails are drawn by the uploading browser, which keeps the server free of image libraries.
    api.put<P<'id'>>('/api/files/:id/thumb', async (req) => {
      const n = nodes.need(req.user, req.params.id, 'editor');
      if (n.type !== 'file') throw badRequest();
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.body as Readable) {
        size += chunk.length;
        if (size > 256 * 1024) throw badRequest('thumb_too_large');
        parts.push(chunk);
      }
      const data = Buffer.concat(parts);
      const webp = data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP';
      const jpeg = data[0] === 0xff && data[1] === 0xd8;
      const png = data.toString('latin1', 1, 4) === 'PNG';
      if (!webp && !jpeg && !png) throw badRequest();
      if (n.blob_id) await storage.saveThumb(n.blob_id, data);
      else await external.saveThumb(n.id, data);
      return { ok: true };
    });

    const tickets = new Map<string, { userId: string; ids: string[]; until: number }>();
    api.post('/api/zip', async (req) => {
      const ids = idList(asBody(req.body));
      ids.forEach((id) => nodes.need(req.user, id));
      for (const [k, t] of tickets) if (t.until < now()) tickets.delete(k);
      const id = newId();
      tickets.set(id, { userId: req.user.id, ids, until: now() + 5 * 60_000 });
      return { ticket: id };
    });
    api.get<P<'ticket'>>('/api/zip/:ticket', { exposeHeadRoute: false }, async (req, reply) => {
      const t = tickets.get(req.params.ticket);
      if (!t || t.userId !== req.user.id || t.until < now()) throw notFound();
      t.ids.forEach((id) => nodes.need(req.user, id));
      await external.scan(t.ids);
      const picked = t.ids.map((id) => nodes.need(req.user, id));
      return sendZip(ctx, reply, nodes.archiveEntries(t.ids), picked.length === 1 ? picked[0].name : settings.get('app_name'));
    });

    // uploads
    api.post('/api/uploads/check', async (req) => {
      const b = asBody(req.body);
      const parent = nodes.needFolder(req.user, parentOf(b));
      await external.refresh(parent.id);
      return { existing: idList(b, 'names').filter((n) => nodes.child(parent.ownerId, parent.id, n.normalize('NFC').trim())) };
    });
    api.post('/api/uploads', async (req) => {
      const b = asBody(req.body);
      if (typeof b.size !== 'number' || !Number.isSafeInteger(b.size) || b.size < 0) throw badRequest('bad_request', { field: 'size' });
      return uploads.start(req.user, {
        parentId: parentOf(b),
        replaceId: b.replaceId ? str(b, 'replaceId', 64) : null,
        name: b.name,
        size: b.size,
        storage: storageKind(b.storage),
        conflict: b.conflict === 'replace' ? 'replace' : 'rename',
        encrypt: typeof b.encrypt === 'boolean' ? b.encrypt : undefined,
      });
    });
    api.get<P<'id'>>('/api/uploads/:id', async (req) => {
      const u = uploads.get(req.user, req.params.id);
      return { id: u.id, received: uploads.received(u), chunkSize: config.uploadChunk };
    });
    api.put<P<'id'> & Q<'offset'>>('/api/uploads/:id', async (req) =>
      uploads.write(req.user, req.params.id, Number(req.query.offset), req.body as Readable, Number(req.headers['content-length'] ?? 0)),
    );
    api.post<P<'id'>>('/api/uploads/:id/finish', async (req) =>
      jobs.run(req.user.id, async () => nodes.one(req.user, await uploads.finish(req.user, req.params.id)), `upload-${req.params.id}`),
    );
    api.delete<P<'id'>>('/api/uploads/:id', async (req) => {
      await uploads.cancel(req.user, req.params.id);
      return { ok: true };
    });

    // sharing
    api.get<Q<'q'>>('/api/people', async (req) => {
      const q = (req.query.q || '').trim().replace(/[\\%_]/g, '\\$&');
      if (!q) return [];
      return db.all(
        `SELECT id, username, name FROM users WHERE id<>?1 AND disabled=0 AND (username LIKE ?2 ESCAPE '\\' OR name LIKE ?2 ESCAPE '\\') LIMIT 8`,
        req.user.id, `%${q}%`,
      );
    });
    api.get<P<'id'>>('/api/nodes/:id/sharing', async (req) => {
      const n = nodes.need(req.user, req.params.id, 'owner');
      return {
        people: db.all(
          'SELECT u.id, u.username, u.name, s.role FROM shares s JOIN users u ON u.id=s.user_id WHERE s.node_id=? ORDER BY s.created_at',
          n.id,
        ),
        links: links.forNode(n.id),
      };
    });
    api.put<P<'id' | 'userId'>>('/api/nodes/:id/shares/:userId', async (req) => {
      const n = nodes.need(req.user, req.params.id, 'owner');
      const { role } = asBody(req.body);
      const target = auth.user(req.params.userId);
      if ((role !== 'viewer' && role !== 'editor') || !target || target.id === req.user.id) throw badRequest();
      db.run(
        'INSERT INTO shares(node_id,user_id,role,created_at) VALUES(?,?,?,?) ON CONFLICT(node_id,user_id) DO UPDATE SET role=excluded.role',
        n.id, target.id, role, now(),
      );
      nodes.log(req.user, n.id, 'share', target.name);
      return { ok: true };
    });
    api.delete<P<'id' | 'userId'>>('/api/nodes/:id/shares/:userId', async (req) => {
      // Owners can remove anyone; people a node was shared with can remove themselves.
      if (req.params.userId !== req.user.id) nodes.need(req.user, req.params.id, 'owner');
      db.run('DELETE FROM shares WHERE node_id=? AND user_id=?', req.params.id, req.params.userId);
      return { ok: true };
    });
    api.get('/api/links', async (req) => links.mine(req.user));
    api.post<P<'id'>>('/api/nodes/:id/links', async (req) => links.create(req.user, req.params.id, asBody(req.body)));
    api.patch<P<'id'>>('/api/links/:id', async (req) => links.update(req.user, req.params.id, asBody(req.body)));
    api.delete<P<'id'>>('/api/links/:id', async (req) => {
      links.remove(req.user, req.params.id);
      return { ok: true };
    });

    registerAdmin(api, ctx);
  });

  // ---- web client ----

  const hasWeb = existsSync(config.webDir);
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: config.webDir,
      wildcard: false,
      // build.mjs leaves a compressed copy next to each large file.
      preCompressed: true,
      setHeaders: (res, file) => {
        res.header('cache-control', /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache');
        if (file.endsWith('.html')) res.header('content-security-policy', APP_CSP);
      },
    });
  }
  app.setNotFoundHandler((req: FastifyRequest, reply) => {
    if (hasWeb && req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/')) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found' });
  });

  // ---- background work ----

  let rounds = 0;
  const housekeeping = async () => {
    db.run('DELETE FROM sessions WHERE expires_at<?', now());
    db.run('DELETE FROM activity WHERE created_at<?', now() - 180 * 86400_000);
    const expired = nodes.expiredTrash();
    nodes.purge(expired.filter((n) => !n.mount_id).map((n) => n.id));
    // Other machines may be slow or away, which must not hold up anything here. What fails is tried again next time.
    external.purge(expired.filter((n) => n.mount_id)).catch((e) => app.log.warn(e, 'could not empty the trash of an external folder'));
    if (rounds++ % 12 === 0) void external.indexAll();
    await uploads.sweep();
  };
  let timer: NodeJS.Timeout;
  app.addHook('onReady', async () => {
    await housekeeping();
    timer = setInterval(() => housekeeping().catch((e) => app.log.error(e)), 3600_000);
    ctx.worker.start();
  });
  app.addHook('onClose', async () => {
    clearInterval(timer);
    external.stop();
    await uploads.stop();
    await jobs.stop();
    await ctx.worker.stop();
    await ctx.telegram.close();
    await db.stopReader();
    db.close();
  });
  return { app, ctx };
}
