import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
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
  const f = await t.admin.upload('resume.bin', data, { storage: 'telegram' });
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
  const f = await t.admin.upload('flip.bin', data, { storage: 'telegram' });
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
});
