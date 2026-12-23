const SIZE = 480;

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
    if (!file.type.startsWith('image/') || file.type === 'image/svg+xml' || file.size > 60 * 1024 * 1024) return null;
    const bmp = await createImageBitmap(file);
    const out = await draw(bmp, bmp.width, bmp.height);
    bmp.close();
    return out;
  } catch {
    return null;
  }
}
