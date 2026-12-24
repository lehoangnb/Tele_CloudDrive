import { useSyncExternalStore } from 'react';
import { api, ApiFailure, errorText, refresh, type Item, type StorageKind } from './api';
import { Speed } from './speed';
import { makeThumb } from './thumbs';

export interface Pick {
  file: File;
  /** Folder names between the drop target and the file. */
  path: string[];
}

export interface Task {
  key: number;
  file: File;
  parentId: string | null;
  replaceId: string | null;
  path: string[];
  storage: StorageKind;
  conflict: 'rename' | 'replace';
  /** Left to the server when undefined. */
  encrypt?: boolean;
  status: 'queued' | 'uploading' | 'finishing' | 'done' | 'error' | 'cancelled';
  sent: number;
  /** Bytes per second; unknown during the first second. */
  speed?: number;
  /** Estimated seconds until everything is sent; unknown at first and while nothing moves. */
  left?: number;
  meter?: Speed;
  error: string;
  abort: AbortController;
}

const PARALLEL = 3;
let tasks: Task[] = [];
let seq = 0;
let notifyAt = 0;
const listeners = new Set<() => void>();
const emit = () => {
  tasks = [...tasks];
  listeners.forEach((l) => l());
};
/** Progress events fire constantly; redraw at most ten times a second. */
const emitSoon = () => {
  if (Date.now() - notifyAt > 100) {
    notifyAt = Date.now();
    emit();
  }
};

export const useUploads = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => tasks,
  );

/** Counts every file together, so many small files show a steady speed too. */
let meter = new Speed(0);
let speed: number | undefined;
let left: number | undefined;
let ticker = 0;
export const uploadSpeed = () => speed;
export const uploadLeft = () => left;

function tick() {
  const now = performance.now();
  speed = meter.tick(now);
  let rest = 0;
  for (const x of tasks) {
    if (active(x)) rest += x.file.size - x.sent;
    if (x.status !== 'uploading') continue;
    x.speed = x.meter?.tick(now);
    x.left = x.meter?.left(x.file.size - x.sent);
  }
  left = meter.left(rest);
  emit();
}

const active = (x: Task) => x.status === 'queued' || x.status === 'uploading' || x.status === 'finishing';
export const isActive = active;

window.addEventListener('beforeunload', (e) => {
  if (tasks.some(active)) e.preventDefault();
});

export function addUploads(
  picks: Pick[],
  o: { parentId: string | null; replaceId?: string; storage: StorageKind; conflict: 'rename' | 'replace'; encrypt?: boolean },
) {
  if (!tasks.some(active)) tasks = tasks.filter((x) => x.status === 'error');
  for (const p of picks) {
    tasks.push({
      key: ++seq,
      file: p.file,
      path: p.path,
      parentId: o.parentId,
      replaceId: o.replaceId ?? null,
      storage: o.storage,
      encrypt: o.encrypt,
      // Uploading a folder over an existing one merges them, keeping old copies as versions.
      conflict: p.path.length ? 'replace' : o.conflict,
      status: 'queued',
      sent: 0,
      error: '',
      abort: new AbortController(),
    });
  }
  emit();
  pump();
}

export function cancelUpload(task: Task) {
  if (!active(task)) return;
  task.status = 'cancelled';
  task.abort.abort();
  emit();
  pump();
}

export function retryUpload(task: Task) {
  Object.assign(task, { status: 'queued', error: '', sent: 0, abort: new AbortController() });
  emit();
  pump();
}

export const cancelAll = () => tasks.filter(active).forEach(cancelUpload);

export function clearUploads() {
  tasks = tasks.filter(active);
  emit();
}

let running = 0;
let refreshTimer = 0;
/** Shows new files every two seconds while more are coming, however quickly they finish, and right after the last one. */
function refreshSoon() {
  if (running && refreshTimer) return;
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    refreshTimer = 0;
    void refresh();
  }, running ? 2000 : 250);
}

function pump() {
  while (running < PARALLEL) {
    const task = tasks.find((x) => x.status === 'queued');
    if (!task) return;
    running++;
    task.status = 'uploading';
    task.speed = undefined;
    task.left = undefined;
    task.meter = new Speed(performance.now());
    if (!ticker) {
      meter = new Speed(performance.now());
      speed = undefined;
      left = undefined;
      ticker = window.setInterval(tick, 1000);
    }
    void run(task).finally(() => {
      running--;
      emit();
      pump();
      refreshSoon();
      if (!running) {
        clearInterval(ticker);
        ticker = 0;
      }
    });
  }
}

const folders = new Map<string, Promise<string | null>>();
function folderFor(task: Task): Promise<string | null> {
  if (!task.path.length) return Promise.resolve(task.parentId);
  const key = JSON.stringify([task.parentId, ...task.path]);
  let job = folders.get(key);
  if (!job) {
    job = api<{ id: string | null }>('POST', '/api/folders/ensure', { parentId: task.parentId, path: task.path }).then((r) => r.id);
    folders.set(key, job);
    // Only shares one lookup between files started together; the folder may be deleted later.
    job.catch(() => {}).finally(() => setTimeout(() => folders.delete(key), 10_000));
  }
  return job;
}

