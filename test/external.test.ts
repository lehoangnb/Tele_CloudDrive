import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { after, before, describe, mock, test } from 'node:test';
import { connectRemote, denied, isCode, type Remote, type RemoteConfig, type RemotePath } from '../server/remote.ts';
import type { SmbRemote } from '../server/smb.ts';
import { LOGIN, startFakeSftp } from './fake-sftp.ts';
import { setup } from './helpers.ts';

type Item = { id: string; name: string; type: string; size: number; updatedAt: number; thumb: string | null };
type Fake = Awaited<ReturnType<typeof startFakeSftp>>;

const names = (items: { name: string }[]) => items.map((i) => i.name).sort();
const NOTHING = { password: '', privateKey: '', passphrase: '', domain: '' };

/** The folder as someone working directly on the other machine sees it. */
function outside(remote: Remote) {
  return {
    remote,
    put: (p: RemotePath, text: string, mtime?: number) => remote.write(p, Readable.from([Buffer.from(text)]), { overwrite: false, mtime }),
    async edit(p: RemotePath, text: string) {
      await remote.write(p, Readable.from([Buffer.from(text)]), { overwrite: true, mtime: Date.now() + 60_000 });
    },
    async text(p: RemotePath) {
      const { size } = await remote.stat(p);
      return size ? (await buffer(await remote.read(p, 0, size - 1))).toString() : '';
    },
    names: async (p: RemotePath = []) => names(await remote.list(p)).filter((n) => n !== '.clouddrive-trash'),
    trash: () => remote.list(['.clouddrive-trash']).then((l) => l.length),
    async has(p: RemotePath) {
      try {
        return !!(await remote.stat(p));
      } catch (e) {
        if (isCode(e, 'external_missing')) return false;
        throw e;
      }
    },
  };
}

/*
 * Runs against a built-in SFTP server. To check real ones too, set EXTERNAL_SERVERS to a JSON list of
 * {kind, host, port, username, password, path}; everything happens in new folders below `path`.
 */
const servers: Record<string, string | number>[] = [{ kind: 'sftp', builtin: 1 }, ...JSON.parse(process.env.EXTERNAL_SERVERS || '[]')];

