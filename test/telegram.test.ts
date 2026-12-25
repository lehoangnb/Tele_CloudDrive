import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { setup, TOKEN } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => { t = await setup({ cacheBytes: 1500 }); });
after(() => t.close());

const settled = (id: string, storage: string) =>
  t.until(async () => {
    const n = await t.admin.ok('GET', `/api/nodes/${id}`);
    return n.storage === storage && !n.target;
  }, `${id} to reach ${storage}`);

test('is refused until configured; bad configuration is reported, not saved', async () => {
  await t.admin.fails('telegram_disabled', 'POST', '/api/uploads', { name: 'a', size: 1, storage: 'telegram' });
  await t.admin.fails('telegram_bad_token', 'PUT', '/api/admin/telegram', { token: 'x', chatId: '-1001', apiBase: t.tg.url, proxy: '' });
  const res = await t.admin.fails('telegram_error', 'PUT', '/api/admin/telegram', { token: TOKEN, chatId: '-5', apiBase: t.tg.url, proxy: '' });
  assert.match(res.json().message, /chat not found/);
  assert.equal((await t.admin.ok('GET', '/api/me')).telegram, false);
  const chats = await t.admin.ok('POST', '/api/admin/telegram/chats', { token: TOKEN, chatId: '', apiBase: t.tg.url, proxy: '' });
  assert.equal(chats[0].id, '-1001');
});

test('connects and never exposes the token', async () => {
  const r = await t.connectTelegram();
  assert.equal(r.bot, 'fake_bot');
  assert.equal(r.canDelete, true);
  assert.equal(t.tg.files.size, 0, 'the test message is cleaned up');
  assert.ok(!JSON.stringify(await t.admin.ok('GET', '/api/admin/settings')).includes('abcdefghij'));
});

test('stores encrypted chunks, frees local disk, reads back any range', async () => {
  const data = randomBytes(2500);
  t.tg.state.rateLimitNext = 2;
  const f = await t.admin.upload('film.mp4', data, { storage: 'telegram' });
  await settled(f.id, 'telegram');
  const blob = t.ctx.nodes.row(f.id)!.blob_id!;
  // The disk copy goes just after the database records the move.
  await t.until(() => !existsSync(t.ctx.storage.blobPath(blob)), 'the disk copy to be removed');
  assert.equal(t.tg.files.size, 4);
  const stored = Buffer.concat([...t.tg.files.values()].map((x) => x.data));
  assert.equal(stored.includes(data.subarray(0, 16)), false, 'content is not readable in Telegram');
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
  for (const [a, b] of [[0, 0], [699, 700], [650, 2150], [2499, 2499]]) {
    const r = await t.admin.content(f.id, { range: `bytes=${a}-${b}` });
    assert.deepEqual(r.rawPayload, data.subarray(a, b + 1), `${a}-${b}`);
  }
  assert.equal((await t.admin.ok('GET', '/api/me')).usage.telegram, 2500);

  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'local' });
  await settled(f.id, 'local');
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
  t.ctx.db.run('UPDATE tg_deletions SET due_at=0');
  t.ctx.worker.kick();
  await t.until(() => t.tg.files.size === 0, 'old messages to be deleted');
});

test('failed uploads keep the local copy and resume where they stopped, even after a restart', async () => {
  const data = randomBytes(2000);
  t.tg.state.delayMs = 20;
  const f = await t.admin.upload('resume.bin', data);
  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'telegram' });
  await t.until(() => t.tg.files.size >= 1, 'first chunk');
  t.tg.state.failNext = 1;
  await t.until(async () => !!(await t.admin.ok('GET', `/api/nodes/${f.id}`)).transferError, 'an error to show');
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data, 'still readable meanwhile');
  const sent = t.tg.files.size;
  assert.ok(sent >= 1 && sent < 3);
  await t.restart();
  await t.admin.ok('POST', '/api/admin/transfers/retry');
  await settled(f.id, 'telegram');
  assert.equal(t.tg.files.size, 3, 'no chunk is sent twice');
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
  t.tg.state.delayMs = 0;
});

test('cancel and re-request during a transfer never loses data', async () => {
  const data = randomBytes(2800);
  t.tg.state.delayMs = 15;
  const f = await t.admin.upload('flip.bin', data);
  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'telegram' });
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 12));
    await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: i % 2 ? 'telegram' : 'local' });
  }
  await settled(f.id, 'telegram');
  t.tg.state.delayMs = 0;
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
});

