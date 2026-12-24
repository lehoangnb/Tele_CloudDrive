import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { setup } from './helpers.ts';

test('what every page asks for does not go through all items of an account', async () => {
  const t = await setup();
  try {
    const { db, external, nodes } = t.ctx;
    const f = await t.admin.upload('a.txt', Buffer.from('one'));
    await t.admin.upload('a.txt', Buffer.from('three'), { conflict: 'replace' });
    await t.admin.ok('POST', `/api/nodes/${f.id}/links`, {});
    await t.admin.ok('POST', '/api/actions/trash', { ids: [(await t.admin.upload('gone.txt', Buffer.from('gone'))).id] });
    const user = t.ctx.auth.user((await t.admin.ok('GET', '/api/me')).id)!;

    const asked: [string, unknown[]][] = [];
    const all = db.all;
    db.all = function (this: typeof db, sql: string, ...params: never[]) {
      asked.push([sql, params]);
      return all.call(this, sql, ...params);
    } as typeof db.all;
    assert.deepEqual(nodes.usage(user.id), { local: 12, telegram: 0 });
    assert.equal(nodes.view(user, 'trash').length, 1);
    assert.equal(nodes.trashOf(user.id).length, 1);
    nodes.expiredTrash();
    assert.equal((await t.admin.ok('GET', '/api/links')).length, 1);
    await external.drives(user);
    db.all = all;

    assert.ok(asked.length >= 6);
    for (const [sql, params] of asked) {
      for (const { detail } of db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as string[])) as { detail: string }[]) {
        // Everything one user owns, or the whole table: both may be millions of rows.
        assert.doesNotMatch(detail, /^SCAN (n|nodes)$|USING (COVERING )?INDEX nodes_(owner|recent) \(owner_id=\?\)/, sql);
      }
    }
  } finally {
    await t.close();
  }
});

test('checking the rights to one item does not go through everything shared with that person', async () => {
  const t = await setup();
  try {
    const { db } = t.ctx;
    const bob = await t.user('bobby');
    const folder = await t.admin.ok('POST', '/api/folders', { name: 'shared', parentId: null });
    const file = await t.admin.upload('in.txt', Buffer.from('x'), { parentId: folder.id });
    db.run("INSERT INTO shares(node_id,user_id,role,created_at) VALUES(?,?,'viewer',0)", folder.id, bob.id);

    const asked = new Set<string>();
    const all = db.all;
    db.all = function (this: typeof db, sql: string, ...params: never[]) {
      if (sql.includes('s.role')) asked.add(sql);
      return all.call(this, sql, ...params);
    } as typeof db.all;
    assert.equal((await bob.ok('GET', `/api/nodes/${file.id}`)).role, 'viewer');
    db.run("INSERT INTO shares(node_id,user_id,role,created_at) VALUES(?,?,'editor',0)", file.id, bob.id);
    assert.equal((await bob.ok('GET', `/api/nodes/${file.id}`)).role, 'editor');
    db.all = all;

    assert.equal(asked.size, 1);
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${[...asked][0]}`).all(file.id, bob.id).map((r) => String(r.detail));
    assert.ok(plan.some((d) => /^SEARCH s .*node_id=\? AND user_id=\?/.test(d)), plan.join('\n'));
  } finally {
    await t.close();
  }
});

test('slow reads leave the server free, report errors and survive a restored backup', async () => {
  const t = await setup();
  try {
    const { db } = t.ctx;
    await t.admin.upload('findme.txt', Buffer.from('x'));
    const count = 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<?) SELECT COUNT(*) n FROM c';
    let done = false;
    const slow = db.slow<{ n: number }>(count, 1_000_000).then((r) => ((done = true), r));
    await t.admin.ok('GET', '/api/health');
    assert.equal(done, false);
    assert.equal((await slow)[0].n, 1_000_000);

    await assert.rejects(db.slow('SELECT * FROM nowhere'), /no such table/);
    await assert.rejects(db.slow('DELETE FROM nodes'), /readonly/);

    const backup = (await t.admin.req('POST', '/api/admin/backup', { password: '' })).rawPayload;
    const u = await t.admin.ok('POST', '/api/uploads', { name: 'backup', size: backup.length, storage: 'local' });
    for (let at = 0; at < backup.length; at += u.chunkSize) await t.admin.ok('PUT', `/api/uploads/${u.id}?offset=${at}`, backup.subarray(at, at + u.chunkSize));
    const running = db.slow<{ n: number }>(count, 1_000_000);
    await t.admin.ok('POST', '/api/admin/restore', { uploadId: u.id, password: '' });
    assert.equal((await running)[0].n, 1_000_000);
    await t.admin.login();
    assert.equal((await t.admin.ok('GET', '/api/search?q=findme')).length, 1);

    // Shutting down does not wait for what nobody will read any more.
    const cut = assert.rejects(db.slow(count, 1_000_000), /closing/);
    await t.restart();
    await cut;
  } finally {
    await t.close();
  }
});

test('scripts and styles are sent compressed to browsers that take it', async () => {
  const webDir = await mkdtemp(path.join(tmpdir(), 'clouddrive-web-'));
  const code = Buffer.from('console.log("hello");'.repeat(200));
  await mkdir(path.join(webDir, 'assets'));
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html>');
  await writeFile(path.join(webDir, 'assets/app.js'), code);
  await writeFile(path.join(webDir, 'assets/app.js.br'), brotliCompressSync(code));
  await writeFile(path.join(webDir, 'assets/app.js.gz'), gzipSync(code));
  await writeFile(path.join(webDir, 'assets/small.js'), '1');
  const t = await setup({ webDir });
  try {
    const get = (url: string, accept?: string) => t.client().req('GET', url, undefined, accept ? { 'accept-encoding': accept } : {});
    for (const [accept, encoding, open] of [['gzip, deflate, br, zstd', 'br', brotliDecompressSync], ['gzip, deflate', 'gzip', gunzipSync], [undefined, undefined, (b: Buffer) => b]] as const) {
      const res = await get('/assets/app.js', accept);
      assert.equal(res.headers['content-encoding'], encoding);
      assert.match(String(res.headers['content-type']), /javascript/);
      assert.match(String(res.headers['cache-control']), /immutable/);
      assert.match(String(res.headers.vary), /accept-encoding/i);
      assert.deepEqual(open(res.rawPayload), code);
    }
    assert.equal((await get('/assets/small.js', 'gzip, br')).body, '1');
    for (const url of ['/', '/folder/x']) assert.match(String((await get(url, 'gzip, br')).headers['content-security-policy']), /default-src/);
  } finally {
    await t.close();
    await rm(webDir, { recursive: true, force: true });
  }
});
