import { useEffect, useRef, useState } from 'react';
import type { WorkBook, WorkSheet } from 'xlsx';
import { t } from './i18n';
import { Button } from './ui';

interface Props {
  kind: 'word' | 'sheet' | 'slides';
  url: string;
  onFail: () => void;
}

/** Everything is rendered in the browser; documents are never sent to an outside service. */
export default function Office({ kind, url, onFail }: Props) {
  const [data, setData] = useState<ArrayBuffer | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    fetch(url, { signal: stop.signal })
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setData, () => stop.signal.aborted || onFail());
    return () => stop.abort();
  }, [url]);
  if (!data) return <p className="stage-note">{t('loading')}</p>;
  if (kind === 'sheet') return <Sheets data={data} onFail={onFail} />;
  return <Pages data={data} kind={kind} onFail={onFail} />;
}

/** Documents are untrusted: keep web and mail links, open them elsewhere, and disarm everything else. */
function disarmLinks(e: Event) {
  const a = e.composedPath().find((n): n is Element => n instanceof Element && n.localName === 'a');
  if (!a) return;
  const href = a.getAttribute('href') ?? a.getAttribute('xlink:href') ?? '';
  if (href.startsWith('#')) return;
  e.preventDefault();
  if (/^(https?:\/\/|mailto:)/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
}

function Pages({ data, kind, onFail }: { data: ArrayBuffer; kind: 'word' | 'slides'; onFail: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const el = host.current!;
    let live = true;
    let cleanup = () => {};
    const box = document.createElement('div');
    el.replaceChildren(box);
    (async () => {
      if (kind === 'word') {
        // A shadow root keeps the document's styles away from the app.
        const root = box.attachShadow({ mode: 'open' });
        const [styles, body] = [document.createElement('div'), document.createElement('div')];
        const own = document.createElement('style');
        own.textContent = `:host { color-scheme: light; }
          .docx-wrapper { background: none !important; padding: 4px 0 24px !important; }
          .docx-wrapper > section.docx { color: #000; box-shadow: none !important; margin-bottom: 14px !important; }`;
        root.append(styles, own, body);
        const { renderAsync } = await import('docx-preview');
        await renderAsync(data, body, styles, { renderAltChunks: false, useBase64URL: true, ignoreLastRenderedPageBreak: false });
        const fit = () => {
          const page = body.querySelector<HTMLElement>('section.docx');
          if (page) body.style.zoom = String(Math.min(1, el.clientWidth / (page.offsetWidth || 1)));
        };
        fit();
        const watch = new ResizeObserver(fit);
        watch.observe(el);
        cleanup = () => watch.disconnect();
      } else {
        const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = await import('@aiden0z/pptx-renderer');
        if (!live) return;
        const viewer = await PptxViewer.open(data, box, {
          zipLimits: RECOMMENDED_ZIP_LIMITS,
          pdfjs: false,
          lazySlides: true,
          lazyMedia: true,
          scrollContainer: el,
          listOptions: { windowed: true, initialSlides: 3, batchSize: 3 },
        });
        cleanup = () => viewer.destroy();
      }
      if (live) setReady(true);
      else cleanup();
    })().catch((e) => {
      console.error(e);
      if (live) onFail();
    });
    return () => {
      live = false;
      cleanup();
    };
  }, [data, kind]);
  return (
    <div className="office">
      {!ready && <p className="stage-note office-wait">{t('loading')}</p>}
      <div ref={host} className={`office-pages is-${kind}`} tabIndex={0} onClickCapture={(e) => disarmLinks(e.nativeEvent)} />
    </div>
  );
}

// ---- spreadsheets ----

const ROWS = 500;
const MAX_COLS = 200;
type Xlsx = typeof import('xlsx');

