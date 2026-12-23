import { open, rename, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Ctx } from './context.ts';
import type { BlobRow } from './storage.ts';
import { seal, TelegramError } from './telegram.ts';
import { now } from './util.ts';

/**
 * Moves blobs between the server disk and Telegram in the background.
 * All state lives in the database, so transfers resume after a restart.
 */
export class Worker {
  private ctx: Ctx;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  start() {
    this.stopped = false;
    this.timer = setInterval(() => this.kick(), 5000);
    this.kick();
  }

  /** Finishes quickly: requests in flight are aborted and picked up again on the next start. */
  async stop() {
    this.stopped = true;
    this.ctx.telegram.abortPending();
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  kick() {
    if (this.stopped || !this.ctx.settings.telegramReady) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.loop()
      .catch((e) => this.ctx.log.error(e, 'transfer worker failed'))
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  private async loop() {
    const { db, log } = this.ctx;
    while (!this.stopped) {
      const blob = db.get<BlobRow>(
        'SELECT * FROM blobs WHERE target IS NOT NULL AND next_attempt_at<=? ORDER BY created_at LIMIT 1',
        now(),
      );
      if (!blob) break;
      try {
        if (blob.target === 'telegram') await this.toTelegram(blob);
        else await this.toLocal(blob);
      } catch (e) {
        if (this.stopped) return;
        const message = e instanceof Error ? e.message : String(e);
        const delay = Math.min(600_000, 10_000 * 2 ** Math.min(blob.attempts, 6));
        log.warn({ blob: blob.id, target: blob.target, error: message }, 'transfer failed, will retry');
        db.run(
          'UPDATE blobs SET attempts=attempts+1, next_attempt_at=?, last_error=? WHERE id=?',
          now() + delay,
          message.slice(0, 300),
          blob.id,
        );
      }
    }
    await this.deleteMessages();
  }

  /** True while the blob still exists and nobody cancelled or reversed the transfer. */
  private wanted(id: string, target: string) {
    return !this.stopped && this.ctx.storage.blob(id)?.target === target;
  }

  private async toTelegram(blob: BlobRow) {
    const { db, storage, telegram, config, settings } = this.ctx;
    const encrypt = settings.bool('tg_encrypt');
    const name = db.get<{ name: string }>('SELECT name FROM nodes WHERE blob_id=? LIMIT 1', blob.id)?.name ?? blob.id;
    const total = Math.ceil(blob.size / config.tgChunk);
    const file = await open(storage.blobPath(blob.id), 'r');
    try {
      const done = db.get<{ n: number; bytes: number }>(
        'SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes FROM blob_chunks WHERE blob_id=?',
        blob.id,
      )!;
      let { n: idx, bytes: offset } = done;
      while (offset < blob.size) {
        if (!this.wanted(blob.id, 'telegram')) return;
        const size = Math.min(config.tgChunk, blob.size - offset);
        const buf = Buffer.allocUnsafe(size);
        let filled = 0;
        while (filled < size) {
          const { bytesRead } = await file.read(buf, filled, size - filled, offset + filled);
          if (!bytesRead) throw new Error('File on disk is shorter than expected');
          filled += bytesRead;
        }
        const sealed = encrypt ? seal(buf) : null;
        const label = sealed
          ? `${blob.id}.${idx}.bin`
          : total > 1
            ? `${name}.part${String(idx + 1).padStart(3, '0')}`
            : name;
        const chatId = settings.get('tg_chat_id');
        const sent = await telegram.send(sealed?.body ?? buf, label);
        const accepted = db.tx(() => {
          // A cancel (even one followed by a new request) drops the earlier chunks, so the count must still match.
          const { n } = db.get<{ n: number }>('SELECT COUNT(*) n FROM blob_chunks WHERE blob_id=?', blob.id)!;
          if (storage.blob(blob.id)?.target === 'telegram' && n === idx) {
            db.run(
              'INSERT INTO blob_chunks(blob_id,idx,offset,size,chat_id,message_id,file_id,key) VALUES(?,?,?,?,?,?,?,?)',
              blob.id, idx, offset, size, chatId, sent.messageId, sent.fileId, sealed?.key ?? null,
            );
            return true;
          }
          db.run('INSERT INTO tg_deletions(chat_id,message_id,due_at) VALUES(?,?,?)', chatId, sent.messageId, now());
          return false;
        });
        if (!accepted) return;
        idx++;
        offset += size;
      }
    } finally {
      await file.close();
    }
    const finished = db.run(
      `UPDATE blobs SET storage='telegram', target=NULL, attempts=0, last_error=NULL
       WHERE id=? AND target='telegram' AND size=(SELECT SUM(size) FROM blob_chunks WHERE blob_id=blobs.id)`,
      blob.id,
    );
    if (finished) await rm(storage.blobPath(blob.id), { force: true });
  }

  private async toLocal(blob: BlobRow) {
    const { db, storage } = this.ctx;
    await storage.requireDisk(blob.size);
    const tmp = storage.tmpPath(`blob-${blob.id}`);
    const file = await open(tmp, 'w');
    try {
      for (const c of storage.chunks(blob.id)) {
        if (!this.wanted(blob.id, 'local')) break;
        const data = await storage.fetchChunk(c);
        await file.write(data, 0, data.length, c.offset);
      }
      await file.sync();
    } finally {
      await file.close();
    }
    if (!this.wanted(blob.id, 'local')) {
      await rm(tmp, { force: true });
      return;
    }
    const dest = storage.blobPath(blob.id);
    await mkdir(path.dirname(dest), { recursive: true });
    await rename(tmp, dest);
    const kept = db.tx(() => {
      const ok = db.run(
        "UPDATE blobs SET storage='local', target=NULL, attempts=0, last_error=NULL WHERE id=? AND target='local'",
        blob.id,
      );
      // Downloads already in progress may still read the old messages for a while.
      if (ok) storage.dropChunks(blob.id, 15 * 60_000);
      return ok;
    });
    if (!kept) await rm(dest, { force: true });
  }

  private async deleteMessages() {
    const { db, telegram, log } = this.ctx;
    const rows = db.all<{ id: number; chat_id: string; message_id: number; attempts: number }>(
      'SELECT * FROM tg_deletions WHERE due_at<=? ORDER BY due_at LIMIT 100',
      now(),
    );
    for (const r of rows) {
      if (this.stopped) return;
      try {
        await telegram.delete(r.chat_id, r.message_id);
        db.run('DELETE FROM tg_deletions WHERE id=?', r.id);
      } catch (e) {
        if (this.stopped) return;
        const permanent = e instanceof TelegramError && e.code === 400;
        if (permanent || r.attempts >= 10) {
          log.warn({ message: r.message_id, error: (e as Error).message }, 'could not delete Telegram message');
          db.run('DELETE FROM tg_deletions WHERE id=?', r.id);
        } else {
          db.run('UPDATE tg_deletions SET attempts=attempts+1, due_at=? WHERE id=?', now() + 60_000 * 2 ** r.attempts, r.id);
        }
      }
    }
  }
}
