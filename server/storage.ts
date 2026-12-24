import { createReadStream, mkdirSync, readdirSync, statSync } from 'node:fs';
import { mkdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Ctx } from './context.ts';
import { ApiError } from './errors.ts';
import { openSegments, SEGMENT, segmentData, storedSize } from './segments.ts';
import { unseal, type ChunkRow } from './telegram.ts';
import { now } from './util.ts';

export interface BlobRow {
  id: string;
  size: number;
  storage: 'local' | 'telegram';
  target: 'local' | 'telegram' | null;
  has_thumb: number;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  encrypt: number | null;
  created_at: number;
}

/** What is fetched from Telegram and cached in one go: a whole small piece, or a slice of a large one. */
interface Block {
  chunk: ChunkRow;
  /** Number of the slice within a large piece. */
  n: number;
  name: string;
  offset: number;
  size: number;
}

/** Segments per slice. Small enough for playback to start and jump quickly. */
const SLICE = 4;

export class Storage {
  private ctx: Ctx;
  private cache = new Map<string, { size: number; used: number }>();
  private cacheSize = 0;
  private loading = new Map<string, Promise<string>>();

  constructor(ctx: Ctx) {
    this.ctx = ctx;
    for (const d of ['blobs', 'thumbs', 'tmp', 'cache']) mkdirSync(this.dir(d), { recursive: true });
    for (const f of readdirSync(this.dir('cache'))) {
      const st = statSync(path.join(this.dir('cache'), f));
      this.cache.set(f, { size: st.size, used: st.mtimeMs });
      this.cacheSize += st.size;
    }
  }

  dir(name: string) {
    return path.join(this.ctx.config.dataDir, name);
  }
  blobPath(id: string) {
    return path.join(this.dir('blobs'), id.slice(0, 2), id);
  }
  thumbPath(id: string) {
    return path.join(this.dir('thumbs'), id.slice(0, 2), id);
  }
  tmpPath(name: string) {
    return path.join(this.dir('tmp'), name);
  }

  blob(id: string): BlobRow | undefined {
    return this.ctx.db.get<BlobRow>('SELECT * FROM blobs WHERE id=?', id);
  }
  chunks(blobId: string): ChunkRow[] {
    return this.ctx.db.all<ChunkRow>('SELECT * FROM blob_chunks WHERE blob_id=? ORDER BY idx', blobId);
  }

  /** Whether a blob is, or would be, encrypted on Telegram. */
  encrypted(blob: Pick<BlobRow, 'id' | 'encrypt'>): boolean {
    if (blob.encrypt !== null) return !!blob.encrypt;
    const sent = this.ctx.db.get<{ sealed: number }>('SELECT key IS NOT NULL sealed FROM blob_chunks WHERE blob_id=? LIMIT 1', blob.id);
    return sent ? !!sent.sealed : this.ctx.settings.bool('tg_encrypt');
  }

  /** Size of the next piece if it should go out over MTProto, or 0 if the Bot API takes it. */
  bigPiece(left: number, encrypted: boolean): number {
    const { config, telegram } = this.ctx;
    // Whatever the Bot API can handle stays readable without the MTProto connection.
    return left > config.tgChunk && telegram.mtproto ? Math.min(left, config.tgSegments * segmentData(encrypted)) : 0;
  }

  async disk(): Promise<{ total: number; free: number }> {
    const s = await statfs(this.ctx.config.dataDir);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  }

  async requireDisk(bytes: number) {
    const { free } = await this.disk();
    if (free - bytes < this.ctx.config.reserveBytes) throw new ApiError(507, 'disk_full');
  }

  /** Moves a finished file into place under its blob id. */
  async adopt(tmp: string, id: string) {
    const dest = this.blobPath(id);
    await mkdir(path.dirname(dest), { recursive: true });
    await rename(tmp, dest);
  }

  /** Opens bytes start..end (inclusive). Fails before returning if the first byte is unreachable. */
  async open(blob: BlobRow, start = 0, end = blob.size - 1): Promise<Readable> {
    if (blob.size === 0) return Readable.from([]);
    if (blob.storage === 'local') {
      const s = createReadStream(this.blobPath(blob.id), { start, end });
      await new Promise<void>((resolve, reject) => {
        s.once('open', () => resolve());
        s.once('error', () => reject(new ApiError(500, 'file_missing')));
      });
      return s;
    }
    const blocks = this.blocks(blob.id).filter((b) => b.offset <= end && b.offset + b.size > start);
    await this.blockFile(blocks[0]);
    return Readable.from(this.streamBlocks(blocks, start, end), { objectMode: false });
  }

  /** Everything a blob on Telegram consists of, in order. */
  blocks(blobId: string): Block[] {
    return this.chunks(blobId).flatMap((chunk) => {
      const name = `${chunk.blob_id}.${chunk.idx}`;
      if (chunk.file_id) return [{ chunk, n: 0, name, offset: chunk.offset, size: chunk.size }];
      const step = SLICE * segmentData(!!chunk.key);
      return Array.from({ length: Math.ceil(chunk.size / step) }, (_, n) => ({
        chunk, n, name: `${name}.${n}`, offset: chunk.offset + n * step, size: Math.min(step, chunk.size - n * step),
      }));
    });
  }

