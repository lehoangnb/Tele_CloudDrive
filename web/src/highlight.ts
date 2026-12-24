/** Beyond this the coloured text has so many elements that scrolling suffers. */
const LIMIT = 512 * 1024;
const TIMEOUT = 10_000;

const EXTENSIONS: Record<string, string> = {
  arduino: 'ino',
  armasm: 's',
  asciidoc: 'adoc',
  bash: 'sh bash zsh',
  c: 'c',
  clojure: 'clj cljs edn',
  cmake: 'cmake',
  cpp: 'cpp cc cxx h hh hpp hxx',
  csharp: 'cs',
  css: 'css',
  dart: 'dart',
  delphi: 'pas',
  diff: 'diff patch',
  dockerfile: 'dockerfile',
  dos: 'bat cmd',
  dts: 'dts dtsi',
  elixir: 'ex exs',
  erlang: 'erl',
  fortran: 'f90 f95',
  fsharp: 'fs',
  gcode: 'gcode',
  glsl: 'glsl vert frag hlsl',
  go: 'go',
  graphql: 'graphql gql',
  groovy: 'groovy gradle jenkinsfile',
  haskell: 'hs',
  ini: 'ini cfg conf toml env editorconfig npmrc tf tfvars hcl',
  java: 'java',
  javascript: 'js jsx mjs cjs',
  json: 'json jsonl ndjson json5 jsonc geojson ipynb webmanifest map',
  kotlin: 'kt kts',
  latex: 'tex sty cls bib',
  less: 'less',
  lua: 'lua',
  makefile: 'mk make makefile',
  markdown: 'md markdown rmd',
  matlab: 'm',
  nim: 'nim',
  objectivec: 'mm',
  ocaml: 'ml',
  perl: 'pl pm',
  'php-template': 'php',
  powershell: 'ps1 psm1 psd1',
  properties: 'properties',
  protobuf: 'proto',
  python: 'py pyw',
  r: 'r',
  ruby: 'rb gemfile rakefile',
  rust: 'rs',
  scala: 'scala sbt',
  scss: 'scss sass',
  sql: 'sql',
  swift: 'swift',
  typescript: 'ts tsx mts cts',
  vbnet: 'vb',
  vbscript: 'vbs',
  verilog: 'v sv svh',
  vhdl: 'vhd vhdl',
  x86asm: 'asm',
  xml: 'xml html htm xhtml svg vue svelte astro xsd xsl xslt plist csproj vcxproj rss atom',
  yaml: 'yaml yml',
};
const BY_EXTENSION = new Map(Object.entries(EXTENSIONS).flatMap(([language, list]) => list.split(' ').map((ext) => [ext, language] as const)));

/** Names without a dot count as their own extension, and so does the first part of Dockerfile.dev or .env.local. */
export function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  const last = lower.split('.').pop()!;
  return BY_EXTENSION.has(last) ? last : (/^(dockerfile|makefile|jenkinsfile|\.env)\./.exec(lower)?.[1].replace('.', '') ?? last);
}

/** The grammar for a file, or null when it is plain text. */
export function languageOf(name: string, text: string): string | null {
  if (/^cmakelists\.txt$/i.test(name)) return 'cmake';
  const ext = extensionOf(name);
  if (ext === 'conf' && /^\s*(server|location|upstream|http|events)\b[^\n=]*\{/m.test(text)) return 'nginx';
  if (ext === 'm' && /^\s*(@interface|@implementation|@import|#import|#include)\b/m.test(text)) return 'objectivec';
  return BY_EXTENSION.get(ext) ?? null;
}

/** Returns the text as HTML with its parts marked, or null when it should stay plain. */
export async function highlight(name: string, text: string, stop: AbortSignal): Promise<string | null> {
  const language = text.length > LIMIT ? null : languageOf(name, text);
  if (!language) return null;
  const worker = new Worker(new URL('./highlight.worker.ts', import.meta.url), { type: 'module' });
  const timer = AbortSignal.timeout(TIMEOUT);
  try {
    return await new Promise<string | null>((resolve) => {
      for (const s of [stop, timer]) s.addEventListener('abort', () => resolve(null));
      worker.onerror = () => resolve(null);
      worker.onmessage = (e: MessageEvent<{ html?: string }>) => resolve(e.data.html ?? null);
      worker.postMessage({ text, language });
    });
  } finally {
    worker.terminate();
  }
}
