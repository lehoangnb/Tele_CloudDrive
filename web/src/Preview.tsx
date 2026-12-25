import { ChevronLeft, ChevronRight, Download, ExternalLink, Pencil, Save, Share2, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { errorText, refresh, shownDrive, startDownload } from './api';
import { Archive } from './Archive';
import { saveText, storageOf } from './actions';
import { rawKind } from './decode';
import { bytes } from './format';
import { highlight } from './highlight';
import { t } from './i18n';
import type { Listed } from './ItemList';
import { isText, kindOf, KindIcon, officeKind } from './kinds';
import { Picture } from './Picture';
import { Button, confirm, IconButton, Opening, toast } from './ui';

const Office = lazy(() => import('./Office'));
const TEXT_LIMIT = 2 * 1024 * 1024;
const OFFICE_LIMIT = 60 * 1024 * 1024;
const RAW_LIMIT = 200 * 1024 * 1024;

interface Props {
  items: Listed[];
  current: string;
  onChange: (id: string) => void;
  onClose: () => void;
  contentUrl: (i: Listed) => string;
  onShare?: (i: Listed) => void;
  editable?: boolean;
}

export function Preview(p: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const dirty = useRef(false);
  const at = p.items.findIndex((i) => i.id === p.current);
  const item = p.items[at];
  const url = p.contentUrl(item);

  const leave = async (go: () => void) => {
    if (dirty.current && !(await confirm(t('discardEdits'), item.name, t('discard')))) return;
    dirty.current = false;
    go();
  };
  const step = (d: number) => {
    const next = p.items[at + d];
    if (next) void leave(() => p.onChange(next.id));
  };

  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    return () => d.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className="preview"
      aria-label={item.name}
      onCancel={(e) => {
        if (e.target !== ref.current) return;
        e.preventDefault();
        void leave(p.onClose);
      }}
      onKeyDown={(e) => {
        if ((e.target as Element).closest('textarea,video,audio')) return;
        if (e.key === 'ArrowLeft') step(-1);
        if (e.key === 'ArrowRight') step(1);
      }}
    >
      <header>
        <IconButton icon={X} label={t('close')} onClick={() => void leave(p.onClose)} />
        <KindIcon item={item} size={18} />
        <strong className="clip">{item.name}</strong>
        <small>{bytes(item.size)}</small>
        <span className="grow" />
        {p.onShare && item.role === 'owner' && <IconButton icon={Share2} label={t('share')} onClick={() => p.onShare!(item)} />}
        <IconButton icon={Download} label={t('download')} onClick={() => startDownload(`${url}?dl=1`)} />
      </header>
      <div className="stage" onClick={(e) => e.target === e.currentTarget && void leave(p.onClose)}>
        <Body key={item.id} item={item} url={url} editable={!!p.editable && item.role !== 'viewer'} setDirty={(v) => (dirty.current = v)} />
      </div>
      {at > 0 && <button className="step is-prev" aria-label={t('previous')} onClick={() => step(-1)}><ChevronLeft size={28} /></button>}
      {at < p.items.length - 1 && <button className="step is-next" aria-label={t('next')} onClick={() => step(1)}><ChevronRight size={28} /></button>}
    </dialog>
  );
}

