import { addText, plainSymbols, symbol, tableOf, type Block, type CellDef, type Css, type Para, type RichDoc, type Row } from './rich.ts';

const CHARSETS: Record<number, string> = {
  77: 'macintosh', 128: 'shift_jis', 129: 'euc-kr', 134: 'gbk', 136: 'big5', 161: 'windows-1253', 162: 'windows-1254', 163: 'windows-1258',
  177: 'windows-1255', 178: 'windows-1256', 186: 'windows-1257', 204: 'windows-1251', 222: 'windows-874', 238: 'windows-1250',
};
const PAGES: Record<number, string> = { 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 65001: 'utf-8', 10000: 'macintosh', 874: 'windows-874' };
const CHARS: Record<string, string> = {
  tab: '\t', line: '\n', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', bullet: '•', endash: '–', emdash: '—',
  emspace: '\u2003', enspace: '\u2002', qmspace: '\u2005', '~': '\u00a0', _: '\u2011', '\\': '\\', '{': '{', '}': '}',
};
const HIDDEN = new Set([
  'stylesheet', 'info', 'header', 'headerl', 'headerr', 'headerf', 'footer', 'footerl', 'footerr', 'footerf', 'nonshppict', 'shprslt', 'sp', 'xe', 'tc', 'tcn',
  'private', 'annotation', 'atnid', 'atnauthor', 'bkmkstart', 'bkmkend', 'objdata', 'objclass', 'objname', 'revtbl', 'filetbl', 'rxe', 'txe', 'do', 'nonesttables', 'ftnsep', 'ftnsepc', 'aftnsep', 'aftnsepc',
]);
/** Groups marked "skip if unknown" that hold something to show. */
const STARRED = new Set(['shppict', 'shpinst', 'fldinst', 'shptxt']);

interface Font { name: string; charset: number }
interface Flow { out: Block[]; runs: Para['runs']; cell: Block[]; cells: Block[][]; rows: Row[] }
interface Picture { hex: number[]; bin: Uint8Array | null; w: number; h: number; sx: number; sy: number }

interface State {
  dest: 'text' | 'skip' | 'fonts' | 'colors' | 'inst' | 'pict';
  char: Css;
  size: number;
  font: number;
  hidden: boolean;
  uc: number;
  field: { inst: string } | null;
  pict: Picture | null;
  para: Css;
  inTable: boolean;
  level: number;
  /** Set on the group that started a text box or a note; its content is placed when the group ends. */
  ends?: () => void;
}

const pt = (twips: number) => `${Math.round(twips / 2) / 10}pt`;