function put(url: string, body: Blob, signal: AbortSignal, onProgress: (n: number) => void): Promise<{ received: number }> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    const stop = () => x.abort();
    signal.addEventListener('abort', stop);
    x.onloadend = () => signal.removeEventListener('abort', stop);
    x.open('PUT', url);
    x.setRequestHeader('x-clouddrive', '1');
    x.setRequestHeader('content-type', 'application/octet-stream');
    x.upload.onprogress = (e) => onProgress(e.loaded);
    x.onerror = () => reject(new ApiFailure('network'));
    x.onabort = () => reject(new ApiFailure('cancelled'));
    x.onload = () => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(x.responseText);
      } catch {
        /* a proxy error page */
      }
      if (x.status === 200) resolve(data as { received: number });
      else reject(new ApiFailure(String(data.error ?? 'server_error'), x.status, data));
    };
    x.send(body);
  });
}

/** Asking again after a lost connection joins the work already under way on the server. */
async function finish(id: string): Promise<Item> {
  for (let tries = 0; ; tries++) {
    try {
      return await api<Item>('POST', `/api/uploads/${id}/finish`);
    } catch (e) {
      const { status, code } = e as ApiFailure;
      if (!(status === 0 || (status >= 502 && code === 'server_error')) || tries >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** tries));
    }
  }
}

async function run(task: Task) {
  let id = '';
  const cancelled = () => task.status === 'cancelled';
  try {
    const parentId = task.replaceId ? null : await folderFor(task);
    if (cancelled()) return;
    const up = await api<{ id: string; chunkSize: number }>('POST', '/api/uploads', {
      parentId,
      replaceId: task.replaceId,
      name: task.file.name,
      size: task.file.size,
      storage: task.storage,
      conflict: task.conflict,
      encrypt: task.encrypt,
    });
    id = up.id;
    let offset = 0;
    let best = 0;
    let failures = 0;
    let item: Item | undefined;
    while (!item && !cancelled()) {
      const complete = offset >= task.file.size;
      try {
        if (complete) {
          task.status = 'finishing';
          emit();
          item = await finish(id);
          break;
        }
        const piece = task.file.slice(offset, offset + up.chunkSize);
        const base = offset;
        let seen = 0;
        const r = await put(`/api/uploads/${id}?offset=${offset}`, piece, task.abort.signal, (n) => {
          task.sent = base + n;
          task.meter?.add(n - seen);
          meter.add(n - seen);
          seen = n;
          emitSoon();
        });
        offset = r.received;
        // The server may step back to what Telegram has confirmed; only new ground counts as progress.
        if (offset > best) {
          best = offset;
          failures = 0;
        }
      } catch (e) {
        if (cancelled()) break;
        const f = e as ApiFailure;
        const telegram = f.code === 'telegram_error' && f.status >= 502;
        const temporary = telegram || f.code === 'wrong_offset' || (!complete && (f.status === 0 || f.status >= 502 || f.code === 'upload_busy'));
        // Telegram being away for some minutes should not cost a large upload everything it has sent.
        if (!temporary || ++failures > (telegram ? 40 : 8)) throw e;
        task.status = 'uploading';
        await new Promise((r) => setTimeout(r, Math.min(15_000, 500 * 2 ** failures)));
        // The server knows how much really arrived.
        offset = await api<{ received: number }>('GET', `/api/uploads/${id}`).then((s) => s.received, (err: ApiFailure) => {
          if (err.status === 0 || err.status >= 502) return offset;
          throw err;
        });
      }
      task.sent = offset;
    }
    if (!item) return;
    id = '';
    const thumb = await makeThumb(task.file);
    if (thumb) await api('PUT', `/api/files/${item.id}/thumb`, thumb).catch(() => {});
    task.sent = task.file.size;
    task.status = 'done';
  } catch (e) {
    if (cancelled()) return;
    task.status = 'error';
    task.error = errorText(e);
  } finally {
    if (id) api('DELETE', `/api/uploads/${id}`).catch(() => {});
  }
}

/** Sends a file to the server without adding it to a drive. Returns the upload id. */
export async function uploadRaw(file: File): Promise<string> {
  const up = await api<{ id: string; chunkSize: number }>('POST', '/api/uploads', {
    name: 'backup', size: file.size, parentId: null, storage: 'local', conflict: 'rename',
  });
  for (let at = 0; at < file.size; at += up.chunkSize) {
    await api('PUT', `/api/uploads/${up.id}?offset=${at}`, file.slice(at, at + up.chunkSize));
  }
  return up.id;
}

/** Reads dropped files, walking into folders where the browser allows it. */
export async function readDrop(data: DataTransfer): Promise<Pick[]> {
  const entries = [...data.items].map((i) => i.webkitGetAsEntry?.()).filter((e) => !!e);
  if (!entries.length) return [...data.files].map((file) => ({ file, path: [] }));
  const out: Pick[] = [];
  const walk = async (entry: FileSystemEntry, path: string[]) => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ file, path });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      // readEntries returns results in batches until it comes back empty.
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const e of batch) await walk(e, [...path, entry.name]);
    }
  };
  for (const e of entries) await walk(e, []);
  return out;
}

export const readInput = (files: FileList): Pick[] =>
  [...files].map((file) => ({ file, path: file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(0, -1) : [] }));
