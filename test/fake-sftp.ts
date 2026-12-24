import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import ssh2, { type Connection } from 'ssh2';

const { OPEN_MODE, STATUS_CODE } = ssh2.utils.sftp;
export const LOGIN = { username: 'anna', password: 'Secret#123' };

const attributes = (s: { mode: number; size: number; atimeMs: number; mtimeMs: number }) => ({
  mode: s.mode,
  uid: 0,
  gid: 0,
  size: s.size,
  atime: Math.floor(s.atimeMs / 1000),
  mtime: Math.floor(s.mtimeMs / 1000),
});

/** The library's own server side cannot offer extensions or answer them, so these packets are put together here. */
function packet(type: number, ...parts: (string | number | bigint)[]) {
  const body = Buffer.concat([
    Buffer.from([type]),
    ...parts.map((p) => {
      const b = Buffer.alloc(typeof p === 'bigint' ? 8 : 4);
      if (typeof p === 'bigint') b.writeBigUInt64BE(p);
      else b.writeUInt32BE(typeof p === 'string' ? p.length : p);
      return typeof p === 'string' ? Buffer.concat([b, Buffer.from(p)]) : b;
    }),
  ]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}
const [VERSION, EXTENDED_REPLY] = [2, 201];
const BLOCK = 4096;

/** A small SFTP server that shows `root` as "/". */
export async function startFakeSftp(root: string) {
  const clients = new Set<Connection>();
  const at = (p: string) => path.join(root, path.posix.normalize(`/${p}`));
  /** What it says about its disk. Without one it does not know the request, like servers other than OpenSSH. */
  const state: { disk: { total: number; free: number } | null } = { disk: null };
  let hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
  let server: InstanceType<typeof ssh2.Server>;

  const onClient = (client: Connection) => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', (a) =>
      a.method === 'password' && a.username === LOGIN.username && a.password === LOGIN.password ? a.accept() : a.reject(['password']),
    );
    client.on('session', (accept) =>
      accept().on('sftp', (acceptSftp) => {
        const sftp = acceptSftp();
        const { _protocol: line, outgoing } = sftp as unknown as { _protocol: { channelData(id: number, data: Buffer): void }; outgoing: { id: number } };
        if (state.disk) {
          const send = line.channelData;
          line.channelData = (id, data) => {
            const greeting = data[4] === VERSION;
            if (greeting) line.channelData = send;
            send.call(line, id, greeting ? packet(VERSION, 3, 'statvfs@openssh.com', '2') : data);
          };
        }
        sftp.on('EXTENDED', (id, name) => {
          if (name !== 'statvfs@openssh.com' || !state.disk) return sftp.status(id, STATUS_CODE.OP_UNSUPPORTED);
          const [blocks, free] = [state.disk.total, state.disk.free].map((n) => BigInt(n / BLOCK));
          // The block size for transfers comes first and is not the unit of the counts. Root may use more than others.
          line.channelData(outgoing.id, packet(EXTENDED_REPLY, id, 1048576n, BigInt(BLOCK), blocks, free + 1000n, free, 0n, 0n, 0n, 0n, 0n, 255n));
        });
        const files = new Map<number, fs.FileHandle | { entries: string[] | null; dir: string }>();
        let next = 0;
        const handle = (value: fs.FileHandle | { entries: string[] | null; dir: string }) => {
          files.set(++next, value);
          const b = Buffer.alloc(4);
          b.writeUInt32BE(next);
          return b;
        };
        const get = <T>(b: Buffer) => files.get(b.readUInt32BE()) as T;
        const reply = (id: number, work: () => Promise<unknown>) =>
          work().then(
            (answered) => answered || sftp.status(id, STATUS_CODE.OK),
            (e: NodeJS.ErrnoException) =>
              sftp.status(id, e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : e.code === 'EPERM' ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE),
          );
        sftp.on('REALPATH', (id, p) => sftp.name(id, [{ filename: path.posix.normalize(`/${p === '.' ? '' : p}`), longname: '', attrs: {} as never }]));
        const stat = (id: number, p: string) => reply(id, async () => (sftp.attrs(id, attributes(await fs.stat(at(p)))), true));
        sftp.on('STAT', stat);
        sftp.on('LSTAT', stat);
        sftp.on('OPENDIR', (id, p) => reply(id, async () => (sftp.handle(id, handle({ entries: await fs.readdir(at(p)), dir: at(p) })), true)));
        sftp.on('READDIR', (id, h) =>
          reply(id, async () => {
            const d = get<{ entries: string[] | null; dir: string }>(h);
            if (!d.entries) return sftp.status(id, STATUS_CODE.EOF), true;
            const list = await Promise.all(
              d.entries.map(async (filename) => ({ filename, longname: filename, attrs: attributes(await fs.stat(path.join(d.dir, filename))) })),
            );
            d.entries = null;
            sftp.name(id, list);
            return true;
          }),
        );
        sftp.on('OPEN', (id, p, flags) =>
          reply(id, async () => {
            const mode =
              (flags & OPEN_MODE.WRITE ? constants.O_WRONLY : constants.O_RDONLY) |
              (flags & OPEN_MODE.CREAT ? constants.O_CREAT : 0) |
              (flags & OPEN_MODE.TRUNC ? constants.O_TRUNC : 0) |
              (flags & OPEN_MODE.EXCL ? constants.O_EXCL : 0);
            sftp.handle(id, handle(await fs.open(at(p), mode)));
            return true;
          }),
        );
        sftp.on('READ', (id, h, offset, length) =>
          reply(id, async () => {
            const { bytesRead, buffer } = await get<fs.FileHandle>(h).read(Buffer.alloc(length), 0, length, offset);
            if (bytesRead) sftp.data(id, buffer.subarray(0, bytesRead));
            else sftp.status(id, STATUS_CODE.EOF);
            return true;
          }),
        );
        sftp.on('WRITE', (id, h, offset, data) => reply(id, async () => void (await get<fs.FileHandle>(h).write(data, 0, data.length, offset))));
        sftp.on('FSETSTAT', (id, h, a) => reply(id, () => get<fs.FileHandle>(h).utimes(a.atime as number, a.mtime as number)));
        sftp.on('CLOSE', (id, h) =>
          reply(id, async () => {
            const f = get<{ close?: () => Promise<void> }>(h);
            files.delete(h.readUInt32BE());
            await f.close?.();
          }),
        );
        sftp.on('MKDIR', (id, p) => reply(id, () => fs.mkdir(at(p))));
        sftp.on('RMDIR', (id, p) => reply(id, () => fs.rmdir(at(p))));
        sftp.on('REMOVE', (id, p) => reply(id, () => fs.unlink(at(p))));
        sftp.on('RENAME', (id, from, to) => reply(id, () => fs.rename(at(from), at(to))));
      }),
    );
  };
  const listen = async (port: number) => {
    server = new ssh2.Server({ hostKeys: [hostKey] }, onClient);
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    return ((server as unknown as { address(): AddressInfo }).address()).port;
  };
  const port = await listen(0);
  const stop = () => {
    for (const c of clients) (c as unknown as { _sock: Socket })._sock.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    port,
    state,
    stop,
    async start(newKey = false) {
      if (newKey) hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
      await listen(port);
    },
  };
}
