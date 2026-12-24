import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowUpDown, ChevronRight, Clock, Copy, Download, Eye, EyeOff, FolderInput, FolderOpen, HardDrive, Info, LayoutGrid, List, LogOut, MoreVertical, PanelRight, Pencil, RotateCcw, Search, Send, Share2, Star, StarOff, Trash2, Upload, Users, X, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { act, api, ApiFailure, downloadItems, errorText, refresh, type Item, type Listing, type Me } from './api';
import { changeStorage, clipboardFull, dragIds, inBackground, isInternalDrag, moveInto, pasteInto, renameItem, setDrag, starItems, toClipboard, trashItems, uploadVersion } from './actions';
import { DetailsPanel } from './DetailsPanel';
import { isHidden, toggleHidden, useShowHidden } from './hidden';
import { t, type Key } from './i18n';
import { ItemList, sortItems, type Sort } from './ItemList';
import { FolderPicker } from './FolderPicker';
import { Preview } from './Preview';
import { ShareDialog } from './ShareDialog';
import { attempt, Button, confirm, Empty, IconButton, keysTaken, LoadError, onBlank, openMenu, openMenuAt, toast, type MenuEntry } from './ui';

/** Connected folders are managed in the administration pages and stay where they are. */
const movable = (list: Item[]) => list.every((i) => i.role !== 'viewer' && !i.mount);

function useSaved<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, set] = useState<T>(() => {
    try {
      return JSON.parse(localStorage.getItem(key)!) ?? initial;
    } catch {
      return initial;
    }
  });
  return [value, (v) => (localStorage.setItem(key, JSON.stringify(v)), set(v))];
}

/** Poll while files are on their way to or from Telegram, so progress stays current. */
const pollWhileMoving = (items?: Item[]) => (items?.some((i) => i.target) ? 3000 : false);

export function Browse({ me }: { me: Me }) {
  const { id = '' } = useParams();
  const q = useQuery({
    queryKey: ['nodes', id],
    queryFn: () => api<Listing>('GET', `/api/nodes${id ? `?parent=${id}` : ''}`),
    refetchInterval: (query) => pollWhileMoving(query.state.data?.items),
  });
  const shared = !!q.data && q.data.role !== 'owner';
  const crumbs = q.data?.crumbs ?? [];
  const canAdd = q.data?.role !== 'viewer';
  const top = shared ? '/view/shared' : '/';
  return (
    <Explorer
      key={id}
      me={me}
      query={q}
      items={q.data?.items}
      folder={q.data && canAdd ? id || null : undefined}
      up={!id ? undefined : crumbs.length > 1 ? `/folder/${crumbs.at(-2)!.id}` : top}
      title={
        <nav className="crumbs" aria-label={t('location')}>
          <Crumb to={top} drop={shared ? undefined : null} last={!crumbs.length}>{t(shared ? 'sharedWithMe' : 'myDrive')}</Crumb>
          {crumbs.map((c, i) => (
            <Crumb key={c.id} to={`/folder/${c.id}`} drop={canAdd ? c.id : undefined} last={i === crumbs.length - 1}>{c.name}</Crumb>
          ))}
        </nav>
      }
      empty={canAdd ? <Empty icon={Upload} title={t('emptyDrive')} text={t('emptyDriveText')} /> : <Empty icon={FolderOpen} title={t('emptyReadOnly')} />}
    />
  );
}

function Crumb(p: { to: string; last: boolean; drop?: string | null; children: ReactNode }) {
  const [over, setOver] = useState(false);
  const droppable = p.drop !== undefined && !p.last;
  return (
    <>
      <Link
        to={p.to}
        aria-current={p.last ? 'page' : undefined}
        className={over ? 'is-drop' : ''}
        onDragOver={(e) => droppable && isInternalDrag() && (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          setOver(false);
          if (!droppable || !isInternalDrag()) return;
          e.preventDefault();
          void moveInto(dragIds(), p.drop!);
          setDrag([]);
        }}
      >
        {p.children}
      </Link>
      {!p.last && <ChevronRight size={17} aria-hidden="true" />}
    </>
  );
}

