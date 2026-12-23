import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { SmbRemote } from '../server/smb.ts';

test('the SMB greeting ends with its last negotiate context', async () => {
  let got: Buffer = Buffer.alloc(0);
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (d: Buffer) => {
      got = Buffer.concat([got, d]);
      if (got.length >= 4 && got.length >= 4 + got.readUInt32BE(0)) socket.destroy();
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const remote = new SmbRemote(
    { kind: 'smb', host: '127.0.0.1', port, username: 'u', domain: '', hostKey: '', path: 'share' },
    { password: 'p', privateKey: '', passphrase: '' },
  );
  await assert.rejects(remote.list([]));
  remote.close();
  server.close();

  const message = got.subarray(4);
  assert.equal(message.length, got.readUInt32BE(0));
  assert.equal(message.readUInt16LE(12), 0, 'the first command is NEGOTIATE');
  // Samba up to 4.14 refuses the greeting when bytes follow the last context.
  let at = message.readUInt32LE(64 + 28);
  const types: number[] = [];
  for (let left = message.readUInt16LE(64 + 32); left > 0; left--) {
    at = Math.ceil(at / 8) * 8;
    types.push(message.readUInt16LE(at));
    at += 8 + message.readUInt16LE(at + 2);
  }
  assert.deepEqual(types, [1, 2]);
  assert.equal(message.length, at);
});
