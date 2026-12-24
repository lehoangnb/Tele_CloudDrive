/**
 * What the RTF, OpenDocument and old Office readers produce. They only describe text and styles, and `toDom`
 * builds the elements, so nothing in a document can become markup of its own.
 */
export type Css = Record<string, string>;

export interface Run {
  text?: string;
  image?: { data: Uint8Array; width?: string; height?: string };
  css?: Css;
  href?: string;
}
export interface Para {
  kind: 'p';
  css?: Css;
  level?: number;
  runs: Run[];
}
export interface Cell {
  css?: Css;
  colSpan?: number;
  rowSpan?: number;
  blocks: Block[];
}
export interface Table {
  kind: 'table';
  css?: Css;
  /** Column widths in points. */
  cols?: number[];
  rows: Cell[][];
}
/** A group such as a text box, a page of a presentation, or notes. */
export interface Box {
  kind: 'box';
  name?: 'slide' | 'notes';
  css?: Css;
  blocks: Block[];
}
export type Block = Para | Table | Box | { kind: 'break' };

export interface RichDoc {
  blocks: Block[];
  /** Width and padding of a page, as CSS lengths. */
  page?: { width: string; padding: string };
}

export function imageType(d: Uint8Array): string | null {
  if (d[0] === 0x89 && d[1] === 0x50) return 'image/png';
  if (d[0] === 0xff && d[1] === 0xd8) return 'image/jpeg';
  if (d[0] === 0x47 && d[1] === 0x49 && d[2] === 0x46) return 'image/gif';
  if (d[0] === 0x42 && d[1] === 0x4d) return 'image/bmp';
  if (d[0] === 0x52 && d[1] === 0x49 && d[8] === 0x57 && d[9] === 0x45) return 'image/webp';
  // An SVG shown through <img> runs no scripts and loads nothing.
  if (/^\s*(<\?xml|<svg|<!--)/.test(String.fromCharCode(...d.subarray(0, 40)))) return 'image/svg+xml';
  return null;
}

/** Joins neighbouring pieces of text that look the same. */
export function addText(runs: Run[], text: string, css: Css, href?: string) {
  if (!text) return;
  const last = runs[runs.length - 1];
  if (last?.text !== undefined && last.href === href && sameCss(last.css ?? {}, css)) last.text += text;
  else runs.push({ text, css, href });
}

function sameCss(a: Css, b: Css) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/** A list number the way documents name the styles: `1`, `a`, `A`, `i` or `I`. */
export function listNumber(n: number, style: string): string {
  if (/^a$/i.test(style)) {
    const s = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.min(20, Math.ceil(n / 26)));
    return style === 'A' ? s.toUpperCase() : s;
  }
  if (/^i$/i.test(style)) {
    let [s, left] = ['', Math.min(n, 5000)];
    for (const [value, digits] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']] as const) {
      for (; left >= value; left -= value) s += digits;
    }
    return style === 'I' ? s.toUpperCase() : s;
  }
  return String(n);
}

/** Bullets that Word takes from the Symbol and Wingdings fonts, which other systems lack. */
const SYMBOLS: Record<number, string> = { 0xa7: '▪', 0xa8: '◻', 0xb7: '•', 0xd8: '➢', 0xe0: '→', 0xfc: '✓', 0xfe: '☑', 0x6f: '□', 0x71: '❑', 0x76: '❖', 0x6c: '●', 0x6e: '■' };
export const symbol = (code: number) => SYMBOLS[code & 0xff] ?? '•';
/** Private characters stand for the glyphs of a symbol font. */
export const plainSymbols = (text: string) => text.replace(/[\uf000-\uf0ff]/g, (c) => symbol(c.charCodeAt(0)));

export const isBlank = (b: Block) => b.kind === 'p' && b.runs.every((r) => !r.image && !r.text?.trim());

/** A cell as Word describes it: where it ends, in twentieths of a point, and what it is merged with. */
export interface CellDef { right: number; css: Css; hMerged: boolean; vFirst: boolean; vMerged: boolean }
export interface Row { left: number; defs: CellDef[]; cells: Block[][] }

