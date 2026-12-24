import { X, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { errorText } from './api';
import { t, type Key } from './i18n';

export function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      listeners.forEach((l) => l());
    },
    use: () =>
      useSyncExternalStore(
        (l) => (listeners.add(l), () => listeners.delete(l)),
        () => value,
      ),
  };
}

/** State that is remembered in this browser. */
export function useSaved<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, set] = useState<T>(() => {
    try {
      return JSON.parse(localStorage.getItem(key)!) ?? initial;
    } catch {
      return initial;
    }
  });
  return [value, (v) => (localStorage.setItem(key, JSON.stringify(v)), set(v))];
}

// ---- toasts ----

interface Toast {
  id: number;
  text: string;
  error: boolean;
  action?: { label: string; run: () => void };
}
const toasts = createStore<Toast[]>([]);
let toastId = 0;
const dropToast = (id: number) => toasts.set(toasts.get().filter((x) => x.id !== id));

export function toast(text: string, o: { error?: boolean; action?: Toast['action'] } = {}) {
  const id = ++toastId;
  toasts.set([...toasts.get().slice(-2), { id, text, error: !!o.error, action: o.action }]);
  setTimeout(() => dropToast(id), o.action || o.error ? 7000 : 3500);
}

/** Runs an action and reports a failure in a toast. Resolves to false when it failed. */
export async function attempt(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    toast(errorText(e), { error: true });
    return false;
  }
}

function Toasts() {
  const list = toasts.use();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el?.showPopover) return;
    // Re-opening puts the stack above any dialog opened in the meantime.
    if (el.matches(':popover-open')) el.hidePopover();
    if (list.length) el.showPopover();
  }, [list]);
  return (
    <div className="toasts" popover="manual" ref={ref} role="status">
      {list.map((x) => (
        <div key={x.id} className={`toast${x.error ? ' is-error' : ''}`}>
          <span>{x.text}</span>
          {x.action && (
            <button
              onClick={() => {
                x.action!.run();
                dropToast(x.id);
              }}
            >
              {x.action.label}
            </button>
          )}
          <button className="toast-x" aria-label={t('close')} onClick={() => dropToast(x.id)}>
            <X size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** The faint full ring keeps the outline still; an open arc alone looks off-centre as it turns. */
export function Spinner({ size }: { size: number }) {
  return (
    <svg className="spin" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" opacity=".25" />
      <path d="M12 3a9 9 0 0 1 9 9" />
    </svg>
  );
}

/** Shown while a file is being opened. Files kept on Telegram are fetched first, so a long wait is explained. */
export function Opening({ over }: { over?: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 3000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className={`opening${over ? ' is-over' : ''}`} role="status">
      <div>
        <Spinner size={34} />
        <p>{t('opening')}</p>
        {slow && <small>{t('openingSlow')}</small>}
      </div>
    </div>
  );
}

// ---- menus ----

export interface MenuItem {
  label: string;
  icon?: LucideIcon;
  run: (e: { shiftKey: boolean }) => void;
  /** Shortcut that does the same. */
  keys?: string;
  danger?: boolean;
  checked?: boolean;
}
export type MenuEntry = MenuItem | 'line' | { heading: string };
const menu = createStore<{ x: number; y: number; right?: boolean; up?: boolean; items: MenuEntry[] } | null>(null);

/** Whether a click landed on the empty space around the items of a page. */
export const onBlank = (target: EventTarget) => {
  const el = target as Element;
  return !!el.closest('.content') && !el.closest('.item,button,a,input');
};

export const openMenuAt = (x: number, y: number, items: MenuEntry[]) => menu.set({ x, y, items });
export function openMenu(anchor: Element, items: MenuEntry[], align: 'left' | 'right' = 'right') {
  const r = anchor.getBoundingClientRect();
  // Buttons at the bottom of the screen open their menu upwards instead of having it cover them.
  const up = r.top > innerHeight * 0.75;
  menu.set({ x: align === 'right' ? r.right : r.left, y: up ? r.top - 6 : r.bottom + 6, right: align === 'right', up, items });
}

function MenuLayer() {
  const m = menu.use();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    if (!m || !ref.current) return;
    const back = document.activeElement as HTMLElement | null;
    const { offsetWidth: w, offsetHeight: h } = ref.current;
    setPos({
      left: Math.max(8, Math.min(m.right ? m.x - w : m.x, innerWidth - w - 8)),
      top: Math.max(8, Math.min(m.up ? m.y - h : m.y, innerHeight - h - 8)),
    });
    ref.current.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    const close = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) menu.set(null);
    };
    const shut = () => menu.set(null);
    addEventListener('pointerdown', close, true);
    addEventListener('resize', shut);
    return () => {
      removeEventListener('pointerdown', close, true);
      removeEventListener('resize', shut);
      if (!document.querySelector('dialog[open]')) back?.focus?.({ preventScroll: true });
    };
  }, [m]);
  if (!m) return null;
  const onKeyDown = (e: React.KeyboardEvent) => {
    const all = [...ref.current!.querySelectorAll<HTMLElement>('button')];
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape' || e.key === 'Tab') menu.set(null);
    else if (e.key === 'ArrowDown') all[(at + 1) % all.length].focus();
    else if (e.key === 'ArrowUp') all[(at - 1 + all.length) % all.length].focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <div className="menu" role="menu" ref={ref} style={pos} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {m.items.map((it, i) =>
        it === 'line' ? (
          <hr key={i} />
        ) : 'heading' in it ? (
          <p key={i} className="menu-heading">{it.heading}</p>
        ) : (
          <button
            key={i}
            role={it.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={it.checked}
            className={it.danger ? 'is-danger' : ''}
            onClick={(e) => {
              menu.set(null);
              it.run(e);
            }}
          >
            {it.icon && <it.icon size={17} />}
            <span>{it.label}</span>
            {it.keys && <Keys of={it.keys} />}
          </button>
        ),
      )}
    </div>
  );
}

// ---- keyboard ----

/** Keys belong to whatever is being typed in, or to the dialog or menu on top of the page. */
export const keysTaken = (e: KeyboardEvent) =>
  e.isComposing || e.defaultPrevented || !!(e.target as Element).closest?.('input,textarea,select,dialog,.menu') || !!document.querySelector('dialog[open]');

export const Keys = ({ of }: { of: string }) => <kbd className="keys">{of}</kbd>;

// ---- dialogs ----

export function Dialog(p: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; onSubmit?: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`dialog${p.wide ? ' is-wide' : ''}`}
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (e.target !== ref.current) return;
        e.preventDefault();
        p.onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.target === ref.current && p.onClose()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          p.onSubmit?.();
        }}
      >
        <header>
          <h2 id={titleId}>{p.title}</h2>
          <IconButton icon={X} label={t('close')} onClick={p.onClose} />
        </header>
        <div className="dialog-body">{p.children}</div>
        {p.footer && <footer>{p.footer}</footer>}
      </form>
    </dialog>
  );
}

