import { ArrowDown, ArrowUp, Check, HardDrive, Link2, LoaderCircle, MoreVertical, Network, Send, Star, TriangleAlert, Users } from 'lucide-react';
import { useEffect, useImperativeHandle, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import { flushSync } from 'react-dom';
import type { Item } from './api';
import { isInternalDrag, dragIds, moveInto, setDrag } from './actions';
import { bytes, when, whenFull } from './format';
import { locale, t, type Key } from './i18n';
import { kindOf, KindIcon } from './kinds';
import { lacksThumb, lazyThumb } from './thumbs';
import { columnsOf, Windowed } from './Windowed';

export type SortKey = 'name' | 'updatedAt' | 'size';
export interface Sort {
  key: SortKey;
  desc: boolean;
}

/** The fields both signed-in and public listings share. */
export type Listed = Pick<Item, 'id' | 'type' | 'name' | 'mime' | 'size' | 'updatedAt' | 'thumb'> & Partial<Item>;

export function sortItems<T extends Listed>(items: T[], s: Sort): T[] {
  const names = new Intl.Collator(locale(), { numeric: true, sensitivity: 'base' });
  const dir = s.desc ? -1 : 1;
  return [...items].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    const d = s.key === 'name' ? 0 : a[s.key] - b[s.key];
    return dir * (d || names.compare(a.name, b.name));
  });
}

export function StorageMark({ item }: { item: Listed }) {
  if (!item.storage) return null;
  if (item.target) {
    if (item.transferError) {
      return <span className="mark is-warn" title={t('transferRetrying', { e: item.transferError })}><TriangleAlert size={14} /></span>;
    }
    const label = `${t(item.target === 'telegram' ? 'sendingToTelegram' : 'bringingBack')}${item.progress != null ? ` ${Math.round(item.progress * 100)}%` : ''}`;
    return <span className="mark" data-tone={item.target} title={label} role="img" aria-label={label}><LoaderCircle size={14} className="spin" /></span>;
  }
  const label = `${t('storedOn')}: ${t(item.storage)}`;
  return (
    <span className="mark" data-tone={item.storage} title={label} role="img" aria-label={label}>
      {item.storage === 'telegram' ? <Send size={14} /> : item.storage === 'external' ? <Network size={14} /> : <HardDrive size={14} />}
    </span>
  );
}

const Badges = ({ item }: { item: Listed }) => (
  <>
    {item.starred && <Star size={14} className="badge-star" aria-label={t('starred')} />}
    {item.shared && <Users size={14} aria-label={t('people')} />}
    {item.hasLink && <Link2 size={14} aria-label={t('publicLinks')} />}
  </>
);

export function Thumb({ item, src }: { item: Listed; src: string }) {
  const [broken, setBroken] = useState(false);
  return item.thumb && !broken ? (
    <img src={`${src}?v=${item.thumb}`} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setBroken(true)} />
  ) : (
    <LazyThumb item={item} />
  );
}

function LazyThumb({ item }: { item: Listed }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const wanted = lacksThumb(item);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      void lazyThumb(item).then((u) => live && setUrl(u));
    });
    seen.observe(ref.current!);
    return () => {
      live = false;
      seen.disconnect();
    };
  }, [wanted, item.id, item.updatedAt]);
  return url ? <img src={url} alt="" draggable={false} /> : <span ref={ref}><KindIcon item={item} size={40} /></span>;
}

interface Props<T extends Listed> {
  items: T[];
  mode: 'grid' | 'list';
  sort?: Sort;
  onSort?: (s: Sort) => void;
  selected?: Set<string>;
  onSelect?: (item: T, how: 'only' | 'toggle' | 'range') => void;
  onOpen: (item: T) => void;
  onMenu?: (item: T, at: { x: number; y: number } | Element) => void;
  thumbUrl: (item: T) => string;
  /** Fourth column in list view. */
  extra?: { label: Key; cell: (item: T) => ReactNode };
  dateKey?: { label: Key; get: (item: T) => number };
  draggable?: boolean;
  control?: Ref<ListControl>;
}

export interface ListControl {
  /** Moves the focus the way an arrow key points. */
  move: (key: string) => void;
}

