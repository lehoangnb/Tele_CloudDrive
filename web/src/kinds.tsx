import { File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Folder, FolderSymlink, Presentation, type LucideIcon } from 'lucide-react';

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

type Named = { type: string; name: string; mime: string; mount?: boolean };

export function kindOf(i: Named): Kind {
  if (i.type === 'folder') return 'folder';
  const [m, ext] = [i.mime, i.name.toLowerCase().split('.').pop() ?? ''];
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m === 'application/pdf') return 'pdf';
  if (/^(xls[xmb]?|ods|csv|tsv)$/.test(ext)) return 'sheet';
  if (/^(ppt[xm]?|ppsx?|odp|key)$/.test(ext)) return 'slides';
  if (/^(doc[xm]?|dotx?|odt|rtf|pages)$/.test(ext)) return 'doc';
  if (/^(zip|rar|7z|tar|gz|tgz|xz|bz2|zst|iso)$/.test(ext)) return 'archive';
  if (/^(txt|md|log|srt|vtt)$/.test(ext)) return 'text';
  if (m.startsWith('text/') || /json|xml|javascript|yaml|sql|toml|x-sh/.test(m)) return 'code';
  return 'other';
}

export const isText = (i: Named) => ['text', 'code'].includes(kindOf(i)) || /\.(csv|tsv)$/i.test(i.name);

/** Which Office viewer can open a file, or `old` for the binary formats that have none. */
export function officeKind(name: string): 'word' | 'sheet' | 'slides' | 'old' | null {
  if (/\.(docx|docm|dotx)$/i.test(name)) return 'word';
  if (/\.(xlsx|xlsm|xlsb|xls|ods)$/i.test(name)) return 'sheet';
  if (/\.(pptx|pptm|ppsx)$/i.test(name)) return 'slides';
  return /\.(doc|dot|ppt|pps)$/i.test(name) ? 'old' : null;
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
