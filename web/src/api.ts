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
  storage: StorageKind | null;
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
  trashDays: number;
  disk: { total: number; free: number } | null;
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
    if (hasKey(key)) return t(key, e.data as Record<string, string>);
  }
  return t('err_server_error');
}

export async function api<T = { ok: true }>(method: string, url: string, body?: unknown): Promise<T> {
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
  return data as T;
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

export const act = (action: string, ids: string[], extra: object = {}) => api<{ changed?: number }>('POST', `/api/actions/${action}`, { ids, ...extra });
