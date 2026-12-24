import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openSegments, Sealer, SEGMENT, segmentData, storedSize } from '../server/segments.ts';
import { setup } from './helpers.ts';

const MB = 1024 * 1024;
const API = { mtproto: true, apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' };
let t: Awaited<ReturnType<typeof setup>>;
before(async () => { t = await setup({ uploadChunk: 700_001, cacheBytes: 9 * MB }); });
after(() => t.close());

const last = () => [...t.tg.files.values()].at(-1)!;
const settled = (id: string, storage: string) =>
  t.until(async () => {
    const n = await t.admin.ok('GET', `/api/nodes/${id}`);
    return n.storage === storage && !n.target;
  }, `${id} to reach ${storage}`);
const chunks = (id: string) =>
  t.ctx.db.all<{ size: number; file_id: string }>('SELECT size, file_id FROM blob_chunks WHERE blob_id=? ORDER BY idx', t.ctx.nodes.row(id)!.blob_id!);
const same = async (id: string, data: Buffer) => assert.ok((await t.admin.content(id)).rawPayload.equals(data), 'content differs');
const begin = (name: string, size: number) => t.admin.ok('POST', '/api/uploads', { name, size, storage: 'telegram' });
const put = (id: string, data: Buffer, at: number) => t.admin.req('PUT', `/api/uploads/${id}?offset=${at}`, data.subarray(at, at + 700_001));
const received = async (id: string) => (await t.admin.ok('GET', `/api/uploads/${id}`)).received as number;

test('segments open on their own, in their place only', () => {
  const D = segmentData(true);
  for (const size of [1, D - 1, D, D + 1, 2 * D, 2 * D + 5]) {
    const data = randomBytes(size);
    const s = new Sealer(size);
    const out: Buffer[] = [];
    for (let at = 0; at < size; at += 300_007) out.push(s.push(data.subarray(at, at + 300_007)));
    const stored = Buffer.concat(out);
    assert.equal(stored.length, storedSize(size, true));
    assert.ok(openSegments(stored, s.key, 0).equals(data));
    if (size > D) {
      assert.ok(openSegments(stored.subarray(SEGMENT), s.key, 1).equals(data.subarray(D)));
      assert.throws(() => openSegments(stored.subarray(SEGMENT), s.key, 0));
    }
    stored[0] ^= 1;
    assert.throws(() => openSegments(stored, s.key, 0));
  }
});

let old: { id: string; data: Buffer };
let whole: { id: string; data: Buffer };

test('is off by default, and refuses bad credentials without saving them', async () => {
  await t.connectTelegram();
  old = { id: '', data: randomBytes(1500) };
  old.id = (await t.admin.upload('old.bin', old.data, { storage: 'telegram' })).id;
  assert.equal(chunks(old.id).length, 3);
  assert.equal(t.mt.sessions.length, 0, 'nothing connects while it is off');

  const body = { token: '', chatId: '-1001', apiBase: t.tg.url, proxy: '' };
  await t.admin.fails('telegram_bad_api', 'PUT', '/api/admin/telegram', { ...body, mtproto: true });
  await t.admin.fails('telegram_bad_api', 'PUT', '/api/admin/telegram', { ...body, ...API, apiHash: 'short' });
  t.mt.refuse = true;
  const res = await t.admin.fails('telegram_error', 'PUT', '/api/admin/telegram', { ...body, ...API });
  assert.match(res.json().message, /MTProto: API_ID_INVALID/);
  t.mt.refuse = false;
  assert.equal((await t.admin.ok('GET', '/api/admin/settings')).telegram.mtproto, false);
});

test('switched on, large files are one message, readable from anywhere, and never expose the hash', async () => {
  const before = t.tg.files.size;
  await t.connectTelegram(API);
  assert.equal(t.tg.files.size, before, 'test messages are cleaned up');
  const view = await t.admin.ok('GET', '/api/admin/settings');
  assert.equal(view.telegram.mtproto, true);
  assert.ok(!JSON.stringify(view).includes(API.apiHash));

  whole = { id: '', data: randomBytes(2.5 * MB) };
  whole.id = (await t.admin.upload('film.mp4', whole.data, { storage: 'telegram' })).id;
  assert.equal(t.tg.files.size, before + 1);
  assert.match(last().name, /\.0\.bin$/);
  assert.equal(last().data.includes(whole.data.subarray(0, 16)), false);
  await same(whole.id, whole.data);
  await same(old.id, old.data);

  const data = randomBytes(2 * MB + 9);
  const plain = await t.admin.upload('clip.mp4', data, { storage: 'telegram', encrypt: false });
  assert.equal(last().name, 'clip.mp4');
  assert.equal(last().mime, 'video/mp4');
  assert.ok(last().data.equals(data));
  await same(plain.id, data);

  const small = await t.admin.upload('small.txt', Buffer.from('small'), { storage: 'telegram' });
  await settled(small.id, 'telegram');
  assert.ok(chunks(small.id)[0].file_id, 'small files stay with the Bot API');
});

test('files beyond the limit are split, and ranges cross slices and pieces', async () => {
  const piece = 3 * segmentData(true);
  const data = randomBytes(2 * piece + 500);
  const f = await t.admin.upload('huge.bin', data, { storage: 'telegram' });
  assert.deepEqual(chunks(f.id).map((c) => [c.size, !!c.file_id]), [[piece, false], [piece, false], [500, true]]);
  await same(f.id, data);
  for (const [a, b] of [[0, 0], [segmentData(true) - 1, segmentData(true)], [piece - 1, piece], [piece + 7, 2 * piece + 3], [data.length - 1, data.length - 1]]) {
    const r = await t.admin.content(f.id, { range: `bytes=${a}-${b}` });
    assert.ok(r.rawPayload.equals(data.subarray(a, b + 1)), `${a}-${b}`);
  }

  t.config.tgSegments = 9;
  const long = randomBytes(9 * MB);
  const g = await t.admin.upload('slices.bin', long, { storage: 'telegram', encrypt: false });
  t.config.tgSegments = 3;
  assert.equal(chunks(g.id).length, 1);
  t.mt.reads = 0;
  const r = await t.admin.content(g.id, { range: `bytes=${8 * MB + 5}-${8 * MB + 9}` });
  assert.ok(r.rawPayload.equals(long.subarray(8 * MB + 5, 8 * MB + 10)));
  assert.equal(t.mt.reads, 1, 'jumping ahead loads only the slice it needs');
  await same(g.id, long);
});

test('jumping ahead drops what the old place was still loading', async () => {
  t.config.tgSegments = 40;
  const data = randomBytes(40 * MB);
  const f = await t.admin.upload('jump.bin', data, { storage: 'telegram', encrypt: false });
  t.config.tgSegments = 3;
  const { storage } = t.ctx;
  const blob = storage.blob(t.ctx.nodes.row(f.id)!.blob_id!)!;
  t.mt.reads = t.mt.dropped = 0;
  t.mt.readMs = 1500;

  // One that leaves before the first byte, and one that takes over the same place right away.
  const quit = new AbortController();
  const gone = assert.rejects(storage.open(blob, 0, undefined, quit.signal));
  await t.until(() => t.mt.reads === 4, 'the first blocks to be asked for');
  quit.abort();
  await gone;
  const s = await storage.open(blob, 0);
  assert.equal(t.mt.reads, 4, 'closing and asking again keeps what is on its way');
  assert.equal(t.mt.dropped, 0);
  const [head] = await s.take(1).toArray();
  assert.ok(head.equals(data.subarray(0, head.length)));

  t.mt.reads = 0;
  const away = new AbortController();
  const waiting = assert.rejects(storage.open(blob, 20 * MB, undefined, away.signal));
  away.abort();
  await waiting;
  await t.until(() => t.mt.reads > 0 && t.mt.dropped === t.mt.reads, 'abandoned downloads to stop');
  t.mt.readMs = 0;
  const again = await t.admin.content(f.id, { range: `bytes=${20 * MB}-${22 * MB}` });
  assert.ok(again.rawPayload.equals(data.subarray(20 * MB, 22 * MB + 1)), 'and the place can still be read');
});

test('files move between the server and Telegram', async () => {
  const data = randomBytes(2 * MB + 77);
  const f = await t.admin.upload('move.bin', data);
  t.mt.delayMs = 30;
  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'telegram' });
  await t.until(async () => {
    const { progress } = await t.admin.ok('GET', `/api/nodes/${f.id}`);
    return progress > 0 && progress < 1;
  }, 'progress within the piece');
  // Calling it off and asking again must neither lose data nor leave a message behind.
  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'local' });
  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'telegram' });
  await settled(f.id, 'telegram');
  t.mt.delayMs = 0;
  assert.equal(chunks(f.id).length, 1);
  await same(f.id, data);
  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'local' });
  await settled(f.id, 'local');
  await same(f.id, data);
});

