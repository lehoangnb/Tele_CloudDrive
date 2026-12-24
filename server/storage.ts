import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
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

/** What is fetched from Telegram and cached in one go: a whole small piece, or some segments of a large one. */
interface Block {
  chunk: ChunkRow;
  /** Number of the first segment within a large piece. */
  first: number;
  name: string;
  offset: number;
  size: number;
}

interface Load {
  file: Promise<string>;
  /** Gives up the download. Absent once everything has arrived. */
  stop?: AbortController;
}

/** Segments a stream fetches at once to begin with, so that jumping around does not ask for much in vain. */
const START = 4;
/** Segments it holds on to at most, the current one included, once it has kept going for a while. */
const WINDOW = 12;
/** How long an abandoned download goes on. Players often close a connection only to ask for the same place again. */
const GRACE = 500;

export class Storage {
  private ctx: Ctx;
  private cache = new Map<string, { size: number; used: number }>();
  /** Bytes in the cache, including blocks being written to it. */
  private cacheSize = 0;
  private readonly cacheDir: string;
  /** Blocks that running streams are reading or about to read, with the number of streams. These are never evicted. */
  private pins = new Map<string, number>();
  private loading = new Map<string, Load>();

  constructor(ctx: Ctx) {
    this.ctx = ctx;
    for (const d of ['blobs', 'thumbs', 'tmp']) mkdirSync(this.dir(d), { recursive: true });
    const { cacheDir } = ctx.config;
    // A folder of our own, because everything in it is ours to delete.
    this.cacheDir = cacheDir ? path.join(cacheDir, 'clouddrive-cache') : this.dir('cache');
    // What was cached before the setting changed would otherwise take up the disk for good.
    if (cacheDir) for (const f of existsSync(this.dir('cache')) ? readdirSync(this.dir('cache'), { withFileTypes: true }) : []) {
      if (f.isFile()) rmSync(path.join(this.dir('cache'), f.name), { force: true });
    }
    mkdirSync(this.cacheDir, { recursive: true });
    for (const f of readdirSync(this.cacheDir)) {
      const file = path.join(this.cacheDir, f);
      if (f.endsWith('.tmp')) {
        rmSync(file, { force: true });
        continue;
      }
      const st = statSync(file);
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

  /** Opens bytes start..end (inclusive). Fails before returning if the first byte is unreachable. `signal` ends the stream early. */
  async open(blob: BlobRow, start = 0, end = blob.size - 1, signal?: AbortSignal): Promise<Readable> {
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
    const stop = new AbortController();
    const bytes = this.streamBlocks(blocks, start, end, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
    let first: IteratorResult<Buffer, void> | null = await bytes.next();
    const s = new Readable({
      read() {
        const next = first ? Promise.resolve(first) : bytes.next();
        first = null;
        next.then((r) => s.push(r.done ? null : r.value), (e) => s.destroy(e));
      },
      // Also reached by streams nobody ever read from, which hold on to blocks all the same.
      destroy(e, done) {
        signal?.removeEventListener('abort', quit);
        stop.abort();
        bytes.return().then(() => done(e), () => done(e));
      },
    });
    const quit = () => void s.destroy();
    if (signal?.aborted) quit();
    else signal?.addEventListener('abort', quit, { once: true });
    return s;
  }

  /** Everything a blob on Telegram consists of, in order. Large pieces come in blocks of `segments`. */
  blocks(blobId: string, segments = 1): Block[] {
    return this.chunks(blobId).flatMap((chunk) => {
      const name = `${chunk.blob_id}.${chunk.idx}`;
      if (chunk.file_id) return [{ chunk, first: 0, name, offset: chunk.offset, size: chunk.size }];
      const step = segments * segmentData(!!chunk.key);
      return Array.from({ length: Math.ceil(chunk.size / step) }, (_, n) => ({
        chunk, first: n * segments, name: `${name}.s${n * segments}x${segments}`, offset: chunk.offset + n * step, size: Math.min(step, chunk.size - n * step),
      }));
    });
  }

  private async *streamBlocks(blocks: Block[], start: number, end: number, signal: AbortSignal): AsyncGenerator<Buffer, void, undefined> {
    let held: Block[] = [];
    try {
      for (let i = 0; i < blocks.length; i++) {
        const c = blocks[i];
        const window = [c];
        for (const next of blocks.slice(i + 1, i + Math.min(WINDOW, START + 2 * i))) {
          window.push(next);
          // Whole pieces are so large that one of them is plenty.
          if (next.chunk.file_id) break;
        }
        this.pin(window);
        this.unpin(held);
        held = window;
        const ready = this.blockFile(c);
        const ahead = () => window.slice(1).forEach((next) => this.blockFile(next).catch(() => {}));
        // Segments arrive in the order they are asked for, whereas a second whole piece would slow down the first.
        if (!c.chunk.file_id) ahead();
        const file = await unlessAborted(ready, signal);
        if (c.chunk.file_id) ahead();
        yield* createReadStream(file, {
          start: Math.max(0, start - c.offset),
          end: Math.min(c.size - 1, end - c.offset),
          highWaterMark: 256 * 1024,
        });
      }
    } finally {
      this.unpin(held);
    }
  }

  private pin(blocks: Block[]) {
    for (const { name } of blocks) this.pins.set(name, (this.pins.get(name) ?? 0) + 1);
  }

  private unpin(blocks: Block[]) {
    for (const { name } of blocks) {
      const n = this.pins.get(name)! - 1;
      if (n) this.pins.set(name, n);
      else {
        this.pins.delete(name);
        if (this.loading.get(name)?.stop) setTimeout(() => this.abandon(name), GRACE).unref();
      }
    }
  }

  /** Stops a download that no stream is waiting for any more, as it would slow down the ones that matter. */
  private abandon(name: string) {
    const load = this.loading.get(name);
    if (!load?.stop || this.pins.has(name)) return;
    this.loading.delete(name);
    load.stop.abort();
  }

  async fetchBlock(b: Block, signal?: AbortSignal): Promise<Buffer> {
    const { chunk: c, first } = b;
    let data: Buffer;
    if (c.file_id) {
      const body = await this.ctx.telegram.download(c.file_id, undefined, signal);
      data = c.key ? unseal(body, c.key) : body;
    } else {
      const body = await this.ctx.telegram.readBig(c.chat_id, c.message_id, first * SEGMENT, storedSize(b.size, !!c.key), signal);
      data = c.key ? openSegments(body, c.key, first) : body;
    }
    if (data.length !== b.size) throw new Error(`Chunk ${b.name} has the wrong size`);
    return data;
  }

  /** Path of a decrypted block in the cache, downloading it once even under concurrent reads. */
  private async blockFile(b: Block): Promise<string> {
    const { name } = b;
    const file = path.join(this.cacheDir, name);
    const hit = this.cache.get(name);
    if (hit) {
      hit.used = now();
      return file;
    }
    let load = this.loading.get(name);
    if (!load) {
      const stop = new AbortController();
      const mine: Load = { stop, file: null! };
      mine.file = (async () => {
        const data = await this.fetchBlock(b, stop.signal);
        stop.signal.throwIfAborted();
        delete mine.stop;
        // Next to its destination, as files cannot be renamed from one file system to another.
        const tmp = `${file}.tmp`;
        this.cacheSize += data.length;
        try {
          // Beforehand, because a cache in memory may have no room beyond its budget.
          await this.evict();
          await writeFile(tmp, data);
          await rename(tmp, file);
        } catch (e) {
          this.cacheSize -= data.length;
          await rm(tmp, { force: true }).catch(() => {});
          throw e;
        }
        this.cache.set(name, { size: data.length, used: now() });
        return file;
      })().finally(() => {
        // An abandoned download may have been replaced by a new one.
        if (this.loading.get(name) === mine) this.loading.delete(name);
      });
      this.loading.set(name, mine);
      load = mine;
    }
    return load.file;
  }

  private async evict() {
    if (this.cacheSize <= this.ctx.config.cacheBytes) return;
    for (const [name] of [...this.cache].sort((a, b) => a[1].used - b[1].used)) {
      if (this.cacheSize <= this.ctx.config.cacheBytes) break;
      if (!this.pins.has(name)) await this.dropCached(name);
    }
  }

  private async dropCached(name: string) {
    const e = this.cache.get(name);
    if (!e) return;
    this.cache.delete(name);
    this.cacheSize -= e.size;
    await rm(path.join(this.cacheDir, name), { force: true }).catch(() => {});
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

/** Waits for something shared, which goes on for the others when this one stops waiting. */
function unlessAborted<T>(job: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const quit = () => reject(signal.reason);
    if (signal.aborted) quit();
    signal.addEventListener('abort', quit, { once: true });
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', quit));
  });
}
