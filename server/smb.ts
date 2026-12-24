import type { Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { Client, SmbAuthError, SmbError } from 'smb3-client';
// The package's public API cannot read part of a file, list sizes or keep an open file, but its building blocks can.
// They are not covered by its version promise, which is why package.json pins the exact version.
import { Connection } from '../node_modules/smb3-client/dist/connection/connection.js';
import { Open } from '../node_modules/smb3-client/dist/open/open.js';
import { readAt } from '../node_modules/smb3-client/dist/open/read.js';
import { writeAll } from '../node_modules/smb3-client/dist/open/write.js';
import type { Tree } from '../node_modules/smb3-client/dist/tree/tree.js';
import { isSuccess, NTStatus, SmbCommand, statusName } from '../node_modules/smb3-client/dist/wire/commands.js';
import { CreateDisposition, CreateOptions, FileAccess, FileAttribute, ShareAccess } from '../node_modules/smb3-client/dist/wire/structs/create.js';
import {
  decodeQueryDirectoryResponse, encodeQueryDirectoryRequest, parseFileIdBothDirectoryInformation,
} from '../node_modules/smb3-client/dist/wire/structs/queryDirectory.js';
import { decodeQueryInfoResponse, encodeQueryInfoRequest } from '../node_modules/smb3-client/dist/wire/structs/queryInfo.js';
import { encodeSetInfoRequest, FileInformationClass, InfoType } from '../node_modules/smb3-client/dist/wire/structs/setInfo.js';
import { ApiError, badRequest } from './errors.ts';
import {
  badLogin, Connector, denied, failed, full, missing, offline, readStream, taken, within, writePieces,
  type Entry, type Remote, type RemoteConfig, type RemotePath, type RemoteSecret, type Space,
} from './remote.ts';

// The library sends requests of at most 64 KB.
const PIPE = { piece: 64 * 1024, depth: 8 };
const REPLY_MS = 60_000;
const REPARSE_POINT = 0x400;
const OPEN_REPARSE_POINT = 0x200000;
const FS_SIZE_INFORMATION = 3;
const NAME_INVALID = 0xc0000033;
/** What Windows and Samba answer when asked to delete something marked read-only. */
const CANNOT_DELETE = 0xc0000121;
const LOGON_FAILURE = 0xc000006d;
const GUEST_OR_ANONYMOUS = 3;
/** Statuses that mean the sign-in itself is no longer valid: signed out, expired, or the share went away. */
const STALE = new Set([0xc0000203, 0xc000035c, 0xc00000c9]);

const EPOCH = 11644473600000;
const toMs = (filetime: bigint) => Number(filetime / 10000n) - EPOCH;
const toFiletime = (ms: number) => BigInt(Math.floor(ms) + EPOCH) * 10000n;

/**
 * The library pads its greeting after the last negotiate context too. The protocol only pads between them, and Samba
 * up to 4.14 refuses the whole greeting (STATUS_INVALID_PARAMETER) when anything follows the last one.
 */
function trimGreeting(body: Buffer) {
  let end = body.readUInt32LE(28) - 64; // counted from the start of the 64-byte header
  for (let left = body.readUInt16LE(32); left > 0; left--) {
    const start = Math.ceil(end / 8) * 8;
    end = start + 8 + body.readUInt16LE(start + 2);
  }
  return body.subarray(0, end);
}
const send = Connection.prototype.send;
Connection.prototype.send = async function (command, body, options) {
  const reply = await send.call(this, command, command === SmbCommand.NEGOTIATE ? trimGreeting(body) : body, options);
  // Many Samba servers let an unknown user in as a guest. Such a session has no key to sign or encrypt with, so the
  // server would hang up on the next request; say what is really wrong instead.
  if (command === SmbCommand.SESSION_SETUP && isSuccess(reply.header.status) && reply.body.readUInt16LE(2) & GUEST_OR_ANONYMOUS) {
    throw new SmbAuthError({ status: LOGON_FAILURE, message: 'signed in as a guest only' });
  }
  return reply;
};

interface Session {
  client: Client;
  tree: Tree;
}

/** Signs out politely, but does not wait long: after a refused sign-in Samba never answers and keeps the line open. */
function hangUp(client: Client) {
  const socket = (client as unknown as { conn?: { transport: { socket: Socket } } }).conn?.transport.socket;
  const cut = () => socket?.destroy();
  const timer = setTimeout(cut, 2000);
  void client.close().catch(() => {}).finally(() => (clearTimeout(timer), cut()));
}

function translate(e: unknown): Error {
  if (e instanceof ApiError) return e;
  if (!(e instanceof SmbError) || !e.status) return offline((e as Error).message);
  if (e instanceof SmbAuthError) return badLogin();
  if (e.status === NAME_INVALID) return badRequest('invalid_name');
  switch (e.code) {
    case 'ENOENT':
    case 'ENXIO':
      return missing();
    case 'EEXIST':
      return taken();
    case 'EACCES':
      return denied();
    case 'ENOSPC':
      return full();
    default:
      return Object.assign(failed(e.statusName ?? e.message), { cause: e });
  }
}

export class SmbRemote implements Remote {
  fingerprint = '';
  private config: RemoteConfig;
  private secret: RemoteSecret;
  private share: string;
  private base: string[];
  private link: Connector<Session>;

  constructor(config: RemoteConfig, secret: RemoteSecret) {
    this.config = config;
    this.secret = secret;
    [this.share, ...this.base] = config.path.split('/').filter(Boolean);
    this.link = new Connector((onLost) => this.connect(onLost), (s) => hangUp(s.client));
  }

  private async connect(onLost: () => void): Promise<Session> {
    const { host, port, username, domain } = this.config;
    const client = new Client({ host, port, username, domain, password: this.secret.password, connectTimeout: 15_000 });
    const start = async () => {
      await client.connect();
      const { conn } = client as unknown as { conn: Connection };
      // The library never charges itself for the first message, so it believes it may send one request more than the
      // server allows. Servers answer that by hanging up as soon as two requests overlap.
      await (conn as unknown as { credits: { take(n: number): Promise<void> } }).credits.take(1);
      const tree = await (client as unknown as { treeFor(share: string): Promise<Tree> }).treeFor(this.share);
      tree.conn.on('close', onLost);
      return { client, tree };
    };
    try {
      return await within(20_000, start(), () => {});
    } catch (e) {
      hangUp(client);
      throw translate(e);
    }
  }

  private async call<T>(run: (tree: Tree) => Promise<T>): Promise<T> {
    const { tree } = await this.link.get();
    try {
      return await within(REPLY_MS, run(tree), () => this.link.drop());
    } catch (e) {
      // Without a status the connection itself failed, for example on a bad signature. Do not use it again.
      if (!(e instanceof ApiError) && (!(e instanceof SmbError) || !e.status || STALE.has(e.status))) this.link.drop();
      throw translate(e);
    }
  }

  private open(tree: Tree, path: RemotePath, desiredAccess: number, createDisposition: number, createOptions: number) {
    return Open.create(tree, {
      filename: [...this.base, ...path].join('\\'),
      desiredAccess,
      shareAccess: ShareAccess.READ | ShareAccess.WRITE | ShareAccess.DELETE,
      createDisposition: createDisposition as typeof CreateDisposition.OPEN,
      createOptions,
      fileAttributes: 0,
    });
  }

  /** Opens an item, uses it and closes it. Closing reports problems too: that is when deletion happens. */
  private using<T>(path: RemotePath, access: number, disposition: number, options: number, use: (open: Open) => Promise<T>): Promise<T> {
    return this.call(async (tree) => {
      const open = await this.open(tree, path, access, disposition, options);
      let out: T;
      try {
        out = await use(open);
      } catch (e) {
        await open.close().catch(() => {});
        throw e;
      }
      await open.close();
      return out;
    });
  }

  private async setInfo(open: Open, fileInformationClass: number, buffer: Buffer) {
    const body = encodeSetInfoRequest({
      infoType: InfoType.FILE,
      fileInformationClass: fileInformationClass as typeof FileInformationClass.FileRenameInformation,
      fileId: open.fileId,
      buffer,
    });
    const { header } = await this.send(open.tree, SmbCommand.SET_INFO, body);
    if (!isSuccess(header.status)) throw new SmbError({ status: header.status, message: `SET_INFO failed: ${statusName(header.status)}` });
  }

  private send(tree: Tree, command: Parameters<Connection['send']>[0], body: Buffer) {
    const signing = tree.session.makeSigning();
    return tree.conn.send(command, body, {
      sessionId: tree.session.sessionId,
      treeId: tree.treeId,
      ...(signing ? { signing } : {}),
      encrypt: tree.encryptRequired,
      creditCharge: 1,
    });
  }

  private entry(name: string, attributes: number, size: bigint, written: bigint): Entry {
    const type = attributes & FileAttribute.DIRECTORY ? 'folder' : 'file';
    return { name, type, size: type === 'file' ? Number(size) : 0, mtime: toMs(written), link: !!(attributes & REPARSE_POINT) };
  }

  list(dir: RemotePath): Promise<Entry[]> {
    return this.using(dir, FileAccess.FILE_READ_DATA | FileAccess.FILE_READ_ATTRIBUTES, CreateDisposition.OPEN, CreateOptions.DIRECTORY_FILE, async (open) => {
      const out: Entry[] = [];
      for (;;) {
        const body = encodeQueryDirectoryRequest({
          fileInformationClass: FileInformationClass.FileIdBothDirectoryInformation,
          flags: 0,
          fileIndex: 0,
          fileId: open.fileId,
          // Repeated on every page: Samba rejects the empty pattern that the library's own listing sends from the second on.
          searchPattern: '*',
          outputBufferLength: 64 * 1024,
        });
        const { header, body: reply } = await this.send(open.tree, SmbCommand.QUERY_DIRECTORY, body);
        if (header.status === NTStatus.STATUS_NO_MORE_FILES) return out;
        if (!isSuccess(header.status)) throw new SmbError({ status: header.status, message: `QUERY_DIRECTORY failed: ${statusName(header.status)}` });
        for (const e of parseFileIdBothDirectoryInformation(decodeQueryDirectoryResponse(reply, 64))) {
          if (e.fileName !== '.' && e.fileName !== '..') out.push(this.entry(e.fileName, e.fileAttributes, e.endOfFile, e.lastWriteTime));
        }
      }
    });
  }

  stat(path: RemotePath): Promise<Entry> {
    return this.using(path, FileAccess.FILE_READ_ATTRIBUTES, CreateDisposition.OPEN, 0, async ({ meta }) =>
      this.entry(path.at(-1) ?? '', meta.fileAttributes, meta.endOfFile, meta.lastWriteTime),
    );
  }

  async read(path: RemotePath, start: number, end: number): Promise<Readable> {
    const open = await this.call((tree) =>
      this.open(tree, path, FileAccess.FILE_READ_DATA | FileAccess.FILE_READ_ATTRIBUTES, CreateDisposition.OPEN, CreateOptions.NON_DIRECTORY_FILE),
    );
    return readStream(start, end, PIPE, (position, length) => this.call(() => readAt(open, BigInt(position), length)), () => open.close());
  }

  async write(path: RemotePath, source: AsyncIterable<Buffer>, o: { overwrite: boolean; mtime?: number }) {
    const open = await this.call((tree) =>
      this.open(
        tree,
        path,
        FileAccess.GENERIC_WRITE | FileAccess.FILE_READ_ATTRIBUTES,
        o.overwrite ? CreateDisposition.OVERWRITE : CreateDisposition.CREATE,
        CreateOptions.NON_DIRECTORY_FILE,
      ),
    );
    try {
      await writePieces(source, PIPE, (position, data) => this.call(() => writeAll(open, BigInt(position), data)));
      if (o.mtime) {
        const basic = Buffer.alloc(40); // zero leaves a field as it is
        basic.writeBigUInt64LE(toFiletime(o.mtime), 16);
        await this.call(() => this.setInfo(open, FileInformationClass.FileBasicInformation, basic)).catch(() => {});
      }
    } catch (e) {
      await open.close().catch(() => {});
      throw e;
    }
    await this.call(() => open.close());
  }

  mkdir(path: RemotePath) {
    return this.using(path, FileAccess.FILE_READ_ATTRIBUTES, CreateDisposition.CREATE, CreateOptions.DIRECTORY_FILE, async () => {});
  }

  rename(from: RemotePath, to: RemotePath) {
    const name = Buffer.from([...this.base, ...to].join('\\'), 'utf16le');
    // Windows refuses anything shorter than its fixed structure, which very short names would be.
    const info = Buffer.alloc(Math.max(24, 20 + name.length));
    info.writeUInt32LE(name.length, 16);
    name.copy(info, 20);
    return this.using(from, FileAccess.DELETE | FileAccess.FILE_READ_ATTRIBUTES, CreateDisposition.OPEN, OPEN_REPARSE_POINT, (open) =>
      this.setInfo(open, FileInformationClass.FileRenameInformation, info),
    );
  }

  /** Sets or clears the read-only mark. Tells whether that changed anything. */
  setReadOnly(path: RemotePath, on: boolean): Promise<boolean> {
    const access = FileAccess.FILE_READ_ATTRIBUTES | FileAccess.FILE_WRITE_ATTRIBUTES;
    return this.using(path, access, CreateDisposition.OPEN, OPEN_REPARSE_POINT, async (open) => {
      const old = open.meta.fileAttributes;
      const attributes = on ? old | FileAttribute.READONLY : old & ~FileAttribute.READONLY;
      if (attributes === old) return false;
      const basic = Buffer.alloc(40); // zero leaves a field as it is, so "no attributes" has a value of its own
      basic.writeUInt32LE(attributes || FileAttribute.NORMAL, 32);
      await this.setInfo(open, FileInformationClass.FileBasicInformation, basic);
      return true;
    });
  }

  /** Read-only items can be renamed, and so reach the trash, but not deleted until the mark is gone. */
  private async remove(path: RemotePath, attempt: () => Promise<void>) {
    try {
      await attempt();
    } catch (e) {
      const { cause } = e as Error;
      if (!(cause instanceof SmbError) || cause.status !== CANNOT_DELETE || !(await this.setReadOnly(path, false))) throw e;
      await attempt();
    }
  }

  unlink(path: RemotePath, link = false) {
    const options = CreateOptions.DELETE_ON_CLOSE | (link ? OPEN_REPARSE_POINT : CreateOptions.NON_DIRECTORY_FILE);
    return this.remove(path, () => this.using(path, FileAccess.DELETE, CreateDisposition.OPEN, options, async () => {}));
  }

  rmdir(path: RemotePath) {
    // Unlike the flag that `unlink` uses, this reports a folder that is not empty instead of quietly keeping it.
    return this.remove(path, () =>
      this.using(path, FileAccess.DELETE, CreateDisposition.OPEN, CreateOptions.DIRECTORY_FILE, (open) =>
        this.setInfo(open, FileInformationClass.FileDispositionInformation, Buffer.from([1])),
      ),
    );
  }

  space(): Promise<Space | null> {
    return this.using([], FileAccess.FILE_READ_ATTRIBUTES, CreateDisposition.OPEN, CreateOptions.DIRECTORY_FILE, async (open) => {
      const body = encodeQueryInfoRequest({
        infoType: InfoType.FILESYSTEM,
        fileInformationClass: FS_SIZE_INFORMATION,
        fileId: open.fileId,
        outputBufferLength: 24,
      });
      const { header, body: reply } = await this.send(open.tree, SmbCommand.QUERY_INFO, body);
      if (!isSuccess(header.status)) throw new SmbError({ status: header.status, message: `QUERY_INFO failed: ${statusName(header.status)}` });
      const info = decodeQueryInfoResponse(reply, 64);
      const unit = info.readUInt32LE(16) * info.readUInt32LE(20);
      return { total: Number(info.readBigUInt64LE(0)) * unit, free: Number(info.readBigUInt64LE(8)) * unit };
    });
  }

  close() {
    this.link.drop();
  }
}
