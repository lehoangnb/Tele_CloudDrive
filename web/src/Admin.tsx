import { useQuery } from '@tanstack/react-query';
import { HardDrive, Pencil, RotateCw, Search, Send, Trash2, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { NavLink, useParams } from 'react-router';
import { api, errorText, refresh, type Me, type StorageKind } from './api';
import { BackupTab } from './BackupTab';
import { bytes, when } from './format';
import { t, type Key } from './i18n';
import { MountsTab } from './MountsTab';
import { attempt, Button, Check, confirm, Dialog, Field, IconButton, LoadError, openMenu, Segments, toast } from './ui';

const GB = 1024 ** 3;
const TABS: { id: string; key: Key }[] = [
  { id: '', key: 'overview' },
  { id: 'users', key: 'users' },
  { id: 'folders', key: 'mounts' },
  { id: 'telegram', key: 'telegram' },
  { id: 'general', key: 'general' },
  { id: 'backup', key: 'backup' },
];

export default function Admin({ me }: { me: Me }) {
  const { tab = '' } = useParams();
  return (
    <main className="content settings is-wide">
      <h1 className="page-title">{t('admin')}</h1>
      <nav className="tabs">{TABS.map((x) => <NavLink key={x.id} to={x.id ? `/admin/${x.id}` : '/admin'} end>{t(x.key)}</NavLink>)}</nav>
      {tab === 'users' ? <Users me={me} /> : tab === 'folders' ? <MountsTab /> : tab === 'telegram' ? <TelegramTab /> : tab === 'general' ? <General /> : tab === 'backup' ? <BackupTab /> : <Overview />}
    </main>
  );
}

// ---- overview ----

interface OverviewData {
  version: string;
  disk: { total: number; free: number };
  local: { bytes: number; files: number };
  telegram: { bytes: number; files: number };
  users: number;
  waiting: number;
  transfers: { id: string; size: number; target: StorageKind; error: string | null; sent: number; ownerName: string | null }[];
}

function Overview() {
  const q = useQuery({ queryKey: ['overview'], queryFn: () => api<OverviewData>('GET', '/api/admin/overview'), refetchInterval: 4000 });
  if (q.isError) return <LoadError error={q.error} retry={() => void q.refetch()} />;
  const d = q.data;
  if (!d) return null;
  const used = d.disk.total - d.disk.free;
  const pct = (used / d.disk.total) * 100;
  return (
    <>
      <section className="panel">
        <h2>{t('serverDisk')}</h2>
        <div className="disk-line"><strong>{t('usedOf', { used: bytes(used), total: bytes(d.disk.total) })}</strong><span className="muted">{t('freeOnDisk', { n: bytes(d.disk.free) })}</span></div>
        <div className="meter is-big"><i style={{ width: `${pct}%` }} data-full={pct > 90 || undefined} /></div>
        <dl className="facts">
          <div data-tone="local"><dt><HardDrive size={15} />{t('onServer')}</dt><dd>{bytes(d.local.bytes)}<small>{t('filesN', { n: d.local.files })}</small></dd></div>
          <div data-tone="telegram"><dt><Send size={15} />{t('onTelegram')}</dt><dd>{bytes(d.telegram.bytes)}<small>{t('filesN', { n: d.telegram.files })}</small></dd></div>
          <div><dt>{t('users')}</dt><dd>{d.users}</dd></div>
          <div><dt>{t('version')}</dt><dd>{d.version}</dd></div>
        </dl>
      </section>
      <section className="panel">
        <div className="panel-head"><h2>{t('transfers')}</h2>
          {d.transfers.some((x) => x.error) && <Button icon={RotateCw} onClick={() => void attempt(async () => (await api('POST', '/api/admin/transfers/retry'), refresh()))}>{t('retry')}</Button>}
        </div>
        {!d.transfers.length && <p className="muted">{t('noTransfers')}</p>}
        <ul className="plain-list">
          {d.transfers.map((x) => (
            <li key={x.id}>
              <div>
                <span>{t(x.target === 'telegram' ? 'sendingToTelegram' : 'bringingBack')} · {bytes(x.size)}</span>
                <small className={x.error ? 'bad' : ''}>{x.error ? t('transferRetrying', { e: x.error }) : `${x.ownerName ?? ''}${x.target === 'telegram' ? ` · ${Math.round((x.sent / x.size) * 100)}%` : ''}`}</small>
              </div>
            </li>
          ))}
        </ul>
        {d.waiting > d.transfers.length && <p className="muted">{t('andMore', { n: d.waiting - d.transfers.length })}</p>}
      </section>
    </>
  );
}

// ---- users ----

interface UserRow {
  id: string;
  username: string;
  name: string;
  role: 'admin' | 'user';
  quota: number;
  disabled: boolean;
  seenAt: number | null;
  usage: { local: number; telegram: number };
}

function Users({ me }: { me: Me }) {
  const q = useQuery({ queryKey: ['users'], queryFn: () => api<UserRow[]>('GET', '/api/admin/users') });
  const [editing, setEditing] = useState<UserRow | 'new' | null>(null);
  if (q.isError) return <LoadError error={q.error} retry={() => void q.refetch()} />;
  return (
    <section className="panel">
      <div className="panel-head"><h2>{t('users')}</h2><Button kind="primary" icon={UserPlus} onClick={() => setEditing('new')}>{t('addUser')}</Button></div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>{t('name')}</th><th>{t('role')}</th><th>{t('local')}</th><th>{t('telegram')}</th><th>{t('lastSeen')}</th><th /></tr></thead>
          <tbody>
            {q.data?.map((u) => (
              <tr key={u.id} className={u.disabled ? 'is-off' : ''}>
                <td>{u.name}<small>@{u.username}</small></td>
                <td>{u.disabled ? t('disabled') : t(u.role === 'admin' ? 'roleAdmin' : 'roleUser')}</td>
                <td>{u.quota ? t('usedOf', { used: bytes(u.usage.local), total: bytes(u.quota) }) : bytes(u.usage.local)}</td>
                <td>{bytes(u.usage.telegram)}</td>
                <td>{u.seenAt ? when(u.seenAt) : t('never')}</td>
                <td className="cell-actions">
                  <IconButton icon={Pencil} size={17} label={t('editUser', { name: u.name })} onClick={() => setEditing(u)} />
                  {u.id !== me.id && (
                    <IconButton icon={Trash2} size={17} label={t('deleteUser')} onClick={async () => {
                      if (await confirm(t('confirmDeleteUser', { name: u.name }), t('confirmDeleteUserText'), t('deleteUser'))) {
                        await attempt(async () => (await api('DELETE', `/api/admin/users/${u.id}`), refresh()));
                      }
                    }} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && <UserDialog user={editing === 'new' ? null : editing} self={editing !== 'new' && editing.id === me.id} onClose={() => setEditing(null)} />}
    </section>
  );
}

function UserDialog({ user, self, onClose }: { user: UserRow | null; self: boolean; onClose: () => void }) {
  const defaults = useQuery({ queryKey: ['admin-settings'], queryFn: () => api<SettingsData>('GET', '/api/admin/settings') });
  const [f, setF] = useState({ username: '', name: user?.name ?? '', password: '', role: user?.role ?? 'user', quota: user ? String(+(user.quota / GB).toFixed(2)) : '', disabled: user?.disabled ?? false });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const save = async () => {
    setBusy(true);
    setError('');
    const quota = f.quota === '' ? undefined : Math.round(Number(f.quota) * GB);
    try {
      if (user) {
        await api('PATCH', `/api/admin/users/${user.id}`, { name: f.name, quota, ...(self ? {} : { role: f.role, disabled: f.disabled }), ...(f.password ? { password: f.password } : {}) });
      } else await api('POST', '/api/admin/users', { username: f.username, name: f.name, password: f.password, role: f.role, quota });
      await refresh();
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title={user ? t('editUser', { name: user.name }) : t('addUser')} onClose={onClose} onSubmit={() => void save()} footer={<><Button onClick={onClose}>{t('cancel')}</Button><Button kind="primary" type="submit" busy={busy}>{user ? t('save') : t('create')}</Button></>}>
      {!user && <Field label={t('username')} hint={t('usernameHint')}><input value={f.username} required autoCapitalize="none" autoComplete="off" onChange={(e) => set({ username: e.target.value })} /></Field>}
      <Field label={t('displayName')}><input value={f.name} maxLength={80} required={!!user} autoComplete="off" onChange={(e) => set({ name: e.target.value })} /></Field>
      <Field label={user ? t('resetPassword') : t('password')} hint={user ? t('leaveBlank') : t('passwordHint')}><input type="password" value={f.password} minLength={8} required={!user} autoComplete="new-password" onChange={(e) => set({ password: e.target.value })} /></Field>
      <Field label={t('quota')} hint={t('quotaHint')}><input type="number" min={0} step="any" value={f.quota} placeholder={user ? '' : String((defaults.data?.defaultQuota ?? 0) / GB)} onChange={(e) => set({ quota: e.target.value })} /></Field>
      {!self && (
        <div className="field"><span className="field-label">{t('role')}</span>
          <Segments label={t('role')} value={f.role} onChange={(role) => set({ role })} options={[{ id: 'user', label: t('roleUser') }, { id: 'admin', label: t('roleAdmin') }]} />
        </div>
      )}
      {user && !self && <Check label={t('disableAccount')} checked={f.disabled} onChange={(disabled) => set({ disabled })} />}
      {error && <p className="form-error" role="alert">{error}</p>}
    </Dialog>
  );
}

// ---- settings ----

interface SettingsData {
  appName: string;
  registrationOpen: boolean;
  trashDays: number;
  maxVersions: number;
  defaultQuota: number;
  defaultStorage: StorageKind;
  telegram: { ready: boolean; botId: string; chatId: string; apiBase: string; proxy: string; encrypt: boolean; mtproto: boolean; apiId: string; hasApiHash: boolean; files: number };
}

const useSettings = () => useQuery({ queryKey: ['admin-settings'], queryFn: () => api<SettingsData>('GET', '/api/admin/settings'), refetchOnWindowFocus: false });

function General() {
  const q = useSettings();
  if (q.isError) return <LoadError error={q.error} retry={() => void q.refetch()} />;
  return q.data ? <GeneralForm d={q.data} /> : null;
}

function GeneralForm({ d }: { d: SettingsData }) {
  const [f, setF] = useState({ ...d, quotaGb: String(+(d.defaultQuota / GB).toFixed(2)) });
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      void attempt(async () => {
        await api('PATCH', '/api/admin/settings', {
          appName: f.appName, registrationOpen: f.registrationOpen, trashDays: f.trashDays, maxVersions: f.maxVersions,
          defaultQuota: Math.round(Number(f.quotaGb) * GB), defaultStorage: f.defaultStorage,
        });
        toast(t('saved'));
        await refresh();
      });
    }}>
      <h2>{t('general')}</h2>
      <Field label={t('appName')}><input value={f.appName} maxLength={40} required onChange={(e) => set({ appName: e.target.value })} /></Field>
      <Check label={t('registration')} hint={t('registrationHint')} checked={f.registrationOpen} onChange={(registrationOpen) => set({ registrationOpen })} />
      <div className="field-pair">
        <Field label={t('trashDays')} hint={t('trashDaysHint')}><input type="number" min={0} max={3650} required value={f.trashDays} onChange={(e) => set({ trashDays: e.target.valueAsNumber })} /></Field>
        <Field label={t('maxVersions')}><input type="number" min={0} max={1000} required value={f.maxVersions} onChange={(e) => set({ maxVersions: e.target.valueAsNumber })} /></Field>
      </div>
      <Field label={t('defaultQuota')} hint={t('quotaHint')}><input type="number" min={0} step="any" required value={f.quotaGb} onChange={(e) => set({ quotaGb: e.target.value })} /></Field>
      {d.telegram.ready && (
        <div className="field"><span className="field-label">{t('defaultStorage')}</span>
          <Segments<StorageKind> label={t('defaultStorage')} value={f.defaultStorage} onChange={(defaultStorage) => set({ defaultStorage })} options={[{ id: 'local', label: t('local'), icon: HardDrive, tone: 'local' }, { id: 'telegram', label: t('telegram'), icon: Send, tone: 'telegram' }]} />
        </div>
      )}
      <Button type="submit" kind="primary">{t('save')}</Button>
    </form>
  );
}

function TelegramTab() {
  const q = useSettings();
  if (q.isError) return <LoadError error={q.error} retry={() => void q.refetch()} />;
  return q.data ? <TelegramForm tg={q.data.telegram} /> : null;
}

function TelegramForm({ tg }: { tg: SettingsData['telegram'] }) {
  const [f, setF] = useState({ token: '', chatId: tg.chatId, apiBase: tg.apiBase, proxy: tg.proxy, encrypt: tg.encrypt, mtproto: tg.mtproto, apiId: tg.apiId, apiHash: '' });
  const [state, setState] = useState<{ busy?: boolean; error?: string; ok?: string; warn?: string }>({});
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const save = async () => {
    setState({ busy: true });
    try {
      const r = await api<{ bot: string; chat: string; canDelete: boolean }>('PUT', '/api/admin/telegram', f.mtproto ? f : { ...f, apiId: tg.apiId, apiHash: '' });
      setState({ ok: t('tgOk', { bot: r.bot, chat: r.chat }), warn: r.canDelete ? undefined : t('tgNoDelete') });
      set({ token: '', apiHash: '' });
      await refresh();
    } catch (e) {
      setState({ error: errorText(e) });
    }
  };
  const find = async (el: Element) => {
    setState({});
    try {
      const chats = await api<{ id: string; title: string }[]>('POST', '/api/admin/telegram/chats', f);
      if (chats.length === 1) set({ chatId: chats[0].id });
      else if (chats.length) openMenu(el, chats.map((c) => ({ label: `${c.title} (${c.id})`, run: () => set({ chatId: c.id }) })));
      else setState({ error: t('tgNoChats') });
    } catch (e) {
      setState({ error: errorText(e) });
    }
  };
  return (
    <form className="panel" onSubmit={(e) => (e.preventDefault(), void save())}>
      <div className="panel-head"><h2>{t('telegram')}</h2><span className="pill" data-on={tg.ready || undefined}>{t(tg.ready ? 'tgConnected' : 'tgNotConnected')}</span></div>
      <p className="muted">{t('tgIntro')}</p>
      <ol className="steps">
        <li>
          <p>{t('tgStep1')}</p>
          <Field label={t('tgToken')}><input type="password" autoComplete="off" value={f.token} required={!tg.botId} placeholder={tg.botId ? t('tgTokenKeep', { id: tg.botId }) : '123456789:AA…'} onChange={(e) => set({ token: e.target.value })} /></Field>
        </li>
        <li><p>{t('tgStep2')}</p></li>
        <li>
          <p>{t('tgStep3')}</p>
          <div className="with-button">
            <Field label={t('tgChat')}><input value={f.chatId} placeholder="-100…" onChange={(e) => set({ chatId: e.target.value })} /></Field>
            <Button icon={Search} disabled={!f.token && !tg.botId} onClick={(e) => void find(e.currentTarget)}>{t('tgFind')}</Button>
          </div>
        </li>
      </ol>
      <div className="field"><span className="field-label">{t('tgLarge')}</span>
        <Segments<'bot' | 'mtproto'> label={t('tgLarge')} value={f.mtproto ? 'mtproto' : 'bot'} onChange={(v) => set({ mtproto: v === 'mtproto' })} options={[{ id: 'bot', label: t('tgLargeBot') }, { id: 'mtproto', label: t('tgLargeMtproto') }]} />
        <span className="field-hint">{t(f.mtproto ? 'tgLargeMtprotoHint' : 'tgLargeBotHint')}</span>
      </div>
      {f.mtproto && (
        <div className="field-pair">
          <Field label="api_id"><input value={f.apiId} inputMode="numeric" pattern="[0-9]+" required placeholder="1234567" onChange={(e) => set({ apiId: e.target.value })} /></Field>
          <Field label="api_hash"><input type="password" autoComplete="off" value={f.apiHash} required={!tg.hasApiHash} placeholder={tg.hasApiHash ? t('tgHashKeep') : ''} onChange={(e) => set({ apiHash: e.target.value })} /></Field>
        </div>
      )}
      <Check label={t('tgEncrypt')} hint={t('tgEncryptHint')} checked={f.encrypt} onChange={(encrypt) => set({ encrypt })} />
      <details open={!!f.proxy || f.apiBase !== 'https://api.telegram.org'}>
        <summary>{t('tgNetwork')}</summary>
        <p className="muted">{t('tgNetworkText')}</p>
        <Field label={t('tgProxy')}><input value={f.proxy} placeholder="socks5://127.0.0.1:1080" onChange={(e) => set({ proxy: e.target.value })} /></Field>
        <Field label={t('tgApiBase')}><input value={f.apiBase} onChange={(e) => set({ apiBase: e.target.value })} /></Field>
      </details>
      <p className="notice is-soft">{t('tgBackup')}</p>
      {state.busy && <p className="muted" role="status">{t('tgTesting')}</p>}
      {state.error && <p className="form-error" role="alert">{state.error}</p>}
      {state.ok && <p className="form-ok" role="status">{state.ok}</p>}
      {state.warn && <p className="form-error">{state.warn}</p>}
      <div className="form-foot">
        <Button type="submit" kind="primary" busy={state.busy}>{t('tgSave')}</Button>
        {tg.ready && <Button kind="danger" onClick={() => api('DELETE', '/api/admin/telegram').then(() => (setState({}), refresh()), (e) => setState({ error: errorText(e) }))}>{t('tgDisconnect')}</Button>}
      </div>
    </form>
  );
}
