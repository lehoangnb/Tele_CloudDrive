import { useQuery } from '@tanstack/react-query';
import { Clock, Download, Eye, EyeOff, FilePlus2, FolderPlus, FolderUp, HardDrive, Keyboard, Languages, Link2, LogOut, Menu, Monitor, Moon, Plus, Search, Send, ShieldCheck, Star, Sun, Trash2, Upload, UserRound, Users, X, type LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { act, api, folderPath, listingKey, queryClient, refresh, shownDrive, type Listing, type Me, type StorageKind } from './api';
import { beginUpload, isInternalDrag, newFolder, newTextFile } from './actions';
import { MyDrive, NavItem } from './Drives';
import { toggleHidden, useShowHidden } from './hidden';
import { getLang, setLang, t, type Key } from './i18n';
import { setTheme, useTheme, type Theme } from './theme';
import { useInstall } from './pwa';
import { showShortcuts, ShortcutsLayer } from './Shortcuts';
import { attempt, IconButton, keysTaken, Logo, onBlank, openMenu, openMenuAt, Segments, toast, type MenuEntry } from './ui';
import { readDrop, readInput } from './uploads';
import { UploadTray } from './UploadTray';

const NAV: { to: string; key: Key; icon: LucideIcon }[] = [
  { to: '/view/shared', key: 'sharedWithMe', icon: Users },
  { to: '/view/recent', key: 'recent', icon: Clock },
  { to: '/view/starred', key: 'starred', icon: Star },
  { to: '/links', key: 'links', icon: Link2 },
  { to: '/view/trash', key: 'trash', icon: Trash2 },
];
const THEMES: { id: Theme; key: Key; icon: LucideIcon }[] = [
  { id: 'light', key: 'themeLight', icon: Sun },
  { id: 'dark', key: 'themeDark', icon: Moon },
  { id: 'system', key: 'themeSystem', icon: Monitor },
];

export const themeMenu = (now: Theme) => THEMES.map((x) => ({ label: t(x.key), icon: x.icon, checked: now === x.id, run: () => setTheme(x.id) }));

/** The folder on screen, if the user can add things to it; otherwise their own root. */
function useTarget(): { id: string | null; name: string } {
  const loc = useLocation();
  const on = shownDrive(loc);
  const id = /^\/folder\/([\w-]+)/.exec(loc.pathname)?.[1] ?? null;
  // Only watches the listing that the page itself loads.
  const { data } = useQuery<Listing>({ queryKey: listingKey(id, on), enabled: false });
  if (!id || data?.role === 'viewer') return { id: null, name: t(on ?? 'myDrive') };
  return { id, name: data?.folder?.name ?? '…' };
}

const toTrash = (ids: string[]) =>
  attempt(async () => {
    await act('trash', ids);
    toast(t('trashedN', { n: ids.length }));
    await refresh();
  });

export function Shell({ me, appName, children }: { me: Me; appName: string; children: ReactNode }) {
  const [drawer, setDrawer] = useState(false);
  const [dropping, setDropping] = useState(false);
  const theme = useTheme();
  const showHidden = useShowHidden();
  const target = useTarget();
  const loc = useLocation();
  const nav = useNavigate();
  const on = shownDrive(loc);
  /** What is added while looking at one drive goes there, or it would not show up. */
  const adding = useMemo(() => (on === 'local' || (on && me.telegram) ? { ...me, defaultStorage: on } : me), [me, on]);
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const destination = useRef<string | null>(null);

  useEffect(() => setDrawer(false), [loc]);

  // Files can be dropped anywhere in the window.
  useEffect(() => {
    let depth = 0;
    const external = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files') && !isInternalDrag();
    const blocked = () => !!document.querySelector('dialog[open]');
    const enter = (e: DragEvent) => external(e) && ++depth && !blocked() && setDropping(true);
    const leave = (e: DragEvent) => external(e) && --depth <= 0 && ((depth = 0), setDropping(false));
    const over = (e: DragEvent) => external(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!external(e)) return;
      e.preventDefault();
      depth = 0;
      setDropping(false);
      if (!blocked()) void readDrop(e.dataTransfer!).then((p) => beginUpload(p, target.id, adding));
    };
    addEventListener('dragenter', enter);
    addEventListener('dragleave', leave);
    addEventListener('dragover', over);
    addEventListener('drop', drop);
    return () => {
      removeEventListener('dragenter', enter);
      removeEventListener('dragleave', leave);
      removeEventListener('dragover', over);
      removeEventListener('drop', drop);
    };
  }, [target.id, adding]);

  const pick = (input: HTMLInputElement) => {
    destination.current = target.id;
    input.click();
  };
  const onPicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) void beginUpload(readInput(e.target.files), destination.current, adding);
    e.target.value = '';
  };

  // Only where what is added will show up.
  const here = loc.pathname === '/' || !!target.id;
  const uploadItems = () => [
    { label: t('uploadFiles'), icon: Upload, keys: here ? 'U' : undefined, run: () => pick(files.current!) },
    { label: t('uploadFolder'), icon: FolderUp, keys: here ? 'Shift+U' : undefined, run: () => pick(folder.current!) },
  ];
  const newItems = (): MenuEntry[] => [
    ...uploadItems(),
    'line',
    { label: t('newFolder'), icon: FolderPlus, keys: here ? 'N' : undefined, run: () => newFolder(target.id) },
    { label: t('newTextFile'), icon: FilePlus2, keys: here ? 'T' : undefined, run: () => newTextFile(target.id, adding) },
  ];
  /** Right-clicking the empty space of a folder offers what can be added to it, and whether to show hidden items. */
  const onContextMenu = (e: React.MouseEvent) => {
    if (!here || !onBlank(e.target)) return;
    e.preventDefault();
    openMenuAt(e.clientX, e.clientY, [
      ...newItems(),
      'line',
      { label: t(showHidden ? 'hideHidden' : 'showHidden'), icon: showHidden ? EyeOff : Eye, keys: 'H', run: toggleHidden },
    ]);
  };

  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || keysTaken(e)) return;
    const key = e.key.toLowerCase();
    let run: (() => void) | undefined;
    if (key === '?') run = showShortcuts;
    else if (!here) return;
    else if (key === 'u') run = () => pick(e.shiftKey ? folder.current! : files.current!);
    else if (e.shiftKey) return;
    else if (key === 'n') run = () => newFolder(target.id);
    else if (key === 't') run = () => newTextFile(target.id, adding);
    if (!run) return;
    e.preventDefault();
    run();
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keys.current(e);
    addEventListener('keydown', h);
    return () => removeEventListener('keydown', h);
  }, []);

  const saveTo = (kind: StorageKind) => {
    queryClient.setQueryData<Me>(['me'], { ...me, defaultStorage: kind });
    void attempt(() => api('PATCH', '/api/me', { defaultStorage: kind }));
    if (on) void nav(folderPath(target.id, kind));
  };

  return (
    <div className={`shell${drawer ? ' drawer-open' : ''}`}>
      <input ref={files} type="file" multiple hidden onChange={onPicked} data-testid="files" />
      <input ref={folder} type="file" hidden onChange={onPicked} {...{ webkitdirectory: '' }} />

      <aside className="side">
        <div className="side-brand">
          <Logo size={34} />
          <span>{appName}</span>
          <IconButton icon={X} label={t('close')} className="drawer-close" onClick={() => setDrawer(false)} />
        </div>
        <button className="new-btn" onClick={(e) => openMenu(e.currentTarget, newItems(), 'left')} aria-haspopup="menu">
          <Plus size={20} strokeWidth={2.4} />{t('newItem')}
        </button>
        {me.telegram && (
          <div className="save-to">
            <span>{t('saveTo')}</span>
            <Segments
              label={t('saveTo')}
              value={adding.defaultStorage}
              onChange={saveTo}
              options={[
                { id: 'local', label: t('local'), icon: HardDrive, tone: 'local' },
                { id: 'telegram', label: t('telegram'), icon: Send, tone: 'telegram' },
              ]}
            />
          </div>
        )}
        <nav>
          <MyDrive me={me} />
          {NAV.map((n) => (
            <NavItem key={n.to} to={n.to} active={loc.pathname === n.to} drop={n.to === '/view/trash' ? toTrash : undefined}>
              <n.icon size={19} />{t(n.key)}
            </NavItem>
          ))}
        </nav>
      </aside>
      <div className="scrim" onClick={() => setDrawer(false)} />

      <div className="main" onContextMenu={onContextMenu}>
        <header className="top">
          <IconButton icon={Menu} label={t('menu')} className="drawer-toggle" onClick={() => setDrawer(true)} />
          <SearchBox />
          <button className="lang-btn" onClick={() => setLang(getLang() === 'vi' ? 'en' : 'vi')} title={t('language')} aria-label={`${t('language')}: ${getLang() === 'vi' ? 'Tiếng Việt' : 'English'}`}>
            <Languages size={18} />{getLang().toUpperCase()}
          </button>
          <IconButton
            icon={THEMES.find((x) => x.id === theme)!.icon}
            label={t('theme')}
            onClick={(e) => openMenu(e.currentTarget, themeMenu(theme))}
          />
          <UserMenu me={me} />
        </header>
        {children}
      </div>

      {dropping && (
        <div className="drop-veil">
          <div><Upload size={34} /><strong>{t('dropHere', { name: target.name })}</strong></div>
        </div>
      )}
      {here && (
        <button className="fab" title={t('upload')} aria-label={t('upload')} aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, uploadItems())}>
          <Upload size={24} strokeWidth={2.2} />
        </button>
      )}
      <UploadTray />
      <ShortcutsLayer />
    </div>
  );
}

