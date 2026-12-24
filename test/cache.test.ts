import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
let root: string;
let dir: string;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'clouddrive-cache-'));
  dir = path.join(root, 'clouddrive-cache');
  t = await setup({ cacheBytes: 1500, cacheDir: root });
  await t.connectTelegram();
});
after(async () => {
  await t.close();
  await rm(root, { recursive: true, force: true });
});

const used = () => readdirSync(dir).reduce((n, f) => n + statSync(path.join(dir, f)).size, 0);

test('the cache lives in its own folder and stays within its budget', async () => {
  const data = randomBytes(7000);
  const f = await t.admin.upload('a.bin', data, { storage: 'telegram' });
  for (let i = 0; i < 3; i++) {
    assert.deepEqual((await t.admin.content(f.id)).rawPayload, data);
    assert.ok(used() > 0 && used() <= 1500, `${used()} bytes cached`);
  }
  assert.equal(existsSync(path.join(t.config.dataDir, 'cache')), false);
});

test('streams that together need more than the budget all get their data', async () => {
  const files = await Promise.all([0, 1, 2, 3, 4].map(async (i) => {
    const data = randomBytes(5000 + i);
    return { data, id: (await t.admin.upload(`${i}.bin`, data, { storage: 'telegram' })).id };
  }));
  const got = await Promise.all([...files, ...files].map((f) => t.admin.content(f.id)));
  got.forEach((r, i) => assert.deepEqual(r.rawPayload, files[i % 5].data));
  // Whatever the streams held on to goes with the next block.
  await t.admin.content((await t.admin.upload('last.bin', randomBytes(1500), { storage: 'telegram' })).id);
  assert.ok(used() <= 1500, `${used()} bytes cached`);
});

test('a restart removes leftovers but nothing that is not ours', async () => {
  const old = path.join(t.config.dataDir, 'cache');
  mkdirSync(old);
  writeFileSync(path.join(old, 'x.0'), 'old');
  writeFileSync(path.join(dir, 'x.1.tmp'), 'half');
  writeFileSync(path.join(root, 'theirs'), 'keep');
  await t.restart();
  assert.deepEqual(readdirSync(old), []);
  assert.equal(existsSync(path.join(dir, 'x.1.tmp')), false);
  assert.ok(existsSync(path.join(root, 'theirs')));
});