test('an unreachable Telegram gives a clean error', async () => {
  const f = await t.admin.upload('gone.bin', randomBytes(100), { storage: 'telegram' });
  await settled(f.id, 'telegram');
  t.tg.files.clear();
  await t.admin.fails('telegram_error', 'GET', `/api/files/${f.id}`);
});

test('a different bot is refused while files depend on the current one', async () => {
  await t.admin.fails('telegram_other_bot', 'PUT', '/api/admin/telegram', { token: `999${TOKEN}`, chatId: '-1001', apiBase: t.tg.url, proxy: '' });
  await t.admin.fails('telegram_in_use', 'DELETE', '/api/admin/telegram');
});

test('without encryption, files keep their name and content in the chat', async () => {
  await t.connectTelegram({ encrypt: false });
  const f = await t.admin.upload('readme.txt', Buffer.from('plain'), { storage: 'telegram' });
  await settled(f.id, 'telegram');
  const last = [...t.tg.files.values()].at(-1)!;
  assert.equal(last.name, 'readme.txt');
  assert.equal(last.data.toString(), 'plain');
  assert.equal((await t.admin.content(f.id)).body, 'plain');

  const data = randomBytes(1500);
  const big = await t.admin.upload('film.mkv', data, { storage: 'telegram' });
  const parts = [...t.tg.files.values()].slice(-3);
  assert.deepEqual(parts.map((p) => p.name), ['film.mkv.part001', 'film.mkv.part002', 'film.mkv.part003']);
  assert.deepEqual(Buffer.concat(parts.map((p) => p.data)), data, 'joining the parts gives the file back');
  assert.deepEqual((await t.admin.content(big.id)).rawPayload, data);
  await t.connectTelegram();
});

