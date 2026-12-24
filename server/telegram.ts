import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fetch, FormData, ProxyAgent, Socks5ProxyAgent, type Dispatcher } from 'undici';
import { ApiError } from './errors.ts';
import type { Settings } from './settings.ts';

export interface ChunkRow {
  blob_id: string;
  idx: number;
  offset: number;
  size: number;
  chat_id: string;
  message_id: number;
  file_id: string;
  key: Uint8Array | null;
}

export class TelegramError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** AES-256-GCM. `key` is 32 bytes of key followed by a 12-byte nonce, unique per chunk. */
export function newSeal() {
  const key = randomBytes(44);
  return { key, cipher: createCipheriv('aes-256-gcm', key.subarray(0, 32), key.subarray(32)) };
}

export function seal(data: Buffer): { key: Buffer; body: Buffer } {
  const { key, cipher: c } = newSeal();
  return { key, body: Buffer.concat([c.update(data), c.final(), c.getAuthTag()]) };
}

export function unseal(body: Buffer, key: Uint8Array): Buffer {
  const k = Buffer.from(key);
  const d = createDecipheriv('aes-256-gcm', k.subarray(0, 32), k.subarray(32));
  d.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
}

/** What a piece of a file is called in the chat. Encrypted ones do not give away the file's name. */
export function pieceName(file: { id: string; name: string }, idx: number, total: number, encrypted: boolean): string {
  if (encrypted) return `${file.id}.${idx}.bin`;
  return total > 1 ? `${file.name}.part${String(idx + 1).padStart(3, '0')}` : file.name;
}

export interface TgOptions {
  token: string;
  chatId: string;
  apiBase: string;
  proxy: string;
}

interface TgMessage {
  message_id: number;
  document?: { file_id: string };
}

export class Telegram {
  private settings: Settings;
  private abort = new AbortController();
  private agent: { url: string; dispatcher: Dispatcher } | null = null;

  constructor(settings: Settings) {
    this.settings = settings;
  }

  options(): TgOptions {
    const s = this.settings;
    return { token: s.get('tg_token'), chatId: s.get('tg_chat_id'), apiBase: s.get('tg_api_base'), proxy: s.get('tg_proxy') };
  }

  /** Cancels every request and rate-limit wait currently running. */
  abortPending() {
    this.abort.abort();
    this.abort = new AbortController();
  }

  private dispatcher(proxy: string): Dispatcher | undefined {
    if (!proxy) return undefined;
    if (this.agent?.url !== proxy) {
      void this.agent?.dispatcher.close().catch(() => {});
      this.agent = { url: proxy, dispatcher: /^socks5?:/i.test(proxy) ? new Socks5ProxyAgent(proxy) : new ProxyAgent(proxy) };
    }
    return this.agent!.dispatcher;
  }

  private async request(url: string, init: { method?: string; body?: FormData | string; headers?: Record<string, string> }, o: TgOptions, timeout: number) {
    try {
      return await fetch(url, { ...init, dispatcher: this.dispatcher(o.proxy), signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(timeout)]) });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string; message?: string } };
      const why = err.name === 'TimeoutError' ? 'timeout' : err.cause?.code || err.cause?.message || err.message;
      throw new TelegramError(0, `Cannot reach Telegram: ${why}`.replaceAll(o.token, '***'));
    }
  }

  async call<T>(method: string, params: Record<string, unknown> | (() => FormData), o = this.options(), retries = 4): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const form = typeof params === 'function';
      const res = await this.request(
        `${o.apiBase.replace(/\/+$/, '')}/bot${o.token}/${method}`,
        form
          ? { method: 'POST', body: params() }
          : { method: 'POST', body: JSON.stringify(params), headers: { 'content-type': 'application/json' } },
        o,
        form ? 15 * 60_000 : 30_000,
      );
      const data = (await res.json().catch(() => null)) as
        | { ok: boolean; result: T; error_code?: number; description?: string; parameters?: { retry_after?: number } }
        | null;
      if (data?.ok) return data.result;
      const wait = data?.parameters?.retry_after;
      if (res.status === 429 && wait && attempt < retries) {
        await sleep((wait + 1) * 1000, undefined, { signal: this.abort.signal });
        continue;
      }
      throw new TelegramError(data?.error_code ?? res.status, data?.description ?? `HTTP ${res.status}`);
    }
  }

  async send(body: Buffer, filename: string, o = this.options()): Promise<{ messageId: number; fileId: string }> {
    const msg = await this.call<TgMessage>(
      'sendDocument',
      () => {
        const f = new FormData();
        f.set('chat_id', o.chatId);
        f.set('disable_notification', 'true');
        f.set('disable_content_type_detection', 'true');
        f.set('document', new Blob([body as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }), filename);
        return f;
      },
      o,
    );
    if (!msg.document) throw new TelegramError(0, 'Telegram did not store the upload as a document');
    return { messageId: msg.message_id, fileId: msg.document.file_id };
  }

  async download(fileId: string, o = this.options()): Promise<Buffer> {
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId }, o);
    if (!file.file_path) throw new TelegramError(0, 'Telegram returned no file path');
    const res = await this.request(`${o.apiBase.replace(/\/+$/, '')}/file/bot${o.token}/${file.file_path}`, {}, o, 15 * 60_000);
    if (!res.ok) throw new TelegramError(res.status, `Download failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(chatId: string, messageId: number) {
    await this.call('deleteMessage', { chat_id: chatId, message_id: messageId }, this.options(), 1);
  }

  /** Full round trip with a small file, so a passing test means uploads and downloads really work. */
  async test(o: TgOptions): Promise<{ bot: string; chat: string; canDelete: boolean }> {
    try {
      const me = await this.call<{ username: string }>('getMe', {}, o);
      const chat = await this.call<{ title?: string; username?: string; first_name?: string }>('getChat', { chat_id: o.chatId }, o);
      const sample = randomBytes(64);
      const sent = await this.send(sample, 'clouddrive-test.bin', o);
      const back = await this.download(sent.fileId, o);
      if (!back.equals(sample)) throw new TelegramError(0, 'Downloaded data does not match the upload');
      const canDelete = await this.call('deleteMessage', { chat_id: o.chatId, message_id: sent.messageId }, o).then(
        () => true,
        () => false,
      );
      return { bot: me.username, chat: chat.title || chat.username || chat.first_name || o.chatId, canDelete };
    } catch (e) {
      throw toApiError(e);
    }
  }

  /** Chats the bot has recently seen, so admins do not have to look up numeric ids. */
  async findChats(o: TgOptions): Promise<{ id: string; title: string; type: string }[]> {
    type Chat = { id: number; title?: string; username?: string; first_name?: string; type: string };
    try {
      const updates = await this.call<Record<string, { chat?: Chat }>[]>(
        'getUpdates',
        { allowed_updates: ['message', 'channel_post', 'my_chat_member'] },
        o,
      );
      const out = new Map<string, { id: string; title: string; type: string }>();
      for (const u of updates) {
        const c = (u.my_chat_member ?? u.channel_post ?? u.message)?.chat;
        if (c) out.set(String(c.id), { id: String(c.id), title: c.title || c.username || c.first_name || String(c.id), type: c.type });
      }
      return [...out.values()].reverse();
    } catch (e) {
      throw toApiError(e);
    }
  }
}

export function toApiError(e: unknown): Error {
  if (e instanceof TelegramError) return new ApiError(502, 'telegram_error', { message: e.message });
  return e as Error;
}
