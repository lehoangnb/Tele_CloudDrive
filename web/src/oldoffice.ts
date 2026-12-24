import { addText, isBlank, listNumber, plainSymbols, tableOf, type Block, type CellDef, type Css, type Para, type RichDoc, type Row } from './rich.ts';

/** Reads the streams of a compound file, the container of the Office formats before 2007. */
export function openCompound(data: Uint8Array): (name: string) => Uint8Array | null {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 512 || v.getUint32(0) !== 0xd0cf11e0) throw new Error('not a compound file');
  const size = 1 << v.getUint16(30, true);
  const miniSize = 1 << v.getUint16(32, true);
  const per = size / 4;
  const sector = (n: number) => data.subarray((n + 1) * size, (n + 2) * size);
  const u32 = (n: number, i: number) => {
    const at = (n + 1) * size + i * 4;
    return at + 4 <= data.length ? v.getUint32(at, true) : 0xffffffff;
  };

  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) fatSectors.push(v.getUint32(76 + i * 4, true));
  for (let n = v.getUint32(68, true), left = v.getUint32(72, true); left > 0 && n < 0xfffffffa && fatSectors.length < data.length / 4; left--) {
    for (let i = 0; i < per - 1; i++) fatSectors.push(u32(n, i));
    n = u32(n, per - 1);
  }
  const next = (n: number) => {
    const s = fatSectors[Math.floor(n / per)];
    return s === undefined || s >= 0xfffffffa ? 0xffffffff : u32(s, n % per);
  };
  const join = (parts: Uint8Array[], length?: number) => {
    const out = new Uint8Array(length ?? parts.reduce((a, p) => a + p.length, 0));
    let at = 0;
    for (const p of parts) {
      if (at >= out.length) break;
      out.set(p.subarray(0, out.length - at), at);
      at += p.length;
    }
    return out;
  };
  const chain = (start: number) => {
    const parts: Uint8Array[] = [];
    // A damaged file may point back at itself.
    for (let n = start, left = data.length / size + 1; n < 0xfffffffa && left > 0; n = next(n), left--) parts.push(sector(n));
    return join(parts);
  };

  const dir = chain(v.getUint32(48, true));
  const d = new DataView(dir.buffer);
  const entries = new Map<string, { start: number; size: number }>();
  let root = { start: 0xffffffff, size: 0 };
  for (let at = 0; at + 128 <= dir.length; at += 128) {
    const type = dir[at + 66];
    const len = Math.min(64, d.getUint16(at + 64, true));
    const e = { start: d.getUint32(at + 116, true), size: d.getUint32(at + 120, true) };
    if (type === 5) root = e;
    else if (type === 2 && len > 2) {
      const name = new TextDecoder('utf-16le').decode(dir.subarray(at, at + len - 2));
      // Embedded documents repeat these names; the first one belongs to the file itself.
      if (!entries.has(name)) entries.set(name, e);
    }
  }
  let mini: { data: Uint8Array; fat: DataView } | null = null;
  return (name) => {
    const e = entries.get(name);
    if (!e || e.size > data.length) return null;
    if (e.size >= v.getUint32(56, true)) return chain(e.start).slice(0, e.size);
    mini ??= { data: chain(root.start), fat: new DataView(chain(v.getUint32(60, true)).buffer) };
    const parts: Uint8Array[] = [];
    for (let n = e.start, left = e.size / miniSize + 1; n < 0xfffffffa && left > 0; left--) {
      parts.push(mini.data.subarray(n * miniSize, (n + 1) * miniSize));
      n = n * 4 + 4 <= mini.fat.byteLength ? mini.fat.getUint32(n * 4, true) : 0xffffffff;
    }
    return join(parts, e.size);
  };
}

const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const utf16 = (b: Uint8Array) => new TextDecoder('utf-16le').decode(b);
const ansi = (b: Uint8Array) => new TextDecoder('windows-1252').decode(b);

// ---- Word 97-2003 ----

const ICO = ['', '#000', '#00f', '#0ff', '#0f0', '#f0f', '#f00', '#ff0', '#fff', '#000080', '#008080', '#008000', '#800080', '#800000', '#808000', '#808080', '#c0c0c0'];
const JC = ['left', 'center', 'right', 'justify'];

