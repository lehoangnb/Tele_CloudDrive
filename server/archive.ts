import { addAbortSignal, pipeline, type Readable } from 'node:stream';
import { createGunzip, createZstdDecompress } from 'node:zlib';
import { ApiError } from './errors.ts';
import { crcMatches, unpackLzma } from './lzma.ts';
import { mimeOf, type Source } from './send.ts';
import { toApiError } from './telegram.ts';

/** Lists what is inside an archive by reading only its headers where the format allows it. Nothing is ever extracted. */

const MAX_ENTRIES = 20_000;
/** Compressed tars have no list, so finding every name means reading all of it. */
const TIME_LIMIT = 15_000;
/** Largest file list of a 7z archive, which has to be unpacked in memory. */
const MAX_LIST = 32 * 1024 * 1024;
const MAX_HEADER = 2 * 1024 * 1024;

export interface ArchiveEntry {
  /** Separated by "/", without one at either end. */
  path: string;
  dir: boolean;
  mime: string;
  /** Null when the archive does not say. */
  size: number | null;
  /** Milliseconds, or a local time without a zone, which is all some formats store. */
  mtime: number | string | null;
}

export interface ArchiveListing {
  entries: ArchiveEntry[];
  /** Entries may be missing: too many, too slow to read, a file cut short or one piece of a split archive. */
  truncated: boolean;
  /** The contents need a password, though the names do not. */
  encrypted: boolean;
}

const damaged = () => new ApiError(422, 'archive_damaged');
const unsupported = () => new ApiError(415, 'archive_unsupported');
const locked = () => new ApiError(422, 'archive_encrypted');

const recent = new Map<string, Promise<ArchiveListing>>();

export async function listArchive(name: string, src: Source, timeLimit = TIME_LIMIT): Promise<ArchiveListing> {
  // The name matters too: it is all a lone .gz says about its content.
  const key = `${src.etag} ${name}`;
  const known = recent.get(key);
  if (known) return known;
  const stop = new AbortController();
  const job = scan(name, src, stop, timeLimit);
  recent.set(key, job);
  if (recent.size > 20) recent.delete(recent.keys().next().value!);
  const forget = () => void (recent.get(key) === job && recent.delete(key));
  // Trying again after running out of time may get further, as parts from Telegram are kept on disk.
  job.then(() => stop.signal.aborted && forget(), forget);
  return job;
}

async function scan(name: string, src: Source, stop: AbortController, timeLimit: number): Promise<ArchiveListing> {
  const found = new Found();
  let timer: NodeJS.Timeout;
  const timeUp = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      found.truncated = true;
      stop.abort();
      resolve();
    }, timeLimit);
  });
  const work = read(name, new Reader(src, stop.signal), found).catch((e) => {
    if (e === FULL || stop.signal.aborted) return;
    const code = String((e as NodeJS.ErrnoException).code);
    throw e instanceof RangeError || /^(Z_|ZSTD_)/.test(code) ? damaged() : toApiError(e);
  });
  try {
    await Promise.race([work, timeUp]);
  } finally {
    clearTimeout(timer!);
  }
  return { entries: found.entries.slice(), truncated: found.truncated, encrypted: found.encrypted };
}

async function read(name: string, r: Reader, found: Found) {
  const head = await r.bytes(Math.min(512, r.size), 0);
  const magic = head.toString('latin1', 0, 8);
  if (/^PK(\x03\x04|\x05\x06|\x07\x08)/.test(magic)) return zip(r, found);
  if (magic === 'Rar!\x1a\x07\x01\x00') return rar5(r, found);
  if (magic.startsWith('Rar!\x1a\x07\x00')) return rar4(r, found);
  if (magic.startsWith('7z\xbc\xaf\x27\x1c')) return sevenZip(r, found);
  if (magic.startsWith('\x1f\x8b')) return compressed(name, r, createGunzip({ chunkSize: 256 * 1024 }), found);
  if (magic.startsWith('\x28\xb5\x2f\xfd')) return compressed(name, r, createZstdDecompress({ chunkSize: 256 * 1024 }), found);
  if (isTar(head) || (head.length === 512 && isBlank(head) && /\.tar$/i.test(name))) {
    r.pos = 512;
    return tar(head, { take: async (n) => (r.pos + n > r.size ? null : r.bytes(n)), skip: async (n) => void (r.pos += n) }, found);
  }
  throw unsupported();
}

