import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => { t = await setup(); });
after(() => t.close());

test('requires a session and the anti-CSRF header', async () => {
  await t.client().fails('not_signed_in', 'GET', '/api/nodes');
  const res = await t.admin.req('POST', '/api/folders', { name: 'x' }, { 'x-clouddrive': '' });
  assert.equal(res.statusCode, 403);
});

test('setup is closed once an account exists; registration follows the setting', async () => {
  const c = t.client();
  await c.fails('forbidden', 'POST', '/api/setup', { username: 'evil', name: '', password: 'password123' });
  await c.fails('forbidden', 'POST', '/api/register', { username: 'newbie', name: '', password: 'password123' });
  await t.admin.ok('PATCH', '/api/admin/settings', { registrationOpen: true });
  await c.fails('weak_password', 'POST', '/api/register', { username: 'newbie', name: '', password: 'short' });
  await c.ok('POST', '/api/register', { username: 'newbie', name: '', password: 'password123' });
  assert.equal((await c.ok('GET', '/api/me')).role, 'user');
  await c.fails('forbidden', 'GET', '/api/admin/users');
});

test('login is throttled', async () => {
  const c = t.client();
  for (let i = 0; i < 10; i++) await c.fails('wrong_credentials', 'POST', '/api/login', { username: 'victim', password: 'nope' });
  await c.fails('too_many_attempts', 'POST', '/api/login', { username: 'victim', password: 'nope' });
});

test('sharing with people respects viewer and editor rights', async () => {
  const [alice, bob] = [await t.user('alice'), await t.user('bobby')];
  const { id: dir } = await alice.ok('POST', '/api/folders', { name: 'Team' });
  const f = await alice.upload('plan.txt', Buffer.from('plan'), { parentId: dir });
  const priv = await alice.upload('secret.txt', Buffer.from('s'));
  await bob.fails('not_found', 'GET', `/api/files/${f.id}`);

  await alice.ok('PUT', `/api/nodes/${dir}/shares/${bob.id}`, { role: 'viewer' });
  assert.equal((await bob.content(f.id)).body, 'plan');
  await bob.fails('not_found', 'GET', `/api/files/${priv.id}`);
  await bob.fails('forbidden', 'PATCH', `/api/nodes/${f.id}`, { name: 'x' });
  await bob.fails('forbidden', 'POST', '/api/uploads', { name: 'n', size: 1, storage: 'local', parentId: dir });
  await bob.fails('forbidden', 'GET', `/api/nodes/${dir}/sharing`);
  assert.equal((await bob.ok('GET', '/api/view/shared'))[0].role, 'viewer');
  assert.equal((await bob.ok('GET', '/api/search?q=plan')).length, 1);

  await alice.ok('PUT', `/api/nodes/${dir}/shares/${bob.id}`, { role: 'editor' });
  const up = await bob.upload('frombob.txt', Buffer.from('b'), { parentId: dir });
  assert.equal(up.ownerName, 'alice');
  await bob.fails('forbidden', 'POST', '/api/actions/trash', { ids: [dir] });
  await bob.fails('cross_owner_move', 'POST', '/api/actions/move', { ids: [f.id], parentId: null });
  await bob.ok('POST', '/api/actions/copy', { ids: [f.id], parentId: null });
  await bob.ok('POST', '/api/actions/trash', { ids: [f.id] });
  await bob.fails('not_found', 'GET', `/api/files/${f.id}`);
  assert.equal((await alice.ok('GET', '/api/view/trash')).length, 1);

  await bob.ok('DELETE', `/api/nodes/${dir}/shares/${bob.id}`);
  await bob.fails('not_found', 'GET', `/api/nodes?parent=${dir}`);

  await t.admin.ok('DELETE', `/api/admin/users/${alice.id}`);
  await alice.fails('not_signed_in', 'GET', '/api/me');
  const copy = (await bob.ok('GET', '/api/nodes')).items[0];
  assert.equal((await bob.content(copy.id)).body, 'plan', 'the copy outlives the original owner');
});

test('public links: password, folder scope, download limit, expiry', async () => {
  const { id: dir } = await t.admin.ok('POST', '/api/folders', { name: 'Public' });
  const f = await t.admin.upload('in.txt', Buffer.from('inside'), { parentId: dir });
  const outside = await t.admin.upload('out.txt', Buffer.from('outside'));
  const link = await t.admin.ok('POST', `/api/nodes/${dir}/links`, { password: 'open sesame' });
  const url = `/api/public/${link.token}`;
  const v = t.client();
  assert.deepEqual(await v.ok('GET', url), { locked: true });
  await v.fails('link_password_required', 'GET', `${url}/files/${f.id}`);
  await v.fails('wrong_password', 'POST', `${url}/unlock`, { password: 'x' });
  await v.ok('POST', `${url}/unlock`, { password: 'open sesame' });
  assert.equal((await v.ok('GET', url)).items.length, 1);
  assert.equal((await v.req('GET', `${url}/files/${f.id}`)).body, 'inside');
  await v.fails('not_found', 'GET', `${url}/files/${outside.id}`);
  await v.fails('not_found', 'GET', `${url}?folder=${outside.id}`);
  assert.equal((await v.req('GET', `${url}/zip`)).statusCode, 200);

  await t.admin.ok('PATCH', `/api/links/${link.id}`, { password: 'changed' });
  assert.deepEqual(await v.ok('GET', url), { locked: true }, 'a new password revokes earlier access');

  const once = await t.admin.ok('POST', `/api/nodes/${f.id}/links`, { maxDownloads: 1 });
  const o = `/api/public/${once.token}`;
  await v.fails('forbidden', 'GET', `${o}/files/${f.id}`);
  assert.equal((await v.req('GET', `${o}/files/${f.id}?dl=1`, undefined, { range: 'bytes=1-' })).body, 'inside');
  await v.fails('link_expired', 'GET', o);

  await t.admin.ok('PATCH', `/api/links/${once.id}`, { maxDownloads: null, expiresAt: Date.now() - 1 });
  await v.fails('link_expired', 'GET', o);
  await t.admin.ok('PATCH', `/api/links/${once.id}`, { expiresAt: null });
  await v.ok('GET', o);
  await t.admin.ok('POST', '/api/actions/trash', { ids: [f.id] });
  await v.fails('link_not_found', 'GET', o);
});

test('disabling an account ends its sessions; admins cannot lock themselves out', async () => {
  const u = await t.user('leaver');
  await t.admin.ok('PATCH', `/api/admin/users/${u.id}`, { disabled: true });
  await u.fails('not_signed_in', 'GET', '/api/me');
  await u.fails('account_disabled', 'POST', '/api/login', { username: 'leaver', password: 'password123' });
  const me = await t.admin.ok('GET', '/api/me');
  await t.admin.fails('own_account', 'PATCH', `/api/admin/users/${me.id}`, { role: 'user' });
});

test('changing the password signs out other devices', async () => {
  const u = await t.user('changer');
  const other = await t.client().login('changer');
  await u.fails('wrong_password', 'POST', '/api/me/password', { current: 'nope', next: 'newpassword1' });
  await u.ok('POST', '/api/me/password', { current: 'password123', next: 'newpassword1' });
  await u.ok('GET', '/api/me');
  await other.fails('not_signed_in', 'GET', '/api/me');
});