const begin = (name: string, size: number) => t.admin.ok('POST', '/api/uploads', { name, size, storage: 'telegram' });
const put = (id: string, data: Buffer, at: number) => t.admin.req('PUT', `/api/uploads/${id}?offset=${at}`, data.subarray(at, at + 1000));
const received = async (id: string) => (await t.admin.ok('GET', `/api/uploads/${id}`)).received as number;
const onDisk = () => ['blobs', 'tmp'].flatMap((d) => readdirSync(t.ctx.storage.dir(d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()));
const noneLeftOver = (kept: number) => t.until(() => t.tg.files.size === kept, 'messages of dropped uploads to be deleted');

test('large uploads go straight to Telegram, even when they are bigger than the disk', async () => {
  const data = randomBytes(2500);
  const before = onDisk().length;
  t.config.reserveBytes = Number.MAX_SAFE_INTEGER;
  try {
    await t.admin.fails('disk_full', 'POST', '/api/uploads', { name: 'small', size: 700, storage: 'telegram' });
    const u = await begin('huge.bin', data.length);
    for (let at = 0; at < data.length; at += 1000) {
      assert.equal((await put(u.id, data, at)).statusCode, 200);
      assert.equal(onDisk().length, before, 'nothing is written to disk');
    }
    const f = await t.admin.ok('POST', `/api/uploads/${u.id}/finish`);
    assert.equal(f.storage, 'telegram');
    assert.ok(!f.target);
    assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
  } finally {
    t.config.reserveBytes = 0;
  }
});

test('a large upload survives Telegram errors and a restart without sending pieces twice', async () => {
  const data = randomBytes(2500);
  const kept = t.tg.files.size;
  const u = await begin('bumpy.bin', data.length);
  assert.equal((await put(u.id, data, 0)).json().received, 1000);
  await t.until(() => t.tg.files.size === kept + 1, 'the first piece');
  t.tg.state.failNext = 1;
  await put(u.id, data, 1000);
  await t.until(async () => (await received(u.id)) === 700, 'the lost piece to be given up');
  const refused = await put(u.id, data, 700);
  assert.equal(refused.statusCode, 502);
  assert.equal(refused.json().error, 'telegram_error');

  assert.equal((await put(u.id, data, 700)).json().received, 1700);
  await t.until(() => t.tg.files.size === kept + 2, 'the second piece');
  await t.restart();
  assert.equal(await received(u.id), 1400, 'only confirmed pieces survive a restart');
  await t.admin.fails('wrong_offset', 'POST', `/api/uploads/${u.id}/finish`);
  await put(u.id, data, 1400);
  await put(u.id, data, 2400);
  const f = await t.admin.ok('POST', `/api/uploads/${u.id}/finish`);
  assert.equal(t.tg.files.size, kept + 4);
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
});

test('a failure of the last piece is reported before the upload counts as complete', async () => {
  const data = randomBytes(1000);
  const u = await begin('last.bin', data.length);
  t.tg.state.delayMs = 20;
  t.tg.state.failNext = 1;
  assert.equal((await put(u.id, data, 0)).statusCode, 502);
  t.tg.state.delayMs = 0;
  assert.equal(await received(u.id), 0);
  assert.equal((await put(u.id, data, 0)).json().received, 1000);
  await t.admin.ok('POST', `/api/uploads/${u.id}/finish`);
});

test('cancelling a large upload removes its messages, also the one still being sent', async () => {
  const data = randomBytes(2500);
  const kept = t.tg.files.size;
  const u = await begin('cancelled.bin', data.length);
  await put(u.id, data, 0);
  await t.until(() => t.tg.files.size === kept + 1, 'the first piece');
  t.tg.state.delayMs = 100;
  const { sends } = t.tg.state;
  await put(u.id, data, 1000);
  await t.until(() => t.tg.state.sends === sends + 1, 'the second piece to be on its way');
  await t.admin.ok('DELETE', `/api/uploads/${u.id}`);
  t.tg.state.delayMs = 0;
  await t.until(() => t.ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM tg_deletions')!.n === 0, 'the first message to be deleted');
  await new Promise((r) => setTimeout(r, 150));
  await noneLeftOver(kept);
  await t.admin.fails('upload_gone', 'GET', `/api/uploads/${u.id}`);
});

test('more uploads than there is memory for take turns', async () => {
  t.tg.state.delayMs = 5;
  const files = Array.from({ length: 12 }, () => randomBytes(3300));
  const done = await Promise.all(files.map((d, i) => t.admin.upload(`many-${i}.bin`, d, { storage: 'telegram' })));
  t.tg.state.delayMs = 0;
  for (const [i, f] of done.entries()) assert.deepEqual((await t.admin.content(f.id)).rawPayload, files[i]);
});

test('deleting a user drops the unfinished uploads they had on Telegram', async () => {
  const kept = t.tg.files.size;
  const bob = await t.user('bob');
  const u = await bob.ok('POST', '/api/uploads', { name: 'bob.bin', size: 2500, storage: 'telegram' });
  await bob.ok('PUT', `/api/uploads/${u.id}?offset=0`, randomBytes(1000));
  await t.until(() => t.tg.files.size === kept + 1, 'the first piece');
  await t.admin.ok('DELETE', `/api/admin/users/${bob.id}`);
  await noneLeftOver(kept);
});

test('each upload can choose whether it is encrypted, and new versions keep that choice', async () => {
  const last = () => [...t.tg.files.values()].at(-1)!;
  const encrypted = async (id: string) => (await t.admin.ok('GET', `/api/nodes/${id}`)).encrypted;
  assert.equal((await t.admin.ok('GET', '/api/me')).encrypt, true);
  const small = await t.admin.upload('note.txt', Buffer.from('hello group'), { storage: 'telegram', encrypt: false });
  await settled(small.id, 'telegram');
  assert.equal(last().name, 'note.txt');
  assert.equal(last().data.toString(), 'hello group');

  await t.admin.upload('ignored', Buffer.from('second version'), { storage: 'telegram', replaceId: small.id });
  await settled(small.id, 'telegram');
  assert.equal(last().data.toString(), 'second version');
  assert.equal(await encrypted(small.id), false);

  const data = randomBytes(1500);
  const big = await t.admin.upload('clip.mp4', data, { storage: 'telegram', encrypt: false });
  assert.equal(last().name, 'clip.mp4.part003');
  assert.equal(await encrypted(big.id), false);
  assert.deepEqual((await t.admin.content(big.id)).rawPayload, data);

  await t.connectTelegram({ encrypt: false });
  for (const size of [300, 1500]) {
    const secret = randomBytes(size);
    const f = await t.admin.upload('secret.bin', secret, { storage: 'telegram', encrypt: true });
    await settled(f.id, 'telegram');
    assert.match(last().name, /^[\w-]{16}\.\d+\.bin$/);
    assert.equal(await encrypted(f.id), true);
    assert.equal(last().data.includes(secret.subarray(-16)), false);
    assert.deepEqual((await t.admin.content(f.id)).rawPayload, secret);
  }

  // Taking a file back to the server ends the choice made for it; moving it again follows the default.
  const f = await t.admin.upload('back.txt', Buffer.from('back and forth'), { storage: 'telegram', encrypt: true });
  await settled(f.id, 'telegram');
  for (const storage of ['local', 'telegram']) {
    await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage });
    await settled(f.id, storage);
    assert.equal(await encrypted(f.id), false);
  }
  assert.equal(last().data.toString(), 'back and forth');
  // Without a recorded choice the pieces themselves tell, whatever the default is now.
  await t.connectTelegram();
  assert.equal(await encrypted(f.id), false);
});