export function ItemList<T extends Listed>(p: Props<T>) {
  const { selected, onSelect } = p;
  const date = p.dateKey ?? { label: 'modified' as Key, get: (i: T) => i.updatedAt };
  const root = useRef<HTMLDivElement>(null);
  const [keep, setKeep] = useState<string | null>(null);

  const groups = (
    p.mode === 'grid'
      ? [
          { key: 'folders' as Key, items: p.items.filter((i) => i.type === 'folder') },
          { key: 'files' as Key, items: p.items.filter((i) => i.type === 'file') },
        ]
      : [{ key: 'files' as Key, items: p.items }]
  ).filter((g) => g.items.length);

  /** Works on the items rather than the page, where only those near the screen exist. */
  const neighbour = (id: string | undefined, key: string): T | undefined => {
    const g = groups.findIndex((x) => x.items.some((i) => i.id === id));
    if (g < 0) return groups[0]?.items[0];
    const { items } = groups[g];
    const at = items.findIndex((i) => i.id === id);
    const forward = key === 'ArrowDown' || key === 'ArrowRight';
    const other = groups[g + (forward ? 1 : -1)]?.items;
    if (p.mode === 'list' || key === 'ArrowLeft' || key === 'ArrowRight') return items[at + (forward ? 1 : -1)] ?? other?.at(forward ? 0 : -1);
    const columns = [...root.current!.querySelectorAll('.grid')].map(columnsOf);
    const [line, column] = [Math.floor(at / columns[g]), at % columns[g]];
    if (forward && line < Math.floor((items.length - 1) / columns[g])) return items[Math.min(at + columns[g], items.length - 1)];
    if (!forward && line) return items[at - columns[g]];
    if (!other) return items[at];
    // Folders and files may have columns of different widths, so aim for the same place across the page.
    const across = columns[g + (forward ? 1 : -1)];
    const start = forward ? 0 : Math.floor((other.length - 1) / across) * across;
    return other[Math.min(start + Math.min(Math.round((column * across) / columns[g]), across - 1), other.length - 1)];
  };
  useImperativeHandle(p.control, () => ({
    move: (key) => {
      const next = neighbour(document.activeElement?.closest<HTMLElement>('.item')?.dataset.id, key);
      if (!next) return;
      flushSync(() => setKeep(next.id));
      root.current!.querySelector<HTMLElement>(`[data-id="${CSS.escape(next.id)}"]`)?.focus();
    },
  }));

  const listbox = {
    ref: root,
    role: 'listbox',
    'aria-multiselectable': true,
    'aria-label': t('files'),
    onFocus: (e: React.FocusEvent) => setKeep(e.target.closest<HTMLElement>('.item')?.dataset.id ?? null),
  };
  const itemProps = (item: T, index: number, count: number, style?: CSSProperties) => {
    const isSelected = !!selected?.has(item.id);
    const dropTarget = p.draggable && item.type === 'folder' && item.role !== 'viewer';
    return {
      role: 'option',
      tabIndex: 0,
      style,
      'aria-posinset': index + 1,
      'aria-setsize': count,
      'aria-selected': isSelected,
      'data-id': item.id,
      className: isSelected ? 'item is-selected' : 'item',
      onClick: (e: React.MouseEvent) => {
        const touch = (e.nativeEvent as PointerEvent).pointerType === 'touch';
        if (!onSelect) return p.onOpen(item);
        if (e.ctrlKey || e.metaKey) onSelect(item, 'toggle');
        else if (e.shiftKey) onSelect(item, 'range');
        else if (touch) selected!.size ? onSelect(item, 'toggle') : p.onOpen(item);
        else onSelect(item, 'only');
      },
      onDoubleClick: (e: React.MouseEvent) => onSelect && !e.ctrlKey && !e.shiftKey && (e.nativeEvent as PointerEvent).pointerType !== 'touch' && p.onOpen(item),
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter') p.onOpen(item);
        else if (e.key === ' ' && onSelect) {
          e.preventDefault();
          onSelect(item, 'toggle');
        }
      },
      onContextMenu: (e: React.MouseEvent) => {
        if (!p.onMenu) return;
        e.preventDefault();
        p.onMenu(item, { x: e.clientX, y: e.clientY });
      },
      draggable: p.draggable && !item.mount,
      onDragStart: (e: React.DragEvent) => {
        if (!p.draggable) return;
        const ids = isSelected ? [...selected!] : [item.id];
        setDrag(ids);
        // The end of the drag is only reported to an item that still exists.
        setKeep(item.id);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', item.name);
      },
      onDragEnd: () => setDrag([]),
      onDragOver: (e: React.DragEvent) => {
        if (!dropTarget || !isInternalDrag() || dragIds().includes(item.id)) return;
        e.preventDefault();
        e.currentTarget.classList.add('is-drop');
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) e.currentTarget.classList.remove('is-drop');
      },
      onDrop: (e: React.DragEvent) => {
        e.currentTarget.classList.remove('is-drop');
        if (!dropTarget || !isInternalDrag() || dragIds().includes(item.id)) return;
        e.preventDefault();
        void moveInto(dragIds(), item.id);
        setDrag([]);
      },
    };
  };

  const tick = (item: T) =>
    onSelect && (
      <button
        className="tick"
        role="checkbox"
        tabIndex={-1}
        aria-checked={!!selected?.has(item.id)}
        aria-label={t('selectItem', { name: item.name })}
        onClick={(e) => (e.stopPropagation(), onSelect(item, e.shiftKey ? 'range' : 'toggle'))}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <Check size={13} strokeWidth={3} />
      </button>
    );
  const dots = (item: T) =>
    p.onMenu && (
      <button
        className="icon-btn dots"
        aria-label={t('more')}
        title={t('more')}
        onClick={(e) => (e.stopPropagation(), p.onMenu!(item, e.currentTarget))}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <MoreVertical size={17} />
      </button>
    );

  if (p.mode === 'grid') {
    return (
      <div {...listbox}>
        {groups.map((g) => (
          <div key={g.key} className="grid-group" role="group" aria-label={t(g.key)}>
            <h2 className="group-title">{t(g.key)}</h2>
            <Windowed
              items={g.items}
              className={`grid grid-${g.key}`}
              keep={keep}
              render={(item, i, style) =>
                item.type === 'folder' ? (
                  <div key={item.id} {...itemProps(item, i, g.items.length, style)}>
                    {tick(item)}
                    <KindIcon item={item} size={22} />
                    <span className="clip name" title={item.name}>{item.name}</span>
                    <span className="badges"><Badges item={item} /></span>
                    {dots(item)}
                  </div>
                ) : (
                  <div key={item.id} {...itemProps(item, i, g.items.length, style)}>
                    {tick(item)}
                    <div className="shot" data-kind={kindOf(item)}><Thumb item={item} src={p.thumbUrl(item)} /></div>
                    <div className="card-foot">
                      <div>
                        <span className="clip name" title={item.name}>{item.name}</span>
                        <small>{bytes(item.size)} · {when(date.get(item))}<StorageMark item={item} /><Badges item={item} /></small>
                      </div>
                      {dots(item)}
                    </div>
                  </div>
                )
              }
            />
          </div>
        ))}
      </div>
    );
  }

  const head = (key: SortKey, label: Key) => {
    const on = p.sort?.key === key;
    if (!p.onSort) return <span>{t(label)}</span>;
    return (
      <button onClick={() => p.onSort!({ key, desc: on ? !p.sort!.desc : key !== 'name' })} aria-label={`${t('sortBy')}: ${t(label)}`}>
        {t(label)}
        {on && (p.sort!.desc ? <ArrowDown size={14} /> : <ArrowUp size={14} />)}
      </button>
    );
  };
  return (
    <div className="rows">
      <div className="row-head">
        <span className="col-name">{head('name', 'name')}</span>
        {p.extra && <span className="col-extra">{t(p.extra.label)}</span>}
        <span className="col-date">{head('updatedAt', date.label)}</span>
        <span className="col-size">{head('size', 'size')}</span>
        <span className="col-mark" />
        <span className="col-dots" />
      </div>
      <div {...listbox}>
        <Windowed
          items={p.items}
          keep={keep}
          render={(item, i, style) => (
            <div key={item.id} {...itemProps(item, i, p.items.length, style)}>
              <span className="col-name">
                {tick(item)}
                <KindIcon item={item} />
                <span className="clip name" title={item.name}>{item.name}</span>
                <span className="badges"><Badges item={item} /></span>
              </span>
              {p.extra && <span className="col-extra clip">{p.extra.cell(item)}</span>}
              <span className="col-date" title={whenFull(date.get(item))}>{when(date.get(item))}</span>
              <span className="col-size">{item.type === 'file' && item.size >= 0 ? bytes(item.size) : '–'}</span>
              <span className="col-mark"><StorageMark item={item} /></span>
              <span className="col-dots">{dots(item)}</span>
            </div>
          )}
        />
      </div>
    </div>
  );
}
