import { useQuery } from '@tanstack/react-query';
import { FolderPlus, Pencil, Unplug } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, ApiFailure, errorText, refresh } from './api';
import { t } from './i18n';
import { attempt, Button, confirm, Dialog, Field, IconButton, LoadError, Segments, toast } from './ui';

type Kind = 'sftp' | 'smb';

interface Mount {
  id: string;
  nodeId: string;
  name: string;
  ownerName: string;
  kind: Kind;
  host: string;
  port: number;
  username: string;
  domain: string;
  path: string;
  hostKey: string;
  hasPassword: boolean;
  hasKey: boolean;
  problem: string | null;
}

const PORTS: Record<Kind, number> = { sftp: 22, smb: 445 };
const address = (m: Mount) =>
  `${m.kind === 'smb' ? 'smb' : 'sftp'}://${m.username}@${m.host}${m.port === PORTS[m.kind] ? '' : `:${m.port}`}/${m.path.replace(/^\//, '')}`;

export function MountsTab() {
  const q = useQuery({ queryKey: ['mounts'], queryFn: () => api<Mount[]>('GET', '/api/admin/mounts') });
  const [editing, setEditing] = useState<Mount | 'new' | null>(null);
  if (q.isError) return <LoadError error={q.error} retry={() => void q.refetch()} />;
  return (
    <section className="panel">
      <div className="panel-head"><h2>{t('mounts')}</h2><Button kind="primary" icon={FolderPlus} onClick={() => setEditing('new')}>{t('mountAdd')}</Button></div>
      <p className="muted">{t('mountsText')}</p>
      <p className="notice is-soft">{t('mountsSame')}</p>
      {q.data && !q.data.length && <p className="muted">{t('mountNone')}</p>}
      {!!q.data?.length && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t('name')}</th><th>{t('mountAddress')}</th><th>{t('owner')}</th><th /><th /></tr></thead>
            <tbody>
              {q.data.map((m) => (
                <tr key={m.id}>
                  <td><Link to={`/folder/${m.nodeId}`}>{m.name}</Link></td>
                  <td>{address(m)}</td>
                  <td>{m.ownerName}</td>
                  <td>
                    <span className="pill" data-on={!m.problem || undefined} data-bad={m.problem ? true : undefined} title={m.problem ? errorText(new ApiFailure(m.problem)) : undefined}>
                      {t(m.problem ? 'mountBad' : 'mountOk')}
                    </span>
                  </td>
                  <td className="cell-actions">
                    <IconButton icon={Pencil} size={17} label={t('mountEdit', { name: m.name })} onClick={() => setEditing(m)} />
                    <IconButton icon={Unplug} size={17} label={t('mountRemove')} onClick={async () => {
                      if (await confirm(t('mountRemoveAsk', { name: m.name }), t('mountRemoveText'), t('mountRemove'))) {
                        await attempt(async () => (await api('DELETE', `/api/admin/mounts/${m.id}`), refresh()));
                      }
                    }} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && <MountDialog mount={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </section>
  );
}

function MountDialog({ mount, onClose }: { mount: Mount | null; onClose: () => void }) {
  const [f, setF] = useState({
    kind: mount?.kind ?? ('sftp' as Kind),
    host: mount?.host ?? '',
    port: mount && mount.port !== PORTS[mount.kind] ? String(mount.port) : '',
    username: mount?.username ?? '',
    domain: mount?.domain ?? '',
    path: mount?.path ?? '',
    name: mount?.name ?? '',
    password: '',
    privateKey: '',
    passphrase: '',
  });
  const [withKey, setWithKey] = useState(!!mount?.hasKey);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const smb = f.kind === 'smb';
  const key = withKey && !smb;
  const keep = mount ? t('mountKeep') : undefined;

  const save = async (trustKey = ''): Promise<void> => {
    setBusy(true);
    setError('');
    const body = { ...f, port: f.port ? Number(f.port) : null, password: key ? '' : f.password, privateKey: key ? f.privateKey : '', passphrase: key ? f.passphrase : '', trustKey };
    try {
      const { nodeId } = await api<{ nodeId: string }>(mount ? 'PUT' : 'POST', `/api/admin/mounts${mount ? `/${mount.id}` : ''}`, body);
      await refresh();
      const saved = await api<Mount[]>('GET', '/api/admin/mounts').catch(() => []);
      toast(mount ? t('saved') : t('mountAdded', { name: saved.find((m) => m.nodeId === nodeId)?.name ?? f.name }));
      onClose();
    } catch (e) {
      setBusy(false);
      const fingerprint = e instanceof ApiFailure && e.code === 'external_host_key' ? String(e.data.fingerprint) : '';
      if (fingerprint && (await confirm(t('mountNewKey'), t('mountNewKeyText', { fingerprint }), t('mountTrust')))) return save(fingerprint);
      setError(errorText(e));
    }
  };

  return (
    <Dialog
      title={mount ? t('mountEdit', { name: mount.name }) : t('mountAdd')}
      onClose={onClose}
      onSubmit={() => void save()}
      footer={<><Button onClick={onClose}>{t('cancel')}</Button><Button kind="primary" type="submit" busy={busy}>{mount ? t('save') : t('mountAdd')}</Button></>}
    >
      <div className="field"><span className="field-label">{t('mountKind')}</span>
        <Segments<Kind> label={t('mountKind')} value={f.kind} onChange={(kind) => set({ kind })} options={[{ id: 'sftp', label: 'SSH (SFTP)' }, { id: 'smb', label: 'Samba (SMB)' }]} />
      </div>
      <div className="host-row">
        <Field label={t('mountAddress')}><input value={f.host} required autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder="192.168.1.10" onChange={(e) => set({ host: e.target.value })} /></Field>
        <Field label={t('mountPort')}><input type="number" min={1} max={65535} value={f.port} placeholder={String(PORTS[f.kind])} onChange={(e) => set({ port: e.target.value })} /></Field>
      </div>
      <Field label={t('mountUser')} hint={t('mountUserHint')}><input value={f.username} required autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => set({ username: e.target.value })} /></Field>
      {smb ? (
        <Field label={t('mountDomain')}><input value={f.domain} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => set({ domain: e.target.value })} /></Field>
      ) : (
        <div className="field"><span className="field-label">{t('mountSignIn')}</span>
          <Segments label={t('mountSignIn')} value={key ? 'key' : 'password'} onChange={(v) => setWithKey(v === 'key')} options={[{ id: 'password', label: t('password') }, { id: 'key', label: t('mountKey') }]} />
        </div>
      )}
      {key ? (
        <>
          <Field label={t('mountKey')} hint={mount?.hasKey ? keep : undefined}><textarea className="key-text" rows={4} value={f.privateKey} required={!mount?.hasKey} autoComplete="off" spellCheck={false} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" onChange={(e) => set({ privateKey: e.target.value })} /></Field>
          <Field label={t('mountKeyPass')}><input type="password" autoComplete="new-password" value={f.passphrase} onChange={(e) => set({ passphrase: e.target.value })} /></Field>
        </>
      ) : (
        <Field label={t('password')} hint={mount?.hasPassword ? keep : undefined}><input type="password" autoComplete="new-password" value={f.password} required={!mount?.hasPassword} onChange={(e) => set({ password: e.target.value })} /></Field>
      )}
      <Field label={t('mountPath')} hint={t(smb ? 'mountPathSmb' : 'mountPathSftp')}><input value={f.path} required={smb} autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder={smb ? 'data/photos' : '/mnt/data'} onChange={(e) => set({ path: e.target.value })} /></Field>
      <Field label={t('mountName')} hint={t('mountNameHint')}><input value={f.name} maxLength={200} autoComplete="off" onChange={(e) => set({ name: e.target.value })} /></Field>
      {mount?.hostKey && <div className="field"><span className="field-label">{t('mountFingerprint')}</span><span className="key-text">{mount.hostKey}</span></div>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </Dialog>
  );
}
