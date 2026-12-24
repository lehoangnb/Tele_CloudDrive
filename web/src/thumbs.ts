import { api, fileUrl } from './api';
import { decodePicture, rawKind } from './decode';
import type { Listed } from './ItemList';

const SIZE = 480;
const LAZY_LIMIT = 20 * 1024 * 1024;

/**
 * Pictures that arrived without passing through a browser have no preview until someone who may add one sees them.
 * The same goes for HEIC and TIFF files uploaded before the app could read them.
 */
export const lacksThumb = (i: Listed) =>
  (!!i.external || !!rawKind(i)) && !i.thumb && !i.trashedAt && (i.role === 'owner' || i.role === 'editor') &&
  (i.mime.startsWith('image/') || !!rawKind(i)) && i.mime !== 'image/svg+xml' && i.size > 0 && i.size <= LAZY_LIMIT;

const made = new Map<string, Promise<string | null>>();
const waiting: (() => void)[] = [];
let busy = 0;

/** Draws a missing preview, stores it on the server and returns an address to show right away. */
export function lazyThumb(item: Listed): Promise<string | null> {
  const key = `${item.id} ${item.updatedAt}`;
  let job = made.get(key);
  if (!job) {
    job = drawLater(item).catch(() => null);
    made.set(key, job);
  }
  return job;
}

async function drawLater(item: Listed): Promise<string | null> {
  if (busy >= 2) await new Promise<void>((go) => waiting.push(go));
  busy++;
  try {
    const res = await fetch(fileUrl(item.id));
    if (!res.ok) return null;
    const thumb = await makeThumb(new File([await res.blob()], item.name, { type: item.mime }));
    if (!thumb) return null;
    await api('PUT', `/api/files/${item.id}/thumb`, thumb);
    return URL.createObjectURL(thumb);
  } finally {
    busy--;
    // The latest first: whoever scrolls quickly is no longer looking at what came before.
    waiting.pop()?.();
  }
}

function draw(source: CanvasImageSource, w: number, h: number): Promise<Blob | null> {
  const scale = Math.min(1, SIZE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((r) => canvas.toBlob(r, 'image/webp', 0.8));
}

async function fromVideo(file: Blob): Promise<Blob | null> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.playsInline = true;
  try {
    await new Promise<void>((resolve, reject) => {
      setTimeout(() => reject(new Error('timeout')), 10_000);
      video.onerror = () => reject(new Error('unsupported'));
      video.onloadeddata = () => {
        video.onseeked = () => resolve();
        video.currentTime = Math.min(1, (video.duration || 0) / 3);
      };
      video.src = url;
    });
    return await draw(video, video.videoWidth, video.videoHeight);
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** Small preview made in the browser. Returns null for anything it cannot decode. */
export async function makeThumb(file: File): Promise<Blob | null> {
  try {
    if (file.type.startsWith('video/')) return await fromVideo(file);
    // Windows knows no type for these, so their name counts too.
    const raw = rawKind({ name: file.name, mime: file.type });
    if ((!raw && !file.type.startsWith('image/')) || file.type === 'image/svg+xml' || file.size > 60 * 1024 * 1024) return null;
    const bmp = raw ? (await decodePicture(file, raw)).bitmap : await createImageBitmap(file);
    const out = await draw(bmp, bmp.width, bmp.height);
    bmp.close();
    return out;
  } catch {
    return null;
  }
}
