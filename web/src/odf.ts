import JSZip from 'jszip';
import { addText, imageType, listNumber, plainSymbols, type Block, type Box, type Cell, type Css, type Para, type RichDoc, type Run, type Table } from './rich.ts';

type Notes = { count: number; blocks: Block[] };
/** What a piece of text inherits: its own look, the link around it, and the lists it is inside. */
interface Around {
  css: Css;
  href?: string;
  notes: Notes;
  list?: { style: string; depth: number; numbers: number[] };
}

const kids = (el: Element | null | undefined) => [...(el?.children ?? [])];
const child = (el: Element | null | undefined, name: string) => kids(el).find((c) => c.nodeName === name);
const count = (el: Element, name: string) => Math.max(1, Number(el.getAttribute(name)) || 1);
const LENGTH = /^-?[\d.]+(cm|mm|in|pt|pc|px)$/;
const POINTS: Record<string, number> = { cm: 28.3465, mm: 2.83465, in: 72, pt: 1, pc: 12, px: 0.75 };
const points = (s: string | null | undefined) => (s && LENGTH.test(s) ? parseFloat(s) * POINTS[s.replace(/[-\d.]/g, '')] : 0);

/** Reads an OpenDocument text or presentation. */
export async function readOdf(data: ArrayBuffer): Promise<RichDoc> {
  const zip = await JSZip.loadAsync(data);
  const xml = async (name: string) => {
    const text = await zip.file(name)?.async('string');
    if (!text) return null;
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error(`${name} is damaged or encrypted`);
    return doc.documentElement;
  };
  const [content, common] = [await xml('content.xml'), await xml('styles.xml')];
  if (!content) throw new Error('no content.xml');

  const pictures = new Map<string, Uint8Array>();
  for (const root of [content, common]) {
    for (const el of root?.getElementsByTagName('draw:image') ?? []) {
      const href = el.getAttribute('xlink:href')?.replace(/^\.\//, '') ?? '';
      const file = pictures.has(href) ? null : zip.file(href);
      if (file) pictures.set(href, await file.async('uint8array'));
    }
  }

  // ---- styles ----

  const styles = new Map<string, Element>();
  const defaults = new Map<string, Element>();
  const listStyles = new Map<string, Element>();
  const layouts = new Map<string, Element>();
  const masters = new Map<string, Element>();
  const fonts = new Map<string, string>();
  for (const root of [common, content]) {
    for (const group of kids(root)) {
      for (const s of kids(group)) {
        const name = s.getAttribute('style:name') ?? '';
        const family = s.getAttribute('style:family') ?? '';
        if (s.nodeName === 'style:style') styles.set(`${family} ${name}`, s);
        else if (s.nodeName === 'style:default-style') defaults.set(family, s);
        else if (s.nodeName === 'text:list-style') listStyles.set(name, s);
        else if (s.nodeName === 'style:page-layout') layouts.set(name, s);
        else if (s.nodeName === 'style:master-page') masters.set(name, s);
        else if (s.nodeName === 'style:font-face') fonts.set(name, s.getAttribute('svg:font-family') ?? name);
      }
    }
  }
  /** A style and the ones it builds on, the most general first. */
  const chain = (family: string, name: string | null, withDefault = false): Element[] => {
    const out: Element[] = [];
    let s = name ? styles.get(`${family} ${name}`) : undefined;
    while (s && !out.includes(s)) {
      out.unshift(s);
      s = styles.get(`${family} ${s.getAttribute('style:parent-style-name')}`);
    }
    const base = withDefault ? defaults.get(family) : undefined;
    return base ? [base, ...out] : out;
  };
  const merge = (list: Element[], read: (el: Element) => Css): Css => Object.assign({}, ...list.map(read));

  const textCss = (style: Element): Css => {
    const p = child(style, 'style:text-properties');
    const css: Css = {};
    if (!p) return css;
    const a = (n: string) => p.getAttribute(n);
    for (const n of ['font-weight', 'font-style', 'font-size', 'color', 'background-color', 'font-variant', 'text-transform', 'letter-spacing']) {
      const value = a(`fo:${n}`);
      if (value) css[n] = value;
    }
    const font = a('fo:font-family') ?? fonts.get(a('style:font-name') ?? '');
    if (font) css['font-family'] = `"${font.replace(/["']/g, '')}", sans-serif`;
    const lines = ([['underline', 'style:text-underline-style'], ['line-through', 'style:text-line-through-style']] as const).filter(([, n]) => a(n) && a(n) !== 'none').map(([v]) => v);
    if (lines.length) css['text-decoration'] = lines.join(' ');
    else if (a('style:text-underline-style') === 'none') css['text-decoration'] = 'none';
    const [shift, scale] = (a('style:text-position') ?? '').split(' ');
    if (/^(super|sub|-?[\d.]+%)$/.test(shift) && parseFloat(shift) !== 0) {
      css['vertical-align'] = /^(sub|-)/.test(shift) ? 'sub' : 'super';
      css['font-size'] = scale && scale !== '100%' ? scale : '60%';
    }
    if (a('text:display') === 'none') css.display = 'none';
    return css;
  };
  const paraCss = (style: Element): Css => {
    const p = child(style, 'style:paragraph-properties');
    const css: Css = {};
    for (const n of ['text-align', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom', 'text-indent', 'line-height', 'background-color', 'border', 'border-top', 'border-bottom', 'padding']) {
      const value = p?.getAttribute(`fo:${n}`);
      if (value) css[n] = value;
    }
    return css;
  };
  const cellCss = (style: Element): Css => {
    const p = child(style, 'style:table-cell-properties');
    const css: Css = {};
    for (const n of ['border', 'border-top', 'border-bottom', 'border-left', 'border-right', 'background-color', 'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right']) {
      const value = p?.getAttribute(`fo:${n}`);
      if (value) css[n] = value;
    }
    const v = p?.getAttribute('style:vertical-align');
    if (v === 'middle' || v === 'bottom') css['vertical-align'] = v;
    // Presentations keep the colour with the shape properties.
    const g = child(style, 'style:graphic-properties') ?? child(style, 'loext:graphic-properties');
    if (g?.getAttribute('draw:fill') === 'solid') css['background-color'] = g.getAttribute('draw:fill-color') ?? '';
    return css;
  };

  // ---- text ----

  const inline = (el: Element, runs: Run[], boxes: Block[], at: Around) => {
    for (const n of el.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) {
        // Line breaks in the file are only layout; real ones have their own element.
        addText(runs, plainSymbols((n.textContent ?? '').replace(/[ \t\r\n]+/g, ' ')), at.css, at.href);
        continue;
      }
      if (!(n instanceof Element)) continue;
      switch (n.nodeName) {
        case 'text:s': addText(runs, ' '.repeat(Math.min(1000, count(n, 'text:c'))), at.css, at.href); break;
        case 'text:tab': addText(runs, '\t', at.css, at.href); break;
        case 'text:line-break': addText(runs, '\n', at.css, at.href); break;
        case 'text:a': inline(n, runs, boxes, { ...at, href: n.getAttribute('xlink:href') ?? undefined }); break;
        case 'text:span': inline(n, runs, boxes, { ...at, css: { ...at.css, ...merge(chain('text', n.getAttribute('text:style-name')), textCss) } }); break;
        case 'text:note': {
          const mark = child(n, 'text:note-citation')?.textContent || String(++at.notes.count);
          addText(runs, mark, { ...at.css, 'vertical-align': 'super', 'font-size': '60%' });
          const note = blocks(child(n, 'text:note-body'), { css: {}, notes: at.notes });
          const first = note[0];
          if (first?.kind === 'p') first.runs.unshift({ text: `${mark} `, css: { 'vertical-align': 'super', 'font-size': '60%' } });
          at.notes.blocks.push(...note);
          break;
        }
        case 'draw:frame': case 'draw:g': case 'draw:custom-shape': case 'draw:a': frame(n, runs, boxes, at); break;
        case 'office:annotation': case 'office:annotation-end': case 'text:tracked-changes': case 'text:ruby-text': case 'presentation:notes': break;
        default: inline(n, runs, boxes, at);
      }
    }
  };

  /** A picture stays in the line of text; a text box goes above the paragraph it is anchored to. */
  const frame = (el: Element, runs: Run[], boxes: Block[], at: Around) => {
    if (el.nodeName === 'draw:g' || el.nodeName === 'draw:a') {
      for (const c of kids(el)) frame(c, runs, boxes, at);
      return;
    }
    const image = pictureOf(el);
    if (image) {
      const [w, h] = [el.getAttribute('svg:width') ?? '', el.getAttribute('svg:height') ?? ''];
      runs.push({ image: { data: image, ...(LENGTH.test(w) && { width: w }), ...(LENGTH.test(h) && { height: h }) }, href: at.href });
      return;
    }
    const inside = blocks(child(el, 'draw:text-box') ?? (el.nodeName === 'draw:custom-shape' ? el : null), { css: {}, notes: at.notes });
    if (inside.length) boxes.push({ kind: 'box', blocks: inside });
  };
  const pictureOf = (el: Element) => {
    for (const c of kids(el)) {
      const data = c.nodeName === 'draw:image' && pictures.get(c.getAttribute('xlink:href')?.replace(/^\.\//, '') ?? '');
      if (data && imageType(data)) return data;
    }
    return null;
  };

  const levelOf = (list: Around['list']) => {
    const depth = String(list?.depth ?? 1);
    return kids(listStyles.get(list?.style ?? '')).find((l) => l.getAttribute('text:level') === depth);
  };
  const markerOf = (at: Around): string => {
    const [l, list] = [levelOf(at.list), at.list];
    if (!l || !list) return '';
    if (l.nodeName === 'text:list-level-style-bullet') return plainSymbols(l.getAttribute('text:bullet-char') ?? '•');
    const format = l.getAttribute('style:num-format');
    if (!format) return '';
    const shown = Math.min(list.depth, count(l, 'text:display-levels'));
    const number = list.numbers.slice(list.depth - shown, list.depth).map((n) => listNumber(n, format)).join('.');
    return `${l.getAttribute('style:num-prefix') ?? ''}${number}${l.getAttribute('style:num-suffix') ?? ''}`;
  };
  const listIndent = (at: Around): Css => {
    const p = child(levelOf(at.list), 'style:list-level-properties');
    const align = child(p, 'style:list-level-label-alignment');
    if (align) return { 'margin-left': align.getAttribute('fo:margin-left') ?? '0pt', 'text-indent': align.getAttribute('fo:text-indent') ?? '0pt' };
    const label = points(p?.getAttribute('text:min-label-width'));
    const left = points(p?.getAttribute('text:space-before')) + label;
    return left ? { 'margin-left': `${left}pt`, 'text-indent': `${-label}pt` } : { 'margin-left': `${(at.list?.depth ?? 1) * 18}pt`, 'text-indent': '-18pt' };
  };

  const blocks = (el: Element | null | undefined, at: Around): Block[] => {
    const out: Block[] = [];
    /** Only the first paragraph of a list item carries the number. */
    let marker = at.list && el?.nodeName === 'text:list-item' ? markerOf(at) : '';
    for (const n of kids(el)) {
      switch (n.nodeName) {
        case 'text:p':
        case 'text:h': {
          const own = chain('paragraph', n.getAttribute('text:style-name'), true);
          const css = merge(own, paraCss);
          const look = merge(own, textCss);
          if (at.list) {
            // The indent of the list wins over an inherited one, but not over one set on this very paragraph.
            const last = own[own.length - 1];
            Object.assign(css, listIndent(at), last?.parentElement?.nodeName === 'office:automatic-styles' && paraCss(last));
          }
          const para: Para = { kind: 'p', css: { ...css, ...look }, runs: [] };
          if (n.nodeName === 'text:h') para.level = count(n, 'text:outline-level');
          if (own.some((s) => child(s, 'style:paragraph-properties')?.getAttribute('fo:break-before') === 'page') && out.length) out.push({ kind: 'break' });
          const boxes: Block[] = [];
          inline(n, para.runs, boxes, { css: {}, notes: at.notes, list: undefined });
          if (marker && (para.runs.length || el!.children.length === 1)) para.runs.unshift({ text: `${marker}\t` });
          marker = '';
          out.push(...boxes, para);
          break;
        }
        case 'text:list': {
          const style = n.getAttribute('text:style-name') ?? at.list?.style ?? '';
          const depth = (at.list?.depth ?? 0) + 1;
          const before = at.list?.numbers.slice(0, depth - 1) ?? [];
          const key = `${style} ${depth}`;
          const start = count(levelOf({ ...at, list: { style, depth, numbers: [] } }.list) ?? n, 'text:start-value');
          let number = (n.hasAttribute('text:continue-numbering') || n.hasAttribute('text:continue-list') ? reached.get(key) : undefined) ?? start - 1;
          for (const item of kids(n)) {
            if (item.nodeName !== 'text:list-item' && item.nodeName !== 'text:list-header') continue;
            if (item.nodeName === 'text:list-item') number = Number(item.getAttribute('text:start-value')) || number + (skipsNumber(item) ? 0 : 1);
            out.push(...blocks(item, { ...at, list: { style, depth, numbers: [...before, number] } }));
          }
          reached.set(key, number);
          break;
        }
        case 'table:table': out.push(tableOf(n, at)); break;
        case 'draw:frame': case 'draw:g': case 'draw:custom-shape': {
          const runs: Run[] = [];
          frame(n, runs, out, at);
          if (runs.length) out.push({ kind: 'p', runs });
          break;
        }
        case 'text:section': case 'text:index-body': case 'text:index-title': case 'text:table-of-content': case 'text:illustration-index':
        case 'text:alphabetical-index': case 'text:bibliography': case 'text:numbered-paragraph':
          out.push(...blocks(n, at));
      }
    }
    return out;
  };
  /** Word nests deeper lists inside items that have no text of their own. */
  const skipsNumber = (item: Element) => item.firstElementChild?.nodeName === 'text:list';
  const reached = new Map<string, number>();

  const tableOf = (el: Element, at: Around): Table => {
    const table: Table = { kind: 'table', cols: [], rows: [] };
    const walk = (part: Element) => {
      for (const c of kids(part)) {
        if (c.nodeName === 'table:table-column') {
          const width = points(child(styles.get(`table-column ${c.getAttribute('table:style-name')}`), 'style:table-column-properties')?.getAttribute('style:column-width'));
          for (let i = Math.min(200, count(c, 'table:number-columns-repeated')); i > 0; i--) table.cols!.push(width);
        } else if (c.nodeName === 'table:table-row') {
          const cells: Cell[] = [];
          for (const d of kids(c)) {
            if (d.nodeName !== 'table:table-cell') continue;
            const cell: Cell = {
              css: merge(chain('table-cell', d.getAttribute('table:style-name') ?? c.getAttribute('table:default-cell-style-name')), cellCss),
              colSpan: count(d, 'table:number-columns-spanned'),
              rowSpan: count(d, 'table:number-rows-spanned'),
              blocks: blocks(d, { css: {}, notes: at.notes }),
            };
            for (let i = Math.min(200, count(d, 'table:number-columns-repeated')); i > 0; i--) cells.push(cell);
          }
          table.rows.push(cells);
        } else if (/^table:table-(header-rows|rows|row-group|header-columns|columns|column-group)$/.test(c.nodeName)) walk(c);
      }
    };
    walk(el);
    if (!table.cols!.length || table.cols!.some((w) => !w)) delete table.cols;
    return table;
  };

  // ---- the whole file ----

  const layoutOf = (master: Element | undefined) => child(layouts.get(master?.getAttribute('style:page-layout-name') ?? ''), 'style:page-layout-properties');
  const notes: Notes = { count: 0, blocks: [] };
  const body = child(content, 'office:body');
  const text = child(body, 'office:text');
  if (text) {
    const out = blocks(text, { css: {}, notes });
    if (notes.blocks.length) out.push({ kind: 'box', name: 'notes', blocks: notes.blocks });
    const layout = layoutOf(masters.get('Standard') ?? [...masters.values()][0]);
    const size = (n: string, or: string) => {
      const value = layout?.getAttribute(n) ?? '';
      return LENGTH.test(value) ? value : or;
    };
    const all = size('fo:margin', '2cm');
    return { blocks: out, page: { width: size('fo:page-width', '21cm'), padding: ['top', 'right', 'bottom', 'left'].map((s) => size(`fo:margin-${s}`, all)).join(' ') } };
  }

  const show = child(body, 'office:presentation');
  if (!show) throw new Error('not a text or a presentation');

  const shape = (el: Element, at: Around): Block[] => {
    if (el.getAttribute('presentation:placeholder') === 'true') return [];
    if (el.nodeName === 'draw:g' || el.nodeName === 'draw:a') return kids(el).flatMap((c) => shape(c, at));
    if (!/^draw:(frame|custom-shape|rect|ellipse|circle)$/.test(el.nodeName)) return [];
    const [w, h] = [points(el.getAttribute('svg:width')), points(el.getAttribute('svg:height'))];
    let [x, y, turn] = [points(el.getAttribute('svg:x')), points(el.getAttribute('svg:y')), 0];
    const move = el.getAttribute('draw:transform');
    if (move) {
      const [, tx, ty] = /translate\s*\(\s*(\S+?)[\s,]+(\S+?)\s*\)/.exec(move) ?? [];
      turn = Number(/rotate\s*\(\s*(-?[\d.]+)/.exec(move)?.[1] ?? 0);
      x += points(tx);
      y += points(ty);
    }
    const own = el.hasAttribute('presentation:style-name') ? chain('presentation', el.getAttribute('presentation:style-name')) : chain('graphic', el.getAttribute('draw:style-name'), true);
    const css: Css = { ...merge(own, paraCss), ...merge(own, textCss), position: 'absolute', left: `${x}pt`, top: `${y}pt`, width: `${w}pt`, height: `${h}pt` };
    delete css['background-color'];
    for (const n of ['margin-left', 'margin-right', 'margin-top', 'margin-bottom']) delete css[n];
    if (turn) Object.assign(css, { rotate: `${-turn}rad`, 'transform-origin': '0 0' });
    const g = (n: string) => own.reduce<string | null>((v, s) => child(s, 'style:graphic-properties')?.getAttribute(n) ?? v, null);
    if (g('draw:fill') === 'solid') css['background-color'] = g('draw:fill-color') ?? '';
    if (g('draw:stroke') === 'solid') css.border = `${Math.max(0.75, points(g('svg:stroke-width')))}pt solid ${g('svg:stroke-color') ?? '#000'}`;
    if (/ellipse|circle/.test(el.nodeName + (child(el, 'draw:enhanced-geometry')?.getAttribute('draw:type') ?? ''))) css['border-radius'] = '50%';
    for (const s of ['top', 'right', 'bottom', 'left']) css[`padding-${s}`] = `${points(g(`fo:padding-${s}`) ?? g('fo:padding'))}pt`;
    const v = g('draw:textarea-vertical-align');
    css['justify-content'] = v === 'middle' ? 'center' : v === 'bottom' ? 'flex-end' : 'flex-start';

    const table = child(el, 'table:table');
    if (table) {
      delete css['background-color'];
      delete css.border;
      return [{ kind: 'box', css, blocks: [tableOf(table, at)] }];
    }
    const image = pictureOf(el);
    if (image) return [{ kind: 'box', css, blocks: [{ kind: 'p', runs: [{ image: { data: image, width: `${w}pt`, height: `${h}pt` } }] }] }];
    return [{ kind: 'box', css, blocks: blocks(child(el, 'draw:text-box') ?? el, at) }];
  };

  let width = '28cm';
  const slides = kids(show).filter((p) => p.nodeName === 'draw:page').map((p): Box => {
    const master = masters.get(p.getAttribute('draw:master-page-name') ?? '');
    const layout = layoutOf(master);
    const [w, h] = [points(layout?.getAttribute('fo:page-width')) || 794, points(layout?.getAttribute('fo:page-height')) || 595];
    width = `${w}pt`;
    let background = '#fff';
    for (const s of [...chain('drawing-page', master?.getAttribute('draw:style-name') ?? null), ...chain('drawing-page', p.getAttribute('draw:style-name'))]) {
      const d = child(s, 'style:drawing-page-properties');
      if (d?.getAttribute('draw:fill') === 'solid') background = d.getAttribute('draw:fill-color') ?? background;
    }
    const at: Around = { css: {}, notes };
    // Title and outline boxes of the master only show where text goes.
    const behind = kids(master).filter((s) => !s.hasAttribute('presentation:class')).flatMap((s) => shape(s, at));
    return { kind: 'box', name: 'slide', css: { width, height: `${h}pt`, padding: '0', 'background-color': background }, blocks: [...behind, ...kids(p).flatMap((s) => shape(s, at))] };
  });
  if (!slides.length) throw new Error('no slides');
  return { blocks: slides, page: { width, padding: '0' } };
}
