import { createCipheriv, createDecipheriv, randomBytes, type CipherGCM } from 'node:crypto';

/*
 * Files sent whole over MTProto are read back in slices, so they cannot be sealed as one block. Each stored MiB is
 * sealed on its own instead: AES-256-GCM with the piece's key, the piece's nonce combined with the segment's number,
 * and the tag at the end of the segment. Segments therefore cannot be swapped, and one is all it takes to start reading.
 */
export const SEGMENT = 1024 * 1024;
const TAG = 16;

/** Bytes of the file that one stored segment holds. */
export const segmentData = (encrypted: boolean) => (encrypted ? SEGMENT - TAG : SEGMENT);

export const storedSize = (size: number, encrypted: boolean) => (encrypted ? size + TAG * Math.ceil(size / segmentData(true)) : size);

function nonce(key: Buffer, segment: number): Buffer {
  const n = Buffer.from(key.subarray(32, 44));
  n.writeUInt32BE((n.readUInt32BE(8) ^ segment) >>> 0, 8);
  return n;
}

/** Seals `size` bytes that arrive in portions of any length. */
export class Sealer {
  /** 32 bytes of key followed by a 12-byte nonce, unique per piece. */
  readonly key = randomBytes(44);
  private left: number;
  private segment = 0;
  private filled = 0;
  private cipher: CipherGCM | null = null;

  constructor(size: number) {
    this.left = size;
  }

  push(data: Buffer): Buffer {
    const out: Buffer[] = [];
    while (data.length) {
      this.cipher ??= createCipheriv('aes-256-gcm', this.key.subarray(0, 32), nonce(this.key, this.segment));
      const part = data.subarray(0, segmentData(true) - this.filled);
      if (part.length > this.left) throw new Error('More data than announced');
      data = data.subarray(part.length);
      out.push(this.cipher.update(part));
      this.filled += part.length;
      this.left -= part.length;
      if (this.filled === segmentData(true) || !this.left) {
        out.push(this.cipher.final(), this.cipher.getAuthTag());
        this.cipher = null;
        this.filled = 0;
        this.segment++;
      }
    }
    return Buffer.concat(out);
  }
}

/** Opens consecutive sealed segments, the first of which has the number `first`. */
export function openSegments(stored: Buffer, key: Uint8Array, first: number): Buffer {
  const k = Buffer.from(key);
  const out: Buffer[] = [];
  for (let at = 0, n = first; at < stored.length; at += SEGMENT, n++) {
    const part = stored.subarray(at, at + SEGMENT);
    const d = createDecipheriv('aes-256-gcm', k.subarray(0, 32), nonce(k, n), { authTagLength: TAG });
    d.setAuthTag(part.subarray(part.length - TAG));
    out.push(d.update(part.subarray(0, part.length - TAG)), d.final());
  }
  return Buffer.concat(out);
}