const VIEWS: Record<string, { title: Key; icon: LucideIcon; empty: Key; text: Key }> = {
  shared: { title: 'sharedWithMe', icon: Users, empty: 'emptyShared', text: 'emptySharedText' },
  recent: { title: 'recent', icon: Clock, empty: 'emptyRecent', text: 'emptyRecentText' },
  starred: { title: 'starred', icon: Star, empty: 'emptyStarred', text: 'emptyStarredText' },
  trash: { title: 'trash', icon: Trash2, empty: 'emptyTrashTitle', text: 'emptyTrashText' },
};

export function ViewPage({ me }: { me: Me }) {
  const { view = '' } = useParams();
  const v = VIEWS[view] ?? VIEWS.recent;
  const q = useQuery({
    queryKey: ['view', view],
    queryFn: () => api<Item[]>('GET', `/api/view/${view}`),
    refetchInterval: (query) => pollWhileMoving(query.state.data),
  });
  const trash = view === 'trash';
  return (
    <Explorer
      key={view}
      me={me}
      query={q}
      items={q.data}
      title={<h1 className="page-title">{t(v.title)}</h1>}
      trash={trash}
      fixedOrder={view === 'recent' || trash}
      note={
        trash && q.data?.length ? (
          <div className="notice">
            <span>{me.trashDays ? t('trashNote', { n: me.trashDays }) : ''}</span>
            <Button
              kind="danger"
              icon={Trash2}
              onClick={async () => {
                if (!(await confirm(t('confirmEmpty'), t('cannotUndo'), t('emptyTrash')))) return;
                await attempt(async () => (await api('DELETE', '/api/trash', undefined, inBackground), refresh()));
              }}
            >
              {t('emptyTrash')}
            </Button>
          </div>
        ) : null
      }
      empty={<Empty icon={v.icon} title={t(v.empty)} text={t(v.text)} />}
    />
  );
}

const KINDS = ['folder', 'image', 'video', 'audio', 'pdf', 'document', 'archive'] as const;

export function SearchPage({ me }: { me: Me }) {
  const [params, setParams] = useSearchParams();
  const [text, type] = [params.get('q') ?? '', params.get('type') ?? ''];
  const q = useQuery({
    queryKey: ['search', text, type],
    queryFn: () => api<Item[]>('GET', `/api/search?${new URLSearchParams({ q: text, type })}`),
    placeholderData: keepPreviousData,
  });
  const setType = (next: string) => setParams({ q: text, ...(next ? { type: next } : {}) }, { replace: true });
  return (
    <Explorer
      me={me}
      query={q}
      items={q.data}
      title={<h1 className="page-title clip">{text ? t('searchFor', { q: text }) : t('searchTitle')}</h1>}
      fixedOrder
      note={
        <div className="chips" role="group" aria-label={t('type')}>
          <button aria-pressed={!type} onClick={() => setType('')}>{t('kindAll')}</button>
          {KINDS.map((k) => <button key={k} aria-pressed={type === k} onClick={() => setType(k)}>{t(`kind_${k}`)}</button>)}
        </div>
      }
      empty={<Empty icon={Search} title={t('emptySearch')} text={t('emptySearchText')} />}
    />
  );
}

interface ExplorerProps {
  me: Me;
  query: { isError: boolean; error: unknown; refetch: () => unknown };
  items?: Item[];
  title: ReactNode;
  note?: ReactNode;
  empty: ReactNode;
  trash?: boolean;
  /** Where pasted items go; undefined where nothing can be added. */
  folder?: string | null;
  /** The page one level up. */
  up?: string;
  /** The server already returns the meaningful order (recent, trash, search). */
  fixedOrder?: boolean;
}

