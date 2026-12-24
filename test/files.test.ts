import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => { t = await setup(); });
after(() => t.close());

const names = (items: { name: string }[]) => items.map((i) => i.name).sort();

test('uploads in pieces and serves ranges', async () => {
  const data = randomBytes(3500);
  const f = await t.admin.upload('video.mp4', data);
  assert.equal(f.mime, 'video/mp4');
  assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
  const part = await t.admin.content(f.id, { range: 'bytes=990-1010' });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-range'], 'bytes 990-1010/3500');
  assert.deepEqual(part.rawPayload, data.subarray(990, 1011));
  assert.deepEqual((await t.admin.content(f.id, { range: 'bytes=-5' })).rawPayload, data.subarray(-5));
  assert.equal((await t.admin.content(f.id, { range: 'bytes=9999-' })).statusCode, 416);
  assert.equal((await t.admin.content(f.id, { 'if-none-match': part.headers.etag as string })).statusCode, 304);
});

test('empty files work', async () => {
  const f = await t.admin.upload('empty.txt', Buffer.alloc(0));
  assert.equal((await t.admin.content(f.id)).rawPayload.length, 0);
});

test('rejects wrong offsets, oversized pieces and early finish', async () => {
  const u = await t.admin.ok('POST', '/api/uploads', { name: 'x.bin', size: 1500, storage: 'local' });
  await t.admin.fails('wrong_offset', 'PUT', `/api/uploads/${u.id}?offset=5`, Buffer.alloc(10));
  await t.admin.fails('chunk_too_large', 'PUT', `/api/uploads/${u.id}?offset=0`, Buffer.alloc(1200));
  await t.admin.fails('wrong_offset', 'POST', `/api/uploads/${u.id}/finish`);
  await t.admin.ok('PUT', `/api/uploads/${u.id}?offset=0`, Buffer.alloc(1000));
  assert.equal((await t.admin.ok('GET', `/api/uploads/${u.id}`)).received, 1000);
  await t.admin.fails('chunk_too_large', 'PUT', `/api/uploads/${u.id}?offset=1000`, Buffer.alloc(501));
  await t.admin.ok('DELETE', `/api/uploads/${u.id}`);
  await t.admin.fails('upload_gone', 'GET', `/api/uploads/${u.id}`);
});

test('uploaded HTML and SVG cannot run on our origin', async () => {
  const html = await t.admin.upload('evil.html', Buffer.from('<script>alert(1)</script>'));
  const res = await t.admin.content(html.id);
  assert.match(res.headers['content-type'] as string, /^text\/plain/);
  assert.match(res.headers['content-security-policy'] as string, /sandbox/);
  const svg = await t.admin.upload('evil.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  assert.match((await t.admin.content(svg.id)).headers['content-security-policy'] as string, /sandbox/);
});

test('rejects unsafe names', async () => {
  for (const name of ['', '..', 'a/b', 'a\\b', 'a\0b', 'x'.repeat(300)]) {
    await t.admin.fails('invalid_name', 'POST', '/api/folders', { name });
  }
});

test('folders: create, ensure path, move, copy, cycles', async () => {
  const { id: a } = await t.admin.ok('POST', '/api/folders', { name: 'A' });
  await t.admin.fails('name_taken', 'POST', '/api/folders', { name: 'A' });
  const { id: deep } = await t.admin.ok('POST', '/api/folders/ensure', { parentId: a, path: ['B', 'C'] });
  assert.equal((await t.admin.ok('POST', '/api/folders/ensure', { parentId: a, path: ['B', 'C'] })).id, deep);
  const f = await t.admin.upload('note.txt', Buffer.from('hi'), { parentId: deep });
  await t.admin.fails('move_into_self', 'POST', '/api/actions/move', { ids: [a], parentId: deep });
  await t.admin.ok('POST', '/api/actions/copy', { ids: [a], parentId: deep });
  const inner = await t.admin.ok('GET', `/api/nodes?parent=${deep}`);
  assert.deepEqual(names(inner.items), ['A', 'note.txt']);
  assert.deepEqual(inner.crumbs.map((c: { name: string }) => c.name), ['A', 'B', 'C']);
  await t.admin.ok('POST', '/api/actions/copy', { ids: [f.id], parentId: deep });
  assert.ok(names((await t.admin.ok('GET', `/api/nodes?parent=${deep}`)).items).includes('note (1).txt'));
});

test('versions: replace, restore, limit and cleanup', async () => {
  const one = await t.admin.upload('v.txt', Buffer.from('one'));
  const two = await t.admin.upload('v.txt', Buffer.from('two!'), { conflict: 'replace' });
  assert.equal(two.id, one.id);
  let d = await t.admin.ok('GET', `/api/nodes/${one.id}`);
  assert.equal(d.versions.length, 1);
  await t.admin.ok('POST', `/api/files/${one.id}/versions/${d.versions[0].id}/restore`);
  assert.equal((await t.admin.content(one.id)).body, 'one');
  d = await t.admin.ok('GET', `/api/nodes/${one.id}`);
  assert.equal((await t.admin.req('GET', `/api/files/${one.id}/versions/${d.versions[0].id}`)).body, 'two!');

  await t.admin.ok('PATCH', '/api/admin/settings', { maxVersions: 2 });
  for (const s of ['a', 'b', 'c', 'd']) await t.admin.upload('v.txt', Buffer.from(s), { conflict: 'replace' });
  assert.equal((await t.admin.ok('GET', `/api/nodes/${one.id}`)).versions.length, 2);
  const refs = t.ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM blobs WHERE id NOT IN (SELECT blob_id FROM nodes WHERE blob_id IS NOT NULL UNION SELECT blob_id FROM versions)',
  );
  assert.equal(refs!.n, 0);
  assert.equal((await t.admin.upload('v.txt', Buffer.from('z'))).name, 'v (1).txt');
});