export function readRtf(data: Uint8Array): RichDoc {
  if (String.fromCharCode(...data.subarray(0, 5)) !== '{\\rtf') throw new Error('not RTF');
  let pos = 0;
  let codepage = 'windows-1252';
  const fonts = new Map<number, Font>();
  let fontAt = 0;
  let defaultFont = 0;
  const colors: (string | null)[] = [];
  let color: { r: number; g: number; b: number } | null = null;
  const page = { w: 12240, l: 1800, r: 1800, t: 1440, b: 1440 };
  const notes: Block[] = [];
  let marks = 0;

  const flowOf = (): Flow => ({ out: [], runs: [], cell: [], cells: [], rows: [] });
  let flow = flowOf();
  const body = flow;
  let row: { left: number; defs: CellDef[] } = { left: 0, defs: [] };
  let def: Omit<CellDef, 'right'> = { css: {}, hMerged: false, vFirst: false, vMerged: false };
  let side = '';

  let st: State = { dest: 'text', char: {}, size: 24, font: 0, hidden: false, uc: 1, field: null, pict: null, para: {}, inTable: false, level: 0 };
  const stack: State[] = [];
  let bytes: number[] = [];
  /** Plain characters still to be dropped after a \u, which older readers would have shown instead. */
  let skip = 0;

  const decoders = new Map<string, TextDecoder>();
  const decode = (label: string, b: number[]) => {
    let d = decoders.get(label);
    if (!d) {
      try {
        d = new TextDecoder(label);
      } catch {
        d = new TextDecoder('windows-1252');
      }
      decoders.set(label, d);
    }
    return d.decode(new Uint8Array(b));
  };

  const css = (): Css => {
    const out: Css = { ...st.char, 'font-size': `${(st.size / 2) * (st.char['vertical-align'] ? 0.65 : 1)}pt` };
    const f = fonts.get(st.font);
    // Word lists one font per alphabet, such as "Arial" and "Arial (Vietnamese)"; both are the same font.
    const name = f?.name.replace(/\s+(\([\w ]+\)|CE|Cyr|Greek|Tur|Baltic)$/, '');
    if (name && f!.charset !== 2) out['font-family'] = `"${name}", sans-serif`;
    return out;
  };

  const put = (text: string) => {
    if (st.dest === 'fonts') {
      const f = fonts.get(fontAt);
      if (f) f.name += text;
    } else if (st.dest === 'inst') {
      if (st.field) st.field.inst += text;
    } else if (st.dest === 'text' && !st.hidden) {
      const href = st.field ? /HYPERLINK\s+(?:\\[a-z]\s+)*"?([^"\s]+)/i.exec(st.field.inst)?.[1] : undefined;
      addText(flow.runs, text, css(), href);
    }
  };

  const flush = () => {
    if (!bytes.length) return;
    const f = fonts.get(st.font);
    const text = f?.charset === 2 && st.dest === 'text' ? bytes.map((b) => (b > 32 ? symbol(b) : String.fromCharCode(b))).join('') : decode(CHARSETS[f?.charset ?? 0] ?? codepage, bytes);
    bytes = [];
    if (st.dest === 'colors') {
      for (const c of text) {
        if (c !== ';') continue;
        colors.push(color && `rgb(${color.r},${color.g},${color.b})`);
        color = null;
      }
    } else put(st.dest === 'fonts' ? text.replace(/[;"]/g, '') : text);
  };

  const closeTable = (f: Flow) => {
    if (!f.rows.length) return;
    f.out.push(tableOf(f.rows));
    f.rows = [];
  };
  const endPara = () => {
    const p: Para = { kind: 'p', css: { ...st.para, 'font-size': `${st.size / 2}pt` }, runs: flow.runs };
    if (st.level) p.level = st.level;
    flow.runs = [];
    if (st.inTable) flow.cell.push(p);
    else {
      closeTable(flow);
      flow.out.push(p);
    }
  };
  const finish = (f: Flow) => {
    const saved = flow;
    flow = f;
    if (f.runs.length) endPara();
    if (f.cell.length) f.cells.push(f.cell);
    closeTable(f);
    if (f.cells.length) f.out.push(...f.cells.flat());
    flow = saved;
    return f.out;
  };
  /** Sends what the current group writes somewhere else. */
  const divert = (place: (blocks: Block[]) => void) => {
    const outer = flow;
    const inner = (flow = flowOf());
    st.para = {};
    st.inTable = false;
    st.level = 0;
    st.ends = () => {
      finish(inner);
      flow = outer;
      place(inner.out);
    };
  };

  const endPicture = (p: Picture) => {
    const data = p.bin ?? new Uint8Array(p.hex.length >> 1).map((_, i) => (p.hex[i * 2] << 4) | p.hex[i * 2 + 1]);
    if (!data.length || st.hidden) return;
    const image = { data, ...(p.w > 0 && { width: pt((p.w * p.sx) / 100) }), ...(p.w > 0 && p.h > 0 && { height: pt((p.h * p.sy) / 100) }) };
    flow.runs.push({ image });
  };

  const word = (name: string, arg: number | null, starred: boolean) => {
    const on = arg !== 0;
    const set = (key: string, value: string | null) => {
      const { [key]: _, ...rest } = st.char;
      st.char = value === null ? rest : { ...rest, [key]: value };
    };
    const setPara = (key: string, value: string) => (st.para = { ...st.para, [key]: value });
    const deco = (what: string, yes: boolean) => {
      const now = new Set((st.char['text-decoration'] ?? '').split(' ').filter(Boolean));
      if (yes) now.add(what);
      else now.delete(what);
      set('text-decoration', now.size ? [...now].join(' ') : null);
    };

    if (st.dest === 'skip') return;
    if (HIDDEN.has(name) || (starred && !STARRED.has(name))) return void (st.dest = 'skip');
    if (st.dest === 'fonts') {
      if (name === 'f') fonts.set((fontAt = arg ?? 0), { name: '', charset: 0 });
      else if (name === 'fcharset') fonts.get(fontAt)!.charset = arg ?? 0;
      return;
    }
    if (st.dest === 'colors') {
      color ??= { r: 0, g: 0, b: 0 };
      if (name === 'red') color.r = arg ?? 0;
      if (name === 'green') color.g = arg ?? 0;
      if (name === 'blue') color.b = arg ?? 0;
      return;
    }
    if (st.dest === 'pict' && st.pict) {
      if (name === 'picwgoal') st.pict.w = arg ?? 0;
      if (name === 'pichgoal') st.pict.h = arg ?? 0;
      if (name === 'picscalex') st.pict.sx = arg || 100;
      if (name === 'picscaley') st.pict.sy = arg || 100;
      return;
    }
    if (CHARS[name] !== undefined) return put(CHARS[name]);

    switch (name) {
      // groups
      case 'fonttbl': st.dest = 'fonts'; return;
      case 'colortbl': st.dest = 'colors'; return;
      case 'field': st.field = { inst: '' }; return;
      case 'fldinst': st.dest = 'inst'; return;
      case 'pict': st.dest = 'pict'; st.pict = { hex: [], bin: null, w: 0, h: 0, sx: 100, sy: 100 }; return;
      case 'shptxt': return divert((blocks) => (st.inTable ? flow.cell : flow.out).push({ kind: 'box', blocks }));
      case 'chftn': put(String(flow === body ? ++marks : marks)); return;
      case 'footnote': return divert((blocks) => notes.push(...blocks));

      // document
      case 'ansicpg': codepage = PAGES[arg ?? 0] ?? `windows-${arg}`; return;
      case 'mac': codepage = 'macintosh'; return;
      case 'deff': st.font = defaultFont = arg ?? 0; return;
      case 'uc': st.uc = arg ?? 1; return;
      case 'paperw': page.w = arg || page.w; return;
      case 'margl': page.l = arg ?? page.l; return;
      case 'margr': page.r = arg ?? page.r; return;
      case 'margt': page.t = arg ?? page.t; return;
      case 'margb': page.b = arg ?? page.b; return;

      // characters
      case 'plain': st.char = {}; st.size = 24; st.font = defaultFont; st.hidden = false; return;
      case 'f': st.font = arg ?? 0; return;
      case 'fs': st.size = Math.min(800, Math.max(2, arg ?? 24)); return;
      case 'b': set('font-weight', on ? '700' : null); return;
      case 'i': set('font-style', on ? 'italic' : null); return;
      case 'ul': case 'uld': case 'uldash': case 'uldashd': case 'uldb': case 'ulth': case 'ulw': case 'ulwave': deco('underline', on); return;
      case 'ulnone': deco('underline', false); return;
      case 'strike': case 'striked': deco('line-through', on); return;
      case 'super': set('vertical-align', on ? 'super' : null); return;
      case 'sub': set('vertical-align', on ? 'sub' : null); return;
      case 'nosupersub': set('vertical-align', null); return;
      case 'caps': set('text-transform', on ? 'uppercase' : null); return;
      case 'scaps': set('font-variant', on ? 'small-caps' : null); return;
      case 'v': case 'deleted': st.hidden = on; return;
      case 'cf': set('color', colors[arg ?? 0] ?? null); return;
      case 'cb': case 'chcbpat': case 'highlight': set('background-color', arg ? (colors[arg] ?? null) : null); return;

      // paragraphs
      case 'pard': st.para = {}; st.inTable = false; st.level = 0; return;
      case 'par': endPara(); return;
      case 'sect': case 'page':
        if (flow.runs.length) endPara();
        if (flow === body && !st.inTable) {
          closeTable(flow);
          flow.out.push({ kind: 'break' });
        }
        return;
      case 'ql': setPara('text-align', 'left'); return;
      case 'qr': setPara('text-align', 'right'); return;
      case 'qc': setPara('text-align', 'center'); return;
      case 'qj': setPara('text-align', 'justify'); return;
      case 'li': case 'lin': setPara('margin-left', pt(arg ?? 0)); return;
      case 'ri': case 'rin': setPara('margin-right', pt(arg ?? 0)); return;
      case 'fi': setPara('text-indent', pt(arg ?? 0)); return;
      case 'sb': setPara('margin-top', pt(arg ?? 0)); return;
      case 'sa': setPara('margin-bottom', pt(arg ?? 0)); return;
      case 'cbpat': if (arg && colors[arg]) setPara('background-color', colors[arg]!); return;
      case 'outlinelevel': st.level = arg !== null && arg < 6 ? arg + 1 : 0; return;

      // tables
      case 'intbl': st.inTable = true; return;
      case 'trowd': row = { left: 0, defs: [] }; def = { css: {}, hMerged: false, vFirst: false, vMerged: false }; return;
      case 'trleft': row.left = arg ?? 0; return;
      case 'clmrg': def.hMerged = true; return;
      case 'clvmgf': def.vFirst = true; return;
      case 'clvmrg': def.vMerged = true; return;
      case 'clvertalc': def.css['vertical-align'] = 'middle'; return;
      case 'clvertalb': def.css['vertical-align'] = 'bottom'; return;
      case 'clcbpat': if (arg && colors[arg]) def.css['background-color'] = colors[arg]!; return;
      case 'clbrdrt': side = 'top'; return;
      case 'clbrdrb': side = 'bottom'; return;
      case 'clbrdrl': side = 'left'; return;
      case 'clbrdrr': side = 'right'; return;
      case 'trbrdrt': case 'trbrdrb': case 'trbrdrl': case 'trbrdrr': case 'trbrdrh': case 'trbrdrv': case 'brdrt': case 'brdrb': case 'brdrl': case 'brdrr': side = ''; return;
      case 'brdrs': case 'brdrth': case 'brdrdb': case 'brdrdot': case 'brdrdash': case 'brdrhair':
        if (side) def.css[`border-${side}`] = '1px solid #444';
        return;
      case 'cellx': row.defs.push({ right: arg ?? 0, ...def }); def = { css: {}, hMerged: false, vFirst: false, vMerged: false }; side = ''; return;
      case 'cell':
        st.inTable = true;
        if (flow.runs.length || !flow.cell.length) endPara();
        flow.cells.push(flow.cell);
        flow.cell = [];
        return;
      case 'row':
        flow.rows.push({ ...row, cells: flow.cells });
        flow.cells = [];
        return;
      // Tables inside a cell are laid out as text.
      case 'nestcell': put('\t'); return;
      case 'nestrow': st.inTable = true; endPara(); return;
    }
  };

  const isLetter = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
  const hex = (c: number) => (c >= 48 && c <= 57 ? c - 48 : (c | 32) >= 97 && (c | 32) <= 102 ? (c | 32) - 87 : -1);
  let starred = false;

  const byte = (b: number) => {
    if (skip > 0) skip--;
    else bytes.push(b);
  };

  while (pos < data.length) {
    const c = data[pos++];
    if (c === 0x7b) {
      flush();
      skip = 0;
      stack.push(st);
      st = { ...st, ends: undefined };
    } else if (c === 0x7d) {
      flush();
      skip = 0;
      const done = st;
      const outer = stack.pop();
      if (!outer) break;
      done.ends?.();
      st = outer;
      if (done.pict && done.pict !== outer.pict) endPicture(done.pict);
      if (!stack.length) break;
    } else if (c !== 0x5c) {
      if (c === 13 || c === 10) continue;
      if (st.dest === 'pict') {
        const h = hex(c);
        if (h >= 0) st.pict!.hex.push(h);
      } else if (st.dest !== 'skip') byte(c);
    } else if (!isLetter(data[pos])) {
      const s = data[pos++];
      if (s === 0x27) {
        const b = (hex(data[pos]) << 4) | hex(data[pos + 1]);
        pos += 2;
        if (st.dest !== 'skip' && b >= 0) byte(b);
        continue;
      }
      flush();
      if (s === 0x2a) {
        starred = true;
        continue;
      }
      if (skip > 0) skip--;
      else if (s === 13 || s === 10) word('par', null, false);
      else word(String.fromCharCode(s), null, false);
    } else {
      const from = pos;
      while (isLetter(data[pos])) pos++;
      const name = String.fromCharCode(...data.subarray(from, Math.min(pos, from + 40)));
      const digits = pos;
      if (data[pos] === 0x2d) pos++;
      while (data[pos] >= 48 && data[pos] <= 57) pos++;
      const arg = pos > digits ? Number(String.fromCharCode(...data.subarray(digits, Math.min(pos, digits + 12)))) || 0 : null;
      if (data[pos] === 0x20) pos++;
      flush();
      if (name === 'bin') {
        const n = Math.max(0, arg ?? 0);
        if (st.pict && st.dest === 'pict') st.pict.bin = data.slice(pos, pos + n);
        pos += n;
      } else if (name === 'u') {
        const code = ((arg ?? 0) + 65536) % 65536;
        put(plainSymbols(String.fromCharCode(code)));
        skip = st.uc;
      } else if (skip > 0) skip--;
      else word(name, arg, starred);
      starred = false;
    }
  }
  flush();
  // A file that was cut short still shows what is there.
  for (; st.ends || stack.length; st = stack.pop()!) st.ends?.();
  const blocks = finish(body);
  while (blocks[blocks.length - 1]?.kind === 'break') blocks.pop();
  if (notes.length) blocks.push({ kind: 'box', name: 'notes', blocks: notes });
  return { blocks, page: { width: pt(page.w), padding: [page.t, page.r, page.b, page.l].map((n) => pt(Math.max(0, n))).join(' ') } };
}
