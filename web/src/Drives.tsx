import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronDown, HardDrive, Network, Send, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { api, ApiFailure, errorText, folderPath, listingKey, shownDrive, type Drive, type Listing, type Me } from './api';
import { changeStorage, dragIds, isInternalDrag, moveInto, setDrag } from './actions';
import { bytes } from './format';
import { t } from './i18n';
import { useSaved } from './ui';

/** A line of the sidebar. With `drop`, items can be dragged onto it. */
export function NavItem(p: { to: string; active: boolean; tone?: string; title?: string; drop?: (ids: string[]) => unknown; children: ReactNode }) {
  return (
    <Link
      to={p.to}
      title={p.title}
      data-tone={p.tone}
      aria-current={p.active ? 'page' : undefined}
      className={p.active ? 'is-active' : ''}
      onDragOver={(e) => {
        if (!p.drop || !isInternalDrag()) return;
        e.preventDefault();
        e.currentTarget.classList.add('is-drop');
      }}
      onDragLeave={(e) => e.currentTarget.classList.remove('is-drop')}
      onDrop={(e) => {
        e.currentTarget.classList.remove('is-drop');
        const ids = dragIds();
        if (!p.drop || !ids.length) return;
        e.preventDefault();
        void p.drop(ids);
        setDrag([]);
      }}
    >
      {p.children}
    </Link>
  );
}

/** "My drive" and under it every place its files are kept in, with the space there. */
export function MyDrive({ me }: { me: Me }) {
  const loc = useLocation();
  const [open, setOpen] = useSaved('cd-drives-open', true);
  const { data: mounts = [] } = useQuery({
    queryKey: ['drives'],
    queryFn: () => api<Drive[]>('GET', '/api/drives'),
    refetchInterval: (q) => (q.state.data?.some((d) => d.pending) ? 5000 : 60_000),
  });
  const on = shownDrive(loc);
  const id = /^\/folder\/([\w-]+)/.exec(loc.pathname)?.[1];
  // Only watches the listing that the page itself loads. Until that is there, the folder before it tells where we are.
  const { data } = useQuery<Listing>({ queryKey: listingKey(id ?? null, on), enabled: false, placeholderData: keepPreviousData });
  const mount = id ? mounts.find((d) => d.id === id || data?.crumbs.some((c) => c.id === d.id)) : undefined;

  const { local, telegram } = me.usage;
  const limit = me.quota || (me.disk ? local + me.disk.free : 0);
  const space = limit ? { total: limit, free: Math.max(0, limit - local) } : null;
  const attention = full(space) || mounts.some((d) => d.problem || full(d.space));
  return (
    <div className="my-drive">
      <NavItem to="/" active={!on && !mount && (loc.pathname === '/' || !!id)} drop={(ids) => moveInto(ids, null)}>
        <HardDrive size={19} />{t('myDrive')}
      </NavItem>
      <button className="drives-fold" aria-expanded={open} aria-label={t('drives')} title={t('drives')} onClick={() => setOpen(!open)}>
        {!open && attention && <i role="img" title={t('drivesAttention')} aria-label={t('drivesAttention')} />}
        <ChevronDown size={17} />
      </button>
      {open && (
        <ul className="drives">
          <li>
            {/* What is on another machine has to move here first, which also takes it out of that machine. */}
            <DriveRow
              to={folderPath(null, 'local')} icon={HardDrive} tone="local" name={t('local')} active={on === 'local'}
              space={space} note={bytes(local)} drop={(ids) => (mount ? moveInto(ids, null) : changeStorage(ids, 'local'))}
            />
          </li>
          {(me.telegram || telegram > 0) && (
            <li>
              <DriveRow
                to={folderPath(null, 'telegram')} icon={Send} tone="telegram" name={t('telegram')} active={on === 'telegram'}
                note={bytes(telegram)} drop={me.telegram && !mount ? (ids) => changeStorage(ids, 'telegram') : undefined}
              />
            </li>
          )}
          {mounts.map((d) => (
            <li key={d.id}>
              <DriveRow
                to={folderPath(d.id)} icon={Network} tone="external" name={d.name} active={d === mount}
                space={d.space} problem={d.problem} note={d.pending ? '…' : ''} drop={(ids) => moveInto(ids, d.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type Space = Drive['space'];
const percent = ({ total, free }: NonNullable<Space>) => (total ? Math.min(100, ((total - free) / total) * 100) : 0);
const full = (space: Space) => !!space && percent(space) > 90;

interface RowProps {
  to: string;
  icon: LucideIcon;
  tone: string;
  name: string;
  active: boolean;
  space?: Space;
  problem?: string | null;
  /** Shown when the size of the drive is not known. */
  note: string;
  drop?: (ids: string[]) => unknown;
}

function DriveRow({ icon: Icon, name, space = null, problem, note, ...p }: RowProps) {
  const title = problem ? `${name}: ${errorText(new ApiFailure(problem))}` : space ? t('driveFree', { name, n: bytes(space.free) }) : name;
  const pct = space && percent(space);
  return (
    <NavItem to={p.to} active={p.active} tone={p.tone} title={title} drop={p.drop}>
      <Icon size={16} />
      <span className="drive-text">
        <span className="clip">{name}</span>
        <small data-bad={problem ? true : undefined}>
          {problem ? t('mountBad') : space ? t('usedOf', { used: bytes(space.total - space.free), total: bytes(space.total) }) : note}
        </small>
      </span>
      {pct !== null && (
        <span className="meter" role="meter" aria-label={name} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <i style={{ width: `${pct ? Math.max(1.5, pct) : 0}%` }} data-full={full(space) || undefined} />
        </span>
      )}
    </NavItem>
  );
}