type Prop = [op: number, at: number, length: number];
interface Span { end: number; props: Prop[]; style: number }

/** Splits a list of property changes; each one says in its own bits how long its value is. */
function sprms(b: Uint8Array, from: number, to: number): Prop[] {
  const out: Prop[] = [];
  const v = viewOf(b);
  for (let at = from; at + 2 < to; ) {
    const op = v.getUint16(at, true);
    at += 2;
    let len = [1, 1, 2, 4, 2, 2, 0, 3][op >> 13];
    if (op >> 13 === 6) {
      if (op === 0xd608 || op === 0xd606) len = v.getUint16(at, true) + 1;
      else len = b[at] + 1;
      if (op === 0xc615 && b[at] === 255) return out;
    }
    if (at + len > to) break;
    out.push([op, at, len]);
    at += len;
  }
  return out;
}

function indents(b: Uint8Array, props: Prop[]): Css {
  const css: Css = {};
  for (const [op, p] of props) {
    if (op === 0x840f || op === 0x845e) css['margin-left'] = `${viewOf(b).getInt16(p, true) / 20}pt`;
    else if (op === 0x8411 || op === 0x8460) css['text-indent'] = `${viewOf(b).getInt16(p, true) / 20}pt`;
  }
  return css;
}

/** The end of a row says where its cells are and which are merged. */
function rowShape(b: Uint8Array, props: Prop[], count: number): { left: number; defs: CellDef[] } {
  const css: Css = { border: '1px solid #999' };
  const v = viewOf(b);
  const found = props.find(([op]) => op === 0xd608);
  const n = found ? b[found[1] + 2] : 0;
  if (!found || n < count || found[2] < 3 + (n + 1) * 2) {
    return { left: 0, defs: Array.from({ length: count }, (_, i) => ({ right: (i + 1) * 2000, css, hMerged: false, vFirst: false, vMerged: false })) };
  }
  const edges = found[1] + 3;
  const flags = edges + (n + 1) * 2;
  const defs = Array.from({ length: n }, (_, i): CellDef => {
    const at = flags + i * 20;
    const f = at + 2 <= found[1] + found[2] ? v.getUint16(at, true) : 0;
    return { right: v.getInt16(edges + (i + 1) * 2, true), css, hMerged: (f & 3) === 2, vFirst: (f & 0x40) !== 0, vMerged: (f & 0x60) === 0x20 };
  });
  return { left: v.getInt16(edges, true), defs };
}

interface Level { start: number; format: number; text: string; css: Css }

/** Numbers and bullets are not part of the text; paragraphs only point at these descriptions. */
function readLists(t: Uint8Array, at: number, size: number, lfoAt: number, lfoSize: number): { ids: number[]; levels: Map<number, Level[]> } {
  const levels = new Map<number, Level[]>();
  const ids: number[] = [];
  const v = viewOf(t);
  try {
    if (!size || !lfoSize) return { ids, levels };
    const count = v.getUint16(at, true);
    let p = at + 2 + count * 28;
    for (let i = 0; i < count; i++) {
      const head = at + 2 + i * 28;
      const own: Level[] = [];
      for (let n = t[head + 26] & 1 ? 1 : 9; n > 0; n--) {
        const [chpx, papx] = [t[p + 24], t[p + 25]];
        const text = p + 28 + papx + chpx;
        const len = v.getUint16(text, true) * 2;
        own.push({ start: v.getInt32(p, true), format: t[p + 4], text: utf16(t.subarray(text + 2, text + 2 + len)), css: indents(t, sprms(t, p + 28, p + 28 + papx)) });
        p = text + 2 + len;
      }
      levels.set(v.getInt32(head, true), own);
    }
    const n = Math.min(v.getUint32(lfoAt, true), lfoSize / 16);
    for (let i = 0; i < n; i++) ids.push(v.getInt32(lfoAt + 4 + i * 16, true));
  } catch {
    // The document is still readable without its numbering.
  }
  return { ids, levels };
}