function Explorer(p: ExplorerProps) {
  const { me, trash } = p;
  const nav = useNavigate();
  const loc = useLocation();
  const [mode, setMode] = useSaved<'grid' | 'list'>('cd-mode', 'grid');
  const [savedSort, setSort] = useSaved<Sort>('cd-sort', { key: 'name', desc: false });
  const [details, setDetails] = useSaved('cd-details', false);
  const [localSort, setLocalSort] = useState<Sort | null>(null);
  const sort = p.fixedOrder ? localSort : savedSort;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Item | null>(null);
  const [placing, setPlacing] = useState<{ items: Item[]; action: 'move' | 'copy' } | null>(null);

  // The trash always shows everything, since emptying it deletes hidden items too.
  const showHidden = useShowHidden() || !!trash;
  const items = useMemo(() => {
    const list = showHidden ? p.items : p.items?.filter((i) => !isHidden(i));
    return list && (sort ? sortItems(list, sort) : list);
  }, [p.items, sort, showHidden]);
  const hiddenCount = (p.items?.length ?? 0) - (items?.length ?? 0);
  const picked = useMemo(() => items?.filter((i) => selected.has(i.id)) ?? [], [items, selected]);
  // Leaves out items that are no longer on screen, so that dragging never takes them along.
  const pickedIds = useMemo(() => new Set(picked.map((i) => i.id)), [picked]);
  // Grid view shows folders first, so ranges and previews follow what is on screen.
  const visual = useMemo(
    () => (mode === 'grid' ? [...(items ?? [])].sort((a, b) => Number(b.type === 'folder') - Number(a.type === 'folder')) : (items ?? [])),
    [items, mode],
  );

  useEffect(() => setSelected(new Set()), [loc.pathname, loc.search]);

  const select = useCallback(
    (item: Item, how: 'only' | 'toggle' | 'range') => {
      setSelected((old) => {
        if (how === 'only') return new Set([item.id]);
        const next = new Set(old);
        const from = visual.findIndex((i) => i.id === anchor.current);
        if (how === 'range' && from >= 0) {
          const to = visual.findIndex((i) => i.id === item.id);
          for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(visual[i].id);
        } else if (!next.delete(item.id)) next.add(item.id);
        return next;
      });
      if (how !== 'range') anchor.current = item.id;
    },
    [visual],
  );

  const open = (item: Item) => {
    if (trash) return;
    if (item.type === 'folder') void nav(`/folder/${item.id}`);
    else setPreview(item.id);
  };

  const restore = (list: Item[]) =>
    attempt(async () => {
      await act('restore', list.map((i) => i.id), {}, inBackground);
      toast(t('restoredN', { n: list.length }));
      await refresh();
    });
  const destroy = async (list: Item[]) => {
    const names = `${list.slice(0, 4).map((i) => i.name).join(', ')}${list.length > 4 ? '…' : ''}`;
    if (!(await confirm(t('confirmDelete', { n: list.length }), `${names}\n${t('cannotUndo')}`, t('deleteForever'), true))) return;
    await attempt(async () => {
      await act('delete', list.map((i) => i.id), { skipTrash: !trash }, inBackground);
      toast(t('deletedN', { n: list.length }));
      await refresh();
    });
  };
  /** Holding Shift skips the trash. Only owners may do that, since nobody could bring the items back. */
  const remove = (list: Item[], forever: boolean) => {
    if (trash) return destroy(list);
    if (loc.pathname === '/view/shared' || !movable(list)) return;
    if (!forever) return trashItems(list);
    if (list.every((i) => i.role === 'owner')) return destroy(list);
    toast(t('deleteOwnerOnly'), { error: true });
  };

  function menuFor(list: Item[]): MenuEntry[] {
    if (trash) {
      return [
        { label: t('restore'), icon: RotateCcw, keys: 'R', run: () => void restore(list) },
        { label: t('deleteForever'), icon: Trash2, keys: 'Delete', danger: true, run: () => void destroy(list) },
      ];
    }
    const one = list.length === 1 ? list[0] : null;
    const owned = list.every((i) => i.role === 'owner');
    const editable = list.every((i) => i.role !== 'viewer');
    const starred = list.every((i) => i.starred);
    const out: MenuEntry[] = [];
    if (one) out.push({ label: t('open'), icon: FolderOpen, keys: 'Enter', run: () => open(one) });
    out.push({ label: t('download'), icon: Download, keys: 'D', run: () => void attempt(() => downloadItems(list)) });
    if (one && owned) out.push({ label: t('share'), icon: Share2, keys: 'L', run: () => setSharing(one) });
    out.push('line');
    if (one && editable) out.push({ label: t('rename'), icon: Pencil, keys: 'F2', run: () => renameItem(one) });
    if (movable(list)) out.push({ label: t('move'), icon: FolderInput, keys: 'M', run: () => setPlacing({ items: list, action: 'move' }) });
    out.push({ label: t('makeCopy'), icon: Copy, keys: 'C', run: () => setPlacing({ items: list, action: 'copy' }) });
    out.push({ label: t(starred ? 'unstar' : 'star'), icon: starred ? StarOff : Star, keys: 'S', run: () => void starItems(list, !starred) });
    if (one?.type === 'file' && editable) out.push({ label: t('uploadVersion'), icon: Upload, run: () => uploadVersion(one, me) });
    if (owned && me.telegram && !list.some((i) => i.external)) {
      const at = (kind: string) => list.every((i) => i.type === 'file' && (i.target ?? i.storage) === kind);
      if (!at('telegram')) out.push({ label: t('moveToTelegram'), icon: Send, run: () => void changeStorage(list, 'telegram') });
      if (!at('local')) out.push({ label: t('moveToLocal'), icon: HardDrive, run: () => void changeStorage(list, 'local') });
    }
    if (one) out.push({ label: t('details'), icon: Info, keys: 'I', run: () => (setSelected(new Set([one.id])), setDetails(true)) });
    out.push('line');
    if (loc.pathname === '/view/shared') {
      out.push({
        label: t('leaveShare'),
        icon: LogOut,
        run: () => void attempt(async () => {
          await Promise.all(list.map((i) => api('DELETE', `/api/nodes/${i.id}/shares/${me.id}`)));
          await refresh();
        }),
      });
    } else if (movable(list)) {
      out.push({ label: t('toTrash'), icon: Trash2, keys: 'Delete', danger: true, run: (e) => void remove(list, e.shiftKey) });
    }
    if (out.at(-1) === 'line') out.pop();
    return out;
  }

  const onMenu = (item: Item, at: { x: number; y: number } | Element) => {
    let list = picked;
    if (!selected.has(item.id)) {
      list = [item];
      setSelected(new Set([item.id]));
      anchor.current = item.id;
    }
    if (at instanceof Element) openMenu(at, menuFor(list));
    else openMenuAt(at.x, at.y, menuFor(list));
  };

  // Keyboard shortcuts act on the selection, or else on the item that has the focus.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (keysTaken(e)) return;
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.item')?.dataset.id;
    const list = picked.length ? picked : (items?.filter((i) => i.id === focused) ?? []);
    const one = list.length === 1 ? list[0] : null;
    const key = e.key.toLowerCase();
    const run = (job: () => unknown) => {
      e.preventDefault();
      if (!e.repeat) void job();
    };
    if (e.ctrlKey || e.metaKey) {
      if (e.altKey || e.shiftKey) return;
      if (key === 'a') run(() => setSelected(new Set(items?.map((i) => i.id))));
      else if (trash || getSelection()?.toString()) return;
      else if (key === 'c' && list.length) run(() => toClipboard(list, 'copy'));
      else if (key === 'x' && list.length && movable(list)) run(() => toClipboard(list, 'move'));
      else if (key === 'v' && clipboardFull()) run(() => (p.folder === undefined ? toast(t('pasteNowhere'), { error: true }) : pasteInto(p.folder)));
    } else if (e.altKey) {
      if (e.key === 'ArrowUp' && p.up) run(() => nav(p.up!));
    } else if (e.key === 'Escape') setSelected(new Set());
    else if (e.key === 'Delete' && list.length) run(() => remove(list, e.shiftKey));
    else if (/^Arrow/.test(e.key)) {
      const all = [...document.querySelectorAll<HTMLElement>('.item')];
      const at = all.indexOf(document.activeElement as HTMLElement);
      if (!all.length) return;
      e.preventDefault();
      if (at < 0) return all[0].focus();
      let next = at + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1);
      if (mode === 'grid' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        const here = all[at].getBoundingClientRect();
        const down = e.key === 'ArrowDown';
        const row = all
          .map((el, i) => ({ i, r: el.getBoundingClientRect() }))
          .filter(({ r }) => (down ? r.top >= here.bottom - 2 : r.bottom <= here.top + 2))
          .sort((a, b) => (down ? a.r.top - b.r.top : b.r.top - a.r.top) || Math.abs(a.r.left - here.left) - Math.abs(b.r.left - here.left));
        next = row[0]?.i ?? at;
      }
      all[next]?.focus();
    } else if (e.shiftKey) return;
    else if (key === 'v') run(() => setMode(mode === 'grid' ? 'list' : 'grid'));
    else if (key === 'h' && !trash) run(toggleHidden);
    else if (key === 'i') {
      run(() => {
        if (!details && one) setSelected(new Set([one.id]));
        setDetails(!details);
      });
    } else if (!list.length) return;
    else if (trash) {
      if (key === 'r') run(() => restore(list));
    } else if (e.key === 'F2' && one && one.role !== 'viewer') run(() => renameItem(one));
    else if (key === 'd') run(() => attempt(() => downloadItems(list)));
    else if (key === 's') run(() => starItems(list, !list.every((i) => i.starred)));
    else if (key === 'l' && one?.role === 'owner') run(() => setSharing(one));
    else if (key === 'c') run(() => setPlacing({ items: list, action: 'copy' }));
    else if (key === 'm' && movable(list)) run(() => setPlacing({ items: list, action: 'move' }));
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keys.current(e);
    addEventListener('keydown', h);
    return () => removeEventListener('keydown', h);
  }, []);

  const files = visual.filter((i) => i.type === 'file');
  const gone = p.query.isError && p.query.error instanceof ApiFailure && p.query.error.status === 404;
  const sortMenu = (el: Element) => {
    const now = sort ?? { key: 'name', desc: false };
    const put = p.fixedOrder ? setLocalSort : setSort;
    openMenu(
      el,
      (['name', 'updatedAt', 'size'] as const).map((key) => ({
        label: t(key === 'updatedAt' ? 'modified' : key),
        checked: !!sort && now.key === key,
        run: () => put({ key, desc: sort && now.key === key ? !now.desc : key !== 'name' }),
      })),
    );
  };

  return (
    <div className="explorer">
      <main
        className="content"
        onClick={(e) => onBlank(e.target) && setSelected(new Set())}
        onContextMenu={(e) => p.folder !== undefined && onBlank(e.target) && setSelected(new Set())}
      >
        <div className={picked.length ? 'bar is-selecting' : 'bar'}>
          {picked.length ? (
            <div className="selection">
              <IconButton icon={X} label={t('clearSelection')} onClick={() => setSelected(new Set())} />
              <strong>{t('selectedN', { n: picked.length })}</strong>
              {trash ? (
                <>
                  <IconButton icon={RotateCcw} label={t('restore')} onClick={() => void restore(picked)} />
                  <IconButton icon={Trash2} label={t('deleteForever')} onClick={() => void destroy(picked)} />
                </>
              ) : (
                <>
                  <IconButton icon={Download} label={t('download')} onClick={() => void attempt(() => downloadItems(picked))} />
                  {picked.length === 1 && picked[0].role === 'owner' && <IconButton icon={Share2} label={t('share')} onClick={() => setSharing(picked[0])} />}
                  {loc.pathname !== '/view/shared' && movable(picked) && (
                    <>
                      <IconButton icon={FolderInput} label={t('move')} onClick={() => setPlacing({ items: picked, action: 'move' })} />
                      <IconButton icon={Trash2} label={t('toTrashHint')} onClick={(e) => void remove(picked, e.shiftKey)} />
                    </>
                  )}
                  <IconButton icon={MoreVertical} label={t('more')} onClick={(e) => openMenu(e.currentTarget, menuFor(picked))} />
                </>
              )}
            </div>
          ) : (
            p.title
          )}
          <div className="bar-tools">
            <IconButton icon={ArrowUpDown} label={t('sortBy')} onClick={(e) => sortMenu(e.currentTarget)} />
            <IconButton icon={mode === 'grid' ? List : LayoutGrid} label={t(mode === 'grid' ? 'viewList' : 'viewGrid')} onClick={() => setMode(mode === 'grid' ? 'list' : 'grid')} />
            {!trash && <IconButton icon={showHidden ? Eye : EyeOff} label={t(showHidden ? 'hideHidden' : 'showHidden')} onClick={toggleHidden} />}
            <IconButton icon={PanelRight} label={t('details')} active={details} onClick={() => setDetails(!details)} />
          </div>
        </div>
        {p.note}
        {p.query.isError && (gone || !items) ? (
          <LoadError error={p.query.error} retry={() => void p.query.refetch()} />
        ) : !items ? (
          <div className="grid grid-files" aria-busy="true" aria-label={t('loading')}>{Array.from({ length: 8 }, (_, i) => <div key={i} className="ghost" />)}</div>
        ) : items.length ? (
          <ItemList
            items={items}
            mode={mode}
            sort={sort ?? undefined}
            onSort={p.fixedOrder ? setLocalSort : setSort}
            selected={pickedIds}
            onSelect={select}
            onOpen={open}
            onMenu={onMenu}
            thumbUrl={(i) => `/api/files/${i.id}/thumb`}
            draggable={!trash}
            extra={{ label: 'owner', cell: (i) => i.ownerName }}
            dateKey={trash ? { label: 'deletedAt', get: (i) => i.trashedAt! } : undefined}
          />
        ) : hiddenCount ? (
          <Empty icon={EyeOff} title={t('onlyHidden')} />
        ) : (
          p.empty
        )}
        {hiddenCount > 0 && (
          <p className="hidden-note">
            {t('hiddenN', { n: hiddenCount })}
            <Button kind="quiet" icon={Eye} onClick={toggleHidden}>{t('showHidden')}</Button>
          </p>
        )}
      </main>
      {details && <DetailsPanel item={picked.length === 1 ? picked[0] : null} count={picked.length} onClose={() => setDetails(false)} />}

      {preview && files.some((f) => f.id === preview) && (
        <Preview
          items={files}
          current={preview}
          onChange={setPreview}
          onClose={() => setPreview(null)}
          contentUrl={(i) => `/api/files/${i.id}`}
          onShare={(i) => setSharing(i as Item)}
          editable
        />
      )}
      {sharing && <ShareDialog item={sharing} onClose={() => setSharing(null)} />}
      {placing && (
        <FolderPicker
          title={t(placing.action === 'move' ? 'moveTo' : 'copyTo')}
          action={t(placing.action === 'move' ? 'moveHere' : 'copyHere')}
          hide={placing.action === 'move' ? placing.items.map((i) => i.id) : []}
          start={placing.items[0].role === 'owner' || placing.action === 'move' ? placing.items[0].parentId : null}
          onClose={() => setPlacing(null)}
          onPick={async (parentId) => {
            const { action, items: list } = placing;
            let closed = false;
            const close = () => {
              if (closed) return;
              closed = true;
              setPlacing(null);
              setSelected(new Set());
            };
            try {
              await act(action, list.map((i) => i.id), { parentId }, () => (close(), inBackground()));
            } catch (e) {
              if (!closed) throw e;
              return toast(errorText(e), { error: true });
            }
            toast(t(action === 'move' ? 'movedN' : 'copiedN', { n: list.length }));
            close();
            await refresh();
          }}
        />
      )}
    </div>
  );
}
