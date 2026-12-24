import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setup } from './helpers.ts';

test('a database from a build with an unfinished migration is completed on start', async () => {
  const t = await setup();
  try {
    const f = await t.admin.upload('keep.txt', Buffer.from('keep'));
    const layout = () => t.ctx.db.all<{ name: string }>("SELECT m.name || '.' || c.name name FROM sqlite_master m, pragma_table_info(m.name) c ORDER BY 1").map((x) => x.name);
    const before = layout();

    const raw = new DatabaseSync(path.join(t.config.dataDir, 'clouddrive.db'));
    raw.exec(`ALTER TABLE uploads DROP COLUMN encrypt; ALTER TABLE uploads DROP COLUMN direct; ALTER TABLE blobs DROP COLUMN encrypt;
      DROP TABLE upload_chunks; DROP INDEX links_node;`);
    raw.close();
    assert.notDeepEqual(layout(), before);

    await t.restart();
    assert.deepEqual(layout(), before);
    assert.ok(t.ctx.db.get("SELECT 1 FROM sqlite_master WHERE name='links_node'"));
    assert.equal((await t.admin.content(f.id)).body, 'keep');
    await t.admin.upload('new.txt', Buffer.from('new'));
  } finally {
    await t.close();
  }
});
