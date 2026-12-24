import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Client, type FileEntryWithStats, type SFTPWrapper, type Stats } from 'ssh2';
import { ApiError, badRequest } from './errors.ts';
import {
  badLogin, Connector, denied, failed, isCode, missing, offline, readStream, taken, within, writePieces,
  type Entry, type Remote, type RemoteConfig, type RemotePath, type RemoteSecret, type Space,
} from './remote.ts';

const PIPE = { piece: 32 * 1024, depth: 32 };
const REPLY_MS = 60_000;

interface Session {
  client: Client;
  sftp: SFTPWrapper;
  base: string;
}

type Callback<T> = (e: Error | null | undefined, value: T) => void;

function translate(e: unknown): Error {
  if (e instanceof ApiError) return e;
  const { code, message = '' } = e as { code?: number | string; message?: string };
  if (code === 2) return missing();
  if (code === 3) return denied();
  // 4 is SFTP's catch-all; other numbers are rarer refusals. Anything else means the connection broke.
  return typeof code === 'number' ? failed(message) : offline(message);
}

export class SftpRemote implements Remote {
  fingerprint = '';
  private config: RemoteConfig;
  private secret: RemoteSecret;
  private link: Connector<Session>;

  constructor(config: RemoteConfig, secret: RemoteSecret) {
    this.config = config;
    this.secret = secret;
    this.link = new Connector((onLost) => this.connect(onLost), (s) => s.client.end());
  }

  private connect(onLost: () => void): Promise<Session> {
    const { host, port, username, hostKey, path } = this.config;
    const { password, privateKey, passphrase } = this.secret;
    return new Promise((resolve, reject) => {
      const client = new Client();
      let wrongKey = false;
      client.on('ready', () =>
        client.sftp((e, sftp) => {
          const stop = (error: Error) => (client.end(), reject(error));
          if (e) return stop(failed(e.message));
          sftp.realpath(path || '.', (e2, base) => (e2 ? stop(translate(e2)) : resolve({ client, sftp, base })));
        }),
      );
      client.on('keyboard-interactive', (_name, _text, _lang, prompts, finish) => finish(prompts.map(() => password)));
      client.on('error', (e: Error & { level?: string }) =>
        reject(
          wrongKey
            ? new ApiError(409, 'external_host_key', { fingerprint: this.fingerprint })
            : e.level === 'client-authentication' ? badLogin() : offline(e.message),
        ),
      );
      client.on('close', () => {
        onLost();
        reject(offline());
      });
      try {
        client.connect({
          host,
          port,
          username,
          password: password || undefined,
          privateKey: privateKey || undefined,
          passphrase: passphrase || undefined,
          tryKeyboard: !!password,
          readyTimeout: 15_000,
          keepaliveInterval: 15_000,
          hostVerifier: (key: Buffer) => {
            this.fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
            wrongKey = !!hostKey && hostKey !== this.fingerprint;
            return !wrongKey;
          },
        });
      } catch {
        // Thrown before anything is sent: the private key cannot be parsed or its passphrase is wrong.
        reject(badRequest('external_bad_key'));
      }
    });
  }

  private at(s: Session, path: RemotePath) {
    return [s.base === '/' ? '' : s.base, ...path].join('/') || '/';
  }

  private call<T>(run: (s: Session, done: Callback<T>) => void): Promise<T> {
    return this.link.get().then((s) =>
      within(
        REPLY_MS,
        new Promise<T>((resolve, reject) => run(s, (e, value) => (e ? reject(translate(e)) : resolve(value)))),
        () => s.client.destroy(),
      ),
    );
  }

  private entry(name: string, a: Stats, link = false): Entry | null {
    const type = a.isDirectory() ? 'folder' : a.isFile() ? 'file' : null;
    return type && { name, type, size: type === 'file' ? a.size : 0, mtime: a.mtime * 1000, link };
  }

