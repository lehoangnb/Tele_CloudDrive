import type { CipherGCM } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Ctx } from './context.ts';
import { ApiError, badRequest, notFound } from './errors.ts';
import { Sealer, storedSize } from './segments.ts';
import { newSeal, pieceName, TelegramError, toApiError, type BigSend } from './telegram.ts';
import { mimeOf } from './send.ts';
import { now } from './util.ts';

export interface RelayUpload {
  id: string;
  name: string;
  size: number;
  received: number;
  encrypt: number | null;
}

/** Either collected in memory and sent at once over the Bot API, or passed on as it arrives over MTProto. */
type Piece = { size: number; filled: number; key: Buffer | null } & (
  | { big: false; buf: Buffer; cipher: CipherGCM | null }
  | { big: true; out: BigSend; sealer: Sealer | null; chatId: string }
);

interface Flow {
  /** Where the piece being filled starts; everything before it was handed to Telegram. */
  start: number;
  idx: number;
  piece: Piece | null;
  sending: Promise<void> | null;
  closed: boolean;
  idle?: NodeJS.Timeout;
}

/** Pieces held in memory at once, across all uploads. Large ones over MTProto do not count, needing only a few MB. Each takes about 19 MB, twice that while it is being sent. */
const PIECES = 4;
/** A browser that sends nothing for this long loses its place in memory and resumes from the last confirmed piece. */
const PATIENCE = 60_000;
/** A large piece has to start over when its place is lost, and hardly takes any memory while it waits. */
const BIG_PATIENCE = 15 * 60_000;

/**
 * Passes large uploads on to Telegram without storing them on the server disk. While one piece is being sent the next
 * one fills up; after that the browser has to wait. Only pieces Telegram has confirmed are recorded in the database,
 * so after a failure or restart the browser is told to continue from there.
 */
export class Relay {
  private ctx: Ctx;
  private flows = new Map<string, Flow>();
  private failures = new Map<string, Error>();
  private sends = new Set<Promise<void>>();
  private free = PIECES;
  private waiting: (() => void)[] = [];
  private stopped = false;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  /** Bytes the browser does not have to send again, as far as we know now. */
  received(u: RelayUpload): number {
    const f = this.flows.get(u.id);
    return f ? f.start + (f.piece?.filled ?? 0) : u.received;
  }

  /** Reports a piece that failed after the request that filled it was already answered. */
  check(id: string) {
    const e = this.failures.get(id);
    this.failures.delete(id);
    if (e) throw e;
  }

  async write(u: RelayUpload, body: Readable, limit: number): Promise<number> {
    const f = this.flows.get(u.id) ?? this.open(u);
    clearTimeout(f.idle);
    let bytes = 0;
    try {
      for await (const chunk of chunksOf(body)) {
        bytes += chunk.length;
        if (bytes > limit) throw badRequest('chunk_too_large');
        for (let at = 0; at < chunk.length; ) {
          this.alive(u.id, f);
          const p = f.piece ?? (await this.newPiece(u, f));
          const part = chunk.subarray(at, at + p.size - p.filled);
          if (p.big) await this.pass(u, f, p, part);
          else (p.cipher ? p.cipher.update(part) : part).copy(p.buf, p.filled);
          p.filled += part.length;
          at += part.length;
          if (p.filled === p.size) {
            await f.sending;
            this.alive(u.id, f);
            this.send(u, f, p);
          }
        }
      }
      // The browser counts the last answer as "all of it arrived", so that has to be true.
      if (this.received(u) === u.size) await this.flush(u.id);
      return this.received(u);
    } finally {
      this.watch(u.id, f);
    }
  }

  private async pass(u: RelayUpload, f: Flow, p: Piece & { big: true }, part: Buffer) {
    try {
      await p.out.write(p.sealer ? p.sealer.push(part) : part);
    } catch (e) {
      this.alive(u.id, f);
      this.ctx.log.warn({ upload: u.id, error: (e as Error).message }, 'could not pass an upload on to Telegram');
      this.close(u.id);
      throw explain(e);
    }
    this.alive(u.id, f);
  }

  /** Waits until Telegram has everything handed to it so far. */
  async flush(id: string) {
    await this.flows.get(id)?.sending;
    this.check(id);
  }

  /** Forgets what is in memory. A piece on its way is still recorded, or deleted again if its upload is gone. */
  close(id: string) {
    this.failures.delete(id);
    const f = this.flows.get(id);
    if (!f) return;
    this.flows.delete(id);
    f.closed = true;
    clearTimeout(f.idle);
    if (f.piece?.big) f.piece.out.abort();
    else if (f.piece) this.release();
    f.piece = null;
  }

  async stop() {
    this.stopped = true;
    for (const id of [...this.flows.keys()]) this.close(id);
    this.ctx.telegram.abortPending();
    await Promise.all(this.sends);
  }

  private open(u: RelayUpload): Flow {
    if (this.stopped) throw new ApiError(503, 'server_error');
    const { n } = this.ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM upload_chunks WHERE upload_id=?', u.id)!;
    const f: Flow = { start: u.received, idx: n, piece: null, sending: null, closed: false };
    this.flows.set(u.id, f);
    return f;
  }

