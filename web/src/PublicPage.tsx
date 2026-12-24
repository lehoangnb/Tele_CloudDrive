import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Download, FolderOpen, Languages, Lock, Moon, Sun } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { api, ApiFailure, errorText, startDownload } from './api';
import { bytes, whenFull } from './format';
import { getLang, setLang, t } from './i18n';
import { ItemList, sortItems, Thumb, type Listed, type Sort } from './ItemList';
import { kindOf } from './kinds';
import { Preview } from './Preview';
import { setTheme, useTheme } from './theme';
import { Button, Empty, Field, IconButton, LoadError, Logo } from './ui';

interface Shared {
  locked: boolean;
  ownerName: string;
  expiresAt: number | null;
  preview: boolean;
  item: Listed;
  crumbs: { id: string; name: string }[];
  items: Listed[];
}

export function PublicPage({ appName }: { appName: string }) {
  const { token = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const folder = params.get('folder') ?? '';
  const base = `/api/public/${token}`;
  const q = useQuery({
    queryKey: ['public', token, folder],
    queryFn: () => api<Shared>('GET', `${base}${folder ? `?folder=${folder}` : ''}`),
    refetchOnWindowFocus: false,
  });
  const [preview, setPreview] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>({ key: 'name', desc: false });
  useTheme();
  const dark = document.documentElement.dataset.theme === 'dark';
  const d = q.data;
  const items = useMemo(() => (d && !d.locked ? sortItems(d.items, sort) : []), [d, sort]);
  const url = (i: Listed) => `${base}/files/${i.id}`;
  const single = d && !d.locked && d.item.type === 'file' ? d.item : null;

  return (
    <div className="public">
      <header className="top">
        <a href="/" className="public-brand" title={t('goHome')}><Logo size={32} />{appName}</a>
        <span className="grow" />
        <button className="lang-btn" onClick={() => setLang(getLang() === 'vi' ? 'en' : 'vi')} aria-label={t('language')}><Languages size={18} />{getLang().toUpperCase()}</button>
        <IconButton icon={dark ? Sun : Moon} label={t(dark ? 'themeLight' : 'themeDark')} onClick={() => setTheme(dark ? 'light' : 'dark')} />
      </header>
      <main className="content">
        {q.isError ? (
          q.error instanceof ApiFailure && q.error.status >= 400 && q.error.status < 500 && q.error.status !== 424 ? <Empty icon={Lock} title={errorText(q.error)} /> : <LoadError error={q.error} retry={() => void q.refetch()} />
        ) : !d ? null : d.locked ? (
          <Unlock base={base} onDone={() => void q.refetch()} />
        ) : single ? (
          <div className="single">
            <button className="shot" data-kind={kindOf(single)} disabled={!d.preview} onClick={() => setPreview(single.id)} aria-label={t('open')}>
              <Thumb item={single} src={`${base}/thumb/${single.id}`} />
            </button>
            <h1>{single.name}</h1>
            <p className="muted">{t('sharedBy', { name: d.ownerName })} · {bytes(single.size)}{d.expiresAt && ` · ${t('until', { d: whenFull(d.expiresAt) })}`}</p>
            <div className="single-actions">
              <Button kind="primary" icon={Download} onClick={() => startDownload(`${url(single)}?dl=1`)}>{t('download')}</Button>
              {d.preview && <Button onClick={() => setPreview(single.id)}>{t('open')}</Button>}
            </div>
            {!d.preview && <p className="muted">{t('previewOff')}</p>}
          </div>
        ) : (
          <>
            <div className="bar">
              <nav className="crumbs">
                {d.crumbs.map((c, i) => (
                  <span key={c.id}>
                    {i > 0 && <ChevronRight size={17} />}
                    <button aria-current={i === d.crumbs.length - 1 ? 'page' : undefined} onClick={() => setParams(i ? { folder: c.id } : {})}>{c.name}</button>
                  </span>
                ))}
              </nav>
              <Button kind="primary" icon={Download} disabled={!items.length} onClick={() => startDownload(`${base}/zip${folder ? `?folder=${folder}` : ''}`)}>{t('downloadAll')}</Button>
            </div>
            <p className="muted public-by">{t('sharedBy', { name: d.ownerName })}{!d.preview && ` · ${t('previewOff')}`}</p>
            {items.length ? (
              <ItemList
                items={items}
                mode="list"
                sort={sort}
                onSort={setSort}
                thumbUrl={(i) => `${base}/thumb/${i.id}`}
                onOpen={(i) => (i.type === 'folder' ? setParams({ folder: i.id }) : d.preview ? setPreview(i.id) : startDownload(`${url(i)}?dl=1`))}
              />
            ) : (
              <Empty icon={FolderOpen} title={t('emptyReadOnly')} />
            )}
          </>
        )}
      </main>
      {preview && (
        <Preview items={single ? [single] : items.filter((i) => i.type === 'file')} current={preview} onChange={setPreview} onClose={() => setPreview(null)} contentUrl={url} />
      )}
    </div>
  );
}

function Unlock({ base, onDone }: { base: string; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="unlock"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        await api('POST', `${base}/unlock`, { password }).then(onDone, (err) => setError(errorText(err)));
        setBusy(false);
      }}
    >
      <Empty icon={Lock} title={t('linkLocked')} text={t('linkLockedText')} />
      <Field label={t('password')} error={error}>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus required />
      </Field>
      <Button kind="primary" type="submit" busy={busy}>{t('unlock')}</Button>
    </form>
  );
}
