import { createReadStream, createWriteStream } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { User } from './auth.ts';
import type { Ctx } from './context.ts';
import { ApiError, badRequest, conflict, notFound } from './errors.ts';
import { Relay } from './relay.ts';
import { mimeOf } from './send.ts';
import { cleanName, newId, now } from './util.ts';

interface UploadRow {
  id: string;
  user_id: string;
  owner_id: string;
  parent_id: string | null;
  replace_id: string | null;
  name: string;
  size: number;
  received: number;
  storage: 'local' | 'telegram';
  conflict: string;
  /** Passed on to Telegram as it arrives instead of being kept on the server disk. */
  direct: number;
  encrypt: number | null;
}

/** Resumable uploads: the browser sends sequential pieces, each confirmed before the next. */
export class Uploads {
  private ctx: Ctx;
  private busy = new Set<string>();
  private relay: Relay;
  constructor(ctx: Ctx) {
    this.ctx = ctx;
    this.relay = new Relay(ctx);
  }

  private file(id: string) {
    return this.ctx.storage.tmpPath(`upload-${id}`);
  }

  get(user: User, id: string): UploadRow {
    const u = this.ctx.db.get<UploadRow>('SELECT * FROM uploads WHERE id=? AND user_id=?', id, user.id);
    if (!u) throw notFound('upload_gone');
    return u;
  }

  received(u: UploadRow) {
    return u.direct ? this.relay.received(u) : u.received;
  }

  async start(user: User, o: { parentId: string | null; replaceId: string | null; name: unknown; size: number; storage: 'local' | 'telegram'; conflict: string; encrypt?: boolean }) {
    const { db, external, nodes, storage, settings } = this.ctx;
    // Files for other machines wait on the server disk until they are complete, and count towards nobody's quota.
    const away = external.touches(o.replaceId ? [o.replaceId] : [], o.parentId);
    if (away) o.storage = 'local';
    if (o.storage === 'telegram' && !settings.telegramReady) throw conflict('telegram_disabled');
    let { parentId } = o;
    let ownerId: string;
    let name: string;
    let { encrypt } = o;
    if (o.replaceId) {
      const node = nodes.need(user, o.replaceId, 'editor');
      if (node.type !== 'file') throw badRequest();
      ({ name, parent_id: parentId, owner_id: ownerId } = node);
      // A new version is kept the way the file was, unless told otherwise.
      const old = node.blob_id ? storage.blob(node.blob_id) : undefined;
      if (old) encrypt ??= storage.encrypted(old);
    } else {
      name = away ? external.name(o.name) : cleanName(o.name);
      ownerId = nodes.needFolder(user, parentId).ownerId;
    }
    if (o.storage === 'local' && !away) nodes.requireQuota(ownerId, o.size, true);
    // Smaller files fit in one message. They take the disk, so they survive Telegram being away.
    const direct = o.storage === 'telegram' && o.size > this.ctx.config.tgChunk;
    encrypt ??= settings.bool('tg_encrypt');
    const id = newId();
    if (!direct) {
      await storage.requireDisk(o.size);
      await writeFile(this.file(id), '');
    }
    db.run(
      'INSERT INTO uploads(id,user_id,owner_id,parent_id,replace_id,name,size,storage,conflict,direct,encrypt,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      id, user.id, ownerId, parentId, o.replaceId, name, o.size, o.storage, o.conflict, Number(direct), o.storage === 'telegram' ? Number(encrypt) : null, now(),
    );
    return { id, received: 0, chunkSize: this.ctx.config.uploadChunk };
  }