// ---- helpers ----

const FULL = new Error('enough entries');

class Found {
  entries: ArchiveEntry[] = [];
  truncated = false;
  encrypted = false;

  add(raw: string, dir: boolean, size: number | null, mtime: ArchiveEntry['mtime']) {
    const path = raw.split('/').filter((p) => p && p !== '.').join('/');
    if (!path) return;
    if (this.entries.length >= MAX_ENTRIES) {
      this.truncated = true;
      throw FULL;
    }
    this.entries.push({ path, dir, mime: dir ? '' : mimeOf(path.slice(path.lastIndexOf('/') + 1)), size: dir ? 0 : size, mtime });
  }
}

/** Reads small pieces anywhere in a file, fetching ahead while they follow one another. */
class Reader {
  pos = 0;
  readonly src: Source;
  readonly signal: AbortSignal;
  private at = 0;
  private held: Buffer = Buffer.alloc(0);
  constructor(src: Source, signal: AbortSignal) {
    this.src = src;
    this.signal = signal;
  }
  get size() {
    return this.src.size;
  }

  async bytes(n: number, at = this.pos): Promise<Buffer> {
    if (at < 0 || at + n > this.size) throw damaged();
    if (at < this.at || at + n > this.at + this.held.length) {
      const next = at >= this.at && at <= this.at + this.held.length;
      const end = Math.min(this.size, at + Math.max(n, next ? 64 * 1024 : 8 * 1024));
      const parts: Buffer[] = [];
      for await (const part of await this.stream(at, end - 1)) parts.push(part);
      this.held = Buffer.concat(parts);
      this.at = at;
      if (this.held.length < n) throw damaged();
    }
    this.pos = at + n;
    return this.held.subarray(at - this.at, at - this.at + n);
  }

  async stream(start: number, end: number): Promise<Readable> {
    this.signal.throwIfAborted();
    return addAbortSignal(this.signal, await this.src.open(start, end));
  }
}

/** Walks through bytes in memory. Reading past the end throws a RangeError. */
class Cursor {
  pos = 0;
  readonly buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
  }
  u8() {
    return this.buf.readUInt8(this.pos++);
  }
  u32() {
    return this.buf.readUInt32LE((this.pos += 4) - 4);
  }
  u64() {
    return u64(this.buf, (this.pos += 8) - 8);
  }
  bytes(n: number) {
    if (this.pos + n > this.buf.length) throw damaged();
    return this.buf.subarray(this.pos, (this.pos += n));
  }
  /** RAR 5: seven bits per byte, lowest first. */
  vint() {
    let v = 0;
    for (let scale = 1; ; scale *= 128) {
      const b = this.u8();
      v += (b & 127) * scale;
      if (!(b & 128)) return whole(v);
      if (scale > 2 ** 63) throw damaged();
    }
  }
  /** 7z: the leading ones of the first byte tell how many more follow. */
  num() {
    const first = this.u8();
    let v = 0;
    for (let i = 0, mask = 128; i < 8; i++, mask >>= 1) {
      if (!(first & mask)) return whole(v + (first & (mask - 1)) * 2 ** (8 * i));
      v += this.u8() * 2 ** (8 * i);
    }
    return whole(v);
  }
}

function whole(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw damaged();
  return n;
}
const u64 = (b: Buffer, at: number) => whole(Number(b.readBigUInt64LE(at)));

/** Windows time: 100 ns steps since 1601. */
const fileTime = (b: Buffer, at: number) => Number(b.readBigUInt64LE(at) / 10_000n) - 11_644_473_600_000;

