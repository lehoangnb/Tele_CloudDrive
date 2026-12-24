import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

/** Minimal in-memory Bot API with the limits that matter: 50 MB up, 20 MB down, 429s on demand. */
export async function startFakeTelegram(port = 0) {
  const files = new Map<string, { data: Buffer; name: string; message: number; mime?: string }>();
  const state = { files, rateLimitNext: 0, failNext: 0, sends: 0, delayMs: 0, fileMs: 0, fetched: 0, dropped: 0 };
  let next = 1;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    const body = Buffer.concat(parts);
    const json = (code: number, v: unknown) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    const ok = (result: unknown) => json(200, { ok: true, result });
    const fail = (code: number, description: string, parameters?: unknown) => json(code, { ok: false, error_code: code, description, parameters });

    const dl = /^\/file\/bot[^/]+\/(.+)$/.exec(req.url!);
    if (dl) {
      const f = files.get(dl[1]);
      state.fetched++;
      res.once('close', () => void (res.writableFinished || state.dropped++));
      if (state.fileMs) await new Promise((r) => setTimeout(r, state.fileMs));
      return f ? void res.end(f.data) : fail(404, 'Not Found');
    }
    const method = /^\/bot[^/]+\/(\w+)$/.exec(req.url!)?.[1];
    if (method === 'sendDocument') {
      state.sends++;
      if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
      if (state.rateLimitNext > 0) {
        state.rateLimitNext--;
        return fail(429, 'Too Many Requests: retry after 0', { retry_after: 0.01 });
      }
      if (state.failNext > 0) {
        state.failNext--;
        return fail(500, 'Internal Server Error');
      }
      const form = await new Response(body, { headers: { 'content-type': req.headers['content-type']! } }).formData();
      const doc = form.get('document') as File;
      if (doc.size > 50 * 1024 * 1024) return fail(413, 'Request Entity Too Large');
      const id = `file${next}`;
      files.set(id, { data: Buffer.from(await doc.arrayBuffer()), name: doc.name, message: next });
      return ok({ message_id: next++, document: { file_id: id } });
    }
    const p = body.length ? JSON.parse(body.toString()) : {};
    if (method === 'getMe') return ok({ username: 'fake_bot' });
    if (method === 'getChat') return p.chat_id === '-1001' ? ok({ title: 'My storage' }) : fail(400, 'Bad Request: chat not found');
    if (method === 'getUpdates') return ok([{ update_id: 1, my_chat_member: { chat: { id: -1001, title: 'My storage', type: 'channel' } } }]);
    if (method === 'getFile') {
      const f = files.get(p.file_id);
      if (!f) return fail(400, 'Bad Request: invalid file_id');
      return f.data.length > 20 * 1024 * 1024 ? fail(400, 'Bad Request: file is too big') : ok({ file_path: p.file_id });
    }
    if (method === 'deleteMessage') {
      for (const [k, f] of files) if (f.message === p.message_id) return files.delete(k), ok(true);
      return fail(400, 'Bad Request: message to delete not found');
    }
    return fail(404, 'Not Found');
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return {
    ...state,
    state,
    /** Adds a message that did not come through the Bot API. */
    post(data: Buffer, name: string, mime: string) {
      files.set(`file${next}`, { data, name, message: next, mime });
      return next++;
    },
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
  };
}

// `node test/fake-telegram.ts` runs it standalone for trying the app without a real bot.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log((await startFakeTelegram(8099)).url);
}
