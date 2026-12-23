import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { setup } from './helpers.ts';

type T = Awaited<ReturnType<typeof setup>>;
let t: T;
before(async () => { t = await setup(); });
after(() => t.close());

const backup = async (password = '') => (await t.admin.req('POST', '/api/admin/backup', { password })).rawPayload;
async function send(client: T['admin'], data: Buffer) {
  const u = await client.ok('POST', '/api/uploads', { name: 'backup', size: data.length, storage: 'local' });
  for (let at = 0; at < data.length; at += u.chunkSize) await client.ok('PUT', `/api/uploads/${u.id}?offset=${at}`, data.subarray(at, at + u.chunkSize));
  return u.id as string;
}
const restore = async (data: Buffer, password = '') => t.admin.req('POST', '/api/admin/restore', { uploadId: await send(t.admin, data), password });

test('only admins can back up or restore', async () => {
  const u = await t.user('mallory');
  await u.fails('forbidden', 'POST', '/api/admin/backup', {});
  await u.fails('forbidden', 'POST', '/api/admin/restore', { uploadId: 'x' });
});

test('rejects damaged, foreign and wrongly unlocked files without touching anything', async () => {
  const good = await backup('secret pass');
  assert.equal(good.includes('SQLite format 3'), false);
  assert.equal((await restore(good)).json().error, 'backup_password_required');
  assert.equal((await restore(good, 'nope')).json().error, 'backup_wrong_password');
  assert.equal((await restore(randomBytes(3000))).json().error, 'backup_invalid');
  const plain = await backup();
  assert.equal((await restore(plain.subarray(0, plain.length - 200))).json().error, 'backup_invalid');

  const evil = path.join(t.config.dataDir, 'evil.db');
  for (const sql of ["UPDATE blobs SET id='../../../etc/x'", 'CREATE TRIGGER x AFTER INSERT ON users BEGIN SELECT 1; END', "UPDATE users SET role='user'", 'PRAGMA user_version=999']) {
    await t.admin.upload('seed.txt', Buffer.from('x'));
    t.ctx.db.run('VACUUM INTO ?', evil);
    const d = new DatabaseSync(evil);
    d.exec(sql);
    d.close();
    const res = await restore(await readFile(evil));
    assert.match(res.json().error, /^backup_(invalid|newer)$/, sql);
    await rm(evil);
  }
  await t.admin.ok('GET', '/api/me');
});

test('restores settings, users, Telegram files and reports missing local data', async () => {
  await t.connectTelegram();
  const secret = randomBytes(2000);
  const onTg = await t.admin.upload('tg.bin', secret, { storage: 'telegram' });
  await t.until(async () => (await t.admin.ok('GET', `/api/nodes/${onTg.id}`)).storage === 'telegram', 'transfer');
  const local = await t.admin.upload('local.txt', Buffer.from('still here'));
  const lost = await t.admin.upload('lost.txt', Buffer.from('will vanish'));
  await t.admin.ok('PATCH', '/api/admin/settings', { appName: 'Before' });
  const file = await backup('secret pass');

  await t.admin.ok('PATCH', '/api/admin/settings', { appName: 'After' });
  await t.user('latecomer');
  await rm(t.ctx.storage.blobPath(t.ctx.nodes.row(lost.id)!.blob_id!));
  t.tg.state.delayMs = 300;
  await t.admin.upload('moving.bin', randomBytes(1500), { storage: 'telegram' });

  const res = await restore(file, 'secret pass');
  t.tg.state.delayMs = 0;
  assert.equal(res.statusCode, 200, res.body);
  const r = res.json();
  assert.equal(r.missing, 1);
  assert.ok(r.takenAt > Date.now() - 60_000);
  assert.ok(existsSync(path.join(t.config.dataDir, r.previous)));

  await t.admin.fails('not_signed_in', 'GET', '/api/me');
  await t.client().fails('wrong_credentials', 'POST', '/api/login', { username: 'latecomer', password: 'password123' });
  const c = await t.client().login();
  assert.equal((await c.ok('GET', '/api/status')).appName, 'Before');
  assert.deepEqual((await c.content(onTg.id)).rawPayload, secret);
  assert.equal((await c.content(local.id)).body, 'still here');
  await c.fails('file_missing', 'GET', `/api/files/${lost.id}`);

  const again = await c.upload('after.bin', randomBytes(1000), { storage: 'telegram' });
  await t.until(async () => (await c.ok('GET', `/api/nodes/${again.id}`)).storage === 'telegram', 'the worker to run again');
  await t.restart();
  await c.ok('GET', '/api/me');
});
