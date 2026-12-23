import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { listArchive, type ArchiveListing } from '../server/archive.ts';
import { setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => { t = await setup(); });
after(() => t.close());

// Made with 7-Zip 25 and WinRAR 7. The 7z file has its list compressed; the "locked" ones have it encrypted.
const SEVEN_ZIP =
  'N3q8ryccAAS9vzIQAQEAAAAAAAAiAAAAAAAAAPMdjXQBABZoaQoxCjIKMwo0CjUKNgo3CjgKYWJjCgAAAIEzB64Pz7XvEA/r6py/Nj3+dICx8j5INXFeStriPE3w/uktpbv4dEk028uN8eJF1YQ5E59LPNESwARxX/zqyaTWIWVI6omgRI7ExLL97Vt9gaBOv+TQ13+HyO3HXRa+uKTFE9OPEoo5r4w1qExk6LBoVmWqB9BnMhbpUQkWctXr+1wQxK/ReiOTmalNCgFYlgImjT4dJ5mFeVQxmN1zUOlMW1vGEPVkQSQvmhEtliloogK2GiVJKwu14qKBFegV4KLzb4sYUISM+QLcHfcKv3q0O2utQdrh3GX899IqgfhWVKipvBcGGwEJgOYABwsBAAEjAwEBBV0AEAAADIJ6CgGaCbv1AAA=';
const SEVEN_ZIP_LOCKED =
  'N3q8ryccAATwzDFCgAAAAAAAAAAuAAAAAAAAAIMRrX26iaSSo16exXF0hPlmo4scc7D82jcUwwBkVe5M6HbdKexF8R+iMBuxhOMnz8UhyoQRswDPRFQbHI6WLq0g6OUn0kum3fRWW3IguI/XXF7DOTj7Hjr0+y5AQ0//L/DyOeG9Q2uDxXkOn0s4XrYyAJlywZSXz96fj//KLgd9JqfKvBcGEAEJcAAHCwEAASQG8QcBElMPJqNTilISP+zxLU9IqmfnFwxqCgG+XYwoAAA=';
const RAR5 =
  'UmFyIRoHAQAzkrXlCgEFBgAFAQGAgABQwWt+IgICgwAEgwAgenpv7YAAABJkb2NzL0LDoW8gY8Ohby50eHRoaQqySlTpHgICgAAEgAAgAAAAAIAAAA5kb2NzL2JsYW5rLnR4dD5IJBQXAgKEAASEACBOgYhHgAAAB3RvcC50eHRhYmMKYLpWhBQCAgABABCAAAAKZG9jcy9lbXB0eR13VlEDBQQA';
const RAR5_LOCKED =
  'UmFyIRoHAQBqNX9mIQQAAAEPZ2WNRZ6fNKXfjUcdOWHUqjgOKPVJjiL/MXWlmDl9fCrzDeukjxvBBqqfBXyEXmZemFKxGXEex1+amUt+OaSuRs2V7QCABq83M2oOnmpa0V1liS7IjsW0pr4jdm/+U4Uy+CfiCKFGsJuKDiJw0QfJEPAfhLIeGrSY4Fvx1E21bdfNc6dPlpQQDP03yDJIB7osxz2ISvm61GS0Od6UiUseTwQr2B91ZHQaQpbsRJh5itMXTwRKRG8GesLOHBuFzIJvtY8Dt5caOBRnJM1hVU4lS9f6YibHXd5vNzQwhw==';

let serial = 0;
const list = (name: string, data: Buffer, timeLimit?: number) =>
  listArchive(name, { etag: `test-${serial++}`, size: data.length, open: async (s, e) => Readable.from([data.subarray(s, e + 1)]) }, timeLimit);
const show = (l: ArchiveListing) => Object.fromEntries(l.entries.map((e) => [e.path, e.dir ? 'dir' : e.size]));
const fails = (code: string, name: string, data: Buffer) => assert.rejects(list(name, data), { code });