function Body({ item, url, editable, setDirty }: { item: Listed; url: string; editable: boolean; setDirty: (v: boolean) => void }) {
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [waiting, setWaiting] = useState(true);
  const ready = () => setWaiting(false);
  // Playback also pauses for data later on, for example after jumping to a part not fetched yet.
  // `suspend` covers phones that load nothing more until the user presses play.
  const media = { onWaiting: () => setWaiting(true), onLoadedData: ready, onCanPlay: ready, onPlaying: ready, onSuspend: ready, onError: () => setFailed(true) };
  const kind = kindOf(item);
  const none = (text: string) => (
    <div className="no-preview">
      <KindIcon item={item} size={48} />
      <p>{text}</p>
      <Button kind="primary" icon={Download} onClick={() => startDownload(`${url}?dl=1`)}>{t('download')}</Button>
    </div>
  );
  if (failed) return none(t(kind === 'image' || kind === 'video' || kind === 'audio' ? 'noPreview' : 'previewFailed'));
  const raw = kind === 'image' ? rawKind(item) : null;
  if (raw) return item.size > RAW_LIMIT ? none(t('textTooBig')) : <Picture url={url} name={item.name} kind={raw} onFail={() => setFailed(true)} />;
  if (kind === 'image') {
    return (
      <>
        <img src={url} alt={item.name} className={zoom ? 'is-zoomed' : ''} onClick={() => setZoom(!zoom)} onLoad={ready} onError={() => setFailed(true)} />
        {waiting && <Opening over />}
      </>
    );
  }
  if (kind === 'video') return <><video src={url} controls autoPlay playsInline {...media} />{waiting && <Opening over />}</>;
  if (kind === 'audio') {
    return (
      <div className="audio">
        <KindIcon item={item} size={56} />
        <audio src={url} controls autoPlay {...media} />
        <div className="audio-wait">{waiting && <Opening />}</div>
      </div>
    );
  }
  if (kind === 'pdf') {
    // Phones show no PDF inside a page, so they also get a link that opens the system viewer.
    return <div className="pdf"><iframe src={url} title={item.name} onLoad={ready} />{waiting && <Opening over />}<a className="btn" href={url} target="_blank" rel="noreferrer"><ExternalLink size={16} />{t('openNewTab')}</a></div>;
  }
  const office = officeKind(item.name);
  if (office) {
    return item.size > OFFICE_LIMIT ? (
      none(t('textTooBig'))
    ) : (
      <Suspense fallback={<Opening />}><Office kind={office} url={url} onFail={() => setFailed(true)} /></Suspense>
    );
  }
  if (isText(item)) return item.size > TEXT_LIMIT ? none(t('textTooBig')) : <TextBody item={item} url={url} editable={editable} setDirty={setDirty} onFail={() => setFailed(true)} />;
  if (kind === 'archive') return <Archive item={item} url={url} onFail={none} />;
  return none(t('noPreview'));
}

function TextBody({ item, url, editable, setDirty, onFail }: { item: Listed; url: string; editable: boolean; setDirty: (v: boolean) => void; onFail: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    fetch(url)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error())))
      .then((x) => live && setText(x), () => live && onFail());
    return () => void (live = false);
  }, [url]);
  // The plain text shows at once; its colours follow when they are ready.
  const [colored, setColored] = useState<{ text: string; html: string } | null>(null);
  useEffect(() => {
    if (text === null) return;
    const stop = new AbortController();
    void highlight(item.name, text, stop.signal).then((html) => html !== null && !stop.signal.aborted && setColored({ text, html }));
    return () => stop.abort();
  }, [text, item.name]);
  if (text === null) return <Opening />;

  const save = async () => {
    setBusy(true);
    try {
      // An empty file is not kept anywhere yet, so its first text goes to the drive on screen.
      const storage = (!item.size && shownDrive(location)) || (storageOf(item) ?? 'local');
      await saveText(item.name, draft!, { parentId: null, replaceId: item.id, storage });
      setText(draft);
      setDraft(null);
      setDirty(false);
      toast(t('saved'));
      await refresh();
    } catch (e) {
      toast(errorText(e), { error: true });
    }
    setBusy(false);
  };
  return (
    <div className="paper">
      {editable && (
        <div className="paper-bar">
          {draft === null ? (
            <Button icon={Pencil} onClick={() => setDraft(text)}>{t('edit')}</Button>
          ) : (
            <>
              <Button onClick={() => (setDraft(null), setDirty(false))}>{t('cancel')}</Button>
              <Button kind="primary" icon={Save} busy={busy} onClick={() => void save()}>{t('save')}</Button>
            </>
          )}
        </div>
      )}
      {draft === null ? (
        // The highlighter escapes the text, so the only markup in it is its own <span class>.
        colored?.text === text ? <pre tabIndex={0} dangerouslySetInnerHTML={{ __html: colored.html }} /> : <pre tabIndex={0}>{text}</pre>
      ) : (
        <textarea
          autoFocus
          spellCheck={false}
          aria-label={item.name}
          value={draft}
          onChange={(e) => (setDraft(e.target.value), setDirty(true))}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              void save();
            }
          }}
        />
      )}
    </div>
  );
}
