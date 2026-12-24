export interface DecodeRequest {
  kind: 'heic' | 'tiff';
  data: ArrayBuffer;
  page: number;
}
export interface Decoded {
  bitmap: ImageBitmap;
  pages: number;
}

/** Pictures that need a decoder of our own in most browsers. */
export function rawKind(i: { name: string; mime: string }): DecodeRequest['kind'] | null {
  if (/^image\/hei[cf]/.test(i.mime) || /\.(heic|heif|hif)$/i.test(i.name)) return 'heic';
  return i.mime === 'image/tiff' || /\.tiff?$/i.test(i.name) ? 'tiff' : null;
}

export async function decodePicture(file: Blob, kind: DecodeRequest['kind'], page = 0, stop?: AbortSignal): Promise<Decoded> {
  if (kind === 'heic') {
    // Safari opens these itself, and faster.
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (bitmap) return { bitmap, pages: 1 };
  }
  const data = await file.arrayBuffer();
  stop?.throwIfAborted();
  const worker = new Worker(new URL('./decode.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<Decoded>((resolve, reject) => {
      stop?.addEventListener('abort', () => reject(stop.reason));
      worker.onerror = () => reject(new Error('decoder failed'));
      worker.onmessage = (e: MessageEvent<Decoded | { error: string }>) => ('error' in e.data ? reject(new Error(e.data.error)) : resolve(e.data));
      worker.postMessage({ kind, data, page } satisfies DecodeRequest, [data]);
    });
  } finally {
    // The decoder can hold hundreds of megabytes, which only ending the worker gives back.
    worker.terminate();
  }
}
