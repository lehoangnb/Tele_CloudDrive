import { act, api, listingKey, queryClient, refresh, shownDrive, type Item, type Listing, type Me, type StorageKind } from './api';
import { t } from './i18n';
import { attempt, choose, promptFor, toast } from './ui';
import { addUploads, type Pick } from './uploads';

// ---- dragging items inside the app ----

let dragging: string[] = [];
export const setDrag = (ids: string[]) => void (dragging = ids);
export const dragIds = () => dragging;
export const isInternalDrag = () => dragging.length > 0;

/** Tells that something takes longer and goes on by itself. */
export const inBackground = () => toast(t('inBackground'));

// ---- uploads ----

/** Asks how files go to Telegram. The administrator's setting comes first, so Enter picks it. */
async function askEncrypt(n: number, me: Me): Promise<boolean | null> {
  const choices = [{ id: 'yes', label: t('encryptYes') }, { id: 'no', label: t('encryptNo') }];
  if (!me.encrypt) choices.reverse();
  const answer = await choose({
    title: t('encryptTitle', { n }),
    text: t('encryptText'),
    choices: choices.map((c, i) => (i ? c : { ...c, kind: 'primary' })),
    ready: true,
  });
  return answer === null ? null : answer === 'yes';
}

export async function beginUpload(picks: Pick[], parentId: string | null, me: Me) {
  if (!picks.length) return;
  await attempt(async () => {
    const top = picks.filter((p) => !p.path.length).map((p) => p.file.name);
    const existing = new Set<string>();
    for (let i = 0; i < top.length; i += 2000) {
      const r = await api<{ existing: string[] }>('POST', '/api/uploads/check', { parentId, names: top.slice(i, i + 2000) });
      r.existing.forEach((n) => existing.add(n));
    }
    let conflict: 'rename' | 'replace' = 'rename';
    if (existing.size) {
      const answer = await choose({
        title: t('conflictTitle', { n: existing.size }),
        text: `${[...existing].slice(0, 4).join(', ')}${existing.size > 4 ? '…' : ''}\n${t('conflictText')}`,
        choices: [
          { id: 'replace', label: t('replace'), kind: 'primary' },
          { id: 'rename', label: t('keepBoth') },
          { id: 'skip', label: t('skip') },
        ],
      });
      if (!answer) return;
      if (answer === 'skip') picks = picks.filter((p) => p.path.length || !existing.has(p.file.name));
      else conflict = answer as typeof conflict;
    }
    if (!picks.length) return;
    let encrypt: boolean | undefined;
    // Files for folders on other machines never go to Telegram.
    const away = queryClient.getQueryData<Listing>(listingKey(parentId))?.folder?.external;
    if (me.telegram && me.defaultStorage === 'telegram' && !away) {
      const answer = await askEncrypt(picks.length, me);
      if (answer === null) return;
      encrypt = answer;
    }
    addUploads(picks, { parentId, storage: me.defaultStorage, conflict, encrypt });
  });
}

/** Where new content of an existing file goes. Files on other machines always pass through the server. */
export const storageOf = (item: Partial<Item>) => item.target ?? (item.storage === 'external' ? 'local' : item.storage);

export function uploadVersion(item: Item, me: Me) {
  const input = document.createElement('input');
  input.type = 'file';
  input.onchange = () => {
    if (input.files?.[0]) {
      addUploads([{ file: input.files[0], path: [] }], {
        parentId: item.parentId,
        replaceId: item.id,
        storage: storageOf(item) ?? me.defaultStorage,
        conflict: 'replace',
      });
    }
  };
  input.click();
}

/** Saves text as a new file, or as a new version of `replaceId`. */
export async function saveText(name: string, text: string, o: { parentId: string | null; replaceId?: string; storage: string }): Promise<Item> {
  const blob = new Blob([text]);
  const up = await api<{ id: string }>('POST', '/api/uploads', {
    name, size: blob.size, parentId: o.parentId, replaceId: o.replaceId ?? null, storage: o.storage, conflict: 'rename',
  });
  if (blob.size) await api('PUT', `/api/uploads/${up.id}?offset=0`, blob);
  return api<Item>('POST', `/api/uploads/${up.id}/finish`);
}

// ---- cut, copy and paste ----

let clipboard: { ids: string[]; action: 'move' | 'copy'; from: StorageKind | null } | null = null;
export const clipboardFull = () => !!clipboard;
/** Pasting does not change where files are kept, so what comes from another drive would not show up in this one. */
export const clipboardFits = (on: StorageKind | null) => !on || clipboard?.from === on;

export function toClipboard(items: Item[], action: 'move' | 'copy') {
  clipboard = { ids: items.map((i) => i.id), action, from: shownDrive(location) };
  toast(t(action === 'move' ? 'cutN' : 'copyReadyN', { n: items.length }));
}

export const pasteInto = (parentId: string | null) =>
  attempt(async () => {
    const held = clipboard;
    if (!held) return;
    await act(held.action, held.ids, { parentId }, inBackground);
    if (held.action === 'move' && clipboard === held) clipboard = null;
    toast(t(held.action === 'move' ? 'movedN' : 'copiedN', { n: held.ids.length }));
    await refresh();
  });

// ---- creating and organising ----

export const newFolder = (parentId: string | null) =>
  promptFor({
    title: t('newFolder'),
    label: t('folderName'),
    value: '',
    action: t('create'),
    submit: async (name) => {
      await api('POST', '/api/folders', { parentId, name });
      await refresh();
    },
  });

export const newTextFile = (parentId: string | null, me: Me) =>
  promptFor({
    title: t('newTextFile'),
    label: t('fileName'),
    value: t('untitled'),
    selectBase: true,
    action: t('create'),
    submit: async (name) => {
      await saveText(name, '', { parentId, storage: me.defaultStorage });
      await refresh();
    },
  });

export const renameItem = (item: Item) =>
  promptFor({
    title: t('rename'),
    label: t('name'),
    value: item.name,
    selectBase: item.type === 'file',
    action: t('save'),
    submit: async (name) => {
      await api('PATCH', `/api/nodes/${item.id}`, { name });
      await refresh();
    },
  });

export const starItems = (items: Item[], starred: boolean) =>
  attempt(async () => {
    await act('star', items.map((i) => i.id), { starred });
    await refresh();
  });

export const trashItems = (items: Item[]) =>
  attempt(async () => {
    const ids = items.map((i) => i.id);
    await act('trash', ids, {}, inBackground);
    // Only the owner can bring things back, so only they are offered an undo.
    const undo = items.every((i) => i.role === 'owner')
      ? { label: t('undo'), run: () => void attempt(async () => (await act('restore', ids, {}, inBackground), refresh())) }
      : undefined;
    toast(t('trashedN', { n: ids.length }), { action: undo });
    await refresh();
  });

export const moveInto = (ids: string[], parentId: string | null) =>
  attempt(async () => {
    await act('move', ids, { parentId }, inBackground);
    toast(t('movedN', { n: ids.length }));
    await refresh();
  });

export const changeStorage = (ids: string[], storage: StorageKind) =>
  attempt(async () => {
    const { changed } = await act('storage', ids, { storage });
    toast(changed ? t('storageQueued', { n: changed }) : t('storageNothing'));
    await refresh();
  });