function dosTime(date: number, time: number): string | null {
  if (!date) return null;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${1980 + (date >> 9)}-${two((date >> 5) & 15)}-${two(date & 31)}T${two(time >> 11)}:${two((time >> 5) & 63)}:${two((time & 31) * 2)}`;
}

const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** Old tools do not say how names are encoded: nearly always UTF-8, or else the DOS code page. */
function text(b: Buffer): string {
  try {
    return strictUtf8.decode(b);
  } catch {
    return Array.from(b, (c) => (c < 128 ? String.fromCharCode(c) : CP437[c - 128])).join('');
  }
}

// ---- zip ----

async function zip(r: Reader, found: Found) {
  const tailSize = Math.min(r.size, 22 + 0xffff);
  const tail = await r.bytes(tailSize, r.size - tailSize);
  let i = tail.length - 22;
  while (i >= 0 && !(tail.readUInt32LE(i) === 0x06054b50 && tail.readUInt16LE(i + 20) <= tail.length - i - 22)) i--;
  if (i < 0) throw damaged();
  const disk = tail.readUInt16LE(i + 4);
  // The last piece of a split archive; the others are separate files.
  if (disk !== 0 && disk !== 0xffff) throw unsupported();
  let end = r.size - tailSize + i;
  let size = tail.readUInt32LE(i + 12);
  let start = tail.readUInt32LE(i + 16);
  if (i >= 20 && tail.readUInt32LE(i - 20) === 0x07064b50) {
    end = u64(tail, i - 12);
    const big = await r.bytes(56, end);
    if (big.readUInt32LE(0) !== 0x06064b50) throw damaged();
    size = u64(big, 40);
    start = u64(big, 48);
  }
  if (!size) return;
  // Something put in front of the archive, such as an unpacker, shifts every offset.
  if ((await r.bytes(4, start)).readUInt32LE(0) !== 0x02014b50) start = end - size;

  r.pos = start;
  while (r.pos < start + size) {
    const h = await r.bytes(46);
    if (h.readUInt32LE(0) !== 0x02014b50) throw damaged();
    const nameSize = h.readUInt16LE(28);
    const extraSize = h.readUInt16LE(30);
    const rest = await r.bytes(nameSize + extraSize + h.readUInt16LE(32));
    let name = text(rest.subarray(0, nameSize));
    let bytes = h.readUInt32LE(24);
    let mtime: ArchiveEntry['mtime'] = dosTime(h.readUInt16LE(14), h.readUInt16LE(12));
    const extra = rest.subarray(nameSize, nameSize + extraSize);
    for (let at = 0; at + 4 <= extra.length; ) {
      const id = extra.readUInt16LE(at);
      const x = extra.subarray(at + 4, at + 4 + extra.readUInt16LE(at + 2));
      if (id === 0x0001 && bytes === 0xffffffff && x.length >= 8) bytes = u64(x, 0);
      else if (id === 0x5455 && x.length >= 5 && x[0] & 1) mtime = x.readInt32LE(1) * 1000;
      else if (id === 0x000a && x.length >= 16 && x.readUInt16LE(4) === 1) mtime = fileTime(x, 8);
      else if (id === 0x7075 && x.length > 5) name = x.toString('utf8', 5);
      at += 4 + x.length;
    }
    // Some Windows tools write their own separator.
    name = name.replaceAll('\\', '/');
    if (h.readUInt16LE(8) & 1) found.encrypted = true;
    found.add(name, name.endsWith('/'), bytes, mtime);
  }
}

// ---- rar ----

async function rar5(r: Reader, found: Found) {
  r.pos = 8;
  while (r.pos < r.size) {
    const start = r.pos;
    const front = new Cursor(await r.bytes(Math.min(8, r.size - start)));
    front.pos = 4;
    const headSize = front.vint();
    if (!headSize || headSize > MAX_HEADER) throw damaged();
    const h = new Cursor(await r.bytes(headSize, start + front.pos));
    const type = h.vint();
    const flags = h.vint();
    const extraSize = flags & 1 ? h.vint() : 0;
    const dataSize = flags & 2 ? h.vint() : 0;
    if (type === 4) throw locked();
    if (type === 5) return;
    // One piece of a split archive names only the files it holds.
    if (type === 1 && h.vint() & 1) found.truncated = true;
    if (type === 2) {
      const fileFlags = h.vint();
      const size = h.vint();
      h.vint(); // attributes
      let mtime = fileFlags & 2 ? h.u32() * 1000 : null;
      if (fileFlags & 4) h.u32(); // checksum
      h.vint(); // compression
      h.vint(); // system
      const name = h.bytes(h.vint()).toString('utf8');
      h.pos = Math.max(h.pos, headSize - extraSize);
      while (h.pos < headSize) {
        const x = new Cursor(h.bytes(h.vint()));
        const id = x.vint();
        if (id === 1) found.encrypted = true;
        if (id === 3) {
          const has = x.vint();
          if (has & 2) mtime = has & 1 ? x.u32() * 1000 : fileTime(x.bytes(8), 0);
        }
      }
      found.add(name, !!(fileFlags & 1), fileFlags & 8 ? null : size, mtime);
    }
    r.pos += dataSize;
  }
  if (r.pos > r.size) found.truncated = true;
}

async function rar4(r: Reader, found: Found) {
  r.pos = 7;
  while (r.pos < r.size) {
    const start = r.pos;
    const front = await r.bytes(7);
    const type = front[2];
    const flags = front.readUInt16LE(3);
    const headSize = front.readUInt16LE(5);
    if (headSize < 7) throw damaged();
    const h = await r.bytes(headSize, start);
    if (type === 0x73 && flags & 0x80) throw locked();
    if (type === 0x73 && flags & 1) found.truncated = true;
    if (type === 0x7b) return;
    let dataSize = flags & 0x8000 || type === 0x74 ? h.readUInt32LE(7) : 0;
    if (type === 0x74) {
      let size: number | null = h.readUInt32LE(11);
      const big = !!(flags & 0x100);
      if (big) {
        dataSize += h.readUInt32LE(32) * 2 ** 32;
        size += h.readUInt32LE(36) * 2 ** 32;
      }
      if (size % 2 ** 32 === 0xffffffff) size = null;
      const at = big ? 40 : 32;
      const raw = h.subarray(at, at + h.readUInt16LE(26));
      const name = flags & 0x200 ? rar4Name(raw) : text(raw);
      if (flags & 4) found.encrypted = true;
      found.add(name.replaceAll('\\', '/'), (flags & 0xe0) === 0xe0, size, dosTime(h.readUInt16LE(22), h.readUInt16LE(20)));
    }
    r.pos += dataSize;
  }
  if (r.pos > r.size) found.truncated = true;
}

/** A plain name, a zero, then the UTF-16 name written as differences from the plain one. */
function rar4Name(raw: Buffer): string {
  const zero = raw.indexOf(0);
  if (zero < 0) return text(raw);
  const plain = raw.subarray(0, zero);
  const c = new Cursor(raw.subarray(zero + 1));
  const out: number[] = [];
  const high = c.u8() << 8;
  let flags = 0;
  for (let bits = 0; c.pos < c.buf.length; ) {
    if (!bits) {
      flags = c.u8();
      bits = 8;
      if (c.pos >= c.buf.length) break;
    }
    bits -= 2;
    const how = (flags >> bits) & 3;
    if (how === 0) out.push(c.u8());
    else if (how === 1) out.push(c.u8() | high);
    else if (how === 2) out.push(c.u8() | (c.u8() << 8));
    else {
      const n = c.u8();
      const shift = n & 128 ? c.u8() : null;
      for (let i = (n & 127) + 2; i > 0; i--) {
        const from = plain[out.length] ?? 0;
        out.push(shift === null ? from : ((from + shift) & 255) | high);
      }
    }
  }
  return out.map((u) => String.fromCharCode(u)).join('');
}

// ---- 7z ----

interface Folder {
  coders: { id: string; props: Buffer }[];
  outputs: number;
  /** Which output is the unpacked data; the others feed further coders. */
  main: number;
  size: number;
  crc?: number;
}
interface Streams {
  packPos: number;
  packSizes: number[];
  folders: Folder[];
  sizes: number[];
}

const AES = '06f10701';

async function sevenZip(r: Reader, found: Found) {
  const h = await r.bytes(32, 0);
  const size = u64(h, 20);
  if (!size) return;
  if (size > MAX_LIST) return void (found.truncated = true);
  let list = await r.bytes(size, 32 + u64(h, 12));
  if (!crcMatches(list, h.readUInt32LE(28))) throw damaged();
  for (let depth = 0; list[0] === 0x17; depth++) {
    const c = new Cursor(list);
    c.pos = 1;
    const { packPos, packSizes, folders } = streamsInfo(c);
    const [folder] = folders;
    if (!folder || !packSizes.length || depth > 3) throw damaged();
    if (folder.coders.some((x) => x.id === AES)) throw locked();
    const [{ id, props }] = folder.coders;
    if (folder.coders.length > 1 || (id !== '030101' && id !== '00')) throw unsupported();
    if (folder.size > MAX_LIST || packSizes[0] > MAX_LIST) return void (found.truncated = true);
    const packed = await r.bytes(packSizes[0], 32 + packPos);
    list = id === '00' ? packed : await unpackLzma(props, packed, folder.size);
    if (!crcMatches(list, folder.crc)) throw damaged();
  }

  const c = new Cursor(list);
  if (c.u8() !== 1) throw damaged();
  let id = c.u8();
  if (id === 2) {
    while (c.num()) c.bytes(c.num());
    id = c.u8();
  }
  if (id === 3) {
    streamsInfo(c);
    id = c.u8();
  }
  let sizes: number[] = [];
  if (id === 4) {
    const main = streamsInfo(c);
    sizes = main.sizes;
    found.encrypted = main.folders.some((f) => f.coders.some((x) => x.id === AES));
    id = c.u8();
  }
  if (id === 5) sevenZipFiles(c, sizes, found);
}

function sevenZipFiles(c: Cursor, sizes: number[], found: Found) {
  const count = c.num();
  // Every name takes at least two bytes, so a larger number is made up.
  if (count > c.buf.length) throw damaged();
  let empty: boolean[] = [];
  let emptyFile: boolean[] = [];
  let names: Cursor | undefined;
  const times: (number | null)[] = [];
  for (let id = c.num(); id; id = c.num()) {
    const p = new Cursor(c.bytes(c.num()));
    if (id === 0x0e) empty = bits(p, count);
    else if (id === 0x0f) emptyFile = bits(p, empty.filter(Boolean).length);
    else if (id === 0x11) {
      if (p.u8()) throw unsupported();
      names = p;
    } else if (id === 0x14) {
      const known = p.u8() ? null : bits(p, count);
      if (p.u8()) throw unsupported();
      for (let i = 0; i < count; i++) times.push(!known || known[i] ? fileTime(p.bytes(8), 0) : null);
    }
  }
  if (!names) {
    if (count) throw damaged();
    return;
  }
  let [stream, blank] = [0, 0];
  for (let i = 0; i < count; i++) {
    const from = names.pos;
    while (names.buf.readUInt16LE(names.pos)) names.pos += 2;
    const name = names.buf.toString('utf16le', from, names.pos);
    names.pos += 2;
    const dir = !!empty[i] && !emptyFile[blank];
    if (empty[i]) blank++;
    found.add(name, dir, empty[i] ? 0 : (sizes[stream++] ?? null), times[i] ?? null);
  }
}

function bits(c: Cursor, n: number): boolean[] {
  const b = c.bytes(Math.ceil(n / 8));
  return Array.from({ length: n }, (_, i) => !!(b[i >> 3] & (128 >> (i & 7))));
}

function digests(c: Cursor, n: number): (number | undefined)[] {
  if (n > c.buf.length) throw damaged();
  const known = c.u8() ? null : bits(c, n);
  return Array.from({ length: n }, (_, i) => (!known || known[i] ? c.u32() : undefined));
}

function sevenZipFolder(c: Cursor): Folder {
  const coders: Folder['coders'] = [];
  let [inputs, outputs] = [0, 0];
  const count = c.num();
  if (!count || count > 32) throw damaged();
  for (let i = 0; i < count; i++) {
    const flags = c.u8();
    const id = c.bytes(flags & 15).toString('hex');
    inputs += flags & 16 ? c.num() : 1;
    outputs += flags & 16 ? c.num() : 1;
    coders.push({ id, props: flags & 32 ? c.bytes(c.num()) : Buffer.alloc(0) });
  }
  if (!outputs || inputs > 64 || outputs > 64) throw damaged();
  const bound = new Set<number>();
  for (let i = 0; i < outputs - 1; i++) {
    c.num();
    bound.add(c.num());
  }
  const packed = inputs - (outputs - 1);
  if (packed > 1) for (let i = 0; i < packed; i++) c.num();
  let main = 0;
  while (bound.has(main)) main++;
  return { coders, outputs, main, size: 0 };
}

function streamsInfo(c: Cursor): Streams {
  const s: Streams = { packPos: 0, packSizes: [], folders: [], sizes: [] };
  let split = false;
  for (let id = c.u8(); id; id = c.u8()) {
    if (id === 6) {
      s.packPos = c.num();
      const n = c.num();
      if (n > c.buf.length) throw damaged();
      for (let part = c.u8(); part; part = c.u8()) {
        if (part === 9) s.packSizes = Array.from({ length: n }, () => c.num());
        else if (part === 10) digests(c, n);
        else throw damaged();
      }
    } else if (id === 7) {
      if (c.u8() !== 11) throw damaged();
      const n = c.num();
      if (n > c.buf.length) throw damaged();
      if (c.u8()) throw unsupported();
      s.folders = Array.from({ length: n }, () => sevenZipFolder(c));
      for (let part = c.u8(); part; part = c.u8()) {
        if (part === 12) {
          for (const f of s.folders) {
            for (let i = 0; i < f.outputs; i++) {
              const size = c.num();
              if (i === f.main) f.size = size;
            }
          }
        } else if (part === 10) {
          digests(c, n).forEach((crc, i) => (s.folders[i].crc = crc));
        } else throw damaged();
      }
    } else if (id === 8) {
      split = true;
      s.sizes = subStreams(c, s.folders);
    } else throw damaged();
  }
  if (!split) s.sizes = s.folders.map((f) => f.size);
  return s;
}

/** Sizes of the files packed together in each folder. The last one is whatever remains. */
function subStreams(c: Cursor, folders: Folder[]): number[] {
  let id = c.u8();
  let counts = folders.map(() => 1);
  if (id === 13) {
    counts = folders.map(() => c.num());
    id = c.u8();
  }
  const sizes: number[] = [];
  folders.forEach((f, i) => {
    if (!counts[i]) return;
    let left = f.size;
    for (let n = 1; n < counts[i]; n++) {
      if (id !== 9) throw damaged();
      const size = c.num();
      sizes.push(size);
      left -= size;
    }
    sizes.push(whole(left));
  });
  if (id === 9) id = c.u8();
  for (; id; id = c.u8()) {
    if (id !== 10) throw damaged();
    digests(c, folders.reduce((sum, f, i) => sum + (counts[i] === 1 && f.crc !== undefined ? 0 : counts[i]), 0));
  }
  return sizes;
}

// ---- tar, alone or compressed ----

interface Feed {
  /** The next bytes, or null if there are not that many. */
  take(n: number): Promise<Buffer | null>;
  skip(n: number): Promise<void>;
}

async function compressed(name: string, r: Reader, unpack: ReturnType<typeof createGunzip>, found: Found) {
  const head = await r.bytes(Math.min(8, r.size), 0);
  const gzip = head[0] === 0x1f;
  // A gzip file ends with the size of its content, which wraps around at 4 GB.
  const wrapped = gzip && r.size >= 18 ? (await r.bytes(4, r.size - 4)).readUInt32LE(0) : null;
  const source = await r.stream(0, r.size - 1);
  addAbortSignal(r.signal, unpack);
  pipeline(source, unpack, () => {});
  try {
    const feed = streamFeed(unpack);
    const first = await feed.take(512);
    if (first && (isTar(first) || (isBlank(first) && /\.(tar\.\w+|tgz|tzst)$/i.test(name)))) return await tar(first, feed, found);
    const size = wrapped !== null && wrapped >= r.size * 0.9 - 64 ? wrapped : null;
    const mtime = gzip && head.length === 8 ? head.readUInt32LE(4) * 1000 || null : null;
    found.add(name.replace(/\.(gz|zst)$/i, '').replaceAll('/', '_') || name, false, size, mtime);
  } finally {
    unpack.destroy();
  }
}

function streamFeed(stream: Readable): Feed {
  const chunks = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let held: Buffer = Buffer.alloc(0);
  return {
    async take(n) {
      while (held.length < n) {
        const next = await chunks.next();
        if (next.done) return null;
        held = held.length ? Buffer.concat([held, next.value]) : next.value;
      }
      const out = held.subarray(0, n);
      held = held.subarray(n);
      return out;
    },
    async skip(n) {
      while (n > held.length) {
        n -= held.length;
        const next = await chunks.next();
        held = next.done ? Buffer.alloc(0) : next.value;
        if (next.done) return;
      }
      held = held.subarray(n);
    },
  };
}

const isBlank = (b: Buffer) => b.every((x) => x === 0);

const cString = (b: Buffer, at: number, n: number) => {
  const field = b.subarray(at, at + n);
  const zero = field.indexOf(0);
  return zero < 0 ? field : field.subarray(0, zero);
};

/** Octal text, or plain binary for numbers that do not fit. NaN if it is neither. */
function tarNumber(b: Buffer, at: number, n: number): number {
  if (b[at] === 0x80) return Number(BigInt(`0x${b.toString('hex', at + 1, at + n)}`));
  const s = cString(b, at, n).toString('latin1').trim();
  return /^[0-7]*$/.test(s) ? parseInt(s || '0', 8) : NaN;
}

function isTar(h: Buffer): boolean {
  if (h.length < 512 || isBlank(h)) return false;
  let sum = 8 * 32;
  for (let i = 0; i < 512; i++) if (i < 148 || i >= 156) sum += h[i];
  return tarNumber(h, 148, 8) === sum;
}

async function tar(first: Buffer, feed: Feed, found: Found) {
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  for (let h: Buffer | null = first; h; h = await feed.take(512)) {
    if (!isTar(h)) {
      if (isBlank(h)) return;
      throw damaged();
    }
    const type = String.fromCharCode(h[156]);
    // Links, folders and devices carry no data, whatever size they claim.
    const stored = /[1-6]/.test(type) ? 0 : whole(pax.size ? Number(pax.size) : tarNumber(h, 124, 12));
    const padded = Math.ceil(stored / 512) * 512;
    if (type === 'x' || type === 'L') {
      if (stored > MAX_HEADER) throw damaged();
      const data = await feed.take(padded);
      if (!data) throw damaged();
      if (type === 'x') pax = paxRecords(data.subarray(0, stored));
      else longName = text(cString(data, 0, stored));
      continue;
    }
    let size: number | null = stored;
    if (type === 'S') {
      size = tarNumber(h, 483, 12);
      for (let more = h[482]; more; ) {
        const map = await feed.take(512);
        if (!map) throw damaged();
        more = map[504];
      }
    }
    await feed.skip(padded);
    if (/[gKVMN]/.test(type)) continue;

    const prefix = h.toString('latin1', 257, 263) === 'ustar\0' ? text(cString(h, 345, 155)) : '';
    const short = text(cString(h, 0, 100));
    const name: string = pax['GNU.sparse.name'] ?? pax.path ?? longName ?? (prefix ? `${prefix}/${short}` : short);
    const real = Number(pax['GNU.sparse.realsize'] ?? pax['GNU.sparse.size'] ?? size);
    const seconds = pax.mtime ? Number(pax.mtime) : tarNumber(h, 136, 12);
    found.add(name, type === '5' || name.endsWith('/'), Number.isSafeInteger(real) ? real : null, Number.isFinite(seconds) ? Math.round(seconds * 1000) : null);
    pax = {};
    longName = null;
  }
}

/** Lines of "length key=value", where the length counts the whole line in bytes. */
function paxRecords(b: Buffer): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (let at = 0; at < b.length; ) {
    const space = b.indexOf(32, at);
    const size = space < 0 ? NaN : Number(b.toString('latin1', at, space));
    if (!Number.isSafeInteger(size) || size <= space - at || at + size > b.length) throw damaged();
    const line = b.toString('utf8', space + 1, at + size - 1);
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
    at += size;
  }
  return out;
}
