/** Decodes pictures that browsers cannot show themselves, away from the page so it stays responsive. */
import type { Decoded, DecodeRequest } from './decode';

const MAX_PIXELS = 150e6;

self.onmessage = async (e: MessageEvent<DecodeRequest>) => {
  try {
    const out = await (e.data.kind === 'heic' ? heic : tiff)(e.data);
    self.postMessage(out, { transfer: [out.bitmap] });
  } catch (err) {
    self.postMessage({ error: String(err) });
  }
};

function checkSize(w: number, h: number) {
  if (!(w > 0 && h > 0 && w * h <= MAX_PIXELS)) throw new Error(`cannot show ${w} x ${h}`);
}

async function heic({ data }: DecodeRequest): Promise<Decoded> {
  const { default: load } = await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
  const images = new (await load()).HeifDecoder().decode(new Uint8Array(data));
  const image = images.find((i) => i.is_primary()) ?? images[0];
  if (!image) throw new Error('no picture inside');
  const [w, h] = [image.get_width(), image.get_height()];
  checkSize(w, h);
  const pixels = new ImageData(w, h);
  await new Promise<void>((resolve, reject) => image.display(pixels, (done) => (done ? resolve() : reject(new Error('cannot decode')))));
  return { bitmap: await createImageBitmap(pixels), pages: 1 };
}

async function tiff({ data, page }: DecodeRequest): Promise<Decoded> {
  const UTIF = await import('utif2');
  const tag = (d: (typeof all)[number], n: number) => (d[`t${n}`] as number[] | undefined)?.[0] ?? 0;
  const all = UTIF.decode(data);
  // Bit 0 of tag 254 marks a smaller copy of another page.
  const pages = all.filter((d) => tag(d, 256) && !(tag(d, 254) & 1));
  const dir = pages[page] ?? all[0];
  if (!dir) throw new Error('no picture inside');
  checkSize(tag(dir, 256), tag(dir, 257));
  UTIF.decodeImage(data, dir);
  const rgba = UTIF.toRGBA8(dir);
  const plain = await createImageBitmap(new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.length), dir.width, dir.height));
  return { bitmap: turn(plain, tag(dir, 274)), pages: Math.max(1, pages.length) };
}

/** Scanners and cameras may store a page sideways and only note which way is up. */
function turn(src: ImageBitmap, orientation: number): ImageBitmap {
  const [w, h] = [src.width, src.height];
  const m = ({ 2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h], 5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w] } as Record<number, number[]>)[orientation];
  if (!m) return src;
  const canvas = orientation > 4 ? new OffscreenCanvas(h, w) : new OffscreenCanvas(w, h);
  const g = canvas.getContext('2d')!;
  g.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
  g.drawImage(src, 0, 0);
  src.close();
  return canvas.transferToImageBitmap();
}