test('a lost connection costs the piece, not the upload', async () => {
  const data = randomBytes(2 * MB);
  const u = await begin('bumpy.bin', data.length);
  assert.equal((await put(u.id, data, 0)).json().received, 700_001);
  t.mt.failWrite = 1;
  const res = await put(u.id, data, 700_001);
  assert.equal(res.statusCode, 502);
  assert.equal(await received(u.id), 0);
  for (let at = 0; at < 2 * 700_001; at += 700_001) assert.equal((await put(u.id, data, at)).statusCode, 200);
  t.mt.failEnd = 1;
  assert.equal((await put(u.id, data, 2 * 700_001)).statusCode, 502, 'the failure shows before the upload counts as complete');
  for (let at = 0; at < data.length; at += 700_001) assert.equal((await put(u.id, data, at)).statusCode, 200);
  const f = await t.admin.ok('POST', `/api/uploads/${u.id}/finish`);
  await same(f.id, data);
});

test('cancelling stops the piece on its way', async () => {
  const kept = t.tg.files.size;
  const sending = t.mt.sending;
  const u = await begin('cancelled.bin', 2 * MB);
  await put(u.id, randomBytes(2 * MB), 0);
  assert.equal(t.mt.sending, sending + 1);
  await t.admin.ok('DELETE', `/api/uploads/${u.id}`);
  assert.equal(t.mt.sending, sending);
  assert.equal(t.tg.files.size, kept);
});

