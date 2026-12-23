import { HardDrive, Languages, Lock, Send } from 'lucide-react';
import { useState } from 'react';
import { api, errorText, queryClient } from './api';
import { getLang, setLang, t } from './i18n';
import type { Status } from './main';
import { KindIcon } from './kinds';
import { Button, Field, Logo } from './ui';

export function SignIn({ status }: { status: Status }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const setup = status.needsSetup;
  const creating = setup || mode === 'register';

  async function submit(form: FormData) {
    setBusy(true);
    setError('');
    const body = Object.fromEntries(form);
    try {
      await api('POST', setup ? '/api/setup' : creating ? '/api/register' : '/api/login', creating ? { name: '', ...body } : body);
      queryClient.clear();
      await queryClient.invalidateQueries({ queryKey: ['status'] });
      location.reload();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <div className="signin">
      <section className="signin-hero">
        <div className="signin-brand"><Logo size={36} />{status.appName}</div>
        <div>
          <h1>{t('heroTitle')}</h1>
          <p>{t('heroText')}</p>
        </div>
        <div className="route-art" aria-hidden="true">
          <div className="route-files">
            {['photo.jpg image/jpeg', 'film.mp4 video/mp4', 'plan.pdf application/pdf', 'budget.xlsx -', 'backup.zip -'].map((f) => {
              const [name, mime] = f.split(' ');
              return <KindIcon key={name} item={{ type: 'file', name, mime }} size={24} />;
            })}
          </div>
          <svg viewBox="0 0 320 70" preserveAspectRatio="none"><path d="M160 0V26M160 26C160 48 60 34 60 70M160 26C160 48 260 34 260 70" /></svg>
          <div className="route-ends">
            <span data-tone="local"><HardDrive size={20} />{t('local')}</span>
            <span data-tone="telegram"><Send size={20} />{t('telegram')}<Lock size={14} /></span>
          </div>
        </div>
      </section>
      <main className="signin-form">
        <button className="lang-switch" onClick={() => setLang(getLang() === 'vi' ? 'en' : 'vi')}>
          <Languages size={16} />{getLang() === 'vi' ? 'English' : 'Tiếng Việt'}
        </button>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit(new FormData(e.currentTarget));
          }}
        >
          <h2>{setup ? t('setupTitle') : creating ? t('signUp') : t('signIn')}</h2>
          <p className="muted">{setup ? t('setupText') : creating ? '' : t('welcomeBack')}</p>
          {creating && (
            <Field label={t('displayName')} hint={t('optional')}>
              <input name="name" autoComplete="name" maxLength={80} />
            </Field>
          )}
          <Field label={t('username')} hint={creating ? t('usernameHint') : undefined}>
            <input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required autoFocus />
          </Field>
          <Field label={t('password')} hint={creating ? t('passwordHint') : undefined}>
            <input name="password" type="password" autoComplete={creating ? 'new-password' : 'current-password'} minLength={creating ? 8 : undefined} required />
          </Field>
          {error && <p className="form-error" role="alert">{error}</p>}
          <Button kind="primary" type="submit" busy={busy}>{creating ? t('createAccount') : t('signIn')}</Button>
          {!setup && status.registrationOpen && (
            <p className="muted signin-swap">
              {creating ? t('haveAccount') : t('noAccount')}{' '}
              <button type="button" className="text-btn" onClick={() => (setMode(creating ? 'login' : 'register'), setError(''))}>
                {creating ? t('signIn') : t('signUp')}
              </button>
            </p>
          )}
        </form>
      </main>
    </div>
  );
}