/** Rows give only the right edge of each cell, so the grid comes from all edges together. */
export function tableOf(rows: Row[]): Table {
  const found = [...new Set(rows.flatMap((r) => [r.left, ...r.defs.map((d) => d.right)]))].sort((a, b) => a - b);
  // Editors round differently from row to row; edges this close are the same one.
  const edges = found.filter((e, i) => i === 0 || e - found[i - 1] > 20);
  const at = (x: number) => Math.max(0, edges.findLastIndex((e) => e <= x));
  const open = new Map<number, Cell>();
  const table: Table = { kind: 'table', cols: edges.slice(1).map((e, i) => (e - edges[i]) / 20), rows: [] };
  for (const r of rows) {
    const cells: Cell[] = [];
    let left = r.left;
    r.cells.forEach((blocks, i) => {
      const d = r.defs[i];
      if (!d) return void cells.push({ blocks });
      const [from, to] = [at(left), at(d.right)];
      left = d.right;
      const span = Math.max(1, to - from);
      if (d.hMerged && cells.length) {
        const prev = cells[cells.length - 1];
        prev.colSpan = (prev.colSpan ?? 1) + span;
        return;
      }
      const above = open.get(from);
      if (d.vMerged && above) {
        above.rowSpan = (above.rowSpan ?? 1) + 1;
        return;
      }
      const cell: Cell = { css: d.css, colSpan: span, blocks };
      if (d.vFirst) open.set(from, cell);
      else open.delete(from);
      cells.push(cell);
    });
    table.rows.push(cells);
  }
  if (table.cols!.length === 0) delete table.cols;
  return table;
}

/** Returns the elements and a function that frees the pictures. */
export function toDom(doc: RichDoc): { root: HTMLElement; free: () => void } {
  const urls: string[] = [];
  const make = (tag: string, css?: Css, className?: string) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    for (const [k, v] of Object.entries(css ?? {})) if (!/url|image-set/i.test(v)) el.style.setProperty(k, v);
    return el;
  };
  const run = (r: Run): Node => {
    let el: HTMLElement;
    if (r.image) {
      const type = imageType(r.image.data);
      if (!type) return document.createTextNode('');
      const url = URL.createObjectURL(new Blob([r.image.data as BlobPart], { type }));
      urls.push(url);
      const img = make('img', { ...r.css, ...(r.image.width && { width: r.image.width }), ...(r.image.height && { height: r.image.height }) }) as HTMLImageElement;
      img.src = url;
      img.alt = '';
      el = img;
    } else {
      if (!r.href && !Object.keys(r.css ?? {}).length) return document.createTextNode(r.text ?? '');
      el = make('span', r.css);
      el.textContent = r.text ?? '';
    }
    if (!r.href || !/^(https?:\/\/|mailto:)/i.test(r.href)) return el;
    const a = document.createElement('a');
    a.href = r.href;
    a.append(el);
    return a;
  };
  const block = (b: Block): HTMLElement => {
    if (b.kind === 'break') return make('hr');
    if (b.kind === 'p') {
      const p = make(b.level ? `h${Math.min(6, b.level)}` : 'p', b.css);
      p.append(...b.runs.map(run));
      if (isBlank(b)) p.append(document.createElement('br'));
      return p;
    }
    if (b.kind === 'box') {
      const div = make('div', b.css, b.name ?? 'box');
      div.append(...b.blocks.map(block));
      return div;
    }
    const table = make('table', b.css);
    if (b.cols) {
      const group = document.createElement('colgroup');
      group.append(...b.cols.map((w) => make('col', { width: `${w}pt` })));
      table.append(group);
      table.style.setProperty('width', `${b.cols.reduce((a, w) => a + w, 0)}pt`);
      table.style.setProperty('table-layout', 'fixed');
    }
    for (const cells of b.rows) {
      const tr = document.createElement('tr');
      for (const c of cells) {
        const td = make('td', c.css) as HTMLTableCellElement;
        if (c.colSpan && c.colSpan > 1) td.colSpan = c.colSpan;
        if (c.rowSpan && c.rowSpan > 1) td.rowSpan = c.rowSpan;
        td.append(...c.blocks.map(block));
        tr.append(td);
      }
      table.append(tr);
    }
    return table;
  };
  const root = make('article', doc.page && { width: doc.page.width, padding: doc.page.padding });
  root.append(...doc.blocks.map(block));
  return { root, free: () => urls.forEach((u) => URL.revokeObjectURL(u)) };
}
