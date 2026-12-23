import { createReadStream, createWriteStream } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { User } from './auth.ts';
import type { Ctx } from './context.ts';
import { ApiError, badRequest, conflict, notFound } from './errors.ts';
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
}

/** Resumable uploads: the browser sends sequential pieces, each confirmed before the next. */
export class Uploads {
  private ctx: Ctx;
  private busy = new Set<string>();
  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  private file(id: string) {
    return this.ctx.storage.tmpPath(`upload-${id}`);
  }

  get(user: User, id: string): UploadRow {
    const u = this.ctx.db.get<UploadRow>('SELECT * FROM uploads WHERE id=? AND user_id=?', id, user.id);
    if (!u) throw notFound('upload_gone');
    return u;
  }

  async start(user: User, o: { parentId: string | null; replaceId: string | null; name: unknown; size: number; storage: 'local' | 'telegram'; conflict: string }) {
    const { db, external, nodes, storage, settings } = this.ctx;
    // Files for other machines wait on the server disk until they are complete, and count towards nobody's quota.
    const away = external.touches(o.replaceId ? [o.replaceId] : [], o.parentId);
    if (away) o.storage = 'local';
    if (o.storage === 'telegram' && !settings.telegramReady) throw conflict('telegram_disabled');
    let { parentId } = o;
    let ownerId: string;
    let name: string;
    if (o.replaceId) {
      const node = nodes.need(user, o.replaceId, 'editor');
      if (node.type !== 'file') throw badRequest();
      ({ name, parent_id: parentId, owner_id: ownerId } = node);
    } else {
      name = away ? external.name(o.name) : cleanName(o.name);
      ownerId = nodes.needFolder(user, parentId).ownerId;
    }
    if (o.storage === 'local' && !away) nodes.requireQuota(ownerId, o.size, true);
    await storage.requireDisk(o.size);
    const id = newId();
    await writeFile(this.file(id), '');
    db.run(
      'INSERT INTO uploads(id,user_id,owner_id,parent_id,replace_id,name,size,storage,conflict,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id, user.id, ownerId, parentId, o.replaceId, name, o.size, o.storage, o.conflict, now(),
    );
    return { id, received: 0, chunkSize: this.ctx.config.uploadChunk };
  }

  async write(user: User, id: string, offset: number, body: Readable, declared: number) {
    let limit = 0;
    try {
      const u = this.get(user, id);
      if (this.busy.has(id)) throw conflict('upload_busy');
      if (offset !== u.received) throw new ApiError(409, 'wrong_offset', { received: u.received });
      limit = Math.min(u.size - offset, this.ctx.config.uploadChunk);
      if (declared > limit) throw badRequest('chunk_too_large');
    } catch (e) {
      // Drain the refused body; otherwise the connection drops before the browser sees the reason.
      body.resume();
      throw e;
    }
    this.busy.add(id);
    try {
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
      this.busy.delete(id);
    }
  }

  async finish(user: User, id: string): Promise<string> {
    const { db, external, nodes, storage, worker } = this.ctx;
    const u = this.get(user, id);
    if (this.busy.has(id)) throw conflict('upload_busy');
    if (u.received !== u.size) throw new ApiError(409, 'wrong_offset', { received: u.received });
    this.busy.add(id);
    try {
      // Rights may have changed while the upload was running.
      if (u.replace_id) nodes.need(user, u.replace_id, 'editor');
      else nodes.needFolder(user, u.parent_id);
      if (external.touches(u.replace_id ? [u.replace_id] : [], u.parent_id)) {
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
          return nodes.addFile(user, {
            ownerId: u.owner_id,
            parentId: u.parent_id,
            replaceId: u.replace_id,
            name: u.name,
            mime: mimeOf(u.name),
            blobId,
            size: u.size,
            storage: u.storage,
            conflict: u.conflict,
          });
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

  /** Hands a finished upload to `use` as a plain file instead of adding it to a drive. */
  async consume<T>(user: User, id: string, use: (file: string) => Promise<T>): Promise<T> {
    const u = this.get(user, id);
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
    this.ctx.db.run('DELETE FROM uploads WHERE id=?', u.id);
    await rm(this.file(u.id), { force: true }).catch(() => {});
  }

  async sweep() {
    for (const u of this.ctx.db.all<{ id: string }>('SELECT id FROM uploads WHERE updated_at<?', now() - 2 * 86400_000)) {
      if (this.busy.has(u.id)) continue;
      this.ctx.db.run('DELETE FROM uploads WHERE id=?', u.id);
      await rm(this.file(u.id), { force: true }).catch(() => {});
    }
  }
}