function tarEntry(name: string, data = '', o: { type?: string; mtime?: number } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write(Buffer.byteLength(data).toString(8).padStart(11, '0'), 124);
  h.write((o.mtime ?? 0).toString(8).padStart(11, '0'), 136);
  h.write(o.type ?? '0', 156);
  h.write('ustar\x0000', 257);
  h.fill(' ', 148, 156);
  h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(data) / 512) * 512);
  body.write(data);
  return Buffer.concat([h, body]);
}
const LONG = `${'thư mục dài/'.repeat(12)}cuối.txt`;
const pax = (key: string, value: string) => {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let size = rest + 1;
  while (String(size).length + rest !== size) size = String(size).length + rest;
  return `${size} ${key}=${value}\n`;
};
const TAR = Buffer.concat([
  tarEntry('./', '', { type: '5' }),
  tarEntry('./docs/', '', { type: '5' }),
  tarEntry('./docs/a.txt', 'x'.repeat(700), { mtime: 1_700_000_000 }),
  tarEntry('PaxHeader', pax('path', LONG), { type: 'x' }),
  tarEntry('short', 'yy'),
  tarEntry('././@LongLink', 'gnu-name.txt\0', { type: 'L' }),
  tarEntry('short', 'zzz'),
  tarEntry('link', '', { type: '2' }),
  Buffer.alloc(1024),
]);
const IN_TAR = { docs: 'dir', 'docs/a.txt': 700, [LONG]: 2, 'gnu-name.txt': 3, link: 0 };

test('lists zip files made by our own downloads', async () => {
  const { id: dir } = await t.admin.ok('POST', '/api/folders', { name: 'Hồ sơ' });
  await t.admin.upload('Báo cáo.txt', Buffer.from('AAA'), { parentId: dir });
  await t.admin.ok('POST', '/api/folders', { name: 'Trống', parentId: dir });
  const { ticket } = await t.admin.ok('POST', '/api/zip', { ids: [dir] });
  const zip = (await t.admin.req('GET', `/api/zip/${ticket}`)).rawPayload;
  const f = await t.admin.upload('mine.zip', zip);
  const l: ArchiveListing = await t.admin.ok('GET', `/api/files/${f.id}/archive`);
  assert.deepEqual(show(l), { 'Hồ sơ': 'dir', 'Hồ sơ/Báo cáo.txt': 3, 'Hồ sơ/Trống': 'dir' });
  assert.equal(l.entries.find((e) => !e.dir)!.mime, 'text/plain');
  assert.ok(Math.abs((l.entries[0].mtime as number) - Date.now()) < 60_000);
  assert.ok(!l.truncated && !l.encrypted);
  assert.deepEqual(show(await list('prefixed.zip', Buffer.concat([zip.subarray(0, 4), Buffer.alloc(500), zip]))), show(l), 'data in front shifts offsets');
  await fails('archive_damaged', 'cut.zip', zip.subarray(0, -30));
});

test('zip: names in the DOS code page, Windows separators, passwords', async () => {
  const name = Buffer.from('d\\caf\x82.txt', 'latin1');
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(1, 8);
  h.writeUInt16LE((14 << 11) | (30 << 5) | 5, 12);
  h.writeUInt16LE((44 << 9) | (2 << 5) | 29, 14);
  h.writeUInt32LE(9, 24);
  h.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(4, 16);
  const l = await list('old.zip', Buffer.concat([Buffer.from('PK\x03\x04'), h, name, end]));
  assert.deepEqual(l, { entries: [{ path: 'd/café.txt', dir: false, mime: 'text/plain', size: 9, mtime: '2024-02-29T14:30:10' }], truncated: false, encrypted: true });
});

test('7z and rar', async () => {
  const seven = Buffer.from(SEVEN_ZIP, 'base64');
  const notes = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`docs/note_${n}.txt`, 2]));
  assert.deepEqual(show(await list('a.7z', seven)), { docs: 'dir', 'docs/empty': 'dir', 'docs/blank.txt': 0, 'docs/Báo cáo.txt': 3, 'top.txt': 4, ...notes });
  await fails('archive_encrypted', 'b.7z', Buffer.from(SEVEN_ZIP_LOCKED, 'base64'));
  await fails('archive_damaged', 'c.7z', seven.subarray(0, -10));
  const broken = Buffer.from(seven);
  broken[150] ^= 1;
  await fails('archive_damaged', 'd.7z', broken);

  const rar = Buffer.from(RAR5, 'base64');
  assert.deepEqual(show(await list('a.rar', rar)), { 'docs/Báo cáo.txt': 3, 'docs/blank.txt': 0, 'top.txt': 4, 'docs/empty': 'dir' });
  await fails('archive_encrypted', 'b.rar', Buffer.from(RAR5_LOCKED, 'base64'));
});

