import { setImmediate as breathe } from 'node:timers/promises';
import { crc32 } from 'node:zlib';

/** How much to unpack before letting other requests run. */
const SLICE = 256 * 1024;

const probs = (n: number) => new Uint16Array(n).fill(1024);

/** Raw LZMA stream, as 7-Zip uses for its file lists. Throws on damaged input. */
export async function unpackLzma(props: Buffer, input: Buffer, size: number): Promise<Buffer> {
  if (props.length < 5 || props[0] >= 225 || input.length < 5) throw new RangeError('bad LZMA properties');
  const lc = props[0] % 9;
  const lp = Math.floor(props[0] / 9) % 5;
  const pb = Math.floor(props[0] / 45);
  const out = Buffer.alloc(size);
  const rc = new RangeDecoder(input);

  const literal = probs(0x300 << (lc + lp));
  const isMatch = probs(12 << 4);
  const isRep = probs(12);
  const isRepG0 = probs(12);
  const isRepG1 = probs(12);
  const isRepG2 = probs(12);
  const isRep0Long = probs(12 << 4);
  const slots = probs(4 << 6);
  const special = probs(128);
  const align = probs(16);
  const matchLen = new LengthDecoder();
  const repLen = new LengthDecoder();

  let at = 0;
  let state = 0;
  let [rep0, rep1, rep2, rep3] = [0, 0, 0, 0];
  let pause = SLICE;
  while (at < size) {
    if (rc.pos > input.length) throw new RangeError('LZMA data ends early');
    if (at >= pause) {
      pause = at + SLICE;
      await breathe();
    }
    const posState = at & ((1 << pb) - 1);
    if (!rc.bit(isMatch, (state << 4) | posState)) {
      const prev = at ? out[at - 1] : 0;
      const base = 0x300 * (((at & ((1 << lp) - 1)) << lc) | (prev >> (8 - lc)));
      let symbol = 1;
      if (state >= 7) {
        let match = out[at - rep0 - 1];
        while (symbol < 0x100) {
          const expected = (match >> 7) & 1;
          match <<= 1;
          const bit = rc.bit(literal, base + ((1 + expected) << 8) + symbol);
          symbol = (symbol << 1) | bit;
          if (bit !== expected) break;
        }
      }
      while (symbol < 0x100) symbol = (symbol << 1) | rc.bit(literal, base + symbol);
      out[at++] = symbol;
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      continue;
    }

    let length: number;
    if (rc.bit(isRep, state)) {
      if (!rc.bit(isRepG0, state)) {
        if (!rc.bit(isRep0Long, (state << 4) | posState)) {
          if (rep0 >= at) throw new RangeError('bad LZMA distance');
          state = state < 7 ? 9 : 11;
          out[at] = out[at - rep0 - 1];
          at++;
          continue;
        }
      } else if (!rc.bit(isRepG1, state)) {
        [rep0, rep1] = [rep1, rep0];
      } else if (!rc.bit(isRepG2, state)) {
        [rep0, rep1, rep2] = [rep2, rep0, rep1];
      } else {
        [rep0, rep1, rep2, rep3] = [rep3, rep0, rep1, rep2];
      }
      length = repLen.read(rc, posState);
      state = state < 7 ? 8 : 11;
    } else {
      [rep1, rep2, rep3] = [rep0, rep1, rep2];
      length = matchLen.read(rc, posState);
      state = state < 7 ? 7 : 10;
      const slot = rc.tree(slots, Math.min(length, 3) << 6, 6);
      if (slot < 4) rep0 = slot;
      else {
        const bits = (slot >> 1) - 1;
        const base = (2 | (slot & 1)) * 2 ** bits;
        rep0 = slot < 14 ? base + rc.reverse(special, base - slot, bits) : base + rc.direct(bits - 4) * 16 + rc.reverse(align, 0, 4);
      }
      if (rep0 === 0xffffffff) break;
    }
    if (rep0 >= at) throw new RangeError('bad LZMA distance');
    for (let end = Math.min(size, at + length + 2); at < end; at++) out[at] = out[at - rep0 - 1];
  }
  if (at < size) throw new RangeError('LZMA data ends early');
  return out;
}

export const crcMatches = (data: Buffer, crc: number | undefined) => crc === undefined || crc32(data) === crc;

class RangeDecoder {
  pos = 5;
  private input: Buffer;
  private range = 0xffffffff;
  private code: number;
  constructor(input: Buffer) {
    this.input = input;
    this.code = input.readUInt32BE(1);
  }

  private normalize() {
    if (this.range < 0x1000000) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.input[this.pos++]) >>> 0;
    }
  }

  bit(p: Uint16Array, i: number): number {
    const v = p[i];
    const bound = (this.range >>> 11) * v;
    let bit = 0;
    if (this.code < bound) {
      this.range = bound;
      p[i] = v + ((2048 - v) >> 5);
    } else {
      this.range -= bound;
      this.code -= bound;
      p[i] = v - (v >> 5);
      bit = 1;
    }
    this.normalize();
    return bit;
  }

  direct(bits: number): number {
    let v = 0;
    while (bits--) {
      this.range >>>= 1;
      const bit = this.code >= this.range ? 1 : 0;
      if (bit) this.code -= this.range;
      this.normalize();
      v = v * 2 + bit;
    }
    return v;
  }

  tree(p: Uint16Array, base: number, bits: number): number {
    let m = 1;
    for (let i = 0; i < bits; i++) m = (m << 1) | this.bit(p, base + m);
    return m - (1 << bits);
  }

  reverse(p: Uint16Array, base: number, bits: number): number {
    let m = 1;
    let v = 0;
    for (let i = 0; i < bits; i++) {
      const bit = this.bit(p, base + m);
      m = (m << 1) | bit;
      v |= bit << i;
    }
    return v;
  }
}

class LengthDecoder {
  private choice = probs(2);
  private low = probs(16 << 3);
  private mid = probs(16 << 3);
  private high = probs(256);

  read(rc: RangeDecoder, posState: number): number {
    if (!rc.bit(this.choice, 0)) return rc.tree(this.low, posState << 3, 3);
    if (!rc.bit(this.choice, 1)) return 8 + rc.tree(this.mid, posState << 3, 3);
    return 16 + rc.tree(this.high, 0, 8);
  }
}