for (const s of servers) {
  describe(`external folders over ${s.kind}${s.builtin ? '' : ` on ${s.host}`}`, () => {
    let t: Awaited<ReturnType<typeof setup>>;
    let fake: Fake | undefined;
    let root = '';
    let base: { kind: 'sftp' | 'smb'; host: string; port: number; username: string; path: string };
    let password = '';
    const open: Remote[] = [];

    const connect = (folder: string) => {
      const config: RemoteConfig = { ...base, domain: '', hostKey: '', path: folder };
      const r = connectRemote(config, { password, privateKey: '', passphrase: '' });
      open.push(r);
      return r;
    };

    /** Adds a new, empty folder of the other machine to the admin's drive. */
    async function mount(name: string) {
      const dir = `t-${randomBytes(4).toString('hex')}`;
      await connect(base.path).mkdir([dir]);
      const input = { ...NOTHING, ...base, password, name, path: [base.path, dir].filter(Boolean).join('/') };
      const m = await t.admin.ok('POST', '/api/admin/mounts', input);
      return { id: m.id as string, folder: m.nodeId as string, input, over: outside(connect(input.path)) };
    }
    const list = async (id: string, who = t.admin): Promise<Item[]> => (await who.ok('GET', `/api/nodes?parent=${id}`)).items;
    const find = async (id: string, name: string) => (await list(id)).find((i) => i.name === name)!;
    const act = (action: string, ids: string[], parentId?: string | null, who = t.admin) => who.ok('POST', `/api/actions/${action}`, { ids, parentId });

    before(async () => {
      t = await setup();
      if (s.builtin) {
        root = await mkdtemp(path.join(tmpdir(), 'clouddrive-sftp-'));
        fake = await startFakeSftp(root);
        base = { kind: 'sftp', host: '127.0.0.1', port: fake.port, username: LOGIN.username, path: '' };
        password = LOGIN.password;
      } else {
        const { password: pw, ...rest } = s;
        [base, password] = [rest as typeof base, String(pw)];
      }
    });
    after(async () => {
      open.forEach((r) => r.close());
      await t.close();
      await fake?.stop();
      if (root) await rm(root, { recursive: true, force: true });
    });

    test('only admins connect folders, problems are named and passwords stay secret', async () => {
      const u = await t.user('plain');
      const input = { ...NOTHING, ...base, password, name: 'X' };
      await u.fails('forbidden', 'POST', '/api/admin/mounts', input);
      await t.admin.fails('external_auth', 'POST', '/api/admin/mounts', { ...input, password: 'wrong' });
      // Servers that turn unknown users into guests must say the same.
      if (base.kind === 'smb') await t.admin.fails('external_auth', 'POST', '/api/admin/mounts', { ...input, username: 'nobody-here' });
      await t.admin.fails('external_offline', 'POST', '/api/admin/mounts', { ...input, port: 1 });
      await t.admin.fails('external_missing', 'POST', '/api/admin/mounts', { ...input, path: `${base.path}/nope`.replace(/^\//, '') });
      await t.admin.fails('external_secret_required', 'POST', '/api/admin/mounts', { ...input, password: '' });
      assert.deepEqual(await t.admin.ok('GET', '/api/admin/mounts'), []);

      const m = await mount('Kho');
      const res = await t.admin.req('GET', '/api/admin/mounts');
      assert.ok(!res.body.includes(password));
      assert.equal(res.json()[0].hasPassword, true);
      const keep = { ...m.input, password: '' };
      await t.admin.ok('PUT', `/api/admin/mounts/${m.id}`, { ...keep, name: 'Kho 2' });
      assert.equal((await t.admin.ok('GET', '/api/admin/mounts'))[0].name, 'Kho 2');
      await t.admin.fails('external_secret_required', 'PUT', `/api/admin/mounts/${m.id}`, { ...keep, host: 'localhost' });
    });

    test('shows what is there and follows changes made elsewhere', async () => {
      const m = await mount('Mirror');
      const when = Date.parse('2020-02-03T04:05:06Z');
      await m.over.put(['Báo cáo.txt'], 'xin chào', when);
      await m.over.remote.mkdir(['Sub']);
      await m.over.put(['Sub', 'deep-inside.txt'], 'deep');
      const [doc, sub] = [await find(m.folder, 'Báo cáo.txt'), await find(m.folder, 'Sub')];
      assert.equal(doc.updatedAt, when);
      assert.equal((await t.admin.content(doc.id)).body, 'xin chào');
      assert.equal((await t.admin.content(doc.id, { range: 'bytes=4-' })).body, 'chào');
      const { etag } = (await t.admin.content(doc.id)).headers;
      assert.equal((await t.admin.content(doc.id, { 'if-none-match': String(etag) })).statusCode, 304);

      await t.admin.ok('PUT', `/api/nodes/${doc.id}/star`, { starred: true });
      await m.over.edit(['Báo cáo.txt'], 'tạm biệt');
      assert.equal((await t.admin.content(doc.id, { 'if-none-match': String(etag) })).body, 'tạm biệt');
      assert.equal((await find(m.folder, 'Báo cáo.txt')).id, doc.id, 'an edited file stays the same item');
      assert.equal((await t.admin.ok('GET', '/api/view/starred')).length, 1);

      await t.ctx.external.index(m.id);
      assert.deepEqual(names(await t.admin.ok('GET', '/api/search?q=deep-inside')), ['deep-inside.txt']);
      await m.over.remote.unlink(['Báo cáo.txt']);
      await m.over.remote.unlink(['Sub', 'deep-inside.txt']);
      await m.over.remote.rmdir(['Sub']);
      await m.over.put(['other'], '');
      await t.admin.fails('not_found', 'GET', `/api/nodes?parent=${sub.id}`);
      assert.deepEqual(names(await list(m.folder)), ['other']);
      assert.equal((await t.admin.ok('GET', '/api/search?q=deep-inside')).length, 0);
    });

    test('indexes folders that are too big or too deep for one action', async () => {
      const m = await mount('Huge');
      const { external } = t.ctx;
      const { limits } = external;
      const found = async (q: string) => names(await t.admin.ok('GET', `/api/search?q=${q}`));
      // Whichever folder comes first, the other one must still be reached.
      for (const side of ['left', 'right']) {
        await m.over.remote.mkdir([side]);
        await m.over.remote.mkdir([side, 'mid']);
        await m.over.remote.mkdir([side, 'mid', 'low']);
        await m.over.put([side, 'mid', `huge-${side}.txt`], '');
        await m.over.put([side, 'mid', 'low', `toodeep-${side}.txt`], '');
      }
      try {
        external.limits = { depth: 2, items: 100, indexed: 100 };
        await assert.rejects(external.scan([m.folder]), { code: 'external_too_big' });
        await external.scan([m.folder], true);
        assert.deepEqual(await found('huge-'), ['huge-left.txt', 'huge-right.txt']);
        assert.deepEqual(await found('toodeep-'), []);

        external.limits = { depth: 50, items: 3, indexed: 100 };
        await assert.rejects(external.scan([m.folder]), { code: 'external_too_big' });
        await external.scan([m.folder], true);
        assert.deepEqual(await found('toodeep-'), ['toodeep-left.txt', 'toodeep-right.txt']);

        external.limits = { depth: 50, items: 100, indexed: 3 };
        await assert.rejects(external.scan([m.folder], true), { code: 'external_too_big' });
      } finally {
        external.limits = limits;
      }
    });

    test('uploads, replaces with history and restores versions', async () => {
      const m = await mount('Uploads');
      const data = randomBytes(300_000);
      const big = await t.admin.upload('big.bin', data.subarray(0, 5500), { parentId: m.folder });
      assert.deepEqual((await t.admin.content(big.id)).rawPayload, data.subarray(0, 5500));
      const a = await t.admin.upload('a.txt', Buffer.from('one'), { parentId: m.folder, storage: 'local' });
      assert.equal(await m.over.text(['a.txt']), 'one');
      assert.equal((await t.admin.upload('a.txt', Buffer.from('1'), { parentId: m.folder })).name, 'a (1).txt');
      const again = await t.admin.upload('a.txt', Buffer.from('two!'), { parentId: m.folder, conflict: 'replace' });
      assert.deepEqual([again.id, again.size], [a.id, 4]);
      assert.equal((await t.admin.upload('', Buffer.from('three'), { replaceId: a.id })).id, a.id);
      assert.equal(await m.over.text(['a.txt']), 'three');

      let d = await t.admin.ok('GET', `/api/nodes/${a.id}`);
      assert.deepEqual(d.versions.map((v: Item) => v.size), [4, 3]);
      await t.admin.ok('POST', `/api/files/${a.id}/versions/${d.versions[1].id}/restore`);
      assert.equal(await m.over.text(['a.txt']), 'one');
      d = await t.admin.ok('GET', `/api/nodes/${a.id}`);
      assert.deepEqual(d.versions.map((v: Item) => v.size), [5, 4]);
      assert.deepEqual(await m.over.names(), ['a (1).txt', 'a.txt', 'big.bin']);
      const { existing } = await t.admin.ok('POST', '/api/uploads/check', { parentId: m.folder, names: ['a.txt', 'b.txt'] });
      assert.deepEqual(existing, ['a.txt']);
      assert.equal((await t.admin.upload('empty', Buffer.alloc(0), { parentId: m.folder })).size, 0);
    });

    test('folders: create, ensure, rename; the connected folder itself stays put', async () => {
      const m = await mount('Folders');
      const { id: dir } = await t.admin.ok('POST', '/api/folders', { parentId: m.folder, name: 'Dir' });
      await t.admin.fails('name_taken', 'POST', '/api/folders', { parentId: m.folder, name: 'Dir' });
      await t.admin.fails('invalid_name', 'POST', '/api/folders', { parentId: m.folder, name: '.clouddrive-trash' });
      const { id: deep } = await t.admin.ok('POST', '/api/folders/ensure', { parentId: m.folder, path: ['Dir', 'x', 'y'] });
      assert.equal((await t.admin.ok('POST', '/api/folders/ensure', { parentId: dir, path: ['x', 'y'] })).id, deep);
      const f = await t.admin.upload('n.txt', Buffer.from('n'), { parentId: deep });
      await t.admin.ok('PATCH', `/api/nodes/${dir}`, { name: 'Đổi tên' });
      assert.equal(await m.over.text(['Đổi tên', 'x', 'y', 'n.txt']), 'n');
      assert.equal((await t.admin.content(f.id)).body, 'n');
      await m.over.put(['taken'], '');
      await t.admin.fails('name_taken', 'PATCH', `/api/nodes/${dir}`, { name: 'taken' });

      await t.admin.ok('PATCH', `/api/nodes/${m.folder}`, { name: 'Tên khác' });
      assert.equal((await t.admin.content(f.id)).body, 'n');
      await t.admin.fails('external_root', 'POST', '/api/actions/trash', { ids: [m.folder] });
      await t.admin.fails('external_root', 'POST', '/api/actions/delete', { ids: [m.folder], skipTrash: true });
      await t.admin.fails('external_root', 'POST', '/api/actions/move', { ids: [m.folder], parentId: (await mount('Other')).folder });
      await t.admin.fails('move_into_self', 'POST', '/api/actions/move', { ids: [dir], parentId: deep });
    });

    test('trash, restore and delete for good', async () => {
      const m = await mount('Bin');
      const { id: dir } = await t.admin.ok('POST', '/api/folders', { parentId: m.folder, name: 'D' });
      const early = await t.admin.upload('early', Buffer.from('e'), { parentId: dir });
      const late = await t.admin.upload('late', Buffer.from('l'), { parentId: dir });
      await act('trash', [early.id]);
      await act('trash', [dir]);
      assert.deepEqual(await m.over.names(), []);
      assert.deepEqual(await list(m.folder), [], 'an empty folder with only our trash in it is no missing disk');
      assert.equal(await m.over.trash(), 2);
      await m.over.put(['D'], 'in the way');
      await act('restore', [dir]);
      assert.equal(await m.over.text(['D (1)', 'late']), 'l');
      assert.equal((await t.admin.content(late.id)).body, 'l');
      await act('trash', [dir]);
      await act('delete', [dir]);
      assert.equal(await m.over.trash(), 1);
      await act('restore', [early.id]);
      assert.equal(await m.over.text(['early']), 'e');
      await act('trash', [early.id]);
      await t.admin.ok('DELETE', '/api/trash');
      assert.equal(await m.over.trash(), 0);
      assert.deepEqual(await m.over.names(), ['D']);

      const { id: gone } = await t.admin.ok('POST', '/api/folders', { parentId: m.folder, name: 'Gone' });
      const inside = await t.admin.upload('inside', Buffer.from('i'), { parentId: gone });
      await t.admin.ok('POST', '/api/actions/delete', { ids: [gone, inside.id], skipTrash: true });
      assert.equal(await m.over.trash(), 0);
      assert.deepEqual(await m.over.names(), ['D']);
      assert.equal(t.ctx.nodes.row(inside.id), undefined);
    });

    test('says that items are in the trash when they cannot be deleted for good', async () => {
      const m = await mount('Stuck');
      const { id: dir } = await t.admin.ok('POST', '/api/folders', { parentId: m.folder, name: 'D' });
      const rmdir = mock.method(Object.getPrototypeOf(m.over.remote) as Remote, 'rmdir', async () => {
        throw denied('why');
      });
      try {
        const res = await t.admin.fails('external_kept', 'POST', '/api/actions/delete', { ids: [dir], skipTrash: true });
        assert.deepEqual([res.statusCode, res.json().reason, res.json().message], [403, 'external_denied', 'why']);
        assert.deepEqual(await m.over.names(), []);
        assert.ok(t.ctx.nodes.row(dir)?.trashed_at);
        await t.admin.fails('external_kept', 'DELETE', '/api/trash');
      } finally {
        rmdir.mock.restore();
      }
      await t.admin.ok('DELETE', '/api/trash');
      assert.equal(await m.over.trash(), 0);
    });

    test('read-only items can be deleted for good', { skip: s.kind !== 'smb' }, async () => {
      const m = await mount('Locked');
      const smb = m.over.remote as SmbRemote;
      await smb.mkdir(['D']);
      await smb.mkdir(['D', 'Sub']);
      await m.over.put(['D', 'Sub', 'f.txt'], 'f');
      for (const p of [['D', 'Sub', 'f.txt'], ['D', 'Sub'], ['D']]) assert.equal(await smb.setReadOnly(p, true), true);
      const dir = await find(m.folder, 'D');
      await t.admin.ok('POST', '/api/actions/delete', { ids: [dir.id], skipTrash: true });
      assert.equal(await m.over.trash(), 0);
      assert.deepEqual(await m.over.names(), []);
    });

    test('moves between storages keep links, stars and history', async () => {
      const [m, n] = [await mount('One'), await mount('Two')];
      const { id: dir } = await t.admin.ok('POST', '/api/folders', { name: `Local ${m.id}` });
      const f = await t.admin.upload('doc.txt', Buffer.from('v1'), { parentId: dir });
      await t.admin.upload('', Buffer.from('v2.'), { replaceId: f.id });
      await t.admin.ok('POST', '/api/folders', { parentId: dir, name: 'Empty' });
      await t.admin.ok('PUT', `/api/nodes/${f.id}/star`, { starred: true });
      const link = await t.admin.ok('POST', `/api/nodes/${dir}/links`, {});
      const blob = t.ctx.nodes.row(f.id)!.blob_id!;

      const check = async (folder: string, over: ReturnType<typeof outside> | null) => {
        const d = await t.admin.ok('GET', `/api/nodes/${f.id}`);
        assert.deepEqual([d.starred, d.versions.length, d.parentId], [true, 1, dir]);
        assert.equal((await t.admin.content(f.id)).body, 'v2.');
        assert.deepEqual(names(await list(dir)), ['Empty', 'doc.txt']);
        assert.ok((await list(folder)).some((i) => i.id === dir));
        const seen = await t.client().ok('GET', `/api/public/${link.token}`);
        assert.deepEqual(names(seen.items), ['Empty', 'doc.txt']);
        if (over) assert.equal(await over.text([`Local ${m.id}`, 'doc.txt']), 'v2.');
      };
      await act('move', [dir], m.folder);
      await check(m.folder, m.over);
      assert.equal(t.ctx.storage.blob(blob), undefined, 'the server copy is gone');
      await act('move', [dir], n.folder);
      await check(n.folder, n.over);
      assert.deepEqual(await m.over.names(), []);
      const { id: into } = await t.admin.ok('POST', '/api/folders', { parentId: n.folder, name: 'Into' });
      await act('move', [dir], into);
      assert.equal(await n.over.text(['Into', `Local ${m.id}`, 'doc.txt']), 'v2.');
      const { id: home } = await t.admin.ok('POST', '/api/folders', { name: `Home ${m.id}` });
      await act('move', [dir], home);
      await check(home, null);
      assert.deepEqual(await n.over.names(['Into']), []);
      assert.equal(t.ctx.nodes.row(f.id)!.mount_id, null);
    });

    test('a move never deletes what it did not copy', async () => {
      const m = await mount('Careful');
      const { id: home } = await t.admin.ok('POST', '/api/folders', { name: `Careful ${m.id}` });
      await m.over.remote.mkdir(['D']);
      await m.over.put(['D', 'a'], 'a');
      await m.over.put(['D', 'b'], 'b');
      const dir = await find(m.folder, 'D');
      const { external } = t.ctx;
      const content = external.content;
      external.content = async function (node) {
        // Someone edits one file and adds another right after they were read.
        const c = await content.call(external, node);
        if (node.name === 'b') {
          await m.over.edit(['D', 'b'], 'newer');
          await m.over.put(['D', 'c'], 'c');
        }
        return { ...c, open: async () => Readable.from([Buffer.from(node.name)]) };
      };
      try {
        await t.admin.fails('external_left', 'POST', '/api/actions/move', { ids: [dir.id], parentId: home });
      } finally {
        external.content = content;
      }
      assert.deepEqual(await m.over.names(['D']), ['b', 'c']);
      assert.equal(await m.over.text(['D', 'b']), 'newer');
      assert.deepEqual(names(await list(m.folder)), ['D']);
      assert.deepEqual(names(await list(dir.id)), ['a', 'b']);
    });

    test('copies in every direction', async () => {
      const m = await mount('Copies');
      const f = await t.admin.upload('c.txt', Buffer.from('copy me'), { parentId: m.folder });
      await act('copy', [f.id], m.folder);
      const { id: home } = await t.admin.ok('POST', '/api/folders', { name: `Copies ${m.id}` });
      await act('copy', [m.folder], home);
      const inside = await list((await list(home))[0].id);
      assert.deepEqual(names(inside), ['c (1).txt', 'c.txt']);
      assert.equal((await t.admin.content(inside[0].id)).body, 'copy me');
      await act('copy', [home], m.folder);
      assert.equal(await m.over.text([`Copies ${m.id}`, 'Copies', 'c.txt']), 'copy me');
      assert.equal((await t.admin.ok('GET', '/api/view/trash')).filter((i: Item) => i.name.startsWith('Copies')).length, 0);

      const poor = await t.user(`poor${s.kind}${base.port}`, { quota: 10 });
      await t.admin.ok('PUT', `/api/nodes/${m.folder}/shares/${poor.id}`, { role: 'viewer' });
      await poor.ok('POST', '/api/actions/copy', { ids: [f.id], parentId: null });
      await poor.fails('quota_exceeded', 'POST', '/api/actions/copy', { ids: [f.id], parentId: null });
    });

    test('sharing, public links and archives', async () => {
      const m = await mount('Shared');
      await m.over.remote.mkdir(['Pics']);
      await m.over.put(['Pics', 'p.txt'], 'PICTURE');
      const u = await t.user(`share${s.kind}${base.port}`);
      await u.fails('not_found', 'GET', `/api/nodes?parent=${m.folder}`);
      await t.admin.ok('PUT', `/api/nodes/${m.folder}/shares/${u.id}`, { role: 'viewer' });
      const pics = (await list(m.folder, u))[0];
      assert.deepEqual(names(await list(pics.id, u)), ['p.txt']);
      await u.fails('forbidden', 'POST', '/api/uploads', { name: 'x', size: 1, storage: 'local', parentId: m.folder });
      await u.fails('forbidden', 'POST', '/api/actions/trash', { ids: [pics.id] });
      await t.admin.ok('PUT', `/api/nodes/${m.folder}/shares/${u.id}`, { role: 'editor' });
      await u.upload('from-u', Buffer.from('u'), { parentId: pics.id });
      assert.equal(await m.over.text(['Pics', 'from-u']), 'u');

      const { token } = await t.admin.ok('POST', `/api/nodes/${pics.id}/links`, {});
      const visitor = t.client();
      await m.over.put(['Pics', 'later.txt'], 'LATER');
      const { items } = await visitor.ok('GET', `/api/public/${token}`);
      assert.deepEqual(names(items), ['from-u', 'later.txt', 'p.txt']);
      const p = items.find((i: Item) => i.name === 'p.txt');
      assert.equal((await visitor.req('GET', `/api/public/${token}/files/${p.id}?dl=1`)).body, 'PICTURE');
      const zip = (await visitor.req('GET', `/api/public/${token}/zip`)).rawPayload.toString('latin1');
      assert.ok(zip.includes('Pics/later.txt') && zip.includes('LATER') && zip.includes('PICTURE'));
      const { ticket } = await t.admin.ok('POST', '/api/zip', { ids: [m.folder] });
      assert.ok((await t.admin.req('GET', `/api/zip/${ticket}`)).body.includes('Shared/Pics/p.txt'));
    });

    test('public links to a single file', async () => {
      const m = await mount('Single');
      await m.over.put(['one.txt'], 'ONE');
      const f = await find(m.folder, 'one.txt');
      const { token } = await t.admin.ok('POST', `/api/nodes/${f.id}/links`, {});
      const visitor = t.client();
      const seen = await visitor.ok('GET', `/api/public/${token}`);
      assert.deepEqual([seen.item.name, seen.item.size, seen.items], ['one.txt', 3, []]);
      assert.deepEqual(seen.crumbs, [{ id: f.id, name: 'one.txt' }]);
      assert.equal((await visitor.req('GET', `/api/public/${token}/files/${f.id}?dl=1`)).body, 'ONE');
      await m.over.edit(['one.txt'], 'CHANGED');
      assert.equal((await visitor.ok('GET', `/api/public/${token}`)).item.size, 7);
      await m.over.put(['other.txt'], 'x');
      await m.over.remote.unlink(['one.txt']);
      await visitor.fails('link_not_found', 'GET', `/api/public/${token}`);
    });

    test('thumbnails last until the file changes', async () => {
      const m = await mount('Thumbs');
      const f = await t.admin.upload('p.png', Buffer.from('x'), { parentId: m.folder });
      await t.admin.ok('PUT', `/api/files/${f.id}/thumb`, Buffer.from([0xff, 0xd8, 1, 2]));
      assert.ok((await find(m.folder, 'p.png')).thumb);
      assert.equal((await t.admin.req('GET', `/api/files/${f.id}/thumb`)).rawPayload.length, 4);
      await m.over.edit(['p.png'], 'changed');
      assert.equal((await find(m.folder, 'p.png')).thumb, null);
      await t.admin.fails('not_found', 'GET', `/api/files/${f.id}/thumb`);
    });

    test('an emptied disk does not wipe shares and history', async () => {
      const m = await mount('Usb');
      await m.over.put(['f'], 'f');
      const f = await find(m.folder, 'f');
      await m.over.remote.unlink(['f']);
      await t.admin.fails('external_empty', 'GET', `/api/nodes?parent=${m.folder}`);
      await m.over.put(['f'], 'f');
      assert.equal((await find(m.folder, 'f')).id, f.id);
      await m.over.remote.unlink(['f']);
      await t.admin.ok('PUT', `/api/admin/mounts/${m.id}`, { ...m.input, password: '' });
      assert.deepEqual(await list(m.folder), []);
    });

    test('slow work continues as a job that only its owner sees', async () => {
      const m = await mount('Slow');
      const f = await t.admin.upload('s', Buffer.from('s'), { parentId: m.folder });
      const jobs = t.ctx.jobs as unknown as { patience: number };
      jobs.patience = 0;
      try {
        const { job } = await t.admin.ok('POST', '/api/actions/trash', { ids: [f.id] });
        assert.ok(job);
        const other = await t.user(`job${s.kind}${base.port}`);
        await other.fails('job_lost', 'GET', `/api/jobs/${job}`);
        jobs.patience = 15_000;
        assert.deepEqual(await t.admin.ok('GET', `/api/jobs/${job}`), { ok: true });
        assert.equal(await m.over.trash(), 1);
      } finally {
        jobs.patience = 15_000;
      }
    });

    test('tells the size of the disk to the owner of the folder', async () => {
      const m = await mount('Disk');
      const drive = async (who = t.admin) => (await who.ok('GET', '/api/drives')).find((d: { id: string }) => d.id === m.folder);
      if (fake) {
        // Connected before the server knew the request.
        assert.deepEqual(await drive(), { id: m.folder, name: 'Disk', space: null, problem: null, pending: false });
        fake.state.disk = { total: 4e12 - (4e12 % 4096), free: 4096 * 1e6 };
        await t.admin.ok('PUT', `/api/admin/mounts/${m.id}`, { ...m.input, password: '' });
        assert.deepEqual((await drive()).space, fake.state.disk);
      } else {
        const { space, problem } = await drive();
        assert.equal(problem, null);
        assert.ok(space.total > space.free && space.free > 0, JSON.stringify(space));
      }
      const u = await t.user(`disk${s.kind}${base.port}`);
      await t.admin.ok('PUT', `/api/nodes/${m.folder}/shares/${u.id}`, { role: 'viewer' });
      assert.equal(await drive(u), undefined);

      // The folder is still there, but its disk is not.
      await m.over.put(['f'], 'f');
      await list(m.folder);
      await m.over.remote.unlink(['f']);
      await t.admin.fails('external_empty', 'GET', `/api/nodes?parent=${m.folder}`);
      assert.deepEqual(await drive(), { id: m.folder, name: 'Disk', space: null, problem: 'external_empty', pending: false });
    });

    test('a slow machine does not hold up the disks of others', { skip: !s.builtin }, async () => {
      const m = await mount('Sleepy');
      const remote = (t.ctx.external as unknown as { remote(id: string): Remote }).remote(m.id);
      let answer = (_: { total: number; free: number }) => {};
      remote.space = () => new Promise((resolve) => (answer = resolve));
      const user = t.ctx.auth.user(t.ctx.nodes.row(m.folder)!.owner_id)!;
      const drive = async () => (await t.ctx.external.drives(user, 100)).find((d) => d.id === m.folder)!;
      assert.deepEqual(await drive(), { id: m.folder, name: 'Sleepy', space: null, problem: null, pending: true });
      answer({ total: 10, free: 4 });
      await t.until(async () => !(await drive()).pending, 'the late answer');
      assert.deepEqual((await drive()).space, { total: 10, free: 4 });
      answer({ total: 10, free: 4 });
    });

    test('disconnecting leaves the files alone and survives a restart before that', async () => {
      const m = await mount('Leaving');
      const f = await t.admin.upload('stay', Buffer.from('1'), { parentId: m.folder });
      await t.admin.upload('', Buffer.from('2'), { replaceId: f.id });
      await t.restart();
      assert.equal((await t.admin.content(f.id)).body, '2');
      await t.admin.ok('DELETE', `/api/admin/mounts/${m.id}`);
      await t.admin.fails('not_found', 'GET', `/api/nodes/${f.id}`);
      assert.equal(await m.over.text(['stay']), '2');
      assert.equal(t.ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM versions WHERE node_id=?', f.id)!.n, 0);
    });

    test('a server that is away or has a new identity', { skip: !s.builtin }, async () => {
      const m = await mount('Away');
      const f = await t.admin.upload('f', Buffer.from('f'), { parentId: m.folder });
      const u = await t.user('awayuser');
      await t.admin.ok('PUT', `/api/nodes/${m.folder}/shares/${u.id}`, { role: 'viewer' });
      await fake!.stop();
      const res = await t.admin.fails('external_offline', 'GET', `/api/nodes?parent=${m.folder}`);
      assert.equal(res.statusCode, 424);
      assert.ok(!('message' in (await u.fails('external_offline', 'GET', `/api/files/${f.id}`)).json()));
      await t.admin.ok('GET', '/api/nodes');
      assert.equal((await t.admin.ok('GET', '/api/admin/mounts')).at(-1).problem, 'external_offline');
      const drive = (await t.admin.ok('GET', '/api/drives')).at(-1);
      assert.deepEqual([drive.space, drive.problem], [null, 'external_offline']);

      await fake!.start(true);
      await t.until(async () => (await t.admin.req('GET', `/api/nodes?parent=${m.folder}`)).json().error === 'external_host_key', 'the new key to be refused');
      const keep = { ...m.input, password: '' };
      const { fingerprint } = (await t.admin.fails('external_host_key', 'PUT', `/api/admin/mounts/${m.id}`, keep)).json();
      await t.admin.ok('PUT', `/api/admin/mounts/${m.id}`, { ...keep, trustKey: fingerprint });
      assert.deepEqual(names(await list(m.folder)), ['f']);
      assert.equal((await t.admin.ok('GET', '/api/admin/mounts')).at(-1).problem, null);
    });
  });
}
