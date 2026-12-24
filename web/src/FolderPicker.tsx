import { useQuery } from '@tanstack/react-query';
import { ChevronRight, FolderPlus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api, errorText, refresh, type Listing } from './api';
import { isHidden, useShowHidden } from './hidden';
import { t } from './i18n';
import { KindIcon } from './kinds';
import { sortItems } from './ItemList';
import { Button, Dialog } from './ui';
import { Windowed } from './Windowed';

export function FolderPicker(p: { title: string; action: string; start: string | null; hide: string[]; onPick: (id: string | null) => Promise<void>; onClose: () => void }) {
  const showHidden = useShowHidden();
  const [at, setAt] = useState(p.start);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['nodes', at ?? ''], queryFn: () => api<Listing>('GET', `/api/nodes${at ? `?parent=${at}` : ''}`) });
  const folders = useMemo(() => {
    const hide = new Set(p.hide);
    return sortItems(q.data?.items.filter((i) => i.type === 'folder' && !hide.has(i.id) && (showHidden || !isHidden(i))) ?? [], { key: 'name', desc: false });
  }, [q.data, showHidden]);
  const go = (id: string | null) => (setAt(id), setError(''), setNaming(null));

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    await fn().catch((e) => setError(errorText(e)));
    setBusy(false);
  };
  const submit = () =>
    naming === null
      ? run(() => p.onPick(at))
      : run(async () => {
          const { id } = await api<{ id: string }>('POST', '/api/folders', { parentId: at, name: naming });
          await refresh();
          go(id);
        });

  return (
    <Dialog
      title={p.title}
      onClose={p.onClose}
      onSubmit={() => void submit()}
      footer={
        <>
          <Button kind="quiet" icon={FolderPlus} disabled={q.data?.role === 'viewer'} onClick={() => setNaming('')}>{t('newFolder')}</Button>
          <span className="grow" />
          <Button onClick={p.onClose}>{t('cancel')}</Button>
          <Button kind="primary" type="submit" busy={busy} disabled={!q.data || q.data.role === 'viewer'}>{naming === null ? p.action : t('create')}</Button>
        </>
      }
    >
      <nav className="crumbs is-small">
        <button type="button" onClick={() => go(null)}>{t('myDrive')}</button>
        {q.data?.crumbs.map((c) => (
          <span key={c.id}><ChevronRight size={14} /><button type="button" onClick={() => go(c.id)}>{c.name}</button></span>
        ))}
      </nav>
      {naming !== null && <input autoFocus value={naming} placeholder={t('folderName')} aria-label={t('folderName')} onChange={(e) => setNaming(e.target.value)} />}
      <div className="pick-list">
        <Windowed
          as="ul"
          items={folders}
          render={(f, _, style) => (
            <li key={f.id} style={style}><button type="button" onClick={() => go(f.id)}><KindIcon item={f} size={18} /><span className="clip">{f.name}</span><ChevronRight size={16} /></button></li>
          )}
        />
        {q.data && !folders.length && <p className="muted pick-none">{t('noFolders')}</p>}
      </div>
      {(error || q.isError) && <p className="form-error" role="alert">{error || errorText(q.error)}</p>}
    </Dialog>
  );
}