test('the sign-in is reused after a restart, renewed once revoked, and left out of backups', async () => {
  await t.restart();
  t.mt.sessions.length = 0;
  t.ctx.storage.dropChunks('none');
  await t.admin.upload('again.bin', randomBytes(1000), { storage: 'telegram' });
  assert.deepEqual(t.mt.sessions, ['session-of-12345']);
  t.mt.revoke!();
  await t.admin.upload('again2.bin', randomBytes(1000), { storage: 'telegram' });
  assert.deepEqual(t.mt.sessions, ['session-of-12345', '']);
  assert.match(t.ctx.settings.get('tg_session'), /session-of/);

  const { gunzipSync } = await import('node:zlib');
  const copy = gunzipSync((await t.ctx.backup.create('')).subarray(10));
  assert.equal(copy.includes('session-of-12345'), false);
});

test('switched off again, new files are split and everything stays readable', async () => {
  // Being unable to connect must not keep anyone from switching it off.
  t.mt.refuse = true;
  await t.connectTelegram({ mtproto: false, apiId: API.apiId });
  t.mt.refuse = false;
  const data = randomBytes(1500);
  const f = await t.admin.upload('new.bin', data, { storage: 'telegram' });
  assert.deepEqual(chunks(f.id).map((c) => !!c.file_id), [true, true, true]);
  await same(f.id, data);
  await t.restart();
  await same(whole.id, whole.data);
  await t.admin.fails('telegram_api_in_use', 'PUT', '/api/admin/telegram', { token: '', chatId: '-1001', apiBase: t.tg.url, proxy: '', mtproto: false, apiId: '' });

  await t.connectTelegram(API);
  const back = await t.admin.upload('back.bin', data, { storage: 'telegram' });
  assert.equal(chunks(back.id).length, 1);
  await t.connectTelegram({ mtproto: false });
});
