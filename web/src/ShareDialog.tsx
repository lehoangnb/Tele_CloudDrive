import { useQuery } from '@tanstack/react-query';
import { Copy, Link2, Lock, Plus, Settings2, Trash2, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { api, errorText, refresh, type Item, type Link, type Role } from './api';
import { whenFull } from './format';
import { t } from './i18n';
import { attempt, Button, confirm, copyText, Dialog, Field, IconButton } from './ui';

interface Person {
  id: string;
  username: string;
  name: string;
  role: Role;
}

export const linkUrl = (l: Link) => `${location.origin}/s/${l.token}`;

export function ShareDialog({ item, onClose }: { item: Pick<Item, 'id' | 'name'>; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['sharing', item.id],
    queryFn: () => api<{ people: Person[]; links: Link[] }>('GET', `/api/nodes/${item.id}/sharing`),
  });
  const [find, setFind] = useState('');
  /** Link whose options are open. Until the user picks one, that is the newest. */
  const [picked, setEditing] = useState<string | null>();
  const found = useQuery({
    queryKey: ['people', find],
    queryFn: () => api<Omit<Person, 'role'>[]>('GET', `/api/people?q=${encodeURIComponent(find)}`),
    enabled: !!find.trim(),
  });
  const change = (fn: () => Promise<unknown>) => attempt(async () => (await fn(), refresh()));
  const people = q.data?.people ?? [];
  const editing = picked === undefined ? q.data?.links[0]?.id : picked;
  const candidates = found.data?.filter((c) => !people.some((x) => x.id === c.id));

  return (
    <Dialog title={t('shareTitle', { name: item.name })} onClose={onClose} wide>
      <section>
        <h3>{t('people')}</h3>
        <div className="finder">
          <input value={find} onChange={(e) => setFind(e.target.value)} placeholder={t('addPerson')} aria-label={t('addPerson')} onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const first = candidates?.[0];
            if (first) void change(() => api('PUT', `/api/nodes/${item.id}/shares/${first.id}`, { role: 'viewer' })).then(() => setFind(''));
          }} />
          {find.trim() && candidates && (
            <ul className="finder-list">
              {candidates.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => void change(() => api('PUT', `/api/nodes/${item.id}/shares/${c.id}`, { role: 'viewer' })).then(() => setFind(''))}>
                    <UserPlus size={16} />{c.name}<small>@{c.username}</small>
                  </button>
                </li>
              ))}
              {!candidates.length && <li className="muted">{t('noPeople')}</li>}
            </ul>
          )}
        </div>
        <ul className="people">
          {people.map((x) => (
            <li key={x.id}>
              <span className="avatar is-small">{x.name[0].toUpperCase()}</span>
              <span className="clip">{x.name}<small>@{x.username}</small></span>
              <select value={x.role} aria-label={`${t('role')}: ${x.name}`} onChange={(e) => void change(() => api('PUT', `/api/nodes/${item.id}/shares/${x.id}`, { role: e.target.value }))}>
                <option value="viewer">{t('viewer')}</option>
                <option value="editor">{t('editor')}</option>
              </select>
              <IconButton icon={Trash2} size={17} label={`${t('remove')} ${x.name}`} onClick={() => void change(() => api('DELETE', `/api/nodes/${item.id}/shares/${x.id}`))} />
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h3>{t('publicLinks')}</h3>
        <p className="muted">{t('linkText')}</p>
        <ul className="link-list">
          {q.data?.links.map((l) => (
            <li key={l.id}>
              <div className="link-row">
                <Link2 size={17} />
                <input readOnly value={linkUrl(l)} aria-label={t('publicLinks')} onFocus={(e) => e.target.select()} />
                <Button icon={Copy} onClick={() => void copyText(linkUrl(l), 'linkCopied')}>{t('copyVerb')}</Button>
                <IconButton icon={Settings2} label={t('linkOptions')} active={editing === l.id} onClick={() => setEditing(editing === l.id ? null : l.id)} />
                <IconButton icon={Trash2} label={t('deleteLink')} onClick={async () => {
                  if (await confirm(t('confirmDeleteLink'), t('confirmDeleteLinkText'), t('deleteLink'))) await change(() => api('DELETE', `/api/links/${l.id}`));
                }} />
              </div>
              <LinkFacts link={l} />
              {editing === l.id && <LinkOptions link={l} onDone={() => setEditing(null)} />}
            </li>
          ))}
        </ul>
        <Button icon={Plus} kind={q.data?.links.length ? 'quiet' : 'primary'} onClick={() => void change(async () => {
          const l = await api<Link>('POST', `/api/nodes/${item.id}/links`, {});
          setEditing(l.id);
          await copyText(linkUrl(l), 'linkCopied');
        })}>
          {t('createLink')}
        </Button>
      </section>
      {q.isError && <p className="form-error">{errorText(q.error)}</p>}
    </Dialog>
  );
}

export const LinkFacts = ({ link: l }: { link: Link }) => (
  <p className="link-facts">
    {!l.active && <b className="bad">{t('linkDead')}</b>}
    {l.hasPassword && <span><Lock size={13} />{t('protected')}</span>}
    {l.expiresAt && <span>{t('until', { d: whenFull(l.expiresAt) })}</span>}
    <span>{t('linkStats', { v: l.views, d: l.maxDownloads ? `${l.downloads}/${l.maxDownloads}` : l.downloads })}</span>
  </p>
);

/** Formats for <input type="datetime-local">, which expects local time without a zone. */
const localInput = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

function LinkOptions({ link, onDone }: { link: Link; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [clear, setClear] = useState(false);
  const [expires, setExpires] = useState(link.expiresAt ? localInput(link.expiresAt) : '');
  const [max, setMax] = useState(link.maxDownloads?.toString() ?? '');
  const save = async () => {
    const ok = await attempt(async () => {
      await api('PATCH', `/api/links/${link.id}`, {
        ...(clear ? { password: null } : password ? { password } : {}),
        expiresAt: expires ? new Date(expires).getTime() : null,
        maxDownloads: max ? Number(max) : null,
      });
      await refresh();
    });
    if (ok) onDone();
  };
  return (
    <div className="link-options">
      <Field label={t('linkPassword')}>
        <input type="text" autoComplete="off" value={password} disabled={clear} onChange={(e) => setPassword(e.target.value)} placeholder={t(link.hasPassword ? 'linkPasswordKeep' : 'optional')} />
      </Field>
      <Field label={t('expires')}>
        <input type="datetime-local" value={expires} onChange={(e) => setExpires(e.target.value)} />
      </Field>
      <Field label={t('downloadLimit')}>
        <input type="number" min={1} value={max} onChange={(e) => setMax(e.target.value)} placeholder={t('unlimited')} />
      </Field>
      <div className="link-options-foot">
        {link.hasPassword && <label className="check"><input type="checkbox" checked={clear} onChange={(e) => setClear(e.target.checked)} /><span>{t('linkPasswordOff')}</span></label>}
        <span className="grow" />
        <Button kind="primary" onClick={() => void save()}>{t('save')}</Button>
      </div>
    </div>
  );
}
