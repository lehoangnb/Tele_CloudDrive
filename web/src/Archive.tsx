import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorText } from './api';
import { t } from './i18n';
import { ItemList, sortItems, type Listed, type Sort } from './ItemList';
import { Button } from './ui';

interface Entry {
  path: string;
  dir: boolean;
  mime: string;
  size: number | null;
  mtime: number | string | null;
}
interface Listing {
  entries: Entry[];
  truncated: boolean;
  encrypted: boolean;
}

const ROWS = 500;

/** What one folder of the archive holds. Folders often exist only as part of a file's path. */
function inside(entries: Entry[], dir: string[]): Listed[] {
  const prefix = dir.map((d) => `${d}/`).join('');
  const folders = new Map<string, Listed>();
  const files: Listed[] = [];
  entries.forEach((e, n) => {
    if (!e.path.startsWith(prefix)) return;
    const rest = e.path.slice(prefix.length);
    const cut = rest.indexOf('/');
    const updatedAt = new Date(e.mtime ?? 0).getTime() || 0;
    if (cut < 0 && !e.dir) {
      files.push({ id: `file-${n}`, type: 'file', name: rest, mime: e.mime, size: e.size ?? -1, updatedAt, thumb: null });
      return;
    }
    const name = cut < 0 ? rest : rest.slice(0, cut);
    const known = folders.get(name);
    if (!known) folders.set(name, { id: `folder-${name}`, type: 'folder', name, mime: '', size: 0, updatedAt: cut < 0 ? updatedAt : 0, thumb: null });
    else if (cut < 0) known.updatedAt = updatedAt;
  });
  return [...folders.values(), ...files];
}

export function Archive({ item, url, onFail }: { item: Listed; url: string; onFail: (text: string) => ReactNode }) {
  const [dir, setDir] = useState<string[]>([]);
  const [sort, setSort] = useState<Sort>({ key: 'name', desc: false });
  const [limit, setLimit] = useState(ROWS);
  const list = useRef<HTMLDivElement>(null);
  const q = useQuery({ queryKey: ['archive', url, item.updatedAt], queryFn: () => api<Listing>('GET', `${url}/archive`), refetchOnWindowFocus: false });
  const { entries, truncated, encrypted } = q.data ?? {};
  const items = useMemo(() => sortItems(inside(entries ?? [], dir), sort), [entries, dir, sort]);
  if (q.isError) return onFail(errorText(q.error));
  if (!entries) return <p className="stage-note">{t('loading')}</p>;

  const go = (to: string[]) => {
    setDir(to);
    setLimit(ROWS);
    // The row that was opened disappears, and the keyboard should stay in the list.
    list.current?.focus({ preventScroll: true });
    list.current?.scrollTo(0, 0);
  };
  const files = items.filter((i) => i.type === 'file').length;
  return (
    <div className="paper archive">
      <div className="archive-bar">
        <nav className="crumbs is-small">
          {[item.name, ...dir].map((name, i) => (
            <span key={i}>
              {i > 0 && <ChevronRight size={15} />}
              <button aria-current={i === dir.length ? 'page' : undefined} onClick={() => go(dir.slice(0, i))}>{name}</button>
            </span>
          ))}
        </nav>
        <small>{t('containsN', { f: files, d: items.length - files })}</small>
      </div>
      {(truncated || encrypted) && (
        <p className="archive-note">{[truncated && t('archiveCut'), encrypted && t('archiveLocked')].filter(Boolean).join(' ')}</p>
      )}
      <div className="archive-list" ref={list} tabIndex={-1}>
        {items.length ? (
          <ItemList items={items.slice(0, limit)} mode="list" sort={sort} onSort={setSort} thumbUrl={() => ''} onOpen={(i) => i.type === 'folder' && go([...dir, i.name])} />
        ) : (
          <p className="sheet-empty">{t(dir.length ? 'emptyReadOnly' : 'archiveEmpty')}</p>
        )}
        {items.length > limit && (
          <p className="sheet-more">{t('archiveMore', { n: limit })} <Button onClick={() => setLimit(limit + ROWS * 2)}>{t('sheetShowMore')}</Button></p>
        )}
      </div>
    </div>
  );
}
