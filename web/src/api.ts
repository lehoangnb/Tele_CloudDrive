import { QueryClient } from '@tanstack/react-query';
import { hasKey, t } from './i18n';

export type StorageKind = 'local' | 'telegram';
export type Role = 'viewer' | 'editor' | 'owner';

export interface Item {
  id: string;
  type: 'folder' | 'file';
  name: string;
  mime: string;
  size: number;
  parentId: string | null;
  ownerName: string;
  role: Role;
  starred: boolean;
  shared: boolean;
  hasLink: boolean;
  storage: StorageKind | 'external' | null;
  /** Encrypted on Telegram, or about to be. Files kept elsewhere never are. */
  encrypted: boolean;
  /** Inside a folder on another machine. */
  external: boolean;
  /** The connected folder itself. */
  mount: boolean;
  target: StorageKind | null;
  progress: number | null;
  transferError: string | null;
  thumb: string | null;
  createdAt: number;
  updatedAt: number;
  trashedAt: number | null;
}

export interface Listing {
  folder: Item | null;
  crumbs: { id: string; name: string }[];
  role: Role;
  items: Item[];
}

export interface ItemDetails extends Item {
  stats: { files: number; folders: number; bytes: number } | null;
  versions: { id: string; size: number; createdAt: number }[];
  activity: { userName: string; action: string; detail: string; createdAt: number }[];
}

export interface Me {
  id: string;
  username: string;
  name: string;
  role: 'admin' | 'user';
  quota: number;
  defaultStorage: StorageKind;
  usage: { local: number; telegram: number };
  telegram: boolean;
  /** Whether files sent to Telegram are encrypted unless the user chooses otherwise. */
  encrypt: boolean;
  trashDays: number;
  disk: { total: number; free: number } | null;
}

/** A connected folder and the disk it is on. */
export interface Drive {
  id: string;
  name: string;
  /** Null when the other machine does not tell. */
  space: { total: number; free: number } | null;
  problem: string | null;
  /** The other machine has not answered yet. */
  pending: boolean;
}

export interface Link {
  id: string;
  token: string;
  nodeId: string;
  hasPassword: boolean;
  expiresAt: number | null;
  maxDownloads: number | null;
  downloads: number;
  views: number;
  createdAt: number;
  active: boolean;
}

export class ApiFailure extends Error {
  code: string;
  status: number;
  data: Record<string, unknown>;
  constructor(code: string, status = 0, data: Record<string, unknown> = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

export function errorText(e: unknown): string {
  if (e instanceof ApiFailure) {
    const key = `err_${e.code}`;
    const why = e.code.startsWith('external_') && e.data.message ? ` (${e.data.message})` : '';
    // Some errors say what came of the work and name another error as the reason.
    const reason = `err_${e.data.reason}`;
    if (hasKey(key)) return t(key, e.data as Record<string, string>) + (hasKey(reason) ? ` ${t(reason)}` : '') + why;
  }
  return t('err_server_error');
}

/** `onSlow` runs once if the server needs longer than a request may take and carries on in the background. */
export async function api<T = { ok: true }>(method: string, url: string, body?: unknown, onSlow?: () => void): Promise<T> {
  const data = await request(method, url, body);
  if (typeof data.job !== 'string') return data as T;
  onSlow?.();
  return finished(data.job) as Promise<T>;
}

async function finished(job: string): Promise<unknown> {
  for (let failures = 0; ; ) {
    try {
      const data = await request('GET', `/api/jobs/${job}`);
      if (data.job !== job) return data;
      failures = 0;
    } catch (e) {
      const f = e as ApiFailure;
      // Without a code of ours the answer came from a proxy, not from the job.
      if (!(f.status === 0 || (f.status >= 502 && f.code === 'server_error')) || ++failures > 30) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function request(method: string, url: string, body?: unknown): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'x-clouddrive': '1',
        ...(body instanceof Blob ? { 'content-type': 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body instanceof Blob ? body : body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiFailure('network');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error === 'not_signed_in') void queryClient.invalidateQueries({ queryKey: ['status'] });
    throw new ApiFailure(data.error ?? 'server_error', res.status, data);
  }
  return data;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Being offline shows an error at once instead of waiting silently, and everything reloads on reconnect.
      networkMode: 'always',
      refetchOnReconnect: true,
      staleTime: 5000,
      retry: (n, e) => n < 2 && navigator.onLine && e instanceof ApiFailure && (e.status === 0 || e.status >= 502),
    },
  },
});

/** Refreshes everything the user can see after a change. */
export const refresh = () => queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'status' });

/** The place that "My drive" is narrowed down to, if any. */
export function shownDrive({ pathname, search }: { pathname: string; search: string }): StorageKind | null {
  const on = pathname === '/' || pathname.startsWith('/folder/') ? new URLSearchParams(search).get('on') : null;
  return on === 'local' || on === 'telegram' ? on : null;
}

export const folderPath = (id: string | null, on: StorageKind | null = null) => `${id ? `/folder/${id}` : '/'}${on ? `?on=${on}` : ''}`;

/** The key under which a folder's listing is kept. */
export const listingKey = (id: string | null, on: StorageKind | null = null) => ['nodes', id ?? '', ...(on ? [on] : [])];

export const fileUrl = (id: string, download = false) => `/api/files/${id}${download ? '?dl=1' : ''}`;

export function startDownload(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
}

export async function downloadItems(items: Item[]) {
  if (items.length === 1 && items[0].type === 'file') return startDownload(fileUrl(items[0].id, true));
  const { ticket } = await api<{ ticket: string }>('POST', '/api/zip', { ids: items.map((i) => i.id) });
  startDownload(`/api/zip/${ticket}`);
}

export const act = (action: string, ids: string[], extra: object = {}, onSlow?: () => void) =>
  api<{ changed?: number }>('POST', `/api/actions/${action}`, { ids, ...extra }, onSlow).catch((e) => {
    // On other machines part of the work may be done already, or the folder no longer looks the way it is shown.
    void refresh();
    throw e;
  });
