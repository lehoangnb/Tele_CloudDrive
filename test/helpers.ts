import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp } from '../server/app.ts';
import { loadConfig, type Config } from '../server/config.ts';
import { fakeMtproto } from './fake-mtproto.ts';
import { startFakeTelegram } from './fake-telegram.ts';

export const TOKEN = '12345:abcdefghijklmnopqrstuvwxyz';

export async function setup(overrides: Partial<Config> = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'clouddrive-test-'));
  const tg = await startFakeTelegram();
  const mt = fakeMtproto(tg);
  const config: Config = {
    ...loadConfig({}),
    dataDir,
    reserveBytes: 0,
    logLevel: 'silent',
    uploadChunk: 1000,
    tgChunk: 700,
    tgSegments: 3,
    admin: { username: 'admin', password: 'password123' },
    ...overrides,
  };
  let { app, ctx } = await buildApp(config);
  ctx.telegram.connect = mt.connect;
  await app.ready();

  class Client {
    cookies: Record<string, string> = {};
    async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
      const raw = Buffer.isBuffer(body);
      const res = await app.inject({
        method: method as 'GET',
        url,
        headers: { 'x-clouddrive': '1', ...(raw ? { 'content-type': 'application/octet-stream' } : {}), ...headers },
        cookies: this.cookies,
        ...(body !== undefined ? { payload: body as object } : {}),
      });
      for (const c of res.cookies) this.cookies[c.name] = c.value;
      return res;
    }
    async ok(method: string, url: string, body?: unknown) {
      const res = await this.req(method, url, body);
      assert.equal(res.statusCode, 200, `${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 200)}`);
      return res.json();
    }
    async fails(code: string, method: string, url: string, body?: unknown) {
      const res = await this.req(method, url, body);
      assert.equal(res.json().error, code, `${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 200)}`);
      return res;
    }
    async login(username = 'admin', password = 'password123') {
      await this.ok('POST', '/api/login', { username, password });
      return this;
    }
    async upload(name: string, data: Buffer, o: Record<string, unknown> = {}) {
      const u = await this.ok('POST', '/api/uploads', { name, size: data.length, storage: 'local', ...o });
      for (let at = 0; at < data.length; at += u.chunkSize) {
        await this.ok('PUT', `/api/uploads/${u.id}?offset=${at}`, data.subarray(at, at + u.chunkSize));
      }
      return this.ok('POST', `/api/uploads/${u.id}/finish`);
    }
    async content(id: string, headers: Record<string, string> = {}) {
      return this.req('GET', `/api/files/${id}`, undefined, headers);
    }
  }

  const admin = await new Client().login();
  return {
    tg,
    mt: mt.state,
    config,
    admin,
    get ctx() {
      return ctx;
    },
    client: () => new Client(),
    async user(username: string, extra: Record<string, unknown> = {}) {
      const { id } = await admin.ok('POST', '/api/admin/users', { username, name: username, password: 'password123', ...extra });
      return Object.assign(await new Client().login(username), { id: id as string });
    },
    connectTelegram: (extra: Record<string, unknown> = {}) =>
      admin.ok('PUT', '/api/admin/telegram', { token: TOKEN, chatId: '-1001', apiBase: tg.url, proxy: '', ...extra }),
    async until(check: () => boolean | Promise<boolean>, what: string) {
      for (let i = 0; i < 400; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`timed out waiting for ${what}`);
    },
    async restart() {
      await app.close();
      ({ app, ctx } = await buildApp(config));
      ctx.telegram.connect = mt.connect;
      await app.ready();
    },
    async close() {
      await app.close();
      await tg.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
