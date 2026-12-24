import { CheckCircle2, ChevronDown, ChevronUp, CircleAlert, RotateCw, X } from 'lucide-react';
import { useState } from 'react';
import { bytes, perSecond, timeLeft } from './format';
import { t } from './i18n';
import { KindIcon } from './kinds';
import { IconButton } from './ui';
import { cancelAll, cancelUpload, clearUploads, isActive, retryUpload, uploadLeft, uploadSpeed, useUploads, type Task } from './uploads';

export function UploadTray() {
  const tasks = useUploads();
  const [open, setOpen] = useState(true);
  if (!tasks.length) return null;
  const busy = tasks.filter(isActive);
  const failed = tasks.filter((x) => x.status === 'error').length;
  const done = tasks.filter((x) => x.status === 'done').length;
  const counted = tasks.filter((x) => x.status !== 'cancelled');
  const total = counted.reduce((n, x) => n + x.file.size, 0);
  const sent = counted.reduce((n, x) => n + (x.status === 'done' ? x.file.size : x.sent), 0);
  const title = busy.length ? t('uploadingN', { n: busy.length }) : failed ? t('uploadsFailed', { n: failed }) : t('uploadsDone', { n: done });
  // Once everything is sent, only the server is still working.
  const pace = busy.some((x) => x.sent < x.file.size) ? paceText(uploadSpeed(), uploadLeft()) : t('finishing');
  // Running and failed uploads first; long lists stay cheap to draw.
  const order = { error: 0, uploading: 1, finishing: 1, queued: 2, done: 3, cancelled: 4 };
  const shown = [...tasks].sort((a, b) => order[a.status] - order[b.status]).slice(0, 80);
  return (
    <section className="tray" aria-label={title}>
      <header>
        <div>
          <strong>{title}</strong>
          {/* The line keeps its place while there is nothing to show yet. */}
          {busy.length > 0 && <small>{pace || '\u00a0'}</small>}
        </div>
        {busy.length > 0 && <button className="text-btn" onClick={cancelAll}>{t('cancelAll')}</button>}
        <IconButton icon={open ? ChevronDown : ChevronUp} label={open ? t('collapse') : t('expand')} onClick={() => setOpen(!open)} />
        {!busy.length && <IconButton icon={X} label={t('hide')} onClick={clearUploads} />}
      </header>
      {busy.length > 0 && <div className="tray-bar"><i style={{ width: `${total ? (sent / total) * 100 : 0}%` }} /></div>}
      {open && <ul>{shown.map((x) => <Row key={x.key} x={x} />)}</ul>}
    </section>
  );
}

const paceText = (speed?: number, left?: number) =>
  [speed !== undefined && perSecond(speed), left !== undefined && timeLeft(left)].filter(Boolean).join(' · ');

function Row({ x }: { x: Task }) {
  const pct = x.file.size ? Math.floor((x.sent / x.file.size) * 100) : 0;
  const pace = x.sent < x.file.size ? paceText(x.speed, x.left) : '';
  const note = {
    queued: t('queued'),
    uploading: `${pct}% · ${bytes(x.file.size)}${pace && ` · ${pace}`}`,
    finishing: t('finishing'),
    done: bytes(x.file.size),
    error: x.error,
    cancelled: t('cancelled'),
  }[x.status];
  return (
    <li data-status={x.status}>
      <KindIcon item={{ type: 'file', name: x.file.name, mime: x.file.type }} size={17} />
      <div>
        <span className="clip" title={[...x.path, x.file.name].join('/')}>{x.file.name}</span>
        <small>{note}</small>
      </div>
      {x.status === 'done' && <CheckCircle2 size={18} className="ok" />}
      {x.status === 'error' && <><CircleAlert size={18} className="bad" /><IconButton icon={RotateCw} size={16} label={t('retry')} onClick={() => retryUpload(x)} /></>}
      {isActive(x) && <IconButton icon={X} size={16} label={t('cancel')} onClick={() => cancelUpload(x)} />}
    </li>
  );
}