  private alive(id: string, f: Flow) {
    if (!f.closed) return;
    this.check(id);
    throw this.stopped ? new ApiError(503, 'server_error') : notFound('upload_gone');
  }

  private watch(id: string, f: Flow) {
    if (f.closed) return;
    clearTimeout(f.idle);
    f.idle = setTimeout(() => (f.sending ? this.watch(id, f) : this.close(id)), f.piece?.big ? BIG_PATIENCE : PATIENCE);
    f.idle.unref();
  }

  private async newPiece(u: RelayUpload, f: Flow): Promise<Piece> {
    const big = this.ctx.storage.bigPiece(u.size - f.start, !!u.encrypt);
    if (big) return this.newBigPiece(u, f, big);
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    if (f.closed) {
      this.release();
      this.alive(u.id, f);
    }
    const size = Math.min(this.ctx.config.tgChunk, u.size - f.start);
    const seal = u.encrypt ? newSeal() : null;
    f.piece = { big: false, buf: Buffer.allocUnsafe(size + (seal ? 16 : 0)), size, filled: 0, key: seal?.key ?? null, cipher: seal?.cipher ?? null };
    return f.piece;
  }

  private async newBigPiece(u: RelayUpload, f: Flow, size: number): Promise<Piece> {
    const { settings, telegram } = this.ctx;
    const sealer = u.encrypt ? new Sealer(size) : null;
    const name = pieceName(u, f.idx, size === u.size, !!sealer);
    const chatId = settings.get('tg_chat_id');
    let out: BigSend;
    try {
      out = await telegram.sendBig(chatId, storedSize(size, !!sealer), name, sealer ? 'application/octet-stream' : mimeOf(name));
    } catch (e) {
      this.alive(u.id, f);
      throw explain(e);
    }
    if (f.closed) {
      out.abort();
      this.alive(u.id, f);
    }
    f.piece = { big: true, size, filled: 0, key: sealer?.key ?? null, out, sealer, chatId };
    return f.piece;
  }

  private release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }

  private send(u: RelayUpload, f: Flow, p: Piece) {
    const { idx, start } = f;
    f.piece = null;
    f.idx++;
    f.start += p.size;
    const job = this.deliver(u, idx, start, p)
      .catch((e) => {
        this.ctx.log.warn({ upload: u.id, error: (e as Error).message }, 'could not pass an upload on to Telegram');
        // Whatever was filled after the lost piece is useless without it.
        if (this.flows.get(u.id) !== f) return;
        this.close(u.id);
        this.failures.set(u.id, explain(e));
      })
      .finally(() => {
        if (!p.big) this.release();
        this.sends.delete(job);
        if (f.sending === job) f.sending = null;
      });
    f.sending = job;
    this.sends.add(job);
  }

  private async deliver(u: RelayUpload, idx: number, offset: number, p: Piece) {
    const { db, settings, telegram, worker } = this.ctx;
    const chatId = p.big ? p.chatId : settings.get('tg_chat_id');
    let sent: { messageId: number; fileId: string };
    if (p.big) {
      sent = { messageId: await p.out.end(), fileId: '' };
    } else {
      if (p.cipher) {
        p.cipher.final();
        p.cipher.getAuthTag().copy(p.buf, p.size);
      }
      sent = await telegram.send(p.buf, pieceName(u, idx, p.size === u.size, !!p.key));
    }
    const accepted = db.tx(() => {
      const { n } = db.get<{ n: number }>('SELECT COUNT(*) n FROM upload_chunks WHERE upload_id=?', u.id)!;
      if (n === idx && db.run('UPDATE uploads SET received=?, updated_at=? WHERE id=?', offset + p.size, now(), u.id)) {
        db.run(
          'INSERT INTO upload_chunks(upload_id,idx,offset,size,chat_id,message_id,file_id,key) VALUES(?,?,?,?,?,?,?,?)',
          u.id, idx, offset, p.size, chatId, sent.messageId, sent.fileId, p.key,
        );
        return true;
      }
      db.run('INSERT INTO tg_deletions(chat_id,message_id,due_at) VALUES(?,?,?)', chatId, sent.messageId, now());
      return false;
    });
    if (accepted) return;
    worker.kick();
    throw notFound('upload_gone');
  }
}

/** Yields a request's bytes without cutting the connection on errors, but gives up on one that went silent. */
async function* chunksOf(body: Readable): AsyncGenerator<Buffer> {
  let timer: NodeJS.Timeout | undefined;
  const watch = () => {
    timer = setTimeout(() => body.destroy(new Error('The browser stopped sending')), PATIENCE);
  };
  watch();
  try {
    for await (const chunk of body.iterator({ destroyOnReturn: false })) {
      clearTimeout(timer);
      yield chunk as Buffer;
      watch();
    }
  } finally {
    clearTimeout(timer);
  }
}

/** The browser retries on 502. Errors that will not go away by themselves get a status that stops it. */
function explain(e: unknown): Error {
  if (e instanceof ApiError) return e;
  if (e instanceof TelegramError) {
    return [400, 401, 403, 404, 413].includes(e.code) ? new ApiError(422, 'telegram_error', { message: e.message }) : toApiError(e);
  }
  return new ApiError(502, 'telegram_error', { message: (e as Error).message });
}
