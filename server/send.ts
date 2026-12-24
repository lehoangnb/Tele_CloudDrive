import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { lookup } from 'mime-types';
import { ZipFile } from 'yazl';
import type { Ctx } from './context.ts';
import { ApiError, notFound } from './errors.ts';
import type { NodeRow } from './nodes.ts';
import { toApiError } from './telegram.ts';

const TEXT_LIKE = /^(text\/|application\/(json|javascript|xml|x-sh|x-yaml|yaml|sql|toml|x-httpd-php)|.+\+(json|xml)$)/;
const CODE_EXT = /\.(ts|tsx|jsx|vue|svelte|py|go|rs|c|h|cpp|hpp|cs|java|kt|swift|rb|php|sh|bat|ps1|ini|conf|cfg|env|log|toml|sql|lua|dart|gradle|properties|gitignore|srt|vtt)$/i;

export function mimeOf(name: string): string {
  if (CODE_EXT.test(name)) return 'text/plain';
  return lookup(name) || 'application/octet-stream';
}

/** Uploaded files share our origin, so anything a browser could execute is neutralised here. */
function inlineType(mime: string): string | null {
  if (mime === 'image/svg+xml' || mime === 'application/pdf') return mime;
  if (TEXT_LIKE.test(mime)) return 'text/plain; charset=utf-8';
  if (/^(image|video|audio)\/[\w.+-]+$/.test(mime)) return mime;
  return null;
}

export function disposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.normalize('NFD').replace(/[^\x20-\x7e]/g, '').replace(/["\\%]/g, '_') || 'file';
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  const m = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end || start >= size ? 'invalid' : { start, end };
}

export interface Source {
  etag: string;
  size: number;
  /** `signal` tells that nobody is waiting for the bytes any more. */
  open(start: number, end: number, signal?: AbortSignal): Promise<Readable>;
}

interface SendOptions {
  name: string;
  mime: string;
  download: boolean;
  ranges?: boolean;
}

function blobSource(ctx: Ctx, blobId: string | null): Source {
  const blob = blobId && ctx.storage.blob(blobId);
  if (!blob) throw notFound();
  return { etag: `"${blob.id}"`, size: blob.size, open: (start, end, signal) => ctx.storage.open(blob, start, end, signal) };
}

/** A file's bytes, wherever they are stored. */
export async function nodeSource(ctx: Ctx, node: NodeRow): Promise<Source> {
  if (!node.mount_id) return blobSource(ctx, node.blob_id);
  const file = await ctx.external.file(node);
  return { ...file, etag: `"${node.id}-${file.size}-${file.mtime}"` };
}

export async function sendBlob(ctx: Ctx, req: FastifyRequest, reply: FastifyReply, blobId: string | null, o: SendOptions) {
  return send(req, reply, blobSource(ctx, blobId), o);
}

export async function sendNode(ctx: Ctx, req: FastifyRequest, reply: FastifyReply, node: NodeRow, o: Omit<SendOptions, 'name' | 'mime'>) {
  return send(req, reply, await nodeSource(ctx, node), { ...o, name: node.name, mime: node.mime });
}

async function send(req: FastifyRequest, reply: FastifyReply, file: Source, o: SendOptions) {
  const type = inlineType(o.mime);
  const { etag, size } = file;
  reply
    .header('etag', etag)
    .header('cache-control', 'private, no-cache')
    .header('content-type', type ?? 'application/octet-stream')
    .header('content-disposition', disposition(o.download || !type ? 'attachment' : 'inline', o.name));
  if (o.mime !== 'application/pdf') {
    reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'; sandbox");
  }
  if (o.ranges !== false) {
    reply.header('accept-ranges', 'bytes');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
  }
  const ifRange = req.headers['if-range'];
  const range = o.ranges === false || (ifRange && ifRange !== etag) ? null : parseRange(req.headers.range, size);
  if (range === 'invalid') return reply.code(416).header('content-range', `bytes */${size}`).send();

  const { start, end } = range ?? { start: 0, end: size - 1 };
  if (range) reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
  reply.header('content-length', end - start + 1);
  if (req.method === 'HEAD') return reply.send();
  // Players that jump ahead hang up, often before the first byte is there.
  const gone = new AbortController();
  reply.raw.once('close', () => gone.abort());
  try {
    return await reply.send(await file.open(start, end, gone.signal));
  } catch (e) {
    if (gone.signal.aborted) throw new ApiError(499, 'aborted');
    for (const h of ['content-length', 'content-range', 'content-disposition', 'etag', 'accept-ranges']) reply.removeHeader(h);
    throw toApiError(e);
  }
}

/** Streams a store-only zip; file data is opened one entry at a time. */
export function sendZip(ctx: Ctx, reply: FastifyReply, entries: { path: string; node: NodeRow }[], name: string) {
  if (!entries.length) throw new ApiError(404, 'not_found');
  const zip = new ZipFile();
  const out = zip.outputStream as unknown as NodeJS.ReadableStream & { destroy(e?: Error): void };
  zip.on('error', (e: Error) => {
    ctx.log.warn(e, 'zip download failed');
    out.destroy(e);
  });
  for (const { path, node } of entries) {
    const mtime = new Date(node.updated_at);
    if (node.type === 'folder') zip.addEmptyDirectory(path, { mtime });
    else {
      zip.addReadStreamLazy(path, { mtime, compress: false, size: node.size }, (cb) => {
        ctx.external.content(node).then((c) => c.open()).then(
          (s) => {
            // A visitor closing the tab must also stop the file currently being read.
            reply.raw.once('close', () => s.destroy());
            cb(null, s);
          },
          (e) => cb(e, null as never),
        );
      });
    }
  }
  zip.end();
  return reply
    .header('content-type', 'application/zip')
    .header('cache-control', 'no-store')
    .header('content-disposition', disposition('attachment', `${name}.zip`))
    .send(out);
}