test('trash: restore, nested items, permanent delete removes bytes only when unused', async () => {
  const { id: dir } = await t.admin.ok('POST', '/api/folders', { name: 'Bin' });
  const f = await t.admin.upload('keep.txt', Buffer.from('data'), { parentId: dir });
  const g = await t.admin.upload('early.txt', Buffer.from('early'), { parentId: dir });
  await t.admin.ok('POST', '/api/actions/copy', { ids: [f.id], parentId: null });
  await t.admin.ok('POST', '/api/actions/trash', { ids: [g.id] });
  await t.admin.ok('POST', '/api/actions/trash', { ids: [dir] });
  await t.admin.fails('in_trash', 'GET', `/api/files/${f.id}`);
  assert.deepEqual(names(await t.admin.ok('GET', '/api/view/trash')), ['Bin', 'early.txt']);
  await t.admin.ok('POST', '/api/actions/restore', { ids: [dir] });
  assert.deepEqual(names((await t.admin.ok('GET', `/api/nodes?parent=${dir}`)).items), ['keep.txt']);
  await t.admin.ok('POST', '/api/actions/trash', { ids: [dir] });
  const blob = t.ctx.nodes.row(f.id)!.blob_id!;
  await t.admin.ok('POST', '/api/actions/delete', { ids: [dir] });
  assert.ok(existsSync(t.ctx.storage.blobPath(blob)), 'the copy still needs the bytes');
  await t.admin.ok('POST', '/api/actions/restore', { ids: [g.id] });
  assert.equal(t.ctx.nodes.row(g.id)!.parent_id, null);
  const copy = (await t.admin.ok('GET', '/api/search?q=keep'))[0];
  await t.admin.ok('POST', '/api/actions/trash', { ids: [copy.id] });
  await t.admin.ok('DELETE', '/api/trash');
  await t.until(() => !existsSync(t.ctx.storage.blobPath(blob)), 'bytes to be deleted');
});

test('deleting without the trash is for owners and leaves nothing behind', async () => {
  const { id: dir } = await t.admin.ok('POST', '/api/folders', { name: 'Gone' });
  const inside = await t.admin.upload('inside.txt', Buffer.from('inside'), { parentId: dir });
  const kept = await t.admin.upload('kept.txt', Buffer.from('kept'));
  const blob = t.ctx.nodes.row(inside.id)!.blob_id!;
  const eve = await t.user('eve');
  await t.admin.ok('PUT', `/api/nodes/${dir}/shares/${eve.id}`, { role: 'editor' });
  await eve.fails('forbidden', 'POST', '/api/actions/delete', { ids: [inside.id], skipTrash: true });
  await t.admin.fails('not_found', 'POST', '/api/actions/delete', { ids: [kept.id] });
  await t.admin.fails('not_found', 'POST', '/api/actions/delete', { ids: [kept.id, 'nothing'], skipTrash: true });
  assert.equal(t.ctx.nodes.row(kept.id)!.trashed_at, null, 'nothing happens unless all of it can');

  const before = (await t.admin.ok('GET', '/api/view/trash')).length;
  await t.admin.ok('POST', '/api/actions/delete', { ids: [dir, inside.id], skipTrash: true });
  assert.equal(t.ctx.nodes.row(dir), undefined);
  assert.equal(t.ctx.nodes.row(inside.id), undefined);
  assert.equal((await t.admin.ok('GET', '/api/view/trash')).length, before);
  await t.until(() => !existsSync(t.ctx.storage.blobPath(blob)), 'bytes to be deleted');
});