test('leaving a file stops the piece on its way', async () => {
  const data = randomBytes(5000);
  const f = await t.admin.upload('left.bin', data, { storage: 'telegram' });
  await t.until(async () => (await t.admin.ok('GET', `/api/nodes/${f.id}`)).storage === 'telegram', 'the transfer');
  const { storage } = t.ctx;
  const { state } = t.tg;
  state.fetched = state.dropped = 0;
  state.fileMs = 2000;
  const quit = new AbortController();
  const left = assert.rejects(storage.open(storage.blob(t.ctx.nodes.row(f.id)!.blob_id!)!, 0, undefined, quit.signal));
  await t.until(() => state.fetched === 1, 'the download to start');
  quit.abort();
  await left;
  await t.until(() => state.dropped === 1, 'the download to stop');
  state.fileMs = 0;
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
});

test('each drive lists only what is kept there', async () => {
  const folder = async (name: string, parentId: string | null = null): Promise<string> => (await t.admin.ok('POST', '/api/folders', { name, parentId })).id;
  const top = await folder('drives');
  const deep = await folder('mixed', top);
  const inner = await folder('inner', deep);
  const onServer = await folder('only-server', top);
  await folder('no-files', top);
  await t.admin.upload('here.txt', Buffer.from('here'), { parentId: top });
  await t.admin.upload('empty.txt', Buffer.alloc(0), { parentId: top });
  await t.admin.upload('there.txt', Buffer.from('there'), { parentId: top, storage: 'telegram' });
  await t.admin.upload('deep-here.txt', Buffer.from('here'), { parentId: deep });
  await t.admin.upload('deep-there.txt', Buffer.from('there'), { parentId: inner, storage: 'telegram' });
  const moving = await t.admin.upload('moving.txt', Buffer.from('here'), { parentId: onServer });
  const names = async (on: string, parent = top, who = t.admin) =>
    (await who.ok('GET', `/api/nodes?${new URLSearchParams({ ...(parent && { parent }), ...(on && { on }) })}`)).items.map((i: { name: string }) => i.name).sort();

  assert.deepEqual(await names('local'), ['empty.txt', 'here.txt', 'mixed', 'no-files', 'only-server']);
  assert.deepEqual(await names('telegram'), ['empty.txt', 'mixed', 'no-files', 'there.txt']);
  assert.deepEqual(await names('local', deep), ['deep-here.txt']);
  assert.deepEqual(await names('telegram', deep), ['inner']);
  assert.equal((await names('')).length, 7 - 1);
  assert.ok((await names('telegram', '')).includes('drives'));

  // Files count as being where they are going, just as in the space shown for each drive.
  await t.admin.ok('POST', '/api/actions/storage', { ids: [moving.id], storage: 'telegram' });
  assert.ok(!(await names('local')).includes('only-server'));
  assert.ok((await names('telegram')).includes('only-server'));
  await t.admin.fails('bad_request', 'GET', '/api/nodes?on=moon');

  // Drives are those of the owner, so shared folders stay whole.
  const bob = await t.user('drivebob');
  await t.admin.ok('PUT', `/api/nodes/${top}/shares/${bob.id}`, { role: 'viewer' });
  assert.equal((await names('local', top, bob)).length, 6);
});