interface AskState {
  title: string;
  text?: string;
  input?: { label: string; value: string; selectBase?: boolean };
  choices: { id: string; label: string; kind?: 'primary' | 'danger' }[];
  /** Lets Enter give the first answer right away. */
  ready?: boolean;
  submit?: (value: string) => Promise<unknown>;
  done: (r: { id: string; value: string } | null) => void;
}
const ask = createStore<AskState | null>(null);

export function choose(o: Pick<AskState, 'title' | 'text' | 'choices' | 'ready'>): Promise<string | null> {
  return new Promise((r) => ask.set({ ...o, done: (x) => r(x?.id ?? null) }));
}

export const confirm = (title: string, text: string, label: string, ready = false) =>
  choose({ title, text, ready, choices: [{ id: 'yes', label, kind: 'danger' }] }).then((r) => r === 'yes');

/** Asks for one line of text and keeps the dialog open, with the reason, until `submit` succeeds. */
export function promptFor(o: { title: string; label: string; value: string; action: string; selectBase?: boolean; submit: (v: string) => Promise<unknown> }) {
  ask.set({
    title: o.title,
    input: { label: o.label, value: o.value, selectBase: o.selectBase },
    choices: [{ id: 'ok', label: o.action, kind: 'primary' }],
    submit: o.submit,
    done: () => {},
  });
}

function AskLayer() {
  const a = ask.use();
  return a && <AskDialog key={a.title} a={a} />;
}