  async list(dir: RemotePath, raw = false): Promise<Entry[]> {
    const found = await this.call<FileEntryWithStats[]>((s, done) => s.sftp.readdir(this.at(s, dir), done));
    const out: Entry[] = [];
    for (const { filename: name, attrs } of found) {
      // Names that are not valid UTF-8 could not be addressed again.
      if (name === '.' || name === '..' || name.includes('\ufffd')) continue;
      const a = attrs as Stats;
      if (raw && !a.isDirectory()) {
        out.push({ name, type: 'file', size: a.size, mtime: a.mtime * 1000, link: a.isSymbolicLink() });
        continue;
      }
      if (!a.isSymbolicLink()) {
        const e = this.entry(name, a);
        if (e) out.push(e);
        continue;
      }
      try {
        const e = this.entry(name, await this.attributes([...dir, name]), true);
        if (e) out.push(e);
      } catch (e) {
        // Broken links are left out.
        if (!isCode(e, 'external_missing', 'external_denied', 'external_failed')) throw e;
      }
    }
    return out;
  }

  private attributes(path: RemotePath) {
    return this.call<Stats>((s, done) => s.sftp.stat(this.at(s, path), done));
  }

  async stat(path: RemotePath): Promise<Entry> {
    const e = this.entry(path.at(-1) ?? '', await this.attributes(path));
    if (!e) throw missing();
    return e;
  }

  async read(path: RemotePath, start: number, end: number): Promise<Readable> {
    const handle = await this.call<Buffer>((s, done) => s.sftp.open(this.at(s, path), 'r', done));
    const close = () => this.call<void>((s, done) => s.sftp.close(handle, done as never)).catch(() => {});
    const readAt = (position: number, length: number) =>
      this.call<Buffer>((s, done) => {
        const buffer = Buffer.allocUnsafe(length);
        s.sftp.read(handle, buffer, 0, length, position, (e, n) =>
          (e as { code?: number } | undefined)?.code === 1 ? done(null, Buffer.alloc(0)) : done(e, buffer.subarray(0, n)),
        );
      });
    return readStream(start, end, PIPE, readAt, close);
  }

  async write(path: RemotePath, source: AsyncIterable<Buffer>, o: { overwrite: boolean; mtime?: number }) {
    const handle = await this.call<Buffer>((s, done) => s.sftp.open(this.at(s, path), o.overwrite ? 'w' : 'wx', done));
    try {
      await writePieces(source, PIPE, (position, data) =>
        this.call<void>((s, done) => s.sftp.write(handle, data, 0, data.length, position, done as never)),
      );
      if (o.mtime) {
        const seconds = Math.floor(o.mtime / 1000);
        // Some servers do not allow it, and the date is not worth failing for.
        await this.call<void>((s, done) => s.sftp.futimes(handle, seconds, seconds, done as never)).catch(() => {});
      }
    } catch (e) {
      await this.call<void>((s, done) => s.sftp.close(handle, done as never)).catch(() => {});
      throw e;
    }
    // Servers may report a full disk only here.
    await this.call<void>((s, done) => s.sftp.close(handle, done as never));
  }

  /** SFTP has no "already exists" status, so look first. */
  private async mustBeFree(path: RemotePath) {
    const found = await this.call<Stats>((s, done) => s.sftp.lstat(this.at(s, path), done)).catch((e) => {
      if (isCode(e, 'external_missing')) return null;
      throw e;
    });
    if (found) throw taken();
  }

  async mkdir(path: RemotePath) {
    await this.mustBeFree(path);
    await this.call<void>((s, done) => s.sftp.mkdir(this.at(s, path), done as never));
  }
  async rename(from: RemotePath, to: RemotePath) {
    await this.mustBeFree(to);
    await this.call<void>((s, done) => s.sftp.rename(this.at(s, from), this.at(s, to), done as never));
  }
  unlink(path: RemotePath) {
    return this.call<void>((s, done) => s.sftp.unlink(this.at(s, path), done as never));
  }
  rmdir(path: RemotePath) {
    return this.call<void>((s, done) => s.sftp.rmdir(this.at(s, path), done as never));
  }

  /** An extension of OpenSSH, which most servers are. Others, such as the one built into Windows, may not have it. */
  async space(): Promise<Space | null> {
    const s = await this.call<Record<'f_bsize' | 'f_frsize' | 'f_blocks' | 'f_bavail', number> | null>((session, done) => {
      try {
        session.sftp.ext_openssh_statvfs(session.base, done);
      } catch {
        done(null, null);
      }
    });
    if (!s) return null;
    const block = s.f_frsize || s.f_bsize;
    return { total: s.f_blocks * block, free: s.f_bavail * block };
  }

  close() {
    this.link.drop();
  }
}
