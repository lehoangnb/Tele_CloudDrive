import { useEffect, useRef, useState } from 'react';
import type { WorkBook, WorkSheet } from 'xlsx';
import { t } from './i18n';
import type { OfficeKind } from './kinds';
import { toDom } from './rich';
import { Button, Opening } from './ui';

interface Props {
  kind: OfficeKind;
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
  if (!data) return <Opening />;
  if (kind === 'sheet') return <Sheets data={data} onFail={onFail} />;
  return <Pages data={data} kind={trueKind(kind, new Uint8Array(data, 0, Math.min(8, data.byteLength)))} onFail={onFail} />;
}

type PagesKind = Exclude<OfficeKind, 'sheet'>;

/** Many .doc files are really RTF or a renamed .docx, which Word opens without a word. */
function trueKind(kind: PagesKind, head: Uint8Array): PagesKind {
  const start = String.fromCharCode(...head);
  if (start.startsWith('{\\rtf')) return 'rtf';
  if (start.startsWith('PK')) return kind === 'doc' || kind === 'rtf' ? 'word' : kind === 'ppt' ? 'slides' : kind;
  if (start.startsWith('\xd0\xcf\x11\xe0')) return kind === 'word' || kind === 'rtf' ? 'doc' : kind === 'slides' ? 'ppt' : kind;
  return kind;
}

const RICH_STYLE = `:host { color-scheme: light; }
  article { box-sizing: border-box; margin: 4px auto 24px; background: #fff; color: #000; font: 12pt/1.25 'Times New Roman', 'Liberation Serif', serif; white-space: pre-wrap; overflow-wrap: break-word; tab-size: 36pt; }
  p, h1, h2, h3, h4, h5, h6 { margin: 0; font: inherit; }
  a { color: #0b57d0; }
  img { max-width: 100%; vertical-align: bottom; }
  table { border-collapse: collapse; }
  td { padding: 1pt 5pt; vertical-align: top; }
  hr { margin: 28pt 0; border: 0; border-top: 1px dashed #aaa; }
  .box { margin: 6pt 0; padding: 4pt 6pt; border: 1px solid #ccc; }
  .notes { margin-top: 24pt; padding-top: 6pt; border-top: 1px solid #999; }
  article:has(> .slide) { background: none; }
  .slide { position: relative; box-sizing: border-box; min-height: 300pt; margin-bottom: 14px; padding: 30pt 40pt; overflow: hidden; background: #fff; }
  .slide td { border: 1px solid #bbb; }
  .slide > .box { box-sizing: border-box; display: flex; flex-direction: column; margin: 0; border: 0; }`;

async function readRich(kind: 'rtf' | 'odf' | 'doc' | 'ppt', data: ArrayBuffer) {
  if (kind === 'odf') return (await import('./odf')).readOdf(data);
  if (kind === 'rtf') return (await import('./rtf')).readRtf(new Uint8Array(data));
  const old = await import('./oldoffice');
  return kind === 'doc' ? old.readDoc(new Uint8Array(data)) : old.readPpt(new Uint8Array(data));
}

/** Shrinks pages that are wider than the window. */
function fitWidth(el: HTMLElement, body: HTMLElement, selector: string) {
  const fit = () => {
    const page = body.querySelector<HTMLElement>(selector);
    if (page) body.style.zoom = String(Math.min(1, el.clientWidth / (page.offsetWidth || 1)));
  };
  fit();
  const watch = new ResizeObserver(fit);
  watch.observe(el);
  return () => watch.disconnect();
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

function Pages({ data, kind, onFail }: { data: ArrayBuffer; kind: PagesKind; onFail: () => void }) {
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
        cleanup = fitWidth(el, body, 'section.docx');
      } else if (kind !== 'slides') {
        const doc = await readRich(kind, data);
        if (!live) return;
        const { root, free } = toDom(doc);
        const [style, body] = [document.createElement('style'), document.createElement('div')];
        style.textContent = RICH_STYLE;
        body.append(root);
        box.attachShadow({ mode: 'open' }).append(style, body);
        const unfit = fitWidth(el, body, 'article');
        cleanup = () => (unfit(), free());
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
      {!ready && <div className="office-wait"><Opening /></div>}
      {ready && (kind === 'doc' || kind === 'ppt') && <p className="office-note">{t(kind === 'doc' ? 'oldWord' : 'oldSlides')}</p>}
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
  if (!book) return <Opening />;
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
