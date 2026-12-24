import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { decodePicture, type DecodeRequest } from './decode';
import { t } from './i18n';
import { IconButton, Opening } from './ui';

/** Shows HEIC photos and TIFF scans, which most browsers cannot open. */
export function Picture({ url, name, kind, onFail }: { url: string; name: string; kind: DecodeRequest['kind']; onFail: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const file = useRef<Promise<Blob> | null>(null);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [waiting, setWaiting] = useState(true);
  const [zoom, setZoom] = useState(false);

  useEffect(() => {
    const stop = new AbortController();
    setWaiting(true);
    file.current ??= fetch(url).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))));
    file.current
      .then((blob) => decodePicture(blob, kind, page, stop.signal))
      .then(({ bitmap, pages }) => {
        if (stop.signal.aborted) return bitmap.close();
        const el = canvas.current!;
        el.width = bitmap.width;
        el.height = bitmap.height;
        el.getContext('2d')!.drawImage(bitmap, 0, 0);
        bitmap.close();
        setPages(pages);
        setWaiting(false);
      })
      .catch((e) => {
        if (stop.signal.aborted) return;
        console.error(e);
        onFail();
      });
    return () => stop.abort();
  }, [url, kind, page]);

  return (
    <>
      <canvas ref={canvas} role="img" aria-label={name} width={0} height={0} className={zoom ? 'is-zoomed' : ''} onClick={() => setZoom(!zoom)} />
      {pages > 1 && (
        <div className="pager">
          <IconButton icon={ChevronLeft} label={t('previousPage')} disabled={page === 0} onClick={() => setPage(page - 1)} />
          <span aria-live="polite">{t('pageOf', { n: page + 1, m: pages })}</span>
          <IconButton icon={ChevronRight} label={t('nextPage')} disabled={page === pages - 1} onClick={() => setPage(page + 1)} />
        </div>
      )}
      {waiting && <Opening over />}
    </>
  );
}
