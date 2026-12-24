import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import hljs from 'highlight.js/lib/core';
import { rawKind } from '../web/src/decode.ts';
import { languageOf } from '../web/src/highlight.ts';
import { INSIDE, LANGUAGES } from '../web/src/languages.ts';
import { readDoc, readPpt } from '../web/src/oldoffice.ts';
import { listNumber, type Block, type Para, type RichDoc, type Table } from '../web/src/rich.ts';
import { readRtf } from '../web/src/rtf.ts';

const rtf = (s: string) => readRtf(new Uint8Array(Buffer.from(s, 'latin1')));
// Saved by Word and PowerPoint in their 97-2003 formats.
const fixture = (name: string) => new Uint8Array(gunzipSync(readFileSync(new URL(`./fixtures/${name}.gz`, import.meta.url))));
const text = (b: Block): string =>
  b.kind === 'p' ? b.runs.map((r) => r.text ?? '').join('') : b.kind === 'box' ? b.blocks.map(text).join('|') : b.kind === 'table' ? b.rows.map((r) => r.map((c) => c.blocks.map(text).join('/')).join(',')).join(';') : '---';
const texts = (d: RichDoc) => d.blocks.map(text);
const runs = (d: RichDoc, n = 0) => (d.blocks[n] as Para).runs;

test('RTF: text, code pages and escapes', () => {
  assert.deepEqual(texts(rtf(String.raw`{\rtf1\ansi\ansicpg1252 caf\'e9 \{x\}\par B\u225?o c\u225\'3fo\emdash ok\par}`)), ['café {x}', 'Báo cáo—ok']);
  // Two bytes that form one character may be split over escapes; the charset comes from the font.
  assert.deepEqual(texts(rtf(String.raw`{\rtf1{\fonttbl{\f0\fcharset0 Arial;}{\f1\fcharset128 MS Mincho;}}\f1 \'93\'fa\f0  a\par}`)), ['日 a']);
  assert.deepEqual(texts(rtf(String.raw`{\rtf1{\*\generator X;}{\info{\title T}}{\header H\par}{\stylesheet{\s1 S;}}a{\v hidden}b\par}`)), ['ab']);
});

test('RTF: formatting, links and lists', () => {
  const d = rtf(String.raw`{\rtf1{\fonttbl{\f0 Arial (Vietnamese);}}{\colortbl;\red255\green0\blue0;}\pard\qc\f0\fs28 a{\b\cf1 b}c\par}`);
  assert.deepEqual((d.blocks[0] as Para).css, { 'text-align': 'center', 'font-size': '14pt' });
  assert.deepEqual(runs(d).map((r) => [r.text, r.css?.['font-weight'], r.css?.color, r.css?.['font-family']]), [
    ['a', undefined, undefined, '"Arial", sans-serif'], ['b', '700', 'rgb(255,0,0)', '"Arial", sans-serif'], ['c', undefined, undefined, '"Arial", sans-serif'],
  ]);
  const link = runs(rtf(String.raw`{\rtf1 {\field{\*\fldinst HYPERLINK "https://example.com/a"}{\fldrslt go}} on\par}`));
  assert.deepEqual(link.map((r) => [r.text, r.href]), [['go', 'https://example.com/a'], [' on', undefined]]);
  assert.deepEqual(texts(rtf(String.raw`{\rtf1{\fonttbl{\f3\fcharset2 Symbol;}}{\listtext\f3\'b7\tab}one\par}`)), ['•\tone']);
});

test('RTF: tables with merged cells, pictures and notes', () => {
  const d = rtf(String.raw`{\rtf1
\trowd\clvmgf\cellx1000\cellx2000\cellx3000\pard\intbl a\cell b\cell c\cell\row
\trowd\clvmrg\cellx1000\cellx3000\pard\intbl\cell d\cell\row\pard after{\super\chftn{\footnote{\super\chftn} note}}\par
{\pict\pngblip\picwgoal200\pichgoal100 89504e47}\par}`);
  const table = d.blocks[0] as Table;
  assert.deepEqual(table.cols, [50, 50, 50]);
  assert.deepEqual(table.rows.map((r) => r.map((c) => [c.blocks.map(text).join(), c.colSpan, c.rowSpan])), [[['a', 1, 2], ['b', 1, undefined], ['c', 1, undefined]], [['d', 2, undefined]]]);
  assert.equal(text(d.blocks[1]), 'after1');
  assert.deepEqual(runs(d, 2)[0].image, { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), width: '10pt', height: '5pt' });
  assert.equal(text(d.blocks[3]), '1 note');
});

