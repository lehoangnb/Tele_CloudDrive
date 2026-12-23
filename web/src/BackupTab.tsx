import { Download, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { api, ApiFailure, errorText } from './api';
import { whenFull } from './format';
import { t } from './i18n';
import { Button, confirm, Dialog, Field } from './ui';
import { uploadRaw } from './uploads';

interface Restored {
  users: number;
  files: number;
  missing: number;
  takenAt: number;
  previous: string;
}

export function BackupTab() {
  return (
    <>
      <MakeBackup />
      <Restore />
    </>
  );
}

function MakeBackup() {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/admin/backup', {
        method: 'POST',
        headers: { 'x-clouddrive': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      }).catch(() => Promise.reject(new ApiFailure('network')));
      if (!res.ok) throw new ApiFailure((await res.json().catch(() => ({}))).error ?? 'server_error', res.status);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob());
      a.download = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'clouddrive.cdbackup';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      setPassword('');
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  return (
    <form className="panel" onSubmit={(e) => (e.preventDefault(), void run())}>
      <h2>{t('backupMake')}</h2>
      <p className="muted">{t('backupText')}</p>
      <p className="notice is-soft">{t('backupNotFiles')}</p>
      <Field label={t('backupPassword')} hint={t('backupPasswordHint')}>
        <input type="password" autoComplete="new-password" value={password} maxLength={200} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      {error && <p className="form-error" role="alert">{error}</p>}
      <Button type="submit" kind="primary" icon={Download} busy={busy}>{t('backupDownload')}</Button>
    </form>
  );
}

function Restore() {
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Restored | null>(null);
  const run = async () => {
    if (!file || !(await confirm(t('restoreConfirm', { name: file.name }), t('restoreConfirmText'), t('restoreGo')))) return;
    setBusy(true);
    setError('');
    try {
      setDone(await api<Restored>('POST', '/api/admin/restore', { uploadId: await uploadRaw(file), password }));
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  const leave = () => location.assign('/');
  return (
    <form className="panel" onSubmit={(e) => (e.preventDefault(), void run())}>
      <h2>{t('restoreTitle')}</h2>
      <p className="muted">{t('restoreText')}</p>
      <Field label={t('restoreFile')}>
        <input type="file" accept=".cdbackup,.db" required onChange={(e) => (setFile(e.target.files?.[0] ?? null), setError(''))} />
      </Field>
      <Field label={t('restorePassword')} hint={t('restorePasswordHint')}>
        <input type="password" autoComplete="off" value={password} maxLength={200} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      {error && <p className="form-error" role="alert">{error}</p>}
      <Button type="submit" kind="danger" icon={RotateCcw} busy={busy} disabled={!file}>{t('restoreGo')}</Button>
      {done && (
        <Dialog title={t('restoreDone')} onClose={leave} onSubmit={leave} footer={<Button type="submit" kind="primary">{t('signIn')}</Button>}>
          <p>{[done.takenAt ? t('restoreFrom', { d: whenFull(done.takenAt) }) : '', t('restoreSummary', { u: done.users, f: done.files })].join(' ')}</p>
          {done.missing > 0 && <p className="form-error">{t('restoreMissing', { n: done.missing })}</p>}
          <p>{t('restorePrevious', { p: done.previous })}</p>
          <p>{t('restoreSignIn')}</p>
        </Dialog>
      )}
    </form>
  );
}