function SearchBox() {
  const nav = useNavigate();
  const loc = useLocation();
  const [params] = useSearchParams();
  const urlQ = loc.pathname === '/search' ? (params.get('q') ?? '') : '';
  const [q, setQ] = useState(urlQ);
  const ref = useRef<HTMLInputElement>(null);
  const timer = useRef(0);
  useEffect(() => {
    if (document.activeElement !== ref.current) setQ(urlQ);
  }, [urlQ]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === '/' && !(e.target as Element).closest('input,textarea,select,dialog')) {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  const go = (value: string) => {
    const type = params.get('type');
    const search = new URLSearchParams({ q: value.trim(), ...(type ? { type } : {}) });
    void nav(`/search?${search}`, { replace: loc.pathname === '/search' });
  };
  return (
    <form
      className="search"
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        clearTimeout(timer.current);
        go(q);
      }}
    >
      <Search size={18} />
      <input
        ref={ref}
        type="search"
        value={q}
        placeholder={t('search')}
        aria-label={t('search')}
        onChange={(e) => {
          const v = e.target.value;
          setQ(v);
          clearTimeout(timer.current);
          if (v.trim()) timer.current = window.setTimeout(() => go(v), 300);
        }}
      />
      <kbd>/</kbd>
    </form>
  );
}

function UserMenu({ me }: { me: Me }) {
  const nav = useNavigate();
  const install = useInstall();
  return (
    <button
      className="avatar"
      aria-haspopup="menu"
      aria-label={me.name}
      title={me.name}
      onClick={(e) =>
        openMenu(e.currentTarget, [
          { heading: `${me.name} · @${me.username}` },
          { label: t('settings'), icon: UserRound, run: () => void nav('/account') },
          ...(me.role === 'admin' ? [{ label: t('admin'), icon: ShieldCheck, run: () => void nav('/admin') }] : []),
          { label: t('shortcuts'), icon: Keyboard, keys: '?', run: showShortcuts },
          ...(install ? [{ label: t('installApp'), icon: Download, run: install }] : []),
          'line',
          {
            label: t('signOut'),
            icon: LogOut,
            run: () => void attempt(async () => {
              await api('POST', '/api/logout');
              location.assign('/');
            }),
          },
        ])
      }
    >
      {me.name.trim().split(/\s+/).at(-1)![0].toUpperCase()}
    </button>
  );
}