export function readDoc(data: Uint8Array): RichDoc {
  const open = openCompound(data);
  const main = open('WordDocument');
  if (!main || main.length < 0x200) throw new Error('not a Word document');
  const w = viewOf(main);
  const flags = w.getUint16(10, true);
  if (w.getUint16(0, true) !== 0xa5ec || w.getUint16(2, true) < 0xc1) throw new Error('Word 95 or older');
  if (flags & 0x100) throw new Error('encrypted');
  const table = open(flags & 0x200 ? '1Table' : '0Table');
  if (!table) throw new Error('no table stream');
  const t = viewOf(table);

  // Text is stored in pieces, each either UTF-16 or one byte per character.
  let at = w.getUint32(0x1a2, true);
  const clxEnd = at + w.getUint32(0x1a6, true);
  while (at < clxEnd && table[at] === 1) at += 3 + t.getUint16(at + 1, true);
  if (table[at] !== 2) throw new Error('no text');
  const plc = at + 5;
  const count = (t.getUint32(at + 1, true) - 4) / 12;
  const pieces: { cp: number; end: number; fc: number; wide: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    const fc = t.getUint32(plc + (count + 1) * 4 + i * 8 + 2, true);
    const wide = !(fc & 0x40000000);
    pieces.push({ cp: t.getUint32(plc + i * 4, true), end: t.getUint32(plc + i * 4 + 4, true), fc: wide ? fc : (fc & 0x3fffffff) >> 1, wide });
  }

  /** Formatting is kept in 512-byte pages, by position in the file. */
  const spans = (fibAt: number, para: boolean): Span[] => {
    const from = w.getUint32(fibAt, true);
    const n = (w.getUint32(fibAt + 4, true) - 4) / 8;
    const out: Span[] = [];
    for (let i = 0; i < n; i++) {
      const start = (t.getUint32(from + (n + 1) * 4 + i * 4, true) & 0x3fffff) * 512;
      if (start + 512 > main.length) continue;
      const runs = main[start + 511];
      for (let k = 0; k < runs; k++) {
        const end = w.getUint32(start + (k + 1) * 4, true);
        const word = main[start + (runs + 1) * 4 + k * (para ? 13 : 1)];
        let props: Prop[] = [];
        let style = 0;
        if (word) {
          const p = start + word * 2;
          if (para) {
            const [head, len] = main[p] ? [p + 1, main[p] * 2 - 1] : [p + 2, main[p + 1] * 2];
            style = w.getUint16(head, true);
            props = sprms(main, head + 2, Math.min(head + len, start + 512));
          } else props = sprms(main, p + 1, Math.min(p + 1 + main[p], start + 512));
        }
        out.push({ end, props, style });
      }
    }
    return out.sort((a, b) => a.end - b.end);
  };
  const chars = spans(0xfa, false);
  const paras = spans(0x102, true);
  const find = (list: Span[], fc: number): Span | undefined => {
    let [lo, hi] = [0, list.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].end > fc) hi = mid;
      else lo = mid + 1;
    }
    return list[lo];
  };

  const charCss = (s: Span | undefined): { css: Css; hidden: boolean; picture: number | null } => {
    const css: Css = {};
    let hidden = false;
    let picture: number | null = null;
    const deco: string[] = [];
    for (const [op, p] of s?.props ?? []) {
      const b = main[p];
      // 0x81 means "the opposite of the style"; styles are not read, so it counts as on.
      const on = b === 1 || b === 0x81;
      if (op === 0x0835 && on) css['font-weight'] = '700';
      else if (op === 0x0836 && on) css['font-style'] = 'italic';
      else if (op === 0x0837 && on) deco.push('line-through');
      else if (op === 0x083b && on) css['text-transform'] = 'uppercase';
      else if (op === 0x083c) hidden = on;
      else if (op === 0x6a03) picture = w.getUint32(p, true);
      else if (op === 0x2a3e && b) deco.push('underline');
      else if (op === 0x4a43) css['font-size'] = `${w.getUint16(p, true) / 2}pt`;
      else if (op === 0x2a48 && b) css['vertical-align'] = b === 1 ? 'super' : 'sub';
      else if (op === 0x2a42 && ICO[b]) css.color = ICO[b];
      else if (op === 0x6870 && main[p + 3] !== 0xff) css.color = `rgb(${main[p]},${main[p + 1]},${main[p + 2]})`;
    }
    if (css['vertical-align']) css['font-size'] = css['font-size'] ? `${parseFloat(css['font-size']) * 0.65}pt` : '65%';
    if (deco.length) css['text-decoration'] = deco.join(' ');
    return { css, hidden, picture };
  };

  const lists = readLists(table, w.getUint32(0x2e2, true), w.getUint32(0x2e6, true), w.getUint32(0x2ea, true), w.getUint32(0x2ee, true));
  const counters = new Map<number, number[]>();
  const marker = (lfo: number, level: number): { text: string; css: Css } | null => {
    const id = lists.ids[lfo - 1];
    const levels = lists.levels.get(id);
    const own = levels?.[level];
    if (!levels || !own) return null;
    const now = counters.get(id) ?? [];
    counters.set(id, now);
    now.length = Math.min(now.length, level + 1);
    now[level] = (now[level] ?? own.start - 1) + 1;
    const text = own.text.replace(/[\0-\x08]/g, (c) => {
      const i = c.charCodeAt(0);
      return listNumber(now[i] ?? levels[i]?.start ?? 1, ['1', 'I', 'i', 'A', 'a'][levels[i]?.format ?? 0] ?? '1');
    });
    return text ? { text: `${plainSymbols(text)}\t`, css: own.css } : null;
  };

  const out: Block[] = [];
  let runs: Para['runs'] = [];
  let marks = 0;
  let cell: Block[] = [];
  let cells: Block[][] = [];
  let rows: Row[] = [];
  const closeTable = () => {
    if (rows.length) out.push(tableOf(rows));
    rows = [];
  };
  const fields: { result: boolean; inst: string }[] = [];

  const endPara = (fc: number, mark: string) => {
    const s = find(paras, fc);
    const css: Css = {};
    let [inTable, rowEnd, lfo, level] = [false, false, 0, 0];
    for (const [op, p] of s?.props ?? []) {
      if (op === 0x2403 || op === 0x2461) css['text-align'] = JC[main[p]] ?? 'left';
      else if (op === 0xa413) css['margin-top'] = `${w.getUint16(p, true) / 20}pt`;
      else if (op === 0xa414) css['margin-bottom'] = `${w.getUint16(p, true) / 20}pt`;
      else if (op === 0x2416) inTable = !!main[p];
      else if (op === 0x2417) rowEnd = !!main[p];
      else if (op === 0x260a) level = main[p];
      else if (op === 0x460b) lfo = w.getUint16(p, true);
    }
    const mine = indents(main, s?.props ?? []);
    const list = lfo > 0 && lfo < 0x7ff && runs.length ? marker(lfo, level) : null;
    if (list) runs.unshift({ text: list.text, css: {} });
    Object.assign(css, list?.css, mine);
    const block: Para = { kind: 'p', css, runs };
    if (s && s.style >= 1 && s.style <= 9) {
      block.level = s.style;
      css['font-weight'] = '700';
      css['font-size'] = `${[16, 14, 13][s.style - 1] ?? 12}pt`;
    }
    runs = [];
    if (rowEnd) {
      if (cells.length) rows.push({ ...rowShape(main, s?.props ?? [], cells.length), cells });
      cells = [];
      cell = [];
    } else if (inTable) {
      cell.push(block);
      if (mark === '\x07') {
        cells.push(cell);
        cell = [];
      }
    } else {
      closeTable();
      out.push(block);
    }
  };

  const pictures = open('Data');
  const addPicture = (from: number) => {
    if (!pictures || from + 0x44 > pictures.length) return;
    const v = viewOf(pictures);
    const image = findImage(pictures.subarray(from, from + v.getUint32(from, true)));
    if (!image) return;
    const [dx, dy] = [0, 2].map((i) => (v.getUint16(from + 0x1c + i, true) * v.getUint16(from + 0x20 + i, true)) / 20_000);
    runs.push({ image: { data: image, ...(dx && dy && { width: `${dx}pt`, height: `${dy}pt` }) } });
  };

  const text = (from: number, to: number) => {
    for (const piece of pieces) {
      const [a, b] = [Math.max(from, piece.cp), Math.min(to, piece.end)];
      const width = piece.wide ? 2 : 1;
      for (let cp = a; cp < b; ) {
        const fc = piece.fc + (cp - piece.cp) * width;
        const span = find(chars, fc);
        const stop = Math.min(b, span && span.end > fc ? cp + Math.ceil((span.end - fc) / width) : b);
        const raw = main.subarray(fc, fc + (stop - cp) * width);
        const { css, hidden, picture } = charCss(span);
        const str = piece.wide ? utf16(raw) : ansi(raw);
        let pos = fc;
        for (const part of str.split(/([\x00-\x1f])/)) {
          if (!part) continue;
          const here = pos;
          pos += part.length * width;
          const field = fields[fields.length - 1];
          if (part === '\x13') fields.push({ result: false, inst: '' });
          else if (part === '\x14') field && (field.result = true);
          else if (part === '\x15') fields.pop();
          else if (part === '\r' || part === '\x07') endPara(here, part);
          else if (part === '\x0c') {
            if (runs.length) endPara(here, part);
            if (!rows.length && !cells.length) out.push({ kind: 'break' });
          } else if (field && !field.result) field.inst += part;
          else if (hidden) continue;
          else if (part === '\x01' && picture !== null) addPicture(picture);
          else if (part === '\x02') addText(runs, String(++marks), { 'vertical-align': 'super', 'font-size': '65%' });
          else {
            const shown = part === '\x0b' ? '\n' : part === '\x1e' ? '\u2011' : part === '\t' ? '\t' : part < ' ' ? '' : part;
            addText(runs, plainSymbols(shown), css, fields.map((f) => /HYPERLINK\s+"([^"]+)"/.exec(f.inst)?.[1]).find(Boolean));
          }
        }
        cp = stop;
      }
    }
  };
  const part = (from: number, length: number) => {
    text(from, from + length);
    if (runs.length) endPara(0, '\r');
    closeTable();
    fields.length = 0;
    const blocks = out.splice(0);
    while (blocks.length && (blocks[blocks.length - 1].kind === 'break' || isBlank(blocks[blocks.length - 1]))) blocks.pop();
    return blocks;
  };
  // The text runs on as: body, footnotes, headers, macros, comments, endnotes, text boxes.
  const [body, foot, head, macro, comment, end, boxes] = [0x4c, 0x50, 0x54, 0x58, 0x5c, 0x60, 0x64].map((o) => w.getUint32(o, true));
  const blocks = part(0, body);
  marks = 0;
  const endAt = body + foot + head + macro + comment;
  const notes = [...part(endAt + end, boxes), ...part(body, foot), ...part(endAt, end)];
  if (notes.length) blocks.push({ kind: 'box', name: 'notes', blocks: notes });
  return { blocks, page: { width: '21cm', padding: '2cm 2cm 2cm 2.5cm' } };
}

