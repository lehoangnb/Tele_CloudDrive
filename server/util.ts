import { randomBytes } from 'node:crypto';
import { badRequest } from './errors.ts';

export const newId = () => randomBytes(12).toString('base64url');
export const now = () => Date.now();

/** Lower-cased, diacritics removed, so "bao cao" finds "Báo cáo". */
export function foldText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

export function cleanName(input: unknown): string {
  if (typeof input !== 'string') throw badRequest('invalid_name');
  const name = input.normalize('NFC').trim();
  if (!name || name === '.' || name === '..' || Buffer.byteLength(name) > 255 || /[/\\\u0000-\u001f\u007f]/.test(name)) {
    throw badRequest('invalid_name');
  }
  return name;
}

/** Names from other systems may hold characters that archives and our own folders do not allow. */
export const safeName = (name: string) => name.replace(/[/\\\u0000-\u001f\u007f]/g, '_');

export function splitExt(name: string): [string, string] {
  const m = /^(.+?)((?:\.tar)?\.[A-Za-z0-9]{1,10})$/.exec(name);
  return m ? [m[1], m[2]] : [name, ''];
}

type Body = Record<string, unknown>;

export function asBody(body: unknown): Body {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest();
  return body as Body;
}

export function str(body: Body, key: string, max = 1000): string {
  const v = body[key];
  if (typeof v !== 'string' || v.length > max) throw badRequest('bad_request', { field: key });
  return v;
}

/** Enough to select everything in a large folder, and still within the size a request may have. */
const MAX_IDS = 50_000;
export function idList(body: Body, key = 'ids'): string[] {
  const v = body[key];
  if (!Array.isArray(v) || !v.length || v.length > MAX_IDS || v.some((x) => typeof x !== 'string')) {
    throw badRequest('bad_request', { field: key });
  }
  return [...new Set(v as string[])];
}

export function optInt(body: Body, key: string, min: number, max: number): number | null | undefined {
  const v = body[key];
  if (v === undefined || v === null) return v;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
    throw badRequest('bad_request', { field: key });
  }
  return v;
}

export function storageKind(v: unknown): 'local' | 'telegram' {
  if (v !== 'local' && v !== 'telegram') throw badRequest('bad_request', { field: 'storage' });
  return v;
}