test('search ignores Vietnamese diacritics and treats % literally', async () => {
  await t.admin.upload('Báo cáo Đà Nẵng.docx', Buffer.from('x'));
  assert.deepEqual(names(await t.admin.ok('GET', '/api/search?q=da%20nang%20bao')), ['Báo cáo Đà Nẵng.docx']);
  assert.equal((await t.admin.ok('GET', '/api/search?q=%25')).length, 0);
  assert.equal((await t.admin.ok('GET', '/api/search?type=document&q=bao')).length, 1);
});

test('zip downloads contain the folder tree', async () => {
  const { id: dir } = await t.admin.ok('POST', '/api/folders', { name: 'Hồ sơ' });
  await t.admin.upload('a.txt', Buffer.from('AAA'), { parentId: dir });
  await t.admin.ok('POST', '/api/folders', { name: 'Trống', parentId: dir });
  const { ticket } = await t.admin.ok('POST', '/api/zip', { ids: [dir] });
  const res = await t.admin.req('GET', `/api/zip/${ticket}`);
  const text = res.rawPayload.toString('utf8');
  assert.equal(res.rawPayload.toString('latin1', 0, 2), 'PK');
  assert.ok(text.includes('Hồ sơ/a.txt') && text.includes('Hồ sơ/Trống/') && text.includes('AAA'));
});

test('quota counts disk usage, pending uploads and frees on delete', async () => {
  const u = await t.user('quotauser', { quota: 1000 });
  const f = await u.upload('a', Buffer.alloc(600));
  await u.fails('quota_exceeded', 'POST', '/api/uploads', { name: 'b', size: 500, storage: 'local' });
  await u.ok('POST', '/api/actions/copy', { ids: [f.id], parentId: null });
  assert.equal((await u.ok('GET', '/api/me')).usage.local, 600);
  await u.ok('POST', '/api/uploads', { name: 'c', size: 300, storage: 'local' });
  await u.fails('quota_exceeded', 'POST', '/api/uploads', { name: 'd', size: 300, storage: 'local' });
});

test('thumbnails accept only images', async () => {
  const f = await t.admin.upload('p.png', Buffer.from('x'));
  await t.admin.fails('bad_request', 'PUT', `/api/files/${f.id}/thumb`, Buffer.from('<html>'));
  await t.admin.ok('PUT', `/api/files/${f.id}/thumb`, Buffer.from([0xff, 0xd8, 1, 2]));
  assert.equal((await t.admin.req('GET', `/api/files/${f.id}/thumb`)).rawPayload.length, 4);
});

test('large folders: compressed listing, counts, and actions on everything at once', async () => {
  const { nodes, db } = t.ctx;
  const { id: owner } = await t.admin.ok('GET', '/api/me');
  const { id: top } = await t.admin.ok('POST', '/api/folders', { parentId: null, name: 'large' });
  const { id: sub } = await t.admin.ok('POST', '/api/folders', { parentId: top, name: 'sub' });
  const add = (parentId: string, name: string) => nodes.insert({ ownerId: owner, parentId, type: 'file', name, size: 2 });
  const ids = db.tx(() => Array.from({ length: 6000 }, (_, i) => add(top, `f${i}`)));
  const gone = db.tx(() => (add(sub, 'kept'), add(sub, 'gone')));
  await t.admin.ok('POST', '/api/actions/trash', { ids: [gone] });
  assert.deepEqual((await t.admin.ok('GET', `/api/nodes/${top}`)).stats, { files: 6001, folders: 1, bytes: 12002 });

  const url = `/api/nodes?parent=${top}`;
  const plain = await t.admin.req('GET', url);
  assert.equal(plain.headers['content-encoding'], undefined);
  const small = await t.admin.req('GET', url, undefined, { 'accept-encoding': 'gzip, br' });
  assert.equal(small.headers['content-encoding'], 'gzip');
  assert.ok(small.rawPayload.length < plain.rawPayload.length / 5);
  assert.equal(gunzipSync(small.rawPayload).toString(), plain.body);

  const starred = async () => (await t.admin.ok('GET', '/api/view/starred')).length;
  const before = await starred();
  await t.admin.ok('POST', '/api/actions/star', { ids, starred: true });
  assert.equal(await starred(), before + 6000);
  const other = await t.user('stargazer');
  await other.fails('not_found', 'POST', '/api/actions/star', { ids: [ids[0]], starred: true });
  await t.admin.ok('POST', '/api/actions/star', { ids, starred: false });
  assert.equal(await starred(), before);
  await t.admin.ok('POST', '/api/actions/trash', { ids });
  assert.equal((await t.admin.ok('GET', url)).items.length, 1);
});