/** Pictures sit behind a header of varying length. Metafiles, which browsers cannot show, are left out. */
function findImage(b: Uint8Array): Uint8Array | null {
  for (let i = 0; i + 8 < b.length && i < 4096; i++) {
    if ((b[i] === 0x89 && b[i + 1] === 0x50 && b[i + 2] === 0x4e && b[i + 3] === 0x47) || (b[i] === 0xff && b[i + 1] === 0xd8 && b[i + 2] === 0xff)) return b.slice(i);
  }
  return null;
}

// ---- PowerPoint 97-2003 ----

interface Rec { type: number; instance: number; at: number; end: number; group: boolean }

export function readPpt(data: Uint8Array): RichDoc {
  const open = openCompound(data);
  const [doc, user, pictures] = [open('PowerPoint Document'), open('Current User'), open('Pictures')];
  if (!doc || !user) throw new Error('not a PowerPoint file');
  const v = viewOf(doc);
  const cu = viewOf(user);
  if (cu.getUint32(12, true) === 0xf3d1c4df) throw new Error('encrypted');

  const rec = (at: number): Rec => {
    const head = v.getUint16(at, true);
    return { type: v.getUint16(at + 2, true), instance: head >> 4, at: at + 8, end: Math.min(doc.length, at + 8 + v.getUint32(at + 4, true)), group: (head & 15) === 15 };
  };
  const children = (r: Rec): Rec[] => {
    const out: Rec[] = [];
    for (let at = r.at; at + 8 <= r.end; at = out[out.length - 1].end) out.push(rec(at));
    return out;
  };
  const all = (r: Rec, type: number, depth = 0): Rec[] =>
    children(r).flatMap((c) => (c.type === type ? [c] : c.group && depth < 20 ? all(c, type, depth + 1) : []));
  const textOf = (r: Rec) => (r.type === 4000 ? utf16(doc.subarray(r.at, r.end)) : r.type === 4008 ? new TextDecoder('latin1').decode(doc.subarray(r.at, r.end)) : null);

  // Saving appends changed parts, so the newest address of each part counts.
  const where = new Map<number, number>();
  let docId = 0;
  for (let at = cu.getUint32(16, true), left = 1000; at && left > 0; left--) {
    const edit = rec(at);
    docId ||= v.getUint32(edit.at + 16, true);
    const list = rec(v.getUint32(edit.at + 12, true));
    for (let p = list.at; p + 4 <= list.end; ) {
      const head = v.getUint32(p, true);
      p += 4;
      for (let i = 0; i < head >>> 20 && p + 4 <= list.end; i++, p += 4) {
        const id = (head & 0xfffff) + i;
        if (!where.has(id)) where.set(id, v.getUint32(p, true));
      }
    }
    at = v.getUint32(edit.at + 8, true);
  }
  const top = rec(where.get(docId) ?? 0);
  if (top.type !== 1000) throw new Error('no document');

  const blips = all(top, 0xf007).map((r) => (r.at + 32 <= r.end ? v.getUint32(r.at + 28, true) : -1));
  const image = (n: number) => {
    const at = blips[n - 1] ?? -1;
    if (!pictures || at < 0 || at + 8 > pictures.length) return null;
    return findImage(pictures.subarray(at, at + 8 + viewOf(pictures).getUint32(at + 4, true)));
  };

  const slides: Block[] = [];
  const list = children(top).find((r) => r.type === 4080 && r.instance === 0);
  const parts: { slide: number; texts: { type: number; text: string }[] }[] = [];
  for (const r of list ? children(list) : []) {
    const last = parts[parts.length - 1];
    if (r.type === 1011) parts.push({ slide: v.getUint32(r.at, true), texts: [] });
    else if (r.type === 3999) last?.texts.push({ type: v.getUint32(r.at, true), text: '' });
    else if (last?.texts.length) last.texts[last.texts.length - 1].text += textOf(r) ?? '';
  }
  for (const { slide, texts } of parts) {
    const box: Block = { kind: 'box', name: 'slide', blocks: [] };
    const add = (type: number, text: string) => {
      const title = type === 0 || type === 6;
      const paras = text.split('\r').filter((l) => l.trim()).map((l): Para => ({ kind: 'p', level: title ? 1 : undefined, css: title ? { 'font-size': '20pt', 'font-weight': '700' } : {}, runs: [{ text: l.replaceAll('\x0b', '\n') }] }));
      if (title) box.blocks.unshift(...paras);
      else box.blocks.push(...paras);
    };
    const at = where.get(slide);
    const page = at === undefined ? null : rec(at);
    if (page?.type === 1006) {
      for (const shape of all(page, 0xf004)) {
        for (const o of all(shape, 0xf00b)) {
          for (let i = 0, p = o.at; i < o.instance && p + 6 <= o.end; i++, p += 6) {
            if ((v.getUint16(p, true) & 0x3fff) !== 0x104) continue;
            const found = image(v.getUint32(p + 2, true));
            if (found) box.blocks.push({ kind: 'p', runs: [{ image: { data: found } }] });
          }
        }
        for (const frame of all(shape, 0xf00d)) {
          let type = 4;
          for (const r of children(frame)) {
            if (r.type === 3999) type = v.getUint32(r.at, true);
            const own = r.type === 3998 ? texts[v.getUint32(r.at, true)] : { type, text: textOf(r) ?? '' };
            if (own) add(own.type, own.text);
          }
        }
      }
    } else texts.forEach((x) => add(x.type, x.text));
    slides.push(box);
  }
  if (!slides.length) throw new Error('no slides');
  return { blocks: slides, page: { width: '720pt', padding: '0' } };
}