  private async *streamBlocks(blocks: Block[], start: number, end: number) {
    for (let i = 0; i < blocks.length; i++) {
      const c = blocks[i];
      const file = await this.blockFile(c);
      for (const next of blocks.slice(i + 1, i + (c.chunk.file_id ? 2 : 3))) this.blockFile(next).catch(() => {});
      yield* createReadStream(file, {
        start: Math.max(0, start - c.offset),
        end: Math.min(c.size - 1, end - c.offset),
        highWaterMark: 256 * 1024,
      });
    }
  }

  async fetchBlock(b: Block): Promise<Buffer> {
    const { chunk: c, n } = b;
    let data: Buffer;
    if (c.file_id) {
      const body = await this.ctx.telegram.download(c.file_id);
      data = c.key ? unseal(body, c.key) : body;
    } else {
      const body = await this.ctx.telegram.readBig(c.chat_id, c.message_id, n * SLICE * SEGMENT, storedSize(b.size, !!c.key));
      data = c.key ? openSegments(body, c.key, n * SLICE) : body;
    }
    if (data.length !== b.size) throw new Error(`Chunk ${b.name} has the wrong size`);
    return data;
  }

  /** Path of a decrypted block on disk, downloading it once even under concurrent reads. */
  private async blockFile(b: Block): Promise<string> {
    const { name } = b;
    const file = path.join(this.dir('cache'), name);
    const hit = this.cache.get(name);
    if (hit) {
      hit.used = now();
      return file;
    }
    let job = this.loading.get(name);
    if (!job) {
      job = (async () => {
        const data = await this.fetchBlock(b);
        const tmp = this.tmpPath(`cache-${name}`);
        await writeFile(tmp, data);
        await rename(tmp, file);
        this.cache.set(name, { size: data.length, used: now() });
        this.cacheSize += data.length;
        await this.evict(name);
        return file;
      })().finally(() => this.loading.delete(name));
      this.loading.set(name, job);
    }
    return job;
  }

  private async evict(keep: string) {
    if (this.cacheSize <= this.ctx.config.cacheBytes) return;
    const recent = now() - 60_000;
    for (const [name, e] of [...this.cache].sort((a, b) => a[1].used - b[1].used)) {
      if (this.cacheSize <= this.ctx.config.cacheBytes) break;
      // Chunks touched in the last minute are probably being streamed right now.
      if (name !== keep && e.used < recent) await this.dropCached(name);
    }
  }

  private async dropCached(name: string) {
    const e = this.cache.get(name);
    if (!e) return;
    this.cache.delete(name);
    this.cacheSize -= e.size;
    await rm(path.join(this.dir('cache'), name), { force: true }).catch(() => {});
  }

  /** Forgets a blob's Telegram messages. Call inside a transaction. */
  dropChunks(blobId: string, delayMs = 0) {
    const { db } = this.ctx;
    db.run(
      'INSERT INTO tg_deletions(chat_id,message_id,due_at) SELECT chat_id,message_id,? FROM blob_chunks WHERE blob_id=?',
      now() + delayMs,
      blobId,
    );
    db.run('DELETE FROM blob_chunks WHERE blob_id=?', blobId);
    for (const name of this.cache.keys()) if (name.startsWith(`${blobId}.`)) void this.dropCached(name);
  }

  /** Deletes blobs that no file or version refers to any more. */
  release(ids: Iterable<string | null>) {
    const { db, log } = this.ctx;
    for (const id of new Set(ids)) {
      if (!id) continue;
      const used = db.get(
        'SELECT 1 FROM nodes WHERE blob_id=?1 UNION ALL SELECT 1 FROM versions WHERE blob_id=?1 LIMIT 1',
        id,
      );
      if (used) continue;
      this.dropChunks(id);
      db.run('DELETE FROM blobs WHERE id=?', id);
      db.afterCommit(() => {
        for (const file of [this.blobPath(id), this.thumbPath(id)]) {
          rm(file, { force: true }).catch((e) => log.warn({ err: e, file }, 'could not delete file'));
        }
      });
    }
    db.afterCommit(() => this.ctx.worker.kick());
  }

  dropThumbs(ids: string[]) {
    this.ctx.db.afterCommit(() => ids.forEach((id) => void rm(this.thumbPath(id), { force: true }).catch(() => {})));
  }

  async writeThumb(id: string, data: Buffer) {
    await mkdir(path.dirname(this.thumbPath(id)), { recursive: true });
    await writeFile(this.thumbPath(id), data);
  }

  async saveThumb(blobId: string, data: Buffer) {
    await this.writeThumb(blobId, data);
    this.ctx.db.run('UPDATE blobs SET has_thumb=1 WHERE id=?', blobId);
  }
}
