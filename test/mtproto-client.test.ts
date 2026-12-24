import { tl } from '@mtcute/core';
import { BaseTelegramClient } from '@mtcute/core/client.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { connect } from '../server/mtproto.ts';
import type { BigFiles } from '../server/telegram.ts';

/* The real connection code against a stand-in for Telegram's servers, one level below: the calls themselves. */

const MB = 1024 * 1024;
type Call = { _: string } & Record<string, any>;
const proto = BaseTelegramClient.prototype as unknown as Record<string, unknown>;
const original = { ...Object.fromEntries(['call', 'importSession', 'exportSession', 'destroy'].map((k) => [k, proto[k]])) };
const parts = new Map<number, Buffer>();
const seen: Call[] = [];
let stored = Buffer.alloc(0);
let reference = 1;
let busy = 0;
let most = 0;
let failPart = -1;
let lost = 0;
let big: BigFiles;

const channel = { _: 'channel', id: 77, accessHash: 1, title: 'x', photo: { _: 'chatPhotoEmpty' }, date: 0 };
const message = (id: number) => ({
  _: 'message', id, peerId: { _: 'peerChannel', channelId: 77 }, date: 0, message: '',
  media: { _: 'messageMediaDocument', document: { _: 'document', id: 5, accessHash: 6, fileReference: Buffer.from([reference]), dcId: 4, size: stored.length, date: 0, mimeType: '', attributes: [] } },
});
const signal = new AbortController().signal;

before(async () => {
  proto.importSession = async () => {};
  proto.exportSession = async () => 'exported';
  proto.destroy = async () => {};
  proto.call = async (r: Call, o: Record<string, any> = {}) => {
    seen.push(r);
    switch (r._) {
      case 'channels.getChannels':
        return { _: 'messages.chats', chats: [channel] };
      case 'upload.saveFilePart':
      case 'upload.saveBigFilePart':
        most = Math.max(most, ++busy);
        await new Promise((x) => setTimeout(x, Math.random() * 8));
        busy--;
        if (r.filePart === failPart) throw new tl.RpcError(400, 'FILE_PART_INVALID');
        parts.set(r.filePart, r.bytes);
        return true;
      case 'messages.sendMedia':
        assert.equal(r.media.file.parts, parts.size);
        stored = Buffer.concat([...parts].sort((a, b) => a[0] - b[0]).map((p) => p[1]));
        return { _: 'updates', users: [], chats: [channel], date: 0, seq: 0, updates: [{ _: 'updateMessageID', id: 9, randomId: r.randomId }, { _: 'updateNewChannelMessage', message: message(9), pts: 1, ptsCount: 1 }] };
      case 'channels.getMessages':
        return { _: 'messages.messages', users: [], chats: [channel], messages: [r.id[0].id === 9 ? message(9) : { _: 'messageEmpty', id: r.id[0].id }] };
      case 'upload.getFile':
        assert.equal(o.dcId, 4);
        assert.equal(r.offset % r.limit, 0);
        if (r.location.fileReference[0] !== reference) throw new tl.RpcError(400, 'FILE_REFERENCE_EXPIRED');
        return { _: 'upload.file', bytes: stored.subarray(r.offset, r.offset + r.limit) };
      case 'users.getUsers':
        return [];
    }
    // Everything above is documented as open to bots; anything else is not known to be.
    throw new tl.RpcError(400, 'BOT_METHOD_INVALID');
  };
  big = await connect({ token: '1:x', chatId: '', apiBase: '', proxy: '', mtproto: true, apiId: '1', apiHash: 'x' }, 'kept', () => lost++);
});
after(() => void Object.assign(proto, original));

const send = async (data: Buffer, step: number) => {
  parts.clear();
  const out = await big.send('-1000000000077', data.length, 'a.bin', 'video/mp4', signal);
  for (let at = 0; at < data.length; at += step) await out.write(data.subarray(at, at + step));
  return out.end();
};

test('sends files of any size in full parts and finds the message', async () => {
  for (const [size, step] of [[5, 2], [512 * 1024, 100_000], [MB + 1, 3 * MB], [10 * MB, 777_777], [12 * MB + 3, 5 * MB], [11 * MB, 65_536]]) {
    seen.length = 0;
    const data = randomBytes(size);
    assert.equal(await send(data, step), 9);
    assert.ok(stored.equals(data), `${size} bytes`);
    const calls = seen.filter((c) => c._.startsWith('upload.save'));
    assert.ok(calls.every((c) => c._ === (size > 10 * MB ? 'upload.saveBigFilePart' : 'upload.saveFilePart')));
    assert.ok(calls.every((c) => c.bytes.length === 512 * 1024 || c.filePart === calls.length - 1));
  }
  assert.ok(most > 1 && most <= 8, `${most} parts at once`);
});

test('reads slices, also after the reference expired', async () => {
  const data = randomBytes(5 * MB + 17);
  await send(data, MB);
  assert.ok((await big.read('-1000000000077', 9, MB, 4 * MB, signal)).equals(data.subarray(MB, 5 * MB)));
  reference++;
  assert.ok((await big.read('-1000000000077', 9, 4 * MB, MB + 17, signal)).equals(data.subarray(4 * MB)));
  await assert.rejects(big.read('-1000000000077', 10, 0, 5, signal), /is gone/);
});

test('a refused part fails the file, and stopping ends it', async () => {
  failPart = 1;
  await assert.rejects(send(randomBytes(3 * MB), MB), (e: Error & { code: number }) => e.code === 0 && /FILE_PART/.test(e.message));
  failPart = -1;
  const out = await big.send('-1000000000077', 2 * MB, 'a', '', signal);
  await out.write(randomBytes(MB));
  out.abort();
  await assert.rejects(out.write(randomBytes(MB)), /stopped/);
});

test('a revoked sign-in is reported and can be retried', async () => {
  const call = proto.call;
  proto.call = async () => { throw new tl.RpcError(401, 'AUTH_KEY_UNREGISTERED'); };
  await assert.rejects(big.read('-1000000000077', 9, 0, 5, signal), (e: Error & { code: number }) => e.code === 0);
  assert.equal(lost, 1);
  proto.call = call;
});
