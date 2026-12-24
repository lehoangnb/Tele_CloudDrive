import { connectTcp, connectTls } from '@fuman/node';
import { performHttpProxyHandshake, performSocksHandshake } from '@fuman/net';
import {
  IntermediatePacketCodec, MemoryStorage, performHandshakeWithAbort, tl,
  type ICorePlatform, type TelegramTransport,
} from '@mtcute/core';
import { BaseTelegramClient } from '@mtcute/core/client.js';
import { getMessages, resolvePeer, sendMedia, signInBot } from '@mtcute/core/methods.js';
import { BaseCryptoProvider, randomLong, type ICryptoProvider } from '@mtcute/core/utils.js';
import { ige256Decrypt, ige256Encrypt, initSync, SIMD_AVAILABLE } from '@mtcute/wasm';
import { createCipheriv, createHash, createHmac, pbkdf2, randomFillSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import { deflateSync, gunzipSync, inflateSync } from 'node:zlib';
import { SEGMENT } from './segments.ts';
import { TelegramError, type BigFiles, type BigSend, type TgOptions } from './telegram.ts';

/** What Telegram accepts at most per request, which 4000 of make up the largest file. */
const PART = 512 * 1024;
/** Parts of one file on their way at once. */
const PARALLEL = 8;
/** How long one request may take, waits Telegram asks for included. */
const PATIENCE = 5 * 60_000;

class Crypto extends BaseCryptoProvider implements ICryptoProvider {
  async initialize() {
    // The build puts the files into the bundle.
    const packed = SIMD_AVAILABLE ? process.env.MTCUTE_WASM_SIMD : process.env.MTCUTE_WASM;
    initSync(packed ? Buffer.from(packed, 'base64') : await readFile(createRequire(import.meta.url).resolve(`@mtcute/wasm/${SIMD_AVAILABLE ? 'mtcute-simd' : 'mtcute'}.wasm`)));
  }
  createAesIge(key: Uint8Array, iv: Uint8Array) {
    return { encrypt: (d: Uint8Array) => ige256Encrypt(d, key, iv), decrypt: (d: Uint8Array) => ige256Decrypt(d, key, iv) };
  }
  createAesCtr(key: Uint8Array, iv: Uint8Array) {
    const c = createCipheriv(`aes-${key.length * 8}-ctr`, key, iv);
    return { process: (d: Uint8Array) => c.update(d) };
  }
  pbkdf2(password: Uint8Array, salt: Uint8Array, iterations: number, length = 64, algo = 'sha512') {
    return new Promise<Uint8Array>((resolve, reject) => pbkdf2(password, salt, iterations, length, algo, (e, k) => (e ? reject(e) : resolve(k))));
  }
  sha1(d: Uint8Array) {
    return createHash('sha1').update(d).digest();
  }
  sha256(d: Uint8Array) {
    return createHash('sha256').update(d).digest();
  }
  hmacSha256(d: Uint8Array, key: Uint8Array) {
    return createHmac('sha256', key).update(d).digest();
  }
  gzip(d: Uint8Array, max: number) {
    try {
      return deflateSync(d, { maxOutputLength: max });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return null;
      throw e;
    }
  }
  gunzip(d: Uint8Array) {
    return gunzipSync(d);
  }
  inflate(d: Uint8Array, max: number) {
    return inflateSync(d, { maxOutputLength: max });
  }
  randomFill(d: Uint8Array) {
    randomFillSync(d);
  }
}

const platform: ICorePlatform = {
  // Nothing to save on exit, and the library must not take over the server's signal handling.
  beforeExit: () => () => {},
  log: () => {},
  getDefaultLogLevel: () => 0,
  getDeviceModel: () => `CloudDrive (${os.type()})`,
};

type Dc = Parameters<TelegramTransport['connect']>[0];

async function dial(host: string, port: number, tls: boolean, signal: AbortSignal) {
  const conn = await (tls ? connectTls({ address: host, port, extraOptions: { servername: host } }, signal) : connectTcp({ address: host, port }, signal));
  conn.setNoDelay(true);
  conn.setKeepAlive(true);
  return conn;
}

function transport(proxy: string): TelegramTransport {
  const packetCodec = () => new IntermediatePacketCodec();
  if (!proxy) return { packetCodec, connect: (dc: Dc, signal: AbortSignal) => dial(dc.ipAddress, dc.port, false, signal) };
  const u = new URL(proxy);
  const socks = u.protocol.startsWith('socks');
  const tls = u.protocol === 'https:';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || (socks ? 1080 : tls ? 443 : 80);
  const login = { host, port, user: decodeURIComponent(u.username) || undefined, password: decodeURIComponent(u.password) || undefined };
  return {
    packetCodec,
    async connect(dc: Dc, signal: AbortSignal) {
      const conn = await dial(host, port, tls, signal);
      const to = { address: dc.ipAddress, port: dc.port };
      return performHandshakeWithAbort(conn, signal, () =>
        socks ? performSocksHandshake(conn, conn, login, to) : performHttpProxyHandshake(conn, conn, login, to),
      );
    },
  };
}

/** Signs the bot in the way Telegram's own apps connect, which lifts the size limits of the Bot API. */
export async function connect(o: TgOptions, session: string, onLost: () => void): Promise<BigFiles> {
  const client = new BaseTelegramClient({
    apiId: Number(o.apiId),
    apiHash: o.apiHash,
    storage: new MemoryStorage(),
    crypto: new Crypto(),
    platform,
    transport: transport(o.proxy),
    disableUpdates: true,
    logLevel: 0,
  });
  client.onError.add(() => {});
  const chat = (id: string) => (/^-?\d+$/.test(id) ? Number(id) : id);
  const documents = new Map<string, tl.RawDocument>();
  let signedIn = false;

  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw explain(e);
    }
  };
  const explain = (e: unknown): Error => {
    if (e instanceof TelegramError) return e;
    if (tl.RpcError.is(e)) {
      // The sign-in was revoked. The next attempt makes a new one.
      const lost = signedIn && (e.code === 401 || e.text.startsWith('AUTH_KEY'));
      if (lost) onLost();
      // Missing parts and expired references are gone once the piece is sent, or looked up, again.
      const passing = lost || e.code < 0 || /^FILE_(PART|REFERENCE)/.test(e.text);
      return new TelegramError(passing ? 0 : e.code === 420 ? 429 : e.code, e.text);
    }
    const err = e as Error;
    return new TelegramError(0, `Cannot reach Telegram: ${err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : err?.message || err}`);
  };

  try {
    let late: NodeJS.Timeout | undefined;
    await Promise.race([
      (async () => {
        if (session) await client.importSession(session);
        else await signInBot(client, o.token);
        // Proves that the sign-in still counts. Many other harmless calls are refused for bots.
        await client.call({ _: 'users.getUsers', id: [{ _: 'inputUserSelf' }] });
      })(),
      new Promise((_, reject) => (late = setTimeout(() => reject(new DOMException('', 'TimeoutError')), 45_000))),
    ]).finally(() => clearTimeout(late));
    session = await client.exportSession();
    signedIn = true;
  } catch (e) {
    void client.destroy().catch(() => {});
    // A sign-in that no longer counts is replaced by a new one.
    if (tl.RpcError.is(e) && session) return connect(o, '', onLost);
    throw explain(e);
  }

  const limits = (signal: AbortSignal) => ({ abortSignal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE)]), floodSleepThreshold: PATIENCE, maxRetryCount: 20 });

  const find = async (chatId: string, messageId: number) => {
    const [msg] = await getMessages(client, chat(chatId), messageId);
    const media = msg?.raw._ === 'message' ? msg.raw.media : undefined;
    const doc = media?._ === 'messageMediaDocument' ? media.document : undefined;
    if (doc?._ !== 'document') throw new TelegramError(400, 'The message with this file is gone');
    if (documents.size >= 1000) documents.clear();
    documents.set(`${chatId}/${messageId}`, doc);
    return doc;
  };

  const slice = async (chatId: string, messageId: number, offset: number, signal: AbortSignal): Promise<Uint8Array> => {
    for (let fresh = false; ; fresh = true) {
      const doc = (!fresh && documents.get(`${chatId}/${messageId}`)) || (await find(chatId, messageId));
      try {
        const r = await client.call(
          {
            _: 'upload.getFile',
            location: { _: 'inputDocumentFileLocation', id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: '' },
            offset,
            limit: SEGMENT,
          },
          { ...limits(signal), dcId: doc.dcId, kind: 'download' },
        );
        if (r._ !== 'upload.file') throw new TelegramError(0, 'Telegram sent the file through an unsupported route');
        return r.bytes;
      } catch (e) {
        if (fresh || !tl.RpcError.is(e) || !e.text.startsWith('FILE_REFERENCE')) throw e;
      }
    }
  };

  return {
    session,

    async send(chatId, size, name, mime, signal): Promise<BigSend> {
      const peer = await guard(() => resolvePeer(client, chat(chatId)));
      const stop = new AbortController();
      const all = AbortSignal.any([signal, stop.signal]);
      const fileId = randomLong();
      const total = Math.ceil(size / PART);
      // Telegram wants the other method for files up to 10 MB.
      const big = size > 10 * 1024 * 1024;
      const pending = new Set<Promise<void>>();
      let part = Buffer.allocUnsafe(Math.min(PART, size));
      let filled = 0;
      let given = 0;
      let count = 0;
      let failed: unknown;

      const check = () => {
        if (failed) throw explain(failed);
        if (all.aborted) throw new TelegramError(0, 'The upload was stopped');
      };
      const launch = (bytes: Buffer) => {
        const filePart = count++;
        const request = big
          ? ({ _: 'upload.saveBigFilePart', fileId, filePart, fileTotalParts: total, bytes } as const)
          : ({ _: 'upload.saveFilePart', fileId, filePart, bytes } as const);
        const job = (async () => {
          try {
            if (!(await client.call(request, { ...limits(all), kind: 'upload' }))) throw new TelegramError(0, 'Telegram did not accept a part of the file');
          } catch (e) {
            failed ??= e;
          }
        })().finally(() => pending.delete(job));
        pending.add(job);
      };
      return {
        async write(data) {
          while (data.length) {
            check();
            const n = data.copy(part, filled);
            filled += n;
            given += n;
            data = data.subarray(n);
            if (filled < part.length) return;
            while (pending.size >= PARALLEL) await Promise.race(pending);
            check();
            launch(part);
            part = Buffer.allocUnsafe(Math.min(PART, size - given));
            filled = 0;
            if (!part.length && data.length) throw new Error('More data than announced');
          }
        },
        async end() {
          if (given !== size) throw new Error('Less data than announced');
          await Promise.all(pending);
          check();
          return guard(async () => {
            const file: tl.TypeInputFile = big
              ? { _: 'inputFileBig', id: fileId, parts: total, name }
              : { _: 'inputFile', id: fileId, parts: total, name, md5Checksum: '' };
            const msg = await sendMedia(
              client,
              peer,
              { _: 'inputMediaUploadedDocument', forceFile: true, file, mimeType: mime, attributes: [{ _: 'documentAttributeFilename', fileName: name }] },
              { silent: true, abortSignal: AbortSignal.any([all, AbortSignal.timeout(PATIENCE)]) },
            );
            return msg.id;
          });
        },
        abort: () => stop.abort(),
      };
    },

    read: (chatId, messageId, offset, length, signal) =>
      guard(async () => {
        const stop = new AbortController();
        const all = AbortSignal.any([signal, stop.signal]);
        try {
          return Buffer.concat(
            await Promise.all(Array.from({ length: Math.ceil(length / SEGMENT) }, (_, i) => slice(chatId, messageId, offset + i * SEGMENT, all))),
          );
        } catch (e) {
          stop.abort();
          throw e;
        }
      }),

    close: () => client.destroy(),
  };
}
