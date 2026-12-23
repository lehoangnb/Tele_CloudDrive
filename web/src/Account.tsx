import { useQuery } from '@tanstack/react-query';
import { LogOut } from 'lucide-react';
import { useState } from 'react';
import { api, errorText, refresh, type Me } from './api';
import { whenFull } from './format';
import { setLang, t, useLang, type Lang } from './i18n';
import { setTheme, useTheme, type Theme } from './theme';
import { attempt, Button, Field, IconButton, Segments, toast } from './ui';

export default function Account({ me }: { me: Me }) {
  const lang = useLang();
  const theme = useTheme();
  const [name, setName] = useState(me.name);
  const [error, setError] = useState('');
  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api<{ id: string; ip: string; userAgent: string; seenAt: number; current: boolean }[]>('GET', '/api/me/sessions'),
  });
  return (
    <main className="content settings">
      <h1 className="page-title">{t('settings')}</h1>
      <section className="panel">
        <h2>{t('appearance')}</h2>
        <div className="field"><span className="field-label">{t('language')}</span>
          <Segments<Lang> label={t('language')} value={lang} onChange={setLang} options={[{ id: 'vi', label: 'Tiếng Việt' }, { id: 'en', label: 'English' }]} />
        </div>
        <div className="field"><span className="field-label">{t('theme')}</span>
          <Segments<Theme> label={t('theme')} value={theme} onChange={setTheme} options={[{ id: 'light', label: t('themeLight') }, { id: 'dark', label: t('themeDark') }, { id: 'system', label: t('themeSystem') }]} />
        </div>
      </section>
      <form className="panel" onSubmit={(e) => {
        e.preventDefault();
        void attempt(async () => (await api('PATCH', '/api/me', { name }), toast(t('saved')), refresh()));
      }}>
        <h2>{t('profile')}</h2>
        <Field label={t('displayName')}><input value={name} maxLength={80} required onChange={(e) => setName(e.target.value)} autoComplete="name" /></Field>
        <Button type="submit" kind="primary" disabled={name === me.name}>{t('save')}</Button>
      </form>
      <form className="panel" onSubmit={(e) => {
        e.preventDefault();
        const form = e.currentTarget;
        setError('');
        api('POST', '/api/me/password', Object.fromEntries(new FormData(form))).then(
          () => (form.reset(), toast(t('passwordChanged')), refresh()),
          (err) => setError(errorText(err)),
        );
      }}>
        <h2>{t('changePassword')}</h2>
        <input hidden readOnly name="username" autoComplete="username" value={me.username} />
        <Field label={t('currentPassword')}><input name="current" type="password" autoComplete="current-password" required /></Field>
        <Field label={t('newPassword')} hint={t('passwordHint')}><input name="next" type="password" autoComplete="new-password" minLength={8} required /></Field>
        {error && <p className="form-error" role="alert">{error}</p>}
        <Button type="submit" kind="primary">{t('changePassword')}</Button>
      </form>
      <section className="panel">
        <h2>{t('devices')}</h2>
        <ul className="plain-list">
          {sessions.data?.map((s) => (
            <li key={s.id}>
              <div><span>{device(s.userAgent)}</span><small>{s.ip} · {s.current ? t('thisDevice') : whenFull(s.seenAt)}</small></div>
              {!s.current && <IconButton icon={LogOut} label={t('signOut')} onClick={() => void attempt(async () => (await api('DELETE', `/api/me/sessions/${s.id}`), refresh()))} />}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}

function device(ua: string) {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ua.split(/[ /]/)[0] || '?';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser}, ${os}` : browser;
}