test('rar 4 with a Unicode name', async () => {
  const block = (type: number, flags: number, rest: Buffer) => {
    const h = Buffer.alloc(7);
    h[2] = type;
    h.writeUInt16LE(flags, 3);
    h.writeUInt16LE(7 + rest.length, 5);
    return Buffer.concat([h, rest]);
  };
  // "d\Đà.txt": two characters written out in full, the rest copied from the plain name.
  const name = Buffer.concat([Buffer.from('d\\Da.txt\0'), Buffer.from([0x01, 0b11_01_00_11, 0, 0x10, 0xe0, 2])]);
  const f = Buffer.alloc(25);
  f.writeUInt32LE(5, 0);
  f.writeUInt32LE(1234, 4);
  f.writeUInt16LE((44 << 9) | (2 << 5) | 29, 15);
  f.writeUInt16LE(name.length, 19);
  const rar = Buffer.concat([
    Buffer.from('Rar!\x1a\x07\x00', 'latin1'),
    block(0x73, 0, Buffer.alloc(6)),
    block(0x74, 0x8200, Buffer.concat([f, name])),
    Buffer.alloc(5, 0xff),
    block(0x7b, 0x4000, Buffer.alloc(0)),
  ]);
  assert.deepEqual((await list('old.rar', rar)).entries, [{ path: 'd/Đà.txt', dir: false, mime: 'text/plain', size: 1234, mtime: '2024-02-29T00:00:00' }]);
});

test('tar, plain and compressed, and single compressed files', async () => {
  for (const [name, data] of [['a.tar', TAR], ['a.tar.gz', gzipSync(TAR)], ['a.tar.zst', zstdCompressSync(TAR)]] as const) {
    const l = await list(name, data);
    assert.deepEqual(show(l), IN_TAR, name);
    assert.equal(l.entries[1].mtime, 1_700_000_000_000);
  }
  await fails('archive_damaged', 'cut.tgz', gzipSync(TAR).subarray(0, -40));
  assert.deepEqual(show(await list('log.txt.gz', gzipSync('hello'))), { 'log.txt': 5 });
  assert.deepEqual(show(await list('empty.tgz', gzipSync(Buffer.alloc(10240)))), {});
});

test('limits: other files, too many entries, slow storage', async () => {
  await fails('archive_unsupported', 'a.iso', Buffer.from('not an archive'));
  await fails('archive_unsupported', 'a.zip', Buffer.alloc(0));
  const many = await list('many.tar', Buffer.concat(Array(20_001).fill(tarEntry('same.txt'))));
  assert.equal(many.entries.length, 20_000);
  assert.ok(many.truncated);
  const data = gzipSync(TAR);
  let stuck!: Readable;
  const slow = await listArchive('slow.tgz', {
    etag: 'slow', size: data.length,
    open: async (s, e) => (e - s < 512 && e < data.length - 1 ? Readable.from([data.subarray(s, e + 1)]) : (stuck = new Readable({ read() {} }))),
  }, 50);
  assert.deepEqual(slow, { entries: [], truncated: true, encrypted: false });
  await t.until(() => stuck.destroyed, 'the read to be cancelled');
});

test('files on Telegram, permissions and public links', async () => {
  const f = await t.admin.upload('a.tar', TAR);
  const url = `/api/files/${f.id}/archive`;
  await (await t.user('stranger')).fails('not_found', 'GET', url);
  await t.client().fails('not_signed_in', 'GET', url);
  const { id: dir } = await t.admin.ok('POST', '/api/folders', { name: 'D' });
  await t.admin.fails('bad_request', 'GET', `/api/files/${dir}/archive`);

  await t.connectTelegram();
  await t.admin.ok('POST', '/api/actions/storage', { ids: [f.id], storage: 'telegram' });
  await t.until(async () => (await t.admin.ok('GET', `/api/nodes/${f.id}`)).storage === 'telegram', 'the move to Telegram');
  assert.deepEqual(show(await t.admin.ok('GET', url)), IN_TAR);

  const v = t.client();
  const open = await t.admin.ok('POST', `/api/nodes/${f.id}/links`, {});
  assert.deepEqual(show(await v.ok('GET', `/api/public/${open.token}/files/${f.id}/archive`)), IN_TAR);
  const limited = await t.admin.ok('POST', `/api/nodes/${f.id}/links`, { maxDownloads: 5 });
  await v.fails('forbidden', 'GET', `/api/public/${limited.token}/files/${f.id}/archive`);
  const secret = await t.admin.ok('POST', `/api/nodes/${f.id}/links`, { password: 'open sesame' });
  await v.fails('link_password_required', 'GET', `/api/public/${secret.token}/files/${f.id}/archive`);
});
