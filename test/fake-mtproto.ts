import { setTimeout as sleep } from 'node:timers/promises';
import { SEGMENT } from '../server/segments.ts';
import { TelegramError, type BigFiles, type TgOptions } from '../server/telegram.ts';
import type { startFakeTelegram } from './fake-telegram.ts';

/** Stands in for the MTProto connection. Messages end up in the same chat the fake Bot API serves. */
export function fakeMtproto(tg: Awaited<ReturnType<typeof startFakeTelegram>>) {
  const state = { sessions: [] as string[], refuse: false, failWrite: 0, failEnd: 0, delayMs: 0, reads: 0, dropped: 0, readMs: 0, open: 0, sending: 0, revoke: null as null | (() => void) };
  const connect = async (o: TgOptions, session: string, onLost: () => void): Promise<BigFiles> => {
    if (state.refuse) throw new TelegramError(400, 'API_ID_INVALID');
    state.sessions.push(session);
    state.open++;
    state.revoke = onLost;
    return {
      session: session || `session-of-${o.apiId}`,
      async send(chatId, size, name, mime, signal) {
        if (chatId !== '-1001') throw new TelegramError(400, 'CHANNEL_INVALID');
        const parts: Buffer[] = [];
        let given = 0;
        let stopped = false;
        state.sending++;
        const check = () => {
          if (stopped || signal.aborted) throw new TelegramError(0, 'The upload was stopped');
        };
        return {
          async write(data) {
            if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
            check();
            if (state.failWrite > 0 && !--state.failWrite) throw new TelegramError(0, 'Cannot reach Telegram');
            given += data.length;
            if (given > size) throw new Error('More data than announced');
            parts.push(Buffer.from(data));
          },
          async end() {
            await new Promise((r) => setTimeout(r, 10));
            check();
            if (given !== size) throw new Error('Less data than announced');
            if (state.failEnd > 0 && state.failEnd--) throw new TelegramError(0, 'FILE_PART_3_MISSING');
            state.sending--;
            return tg.post(Buffer.concat(parts), name, mime);
          },
          abort() {
            if (!stopped) state.sending--;
            stopped = true;
          },
        };
      },
      async read(chatId, messageId, offset, length, signal) {
        state.reads++;
        if (state.readMs) {
          await sleep(state.readMs, undefined, { signal }).catch((e) => {
            state.dropped++;
            throw e;
          });
        }
        if (offset % SEGMENT) throw new Error('Telegram refuses such an offset');
        const f = chatId === '-1001' && [...tg.files.values()].find((x) => x.message === messageId);
        if (!f) throw new TelegramError(400, 'The message with this file is gone');
        return Buffer.from(f.data.subarray(offset, offset + length));
      },
      async close() {
        state.open--;
      },
    };
  };
  return { state, connect };
}
