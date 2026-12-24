import { Readable } from 'node:stream';
import { ApiError } from './errors.ts';
import { SftpRemote } from './sftp.ts';
import { SmbRemote } from './smb.ts';

export interface RemoteConfig {
  kind: 'sftp' | 'smb';
  host: string;
  port: number;
  username: string;
  /** SMB only: Windows domain or workgroup. */
  domain: string;
  /** SFTP: a folder on the server, empty for the home folder. SMB: "share" or "share/folder". */
  path: string;
  /** SFTP only: SHA-256 fingerprint the server must present. Empty accepts and reports any key. */
  hostKey: string;
}

export interface RemoteSecret {
  password: string;
  privateKey: string;
  passphrase: string;
}

export interface Entry {
  name: string;
  type: 'folder' | 'file';
  size: number;
  mtime: number;
  /** A shortcut to somewhere else: deleting it must never touch what it points to. */
  link?: boolean;
}

/** Size of the disk that holds the connected folder, in bytes. */
export interface Space {
  total: number;
  free: number;
}

/** Path below the connected folder, one element per level. */
export type RemotePath = string[];

/** A folder on another machine. Files are read and written in place, as the account that signed in. */
export interface Remote {
  /** Host key seen while connecting (SFTP). */
  fingerprint: string;
  /** `raw` lists links themselves and special files too, which matters only for deleting. */
  list(dir: RemotePath, raw?: boolean): Promise<Entry[]>;
  stat(path: RemotePath): Promise<Entry>;
  /** Opens bytes start..end (inclusive). Fails before returning if the file cannot be opened. */
  read(path: RemotePath, start: number, end: number): Promise<Readable>;
  /** `overwrite` refills an existing file, which keeps its owner and permissions. Otherwise the file must not exist. */
  write(path: RemotePath, source: AsyncIterable<Buffer>, o: { overwrite: boolean; mtime?: number }): Promise<void>;
  mkdir(path: RemotePath): Promise<void>;
  /** Never replaces an existing item: fails with `name_taken`. */
  rename(from: RemotePath, to: RemotePath): Promise<void>;
  unlink(path: RemotePath, link?: boolean): Promise<void>;
  rmdir(path: RemotePath): Promise<void>;
  /** Null when the other machine does not tell. */
  space(): Promise<Space | null>;
  close(): void;
}

export const connectRemote = (config: RemoteConfig, secret: RemoteSecret): Remote =>
  config.kind === 'sftp' ? new SftpRemote(config, secret) : new SmbRemote(config, secret);

// ---- errors shared by both protocols ----

const failure = (status: number, code: string) => (message = '') => new ApiError(status, code, { message });
/** 424 instead of a 5xx, so that browsers and proxies do not take it for a failure of CloudDrive itself. */
export const offline = failure(424, 'external_offline');
export const badLogin = failure(424, 'external_auth');
export const denied = failure(403, 'external_denied');
export const missing = failure(404, 'external_missing');
export const taken = failure(409, 'name_taken');
export const full = failure(507, 'external_full');
export const failed = failure(424, 'external_failed');

export const isCode = (e: unknown, ...codes: string[]) => e instanceof ApiError && codes.includes(e.code);

/** Rejects after `ms`, calling `onTimeout` so a connection that stopped answering can be dropped. */
export function within<T>(ms: number, work: Promise<T>, onTimeout: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(offline('timeout'));
      onTimeout();
    }, ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// ---- streaming with several requests in flight, so distance to the server matters less ----

async function* readPieces(
  start: number,
  end: number,
  o: { piece: number; depth: number },
  readAt: (position: number, length: number) => Promise<Buffer>,
): AsyncGenerator<Buffer> {
  // Servers may return less than asked for before the end of the file.
  const fill = async (position: number, length: number) => {
    const parts: Buffer[] = [];
    let got = 0;
    while (got < length) {
      const data = await readAt(position + got, length - got);
      if (!data.length) throw failed('unexpected end of file');
      parts.push(data);
      got += data.length;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  };
  const queue: Promise<Buffer>[] = [];
  let next = start;
  while (next <= end || queue.length) {
    while (next <= end && queue.length < o.depth) {
      const length = Math.min(o.piece, end - next + 1);
      const job = fill(next, length);
      job.catch(() => {}); // reported when its turn comes
      queue.push(job);
      next += length;
    }
    yield await queue.shift()!;
  }
}

/** Streams part of an open remote file and closes it once the stream ends or is abandoned. */
export function readStream(
  start: number,
  end: number,
  o: { piece: number; depth: number },
  readAt: (position: number, length: number) => Promise<Buffer>,
  close: () => Promise<unknown>,
): Readable {
  const pieces = readPieces(start, end, o, readAt);
  return new Readable({
    highWaterMark: o.piece,
    read() {
      pieces.next().then(({ value, done }) => this.push(done ? null : value), (e) => this.destroy(e));
    },
    destroy(error, done) {
      const finish = () => done(error);
      close().then(finish, finish);
    },
  });
}

export async function writePieces(
  source: AsyncIterable<Buffer>,
  o: { piece: number; depth: number },
  writeAt: (position: number, data: Buffer) => Promise<void>,
): Promise<void> {
  const queue: Promise<void>[] = [];
  let position = 0;
  try {
    for await (const chunk of source) {
      for (let at = 0; at < chunk.length; at += o.piece) {
        const data = chunk.subarray(at, at + o.piece);
        if (queue.length >= o.depth) await queue.shift();
        const job = writeAt(position, data);
        job.catch(() => {});
        queue.push(job);
        position += data.length;
      }
    }
    while (queue.length) await queue.shift();
  } finally {
    // The file handle may only be closed once nothing is writing through it.
    await Promise.allSettled(queue);
  }
}

/** Keeps one connection open and reconnects on the next use after it drops. */
export class Connector<T> {
  private current: Promise<T> | null = null;
  private lastFailure: { at: number; error: unknown } | null = null;
  private open: (onLost: () => void) => Promise<T>;
  private shut: (session: T) => void;
  constructor(open: (onLost: () => void) => Promise<T>, shut: (session: T) => void) {
    this.open = open;
    this.shut = shut;
  }

  get(): Promise<T> {
    if (this.current) return this.current;
    // A page asks for several things at once; one timeout is enough for all of them.
    if (this.lastFailure && Date.now() - this.lastFailure.at < 3000) return Promise.reject(this.lastFailure.error);
    const job: Promise<T> = this.open(() => {
      if (this.current === job) this.current = null;
    });
    this.current = job;
    job.then(
      () => (this.lastFailure = null),
      (error) => {
        this.lastFailure = { at: Date.now(), error };
        if (this.current === job) this.current = null;
      },
    );
    return job;
  }

  drop() {
    const old = this.current;
    this.current = null;
    old?.then(this.shut).catch(() => {});
  }
}