test('Word 97-2003: text, numbering and merged cells', () => {
  const d = readDoc(fixture('old.doc'));
  assert.deepEqual(texts(d), ['Báo cáo', 'thường đậm', '1.\tMột', '2.\tHai', '1.1/2.1,1.2;2.2']);
  assert.equal((d.blocks[0] as Para).level, 1);
  assert.deepEqual(runs(d, 1).map((r) => r.css), [{}, { 'font-weight': '700' }]);
  assert.equal((d.blocks[4] as Table).rows[0][0].rowSpan, 2);
});

test('PowerPoint 97-2003: text of every slide in order', () => {
  assert.deepEqual(texts(readPpt(fixture('old.ppt'))), ['Thuyết trình|Phụ đề', 'Trang hai|Ý một|Ý hai']);
});

test('damaged documents fail or show less, but never hang', () => {
  const [doc, ppt] = [fixture('old.doc'), fixture('old.ppt')];
  const sample = new Uint8Array(Buffer.from(String.raw`{\rtf1{\fonttbl{\f0 A;}}{\shp{\*\shpinst{\shptxt x\par}}}\trowd\cellx9\intbl a\cell\row{\pict\pngblip 89}\bin5 abc}`));
  let seed = 1;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (const [data, read, times] of [[sample, readRtf, 300], [doc, readDoc, 60], [ppt, readPpt, 30]] as const) {
    for (let i = 0; i < times; i++) {
      const bad = data.slice(0, i % 2 ? data.length : random(data.length));
      for (let k = 0; k < 20 && bad.length; k++) bad[random(bad.length)] = random(256);
      const from = Date.now();
      try {
        read(bad);
      } catch (e) {
        assert.ok(e instanceof Error);
      }
      assert.ok(Date.now() - from < 3000, `${read.name} took too long`);
    }
  }
  assert.throws(() => rtf('plain text'));
});

test('list numbers and pictures that need a decoder', () => {
  assert.deepEqual([listNumber(4, 'i'), listNumber(1994, 'I'), listNumber(3, 'a'), listNumber(28, 'A'), listNumber(7, '1')], ['iv', 'MCMXCIV', 'c', 'BB', '7']);
  assert.equal(rawKind({ name: 'IMG_1.HEIC', mime: '' }), 'heic');
  assert.equal(rawKind({ name: 'scan.tif', mime: 'image/tiff' }), 'tiff');
  assert.equal(rawKind({ name: 'a.png', mime: 'image/png' }), null);
});

test('code: the language comes from the name, and from the content where names are shared', () => {
  const cases: [string, string, string | null][] = [
    ['a.TS', '', 'typescript'], ['env.ts', '', 'typescript'], ['Dockerfile', '', 'dockerfile'], ['Dockerfile.dev', '', 'dockerfile'], ['.env.local', '', 'ini'], ['CMakeLists.txt', '', 'cmake'],
    ['site.conf', 'server {\n listen 80;\n}', 'nginx'], ['app.conf', 'a = 1', 'ini'], ['x.m', '#import <A.h>', 'objectivec'], ['x.m', 'x = 1;', 'matlab'],
    ['notes.txt', 'if this then that', null], ['LICENSE', 'MIT', null], ['constructor', '', null],
  ];
  for (const [name, text, want] of cases) assert.equal(languageOf(name, text), want, name);
});

test('code: every grammar loads, and markup in a file stays text', async () => {
  for (const [name, load] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, (await load()).default);
  for (const name of [...Object.keys(INSIDE), ...Object.values(INSIDE).flat()]) assert.ok(LANGUAGES[name], name);
  const evil = '<img src=x onerror="alert(1)"><script>alert("&")</script>\n';
  for (const language of Object.keys(LANGUAGES)) {
    const html = hljs.highlight(evil, { language, ignoreIllegals: true }).value;
    assert.equal(html.replace(/<span class="[\w .-]+">|<\/span>/g, '').includes('<'), false, language);
  }
});