  async write(user: User, id: string, offset: number, body: Readable, declared: number) {
    let limit = 0;
    let u: UploadRow;
    try {
      u = this.get(user, id);
      if (this.busy.has(id)) throw conflict('upload_busy');
      if (u.direct) this.relay.check(id);
      const received = this.received(u);
      if (offset !== received) throw new ApiError(409, 'wrong_offset', { received });
      limit = Math.min(u.size - offset, this.ctx.config.uploadChunk);
      if (declared > limit) throw badRequest('chunk_too_large');
    } catch (e) {
      // Drain the refused body; otherwise the connection drops before the browser sees the reason.
      body.resume();
      throw e;
    }
    this.busy.add(id);
    try {
      if (u.direct) return { received: await this.relay.write(u, body, limit) };
      let bytes = 0;
      const count = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          cb(bytes > limit ? badRequest('chunk_too_large') : null, chunk);
        },
      });
      await pipeline(body, count, createWriteStream(this.file(id), { flags: 'r+', start: offset }));
      this.ctx.db.run('UPDATE uploads SET received=?, updated_at=? WHERE id=?', offset + bytes, now(), id);
      return { received: offset + bytes };
    } finally {
      if (u.direct) body.resume();
      this.busy.delete(id);
    }
  }

  async finish(user: User, id: string): Promise<string> {
    const { db, external, nodes, storage, worker } = this.ctx;
    let u = this.get(user, id);
    if (this.busy.has(id)) throw conflict('upload_busy');
    this.busy.add(id);
    try {
      if (u.direct) {
        await this.relay.flush(id);
        u = this.get(user, id);
      }
      if (u.received !== u.size) throw new ApiError(409, 'wrong_offset', { received: this.received(u) });
      // Rights may have changed while the upload was running.
      if (u.replace_id) nodes.need(user, u.replace_id, 'editor');
      else nodes.needFolder(user, u.parent_id);
      const away = external.touches(u.replace_id ? [u.replace_id] : [], u.parent_id);
      if (u.direct) {
        if (away) throw notFound();
        const nodeId = db.tx(() => {
          const blobId = newId();
          const added = nodes.addFile(user, this.entry(u, blobId));
          db.run(
            `INSERT INTO blob_chunks(blob_id,idx,offset,size,chat_id,message_id,file_id,key)
             SELECT ?,idx,offset,size,chat_id,message_id,file_id,key FROM upload_chunks WHERE upload_id=?`,
            blobId, id,
          );
          db.run('DELETE FROM uploads WHERE id=?', id);
          return added;
        });
        this.relay.close(id);
        return nodeId;
      }
      if (away) {
        const open = async () => createReadStream(this.file(id));
        const nodeId = await external.receive(
          user,
          { parentId: u.parent_id, replaceId: u.replace_id, name: u.name, conflict: u.conflict },
          { size: u.size, mtime: now(), open },
        );
        db.run('DELETE FROM uploads WHERE id=?', id);
        await rm(this.file(id), { force: true }).catch(() => {});
        return nodeId;
      }
      const blobId = newId();
      await storage.adopt(this.file(id), blobId);
      try {
        const nodeId = db.tx(() => {
          db.run('DELETE FROM uploads WHERE id=?', id);
          return nodes.addFile(user, this.entry(u, blobId));
        });
        worker.kick();
        return nodeId;
      } catch (e) {
        await rm(storage.blobPath(blobId), { force: true });
        throw e;
      }
    } finally {
      this.busy.delete(id);
    }
  }

  private entry(u: UploadRow, blobId: string) {
    return {
      ownerId: u.owner_id,
      parentId: u.parent_id,
      replaceId: u.replace_id,
      name: u.name,
      mime: mimeOf(u.name),
      blobId,
      size: u.size,
      storage: u.storage,
      conflict: u.conflict,
      direct: !!u.direct,
      encrypt: u.encrypt,
    };
  }

  /** Hands a finished upload to `use` as a plain file instead of adding it to a drive. */
  async consume<T>(user: User, id: string, use: (file: string) => Promise<T>): Promise<T> {
    const u = this.get(user, id);
    if (u.direct) throw badRequest();
    if (this.busy.has(id)) throw conflict('upload_busy');
    if (u.received !== u.size) throw new ApiError(409, 'wrong_offset', { received: u.received });
    this.busy.add(id);
    try {
      return await use(this.file(id));
    } finally {
      this.busy.delete(id);
      this.ctx.db.run('DELETE FROM uploads WHERE id=?', id);
      await rm(this.file(id), { force: true }).catch(() => {});
    }
  }

  async cancel(user: User, id: string) {
    const u = this.get(user, id);
    this.dropAll('id=?', u.id);
    await rm(this.file(u.id), { force: true }).catch(() => {});
  }

  /** Forgets unfinished uploads along with what Telegram already has of them. */
  dropAll(where: string, ...params: string[]) {
    const { db, worker } = this.ctx;
    db.tx(() => {
      const ids = db.all<{ id: string }>(`SELECT id FROM uploads WHERE ${where}`, ...params);
      for (const { id } of ids) {
        db.run(
          'INSERT INTO tg_deletions(chat_id,message_id,due_at) SELECT chat_id,message_id,? FROM upload_chunks WHERE upload_id=?',
          now(), id,
        );
        db.run('DELETE FROM uploads WHERE id=?', id);
      }
      db.afterCommit(() => {
        for (const { id } of ids) this.relay.close(id);
        if (ids.length) worker.kick();
      });
    });
  }

  stop() {
    return this.relay.stop();
  }

  async sweep() {
    for (const u of this.ctx.db.all<{ id: string }>('SELECT id FROM uploads WHERE updated_at<?', now() - 2 * 86400_000)) {
      if (this.busy.has(u.id)) continue;
      this.dropAll('id=?', u.id);
      await rm(this.file(u.id), { force: true }).catch(() => {});
    }
  }
}