function AskDialog({ a }: { a: AskState }) {
  const [value, setValue] = useState(a.input?.value ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const buttons = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (a.ready) buttons.current?.querySelector<HTMLElement>('[type=submit]')?.focus();
    const el = input.current;
    if (!el) return;
    el.focus();
    const dot = a.input!.selectBase ? el.value.lastIndexOf('.') : -1;
    el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
  }, [a]);
  const finish = (r: { id: string; value: string } | null) => {
    ask.set(null);
    a.done(r);
  };
  const pick = async (id: string) => {
    if (!a.submit) return finish({ id, value });
    setBusy(true);
    try {
      await a.submit(value);
      finish({ id, value });
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      input.current?.focus();
    }
  };
  return (
    <Dialog
      title={a.title}
      onClose={() => finish(null)}
      onSubmit={() => !busy && void pick(a.choices[0].id)}
      footer={
        <span className="answers" ref={buttons}>
          <Button onClick={() => finish(null)}>{t('cancel')}</Button>
          {a.choices.map((c, i) => (
            <Button key={c.id} kind={c.kind} busy={busy} type={i === 0 ? 'submit' : 'button'} onClick={i === 0 ? undefined : () => void pick(c.id)}>
              {c.label}
            </Button>
          ))}
        </span>
      }
    >
      {a.text && <p>{a.text}</p>}
      {a.input && (
        <Field label={a.input.label} error={error}>
          <input ref={input} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
      )}
    </Dialog>
  );
}

export const Overlays = () => (
  <>
    <AskLayer />
    <MenuLayer />
    <Toasts />
  </>
);

// ---- small pieces ----

export function Button(p: {
  children: ReactNode;
  kind?: 'primary' | 'danger' | 'quiet';
  icon?: LucideIcon;
  busy?: boolean;
  disabled?: boolean;
  type?: 'button' | 'submit';
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button type={p.type ?? 'button'} className={`btn ${p.kind ? `btn-${p.kind}` : ''}`} disabled={p.disabled || p.busy} aria-busy={p.busy} onClick={p.onClick}>
      {p.icon && <p.icon size={17} />}
      {p.children}
    </button>
  );
}

export function IconButton(p: { icon: LucideIcon; label: string; onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void; active?: boolean; className?: string; disabled?: boolean; size?: number }) {
  return (
    <button
      type="button"
      className={`icon-btn ${p.active ? 'is-active' : ''} ${p.className ?? ''}`}
      aria-label={p.label}
      title={p.label}
      aria-pressed={p.active}
      disabled={p.disabled}
      onClick={p.onClick}
    >
      <p.icon size={p.size ?? 19} />
    </button>
  );
}

export function Field(p: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{p.label}</span>
      {p.children}
      {p.error ? <span className="field-error" role="alert">{p.error}</span> : p.hint && <span className="field-hint">{p.hint}</span>}
    </label>
  );
}

export function Check(p: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={p.checked} onChange={(e) => p.onChange(e.target.checked)} />
      <span>
        {p.label}
        {p.hint && <small>{p.hint}</small>}
      </span>
    </label>
  );
}

export function Segments<T extends string>(p: { label: string; value: T; options: { id: T; label: string; icon?: LucideIcon; tone?: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="segments" role="radiogroup" aria-label={p.label}>
      {p.options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={p.value === o.id} data-tone={o.tone} onClick={() => p.onChange(o.id)}>
          {o.icon && <o.icon size={15} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Empty(p: { icon: LucideIcon; title: string; text?: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon"><p.icon size={30} strokeWidth={1.6} /></div>
      <h2>{p.title}</h2>
      {p.text && <p>{p.text}</p>}
      {p.children}
    </div>
  );
}

export function LoadError({ error, retry }: { error: unknown; retry: () => void }) {
  const latest = useRef(retry);
  latest.current = retry;
  // Covers an app opened while offline, where the query client never saw the connection drop.
  useEffect(() => {
    const online = () => latest.current();
    addEventListener('online', online);
    return () => removeEventListener('online', online);
  }, []);
  return (
    <div className="empty">
      <h2>{errorText(error)}</h2>
      <Button onClick={retry}>{t('retry')}</Button>
    </div>
  );
}

export const Logo = ({ size = 32 }: { size?: number }) => <img src="/icon.svg" width={size} height={size} alt="" />;

export async function copyText(text: string, done: Key) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // The clipboard API needs HTTPS, which home servers often lack.
    const el = document.createElement('textarea');
    el.value = text;
    (document.querySelector('dialog[open]') ?? document.body).append(el);
    el.select();
    document.execCommand('copy');
    el.remove();
  }
  toast(t(done));
}
