import { File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Folder, FolderSymlink, Presentation, type LucideIcon } from 'lucide-react';
import { rawKind } from './decode';
import { extensionOf } from './highlight';

export type Kind = 'folder' | 'image' | 'video' | 'audio' | 'pdf' | 'sheet' | 'slides' | 'doc' | 'code' | 'text' | 'archive' | 'other';

const ICONS: Record<Kind, LucideIcon> = {
  folder: Folder,
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  pdf: FileText,
  sheet: FileSpreadsheet,
  slides: Presentation,
  doc: FileText,
  code: FileCode,
  text: FileText,
  archive: FileArchive,
  other: File,
};

/** Text that no media type gives away. */
const CODE =
  /^(tex|bib|sty|cls|ipynb|r|rmd|pl|pm|m|mm|f90|asm|s|cmake|mk|make|makefile|dockerfile|jenkinsfile|license|readme|changelog|authors|gitattributes|dockerignore|npmrc|nvmrc|editorconfig|ino|jsonl|ndjson|json5|jsonc|geojson|proto|graphql|gql|tf|tfvars|hcl|scala|sbt|groovy|clj|ex|exs|erl|hs|ml|fs|vb|vbs|pas|nim|zig|glsl|vert|frag|hlsl|sv|svh|v|vhd|vhdl|csproj|sln|vcxproj|ass|ssa|lrc|nfo|diff|patch|po|rst|adoc|org|ics|vcf|pem|scss|sass|less|astro|cc|cxx|hh|hxx|mts|cts|mjs|cjs|gcode|ld|dts|dtsi|env|cljs|edn|zsh|bash|cmd|psm1|psd1|kts|gemfile|rakefile|pyw|f95|xsd|xsl|xslt|map|webmanifest)$/;

type Named = { type: string; name: string; mime: string; mount?: boolean };

export function kindOf(i: Named): Kind {
  if (i.type === 'folder') return 'folder';
  const [m, ext] = [i.mime, i.name.toLowerCase().split('.').pop() ?? ''];
  if (m.startsWith('image/') || rawKind(i)) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m === 'application/pdf') return 'pdf';
  if (/^(xl[st][xm]?|xlsb|ods|csv|tsv)$/.test(ext)) return 'sheet';
  if (/^(ppt[xm]?|pps[xm]?|pot[xm]?|odp|key)$/.test(ext)) return 'slides';
  if (/^(doc[xm]?|dot[xm]?|odt|ott|rtf|pages)$/.test(ext)) return 'doc';
  if (/^(zip|rar|7z|tar|gz|tgz|xz|bz2|zst|iso)$/.test(ext)) return 'archive';
  if (/^(txt|md|log|srt|vtt)$/.test(ext)) return 'text';
  if (CODE.test(extensionOf(i.name)) || m.startsWith('text/') || /json|xml|javascript|yaml|sql|toml|x-sh/.test(m)) return 'code';
  return 'other';
}

export const isText = (i: Named) => ['text', 'code'].includes(kindOf(i)) || /\.(csv|tsv)$/i.test(i.name);

export type OfficeKind = 'word' | 'sheet' | 'slides' | 'rtf' | 'odf' | 'doc' | 'ppt';

/** Which document viewer can open a file. */
export function officeKind(name: string): OfficeKind | null {
  if (/\.(docx|docm|dotx|dotm)$/i.test(name)) return 'word';
  if (/\.(xlsx|xlsm|xlsb|xls|xltx|xltm|xlt|ods)$/i.test(name)) return 'sheet';
  if (/\.(pptx|pptm|ppsx|ppsm|potx|potm)$/i.test(name)) return 'slides';
  if (/\.rtf$/i.test(name)) return 'rtf';
  if (/\.(odt|ott|odp)$/i.test(name)) return 'odf';
  if (/\.(doc|dot)$/i.test(name)) return 'doc';
  return /\.(ppt|pps|pot)$/i.test(name) ? 'ppt' : null;
}

export function KindIcon({ item, size = 20 }: { item: Named; size?: number }) {
  const kind = kindOf(item);
  const Icon = item.mount ? FolderSymlink : ICONS[kind];
  return (
    <span className="kind" data-kind={kind} aria-hidden="true">
      <Icon size={size} strokeWidth={1.8} fill={kind === 'folder' && !item.mount ? 'currentColor' : 'none'} />
    </span>
  );
}