function Sheets({ data, onFail }: { data: ArrayBuffer; onFail: () => void }) {
  const [book, setBook] = useState<{ xlsx: Xlsx; wb: WorkBook } | null>(null);
  const [active, setActive] = useState(0);
  useEffect(() => {
    let live = true;
    import('xlsx')
      .then((xlsx) => {
        // Formulas and macros are ignored; cells show the values saved in the file.
        const wb = xlsx.read(data, { dense: true, cellStyles: true, cellFormula: false, cellHTML: false, sheetRows: 20_000 });
        if (live) setBook({ xlsx, wb });
      })
      .catch((e) => {
        console.error(e);
        if (live) onFail();
      });
    return () => void (live = false);
  }, [data]);
  if (!book) return <p className="stage-note">{t('loading')}</p>;
  const { xlsx, wb } = book;
  const names = wb.SheetNames.filter((_, i) => !wb.Workbook?.Sheets?.[i]?.Hidden);
  const name = names[active] ?? wb.SheetNames[0];
  return (
    <div className="paper sheet">
      <Sheet key={name} ws={wb.Sheets[name]} xlsx={xlsx} />
      {names.length > 1 && (
        <div className="sheet-tabs" role="tablist">
          {names.map((n, i) => <button key={n} role="tab" aria-selected={i === active} onClick={() => setActive(i)}>{n}</button>)}
        </div>
      )}
    </div>
  );
}

function Sheet({ ws, xlsx }: { ws: WorkSheet; xlsx: Xlsx }) {
  const [limit, setLimit] = useState(ROWS);
  if (!ws?.['!ref']) return <p className="sheet-empty">{t('sheetEmpty')}</p>;
  const range = xlsx.utils.decode_range(ws['!ref']);
  const lastCol = Math.min(range.e.c, MAX_COLS - 1);
  const lastRow = Math.min(range.e.r, limit - 1);
  const cols = Array.from({ length: lastCol + 1 }, (_, c) => c).filter((c) => !ws['!cols']?.[c]?.hidden);

  const spans = new Map<string, { rowSpan: number; colSpan: number }>();
  const covered = new Set<string>();
  for (const m of ws['!merges'] ?? []) {
    if (m.s.r > lastRow || m.s.c > lastCol) continue;
    const end = { r: Math.min(m.e.r, lastRow), c: Math.min(m.e.c, lastCol) };
    spans.set(`${m.s.r},${m.s.c}`, { rowSpan: end.r - m.s.r + 1, colSpan: cols.filter((c) => c >= m.s.c && c <= end.c).length || 1 });
    for (let r = m.s.r; r <= end.r; r++) for (let c = m.s.c; c <= end.c; c++) if (r !== m.s.r || c !== m.s.c) covered.add(`${r},${c}`);
  }
  const rows = ws['!data'] ?? [];
  return (
    <div className="sheet-scroll" tabIndex={0}>
      <table>
        <colgroup>
          <col style={{ width: 52 }} />
          {cols.map((c) => <col key={c} style={{ width: Math.min(480, Math.max(36, ws['!cols']?.[c]?.wpx ?? 88)) }} />)}
        </colgroup>
        <thead><tr><th />{cols.map((c) => <th key={c}>{xlsx.utils.encode_col(c)}</th>)}</tr></thead>
        <tbody>
          {Array.from({ length: lastRow + 1 }, (_, r) =>
            ws['!rows']?.[r]?.hidden ? null : (
              <tr key={r}>
                <th>{r + 1}</th>
                {cols.map((c) => {
                  const at = `${r},${c}`;
                  if (covered.has(at)) return null;
                  const cell = rows[r]?.[c];
                  const text = cell ? (cell.w ?? (cell.v == null ? '' : String(cell.v))) : '';
                  return <td key={c} {...spans.get(at)} className={cell?.t === 'n' || cell?.t === 'd' ? 'is-num' : undefined} title={text.length > 24 ? text : undefined}>{text}</td>;
                })}
              </tr>
            ),
          )}
        </tbody>
      </table>
      {range.e.r > lastRow && (
        <p className="sheet-more">{t('sheetMore', { n: lastRow + 1 })} <Button onClick={() => setLimit(limit + ROWS * 2)}>{t('sheetShowMore')}</Button></p>
      )}
    </div>
  );
}
