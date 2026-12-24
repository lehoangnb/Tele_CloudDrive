import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { User } from './auth.ts';
import type { Ctx } from './context.ts';
import { ApiError, badRequest, conflict, notFound } from './errors.ts';
import type { NodeRow } from './nodes.ts';
import { connectRemote, failed, isCode, type Entry, type Remote, type RemoteConfig, type RemotePath, type RemoteSecret, type Space } from './remote.ts';
import { mimeOf } from './send.ts';
import { cleanName, newId, now, safeName, splitExt } from './util.ts';

/** Our own files on the other machine. They all start alike so that listings can leave them out. */
const OURS = '.clouddrive-';
const TRASH = `${OURS}trash`;
const PART = `${OURS}upload-`;

interface MountRow {
  id: string;
  node_id: string;
  config: string;
  secret: string;
  created_at: number;
}

interface Content {
  size: number;
  mtime: number;
  open(): Promise<Readable>;
}

interface Tree {
  node: NodeRow;
  /** Where the item is on the other machine, for items that are on one. */
  path: RemotePath | null;
  children: Tree[];
  /** What was copied, and where to. */
  content?: Content;
  copy?: string;
}

/** What the last look at a disk said. */
interface Measured {
  space: Space | null;
  problem: string | null;
}

type Place = { id: string | null; ownerId: string };

/**
 * Folders on other machines, shown as part of someone's drive. The database mirrors what is in them, so sharing, links,
 * stars and search work as usual, and it is brought up to date whenever a folder is opened. The files stay where they
 * are, unencrypted and with their own permissions.
 */
export class External {
  private ctx: Ctx;
  private remotes = new Map<string, Remote>();
  private queues = new Map<string, Promise<void>>();
  private refreshing = new Map<string, Promise<Entry[]>>();
  private writing = new Set<string>();
  private indexing = new Set<string>();
  /** Last connection problem per mount, for the admin page. */
  private problems = new Map<string, string>();
  private measured = new Map<string, Measured>();
  private measuring = new Map<string, Promise<void>>();
  private stopped = false;
  /** How deep to follow folders, and how many items to go through for one action or when indexing a whole mount. */
  limits = { depth: 50, items: 200_000, indexed: 5_000_000 };

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  // ---- connections ----

  private mount(id: string): MountRow {
    const m = this.ctx.db.get<MountRow>('SELECT * FROM mounts WHERE id=?', id);
    if (!m) throw notFound();
    return m;
  }

  private remote(id: string): Remote {
    if (this.stopped) throw new ApiError(503, 'external_offline', { message: 'shutting down' });
    let r = this.remotes.get(id);
    if (!r) {
      const m = this.mount(id);
      r = connectRemote(JSON.parse(m.config), JSON.parse(m.secret));
      this.remotes.set(id, r);
    }
    return r;
  }

  private drop(id: string) {
    this.remotes.get(id)?.close();
    this.remotes.delete(id);
    this.problems.delete(id);
    this.measured.delete(id);
    this.measuring.delete(id);
  }

  /** Drops connections that no longer belong to a mount, or all of them after the database was replaced. */
  prune(all = false) {
    for (const id of [...this.remotes.keys()]) {
      if (all || !this.ctx.db.get('SELECT 1 FROM mounts WHERE id=?', id)) this.drop(id);
    }
  }

  stop() {
    this.stopped = true;
    for (const r of this.remotes.values()) r.close();
  }

  /** Runs changes to one mount in order, so a listing never sees half of a move. Must not be nested. */
  private lock<T>(mountId: string, job: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(mountId) ?? Promise.resolve()).then(job);
    const tail = run.then(() => {}, () => {});
    this.queues.set(mountId, tail);
    void tail.then(() => this.queues.get(mountId) === tail && this.queues.delete(mountId));
    return run;
  }

  private isRoot(node: NodeRow) {
    return !!node.mount_id && this.mount(node.mount_id).node_id === node.id;
  }

  private refuseRoot(node: NodeRow) {
    if (this.isRoot(node)) throw conflict('external_root');
  }

  /** Path on the other machine. Trashed items sit in our trash folder there, under their id. */
  private path(node: NodeRow): RemotePath {
    const root = this.mount(node.mount_id!).node_id;
    const out: string[] = [];
    for (let n: NodeRow | undefined = node; n; n = n.parent_id ? this.ctx.nodes.row(n.parent_id) : undefined) {
      if (n.trash_root === n.id) return [TRASH, n.id, ...out];
      if (n.id === root) return out;
      out.unshift(n.name);
    }
    throw notFound();
  }

  /** Checks a new name. Ours must stay unambiguous, because listings leave them out. */
  name(raw: unknown): string {
    const name = cleanName(raw);
    if (name.toLowerCase().startsWith(OURS)) throw badRequest('invalid_name');
    return name;
  }

  /** Whether an action on these items, or into this folder, involves another machine. */
  touches(ids: string[], parentId: string | null = null): boolean {
    return [...ids, parentId].some((id) => id && this.ctx.nodes.row(id)?.mount_id);
  }

  // ---- mirroring ----

  /** Brings the listing of a folder up to date. Does nothing for folders that are not on another machine. */
  async refresh(id: string | null, acceptEmpty = false): Promise<Entry[]> {
    const mountId = id && this.ctx.nodes.row(id)?.mount_id;
    if (!mountId) return [];
    const running = this.refreshing.get(id);
    if (running && !acceptEmpty) return running;
    const job = this.lock(mountId, () => this.sync(id, acceptEmpty)).finally(() => {
      if (this.refreshing.get(id) === job) this.refreshing.delete(id);
    });
    this.refreshing.set(id, job);
    return job;
  }

  /** Call while holding the lock. */
  private async sync(id: string, acceptEmpty = false): Promise<Entry[]> {
    const { nodes } = this.ctx;
    const folder = nodes.row(id);
    if (!folder?.mount_id || folder.type !== 'folder' || folder.trashed_at) throw notFound();
    const root = this.isRoot(folder);
    const path = this.path(folder);
    try {
      const remote = this.remote(folder.mount_id);
      const all = await remote.list(path);
      // An unplugged disk leaves an empty folder behind. Believing it would drop every share, link and old version.
      if (root && !all.length && !acceptEmpty && this.children(id).length) throw new ApiError(424, 'external_empty');
      for (const e of all) {
        // Left behind when an upload was cut off by a crash.
        if (e.name.startsWith(PART) && e.mtime < now() - 2 * 86400_000) await remote.unlink([...path, e.name]).catch(() => {});
      }
      const entries = all.filter((e) => !e.name.startsWith(OURS));
      this.mirror(folder, entries);
      this.problems.delete(folder.mount_id);
      return entries;
    } catch (e) {
      if (isCode(e, 'external_missing') && !root) {
        // Deleted or renamed over there. Its parent knows better what is left.
        await this.sync(folder.parent_id!);
        throw notFound();
      }
      if (e instanceof ApiError && (root || !isCode(e, 'external_denied', 'external_failed'))) this.problems.set(folder.mount_id, e.code);
      throw e;
    }
  }

  private children(id: string) {
    return this.ctx.db.all<NodeRow>('SELECT * FROM nodes WHERE parent_id=? AND trashed_at IS NULL', id);
  }

  private mirror(folder: NodeRow, entries: Entry[]) {
    const { db, storage } = this.ctx;
    db.tx(() => {
      const gone = new Map(this.children(folder.id).map((n) => [n.name, n]));
      for (const e of entries) {
        const n = gone.get(e.name);
        if (n?.type !== e.type) {
          this.insert(folder, e);
          continue;
        }
        gone.delete(e.name);
        if (n.size === e.size && n.updated_at === e.mtime) continue;
        if (n.thumb) storage.dropThumbs([n.thumb]);
        db.run('UPDATE nodes SET size=?, updated_at=?, thumb=NULL WHERE id=?', e.size, e.mtime, n.id);
      }
      this.forget([...gone.values()].map((n) => n.id));
    });
  }

  private insert(folder: NodeRow, e: Entry): string {
    return this.ctx.nodes.insert({
      ownerId: folder.owner_id,
      parentId: folder.id,
      type: e.type,
      name: e.name,
      mime: e.type === 'file' ? mimeOf(e.name) : '',
      size: e.size,
      mountId: folder.mount_id,
      updatedAt: e.mtime,
    });
  }

  /** Removes items from the mirror, with everything inside, because they are gone from the other machine. */
  private forget(ids: string[]) {
    const { db, storage } = this.ctx;
    for (const id of ids) {
      const inside = `WITH RECURSIVE sub(id) AS (
        SELECT ?1 UNION ALL SELECT n.id FROM nodes n JOIN sub ON n.parent_id=sub.id WHERE n.trashed_at IS NULL)`;
      const blobs = db.all<{ b: string }>(`${inside} SELECT blob_id b FROM versions WHERE node_id IN (SELECT id FROM sub)`, id);
      const thumbs = db.all<{ thumb: string }>(`${inside} SELECT thumb FROM nodes WHERE id IN (SELECT id FROM sub) AND thumb IS NOT NULL`, id);
      db.run(`${inside} UPDATE nodes SET parent_id=NULL WHERE trashed_at IS NOT NULL AND parent_id IN (SELECT id FROM sub)`, id);
      db.run(`${inside} DELETE FROM nodes WHERE id IN (SELECT id FROM sub)`, id);
      storage.release(blobs.map((r) => r.b));
      storage.dropThumbs(thumbs.map((r) => r.thumb));
    }
  }

  /** Refreshes whole trees, for actions that need everything inside a folder. */
  async scan(ids: string[], background = false): Promise<void> {
    let seen = 0;
    const most = background ? this.limits.indexed : this.limits.items;
    const walk = async (id: string, depth: number): Promise<void> => {
      const n = this.ctx.nodes.row(id);
      if (!n?.mount_id || n.type !== 'folder') return;
      // Links that lead back up make a folder look endless.
      if (depth > this.limits.depth) {
        if (background) return;
        throw new ApiError(424, 'external_too_big');
      }
      let entries: Entry[];
      try {
        entries = await this.refresh(id);
      } catch (e) {
        if (background && depth && isCode(e, 'external_denied', 'external_failed', 'not_found')) return;
        throw e;
      }
      if ((seen += entries.length) > most) throw new ApiError(424, 'external_too_big');
      const links = new Set(entries.filter((e) => e.link).map((e) => e.name));
      for (const c of this.children(id)) {
        if (c.type === 'folder' && !(background && links.has(c.name))) await walk(c.id, depth + 1);
      }
    };
    for (const id of ids) await walk(id, 0);
  }

  /** Walks a mount in the background, so search and folder sizes cover folders nobody has opened yet. */
  async index(id: string) {
    if (this.indexing.has(id)) return;
    this.indexing.add(id);
    try {
      await this.scan([this.mount(id).node_id], true);
    } catch (e) {
      if (!this.stopped) this.ctx.log.warn({ mount: id, err: e }, 'could not index an external folder');
    } finally {
      this.indexing.delete(id);
    }
  }

  async indexAll() {
    for (const m of this.ctx.db.all<{ id: string }>('SELECT id FROM mounts')) {
      if (!this.stopped) await this.index(m.id);
    }
  }

  // ---- content ----

  /** What a file holds right now, wherever it is stored. */
  async content(node: NodeRow): Promise<Content> {
    if (!node.mount_id) {
      const blob = node.blob_id ? this.ctx.storage.blob(node.blob_id) : undefined;
      if (!blob) throw notFound();
      return { size: blob.size, mtime: node.updated_at, open: () => this.ctx.storage.open(blob) };
    }
    const { size, mtime, open } = await this.file(node);
    return { size, mtime, open: () => open(0, size - 1) };
  }

  async file(node: NodeRow) {
    const remote = this.remote(node.mount_id!);
    const path = this.path(node);
    const { type, size, mtime } = await remote.stat(path);
    if (type !== 'file') throw notFound();
    return {
      size,
      mtime,
      open: async (start: number, end: number): Promise<Readable> => (end < start ? Readable.from([]) : remote.read(path, start, end)),
    };
  }

  async saveThumb(id: string, data: Buffer) {
    const { db, nodes, storage } = this.ctx;
    const thumb = newId();
    await storage.writeThumb(thumb, data);
    const old = nodes.row(id)?.thumb;
    const saved = db.run('UPDATE nodes SET thumb=? WHERE id=? AND mount_id IS NOT NULL', thumb, id);
    storage.dropThumbs(saved ? (old ? [old] : []) : [thumb]);
  }

  /** Tries `name`, `name (1)`, … until `use` finds one that is free on the other machine as well. */
  private async firstFree(folder: NodeRow, wanted: string, use: (name: string) => Promise<void>): Promise<string> {
    const [base, ext] = splitExt(wanted);
    for (let i = 0; ; i++) {
      const name = i ? `${base} (${i})${ext}` : wanted;
      if (this.ctx.nodes.child(folder.owner_id, folder.id, name)) continue;
      try {
        await use(name);
        return name;
      } catch (e) {
        if (!isCode(e, 'name_taken') || i > 500) throw e;
      }
    }
  }

  private folder(id: string): NodeRow {
    const f = this.ctx.nodes.row(id);
    if (!f?.mount_id || f.type !== 'folder' || f.trashed_at) throw notFound();
    return f;
  }

  private async send(remote: Remote, path: RemotePath, from: Content, o: { overwrite: boolean; mtime?: number }) {
    const source = await from.open();
    try {
      await remote.write(path, source, o);
    } finally {
      source.destroy();
    }
  }

  /** Adds a file. It only gets its real name once complete, so others never see half of it. */
  private async store(user: User, folderId: string, wanted: string, from: Content, keepDate: boolean): Promise<string> {
    const { mount_id } = this.folder(folderId);
    const remote = this.remote(mount_id!);
    const part = PART + newId();
    try {
      await this.send(remote, [...this.path(this.folder(folderId)), part], from, { overwrite: false, mtime: keepDate ? from.mtime : undefined });
      return await this.lock(mount_id!, async () => {
        await this.sync(folderId);
        const folder = this.folder(folderId);
        const dir = this.path(folder);
        if ((await remote.stat([...dir, part])).size !== from.size) throw failed('incomplete file');
        const name = await this.firstFree(folder, wanted, (n) => remote.rename([...dir, part], [...dir, n]));
        const id = this.insert(folder, { ...(await remote.stat([...dir, name])), name });
        this.ctx.nodes.log(user, id, 'upload');
        return id;
      });
    } catch (e) {
      await this.tidy(() => remote.unlink([...this.path(this.folder(folderId)), part]));
      throw e;
    }
  }

  private async tidy(work: () => Promise<unknown>) {
    try {
      await work();
    } catch {
      /* already reporting the reason that made this necessary */
    }
  }

  /**
   * Replaces what a file holds, writing into the file itself so that its owner and permissions stay. The old content
   * goes into the version history first, which also means a failed write loses nothing.
   */
  private async overwrite(user: User, node: NodeRow, from: Content, action: string): Promise<void> {
    const { db, nodes, settings, storage } = this.ctx;
    if (this.writing.has(node.id)) throw conflict('upload_busy');
    this.writing.add(node.id);
    try {
      const remote = this.remote(node.mount_id!);
      if (settings.int('max_versions')) {
        const old = await this.content(node);
        const blobId = await this.fetch(node.owner_id, old);
        try {
          db.tx(() => {
            this.insertBlob(blobId, old.size);
            nodes.addVersion({ ...node, updated_at: old.mtime }, blobId, old.size);
          });
        } catch (e) {
          await rm(storage.blobPath(blobId), { force: true });
          throw e;
        }
      }
      const path = this.path(nodes.need(user, node.id, 'editor'));
      await this.send(remote, path, from, { overwrite: true });
      const st = await remote.stat(path);
      db.tx(() => {
        if (node.thumb) storage.dropThumbs([node.thumb]);
        db.run('UPDATE nodes SET size=?, updated_at=?, thumb=NULL WHERE id=?', st.size, st.mtime, node.id);
        nodes.log(user, node.id, action);
      });
      if (st.size !== from.size) throw failed('incomplete file');
    } finally {
      this.writing.delete(node.id);
    }
  }

  private insertBlob(id: string, size: number) {
    this.ctx.db.run("INSERT INTO blobs(id,size,storage,created_at) VALUES(?,?,'local',?)", id, size, now());
  }

  /** Copies content onto the server disk and returns the new blob id, which the caller must register. */
  private async fetch(ownerId: string, from: Content): Promise<string> {
    const { nodes, storage } = this.ctx;
    nodes.requireQuota(ownerId, from.size);
    await storage.requireDisk(from.size);
    const tmp = storage.tmpPath(`fetch-${newId()}`);
    try {
      let bytes = 0;
      await pipeline(
        await from.open(),
        async function* (source) {
          for await (const chunk of source) {
            bytes += (chunk as Buffer).length;
            yield chunk;
          }
        },
        createWriteStream(tmp),
      );
      if (bytes !== from.size) throw failed('incomplete file');
      const id = newId();
      await storage.adopt(tmp, id);
      return id;
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  /** Puts a finished upload in place and returns the id of the new or replaced file. */
  async receive(user: User, u: { parentId: string | null; replaceId: string | null; name: string; conflict: string }, from: Content): Promise<string> {
    const { nodes } = this.ctx;
    let existing: NodeRow | undefined;
    if (u.replaceId) existing = nodes.need(user, u.replaceId, 'editor');
    else {
      const parent = nodes.needFolder(user, u.parentId);
      this.name(u.name);
      if (u.conflict === 'replace') {
        await this.refresh(parent.id);
        existing = nodes.child(parent.ownerId, parent.id, u.name);
      }
    }
    if (existing?.type !== 'file') return this.store(user, u.parentId!, u.name, from, false);
    await this.overwrite(user, existing, from, 'version');
    return existing.id;
  }

  async restoreVersion(user: User, node: NodeRow, versionId: string) {
    const { db, nodes, storage } = this.ctx;
    const v = nodes.version(node.id, versionId);
    const blob = storage.blob(v.blob_id)!;
    // Put it aside first: making room for the current content may drop this very version.
    await storage.requireDisk(v.size);
    const keep = storage.tmpPath(`version-${newId()}`);
    try {
      await pipeline(await storage.open(blob), createWriteStream(keep));
      await this.overwrite(user, node, { size: v.size, mtime: 0, open: async () => createReadStream(keep) }, 'version_restore');
      db.tx(() => {
        if (db.run('DELETE FROM versions WHERE id=?', versionId)) storage.release([v.blob_id]);
      });
    } finally {
      await rm(keep, { force: true });
    }
  }

  // ---- organising ----

  async createFolder(user: User, parentId: string, rawName: unknown): Promise<string> {
    const name = this.name(rawName);
    this.ctx.nodes.needFolder(user, parentId);
    return this.makeFolder(user, parentId, name, false);
  }

  private makeFolder(user: User, parentId: string, name: string, findFree: boolean): Promise<string> {
    const { nodes } = this.ctx;
    return this.lock(this.folder(parentId).mount_id!, async () => {
      await this.sync(parentId);
      const parent = this.folder(parentId);
      const dir = this.path(parent);
      const remote = this.remote(parent.mount_id!);
      const make = (n: string) => remote.mkdir([...dir, n]);
      if (findFree) name = await this.firstFree(parent, name, make);
      else if (nodes.child(parent.owner_id, parentId, name)) throw conflict('name_taken');
      else await make(name);
      const id = this.insert(parent, { ...(await remote.stat([...dir, name])), name });
      nodes.log(user, id, 'create');
      return id;
    });
  }

  async ensurePath(user: User, parentId: string, parts: unknown[]): Promise<string> {
    const { nodes } = this.ctx;
    const { ownerId } = nodes.needFolder(user, parentId);
    let at = parentId;
    for (const name of parts.map((p) => this.name(p))) {
      await this.refresh(at);
      const find = () => {
        const hit = nodes.child(ownerId, at, name);
        return hit?.type === 'folder' ? hit.id : null;
      };
      try {
        at = find() ?? (await this.makeFolder(user, at, name, false));
      } catch (e) {
        if (!isCode(e, 'name_taken')) throw e;
        // Someone else made it meanwhile, or a file has that name.
        at = find() ?? (await this.makeFolder(user, at, name, true));
      }
    }
    return at;
  }

  async rename(user: User, id: string, rawName: unknown) {
    const { nodes } = this.ctx;
    const node = nodes.need(user, id, 'editor');
    // The connected folder itself has a name of its own here; the one on the other machine stays.
    if (this.isRoot(node)) return nodes.rename(user, id, rawName, mimeOf);
    const name = this.name(rawName);
    if (name === node.name) return;
    await this.lock(node.mount_id!, async () => {
      await this.sync(node.parent_id!);
      const fresh = nodes.need(user, id, 'editor');
      if (nodes.child(fresh.owner_id, fresh.parent_id, name)) throw conflict('name_taken');
      const from = this.path(fresh);
      await this.remote(node.mount_id!).rename(from, [...from.slice(0, -1), name]);
      nodes.rename(user, id, name, mimeOf);
      // Renaming does not change the date over there.
      this.ctx.db.run('UPDATE nodes SET updated_at=? WHERE id=?', fresh.updated_at, id);
    });
  }

  async trash(user: User, id: string) {
    const { nodes } = this.ctx;
    const row = nodes.row(id);
    if (row?.trashed_at && row.owner_id === user.id) return;
    const node = nodes.needDetach(user, id);
    this.refuseRoot(node);
    await this.lock(node.mount_id!, async () => {
      const remote = this.remote(node.mount_id!);
      await remote.mkdir([TRASH]).catch((e) => {
        if (!isCode(e, 'name_taken')) throw e;
      });
      await remote.rename(this.path(nodes.needDetach(user, id)), [TRASH, id]);
      nodes.trash(user, [id]);
    });
  }

  async restore(user: User, id: string) {
    const { nodes } = this.ctx;
    const node = nodes.needTrashed(user, id);
    await this.lock(node.mount_id!, async () => {
      const before = node.parent_id ? nodes.row(node.parent_id) : undefined;
      const parentId = before && !before.trashed_at ? before.id : this.mount(node.mount_id!).node_id;
      await this.sync(parentId);
      const parent = this.folder(parentId);
      const dir = this.path(parent);
      const name = await this.firstFree(parent, node.name, (n) => this.remote(node.mount_id!).rename([TRASH, id], [...dir, n]));
      nodes.untrash(user, id, parentId, name);
    });
  }

  /** Deletes trashed items for good, wherever they are. */
  async purge(rows: NodeRow[]) {
    const { nodes } = this.ctx;
    nodes.purge(rows.filter((n) => !n.mount_id).map((n) => n.id));
    let problem: unknown;
    for (const mountId of new Set(rows.flatMap((n) => n.mount_id ?? []))) {
      await this.lock(mountId, async () => {
        const remote = this.remote(mountId);
        const kept = await remote.list([TRASH], true).catch(async (e) => {
          if (!isCode(e, 'external_missing')) throw e;
          // Someone removed our trash folder, unless everything is missing because a disk is.
          if (!(await remote.list([])).length) throw new ApiError(424, 'external_empty');
          return [];
        });
        for (const n of rows) {
          // It may have been restored while this waited for its turn.
          if (n.mount_id !== mountId || nodes.row(n.id)?.trash_root !== n.id) continue;
          try {
            const found = kept.find((e) => e.name === n.id);
            if (found) await this.wipe(remote, [TRASH, n.id], found);
            nodes.purge([n.id]);
          } catch (e) {
            problem ??= e;
          }
        }
      }).catch((e) => (problem ??= e));
    }
    if (!problem) return;
    if (!(problem instanceof ApiError)) throw problem;
    // Whatever went wrong, the items are still in the trash, which is not where someone who skipped it would look.
    const { status, code, details } = problem;
    throw Object.assign(new ApiError(status, 'external_kept', { ...details, reason: code }), { cause: problem });
  }

  /** Deletes items for good in one go. They pass through the trash, so what fails to go away can still be found there. */
  async erase(user: User, ids: string[]) {
    const { nodes } = this.ctx;
    const items = ids.map((id) => nodes.need(user, id, 'owner'));
    for (const n of items) this.refuseRoot(n);
    nodes.trash(user, items.filter((n) => !n.mount_id).map((n) => n.id));
    for (const n of items) if (n.mount_id) await this.trash(user, n.id);
    // An item inside another one of the list goes with it.
    await this.purge(ids.flatMap((id) => nodes.row(id) ?? []).filter((n) => n.trash_root === n.id));
  }

  private async wipe(remote: Remote, path: RemotePath, e: Entry): Promise<void> {
    if (e.type === 'file' || e.link) return remote.unlink(path, e.link);
    for (const c of await remote.list(path, true)) await this.wipe(remote, [...path, c.name], c);
    await remote.rmdir(path);
  }

  // ---- moving and copying between places ----

  async transfer(user: User, ids: string[], parentId: string | null, move: boolean) {
    const { nodes } = this.ctx;
    const place = nodes.needFolder(user, parentId);
    const target = parentId ? nodes.row(parentId)!.mount_id : null;
    const items = ids.map((id) => (move ? nodes.needDetach(user, id) : nodes.need(user, id)));
    if (move) {
      for (const n of items) {
        this.refuseRoot(n);
        if (n.owner_id !== place.ownerId) throw conflict('cross_owner_move');
        if (parentId && nodes.isInside(parentId, n.id)) throw conflict('move_into_self');
      }
    }
    for (const n of items) {
      if (move && n.parent_id === parentId) continue;
      if (n.mount_id !== target) await this.carry(user, n, place, move);
      else if (target) await (move ? this.moveWithin(user, n.id, parentId!) : this.carry(user, n, place, false));
      else if (move) nodes.move(user, [n.id], parentId);
      else nodes.copy(user, [n.id], parentId);
    }
  }

  private moveWithin(user: User, id: string, parentId: string) {
    const { nodes } = this.ctx;
    return this.lock(this.folder(parentId).mount_id!, async () => {
      await this.sync(parentId);
      const parent = this.folder(parentId);
      const node = nodes.needDetach(user, id);
      const [from, dir] = [this.path(node), this.path(parent)];
      const name = await this.firstFree(parent, node.name, (n) => this.remote(parent.mount_id!).rename(from, [...dir, n]));
      nodes.place(id, parentId, name);
      nodes.log(user, id, 'move');
    });
  }

  private tree(node: NodeRow): Tree {
    const inside = node.type === 'folder' ? this.children(node.id) : [];
    return { node, path: node.mount_id ? this.path(node) : null, children: inside.map((n) => this.tree(n)) };
  }

  /** Copies item by item between machines. Moving deletes the originals only after everything has arrived. */
  private async carry(user: User, source: NodeRow, place: Place, move: boolean) {
    const { nodes } = this.ctx;
    await this.scan([source.id]);
    const top = this.tree(nodes.need(user, source.id));
    const all: Tree[] = [];
    try {
      const build = async (t: Tree, parentId: string | null): Promise<void> => {
        if (t.node.type === 'file') t.content = await this.content(t.node);
        t.copy = await this.build(user, t.node, t.content, { id: parentId, ownerId: place.ownerId });
        all.push(t);
        for (const c of t.children) await build(c, t.copy);
      };
      await build(top, place.id);
      if (move) this.adopt(user, all);
      else nodes.log(user, top.copy!, 'copy', source.name);
    } catch (e) {
      // Half a copy helps nobody. It goes to the trash rather than away, in case someone already put something in it.
      const half = top.copy;
      if (half) await this.tidy(async () => (this.touches([half]) ? this.trash(user, half) : nodes.trash(user, [half])));
      throw e;
    }
    if (move && source.mount_id) await this.clear(source, top);
  }

  private async build(user: User, node: NodeRow, content: Content | undefined, place: Place): Promise<string> {
    const { db, nodes, storage } = this.ctx;
    if (place.id && nodes.row(place.id)?.mount_id) {
      return content ? this.store(user, place.id, node.name, content, true) : this.makeFolder(user, place.id, node.name, true);
    }
    const name = safeName(node.name);
    const base = { ownerId: place.ownerId, parentId: place.id, type: node.type };
    if (!content) return db.tx(() => nodes.insert({ ...base, name: nodes.freeName(place.ownerId, place.id, name) }));
    const blobId = await this.fetch(place.ownerId, content);
    try {
      return db.tx(() => {
        this.insertBlob(blobId, content.size);
        const free = nodes.freeName(place.ownerId, place.id, name);
        return nodes.insert({ ...base, name: free, mime: mimeOf(free), size: content.size, blobId, updatedAt: content.mtime });
      });
    } catch (e) {
      await rm(storage.blobPath(blobId), { force: true });
      throw e;
    }
  }

  /** Lets the original items take the place of their copies, so shares, links, stars and history move along. */
  private adopt(user: User, all: Tree[]) {
    const { db, nodes, storage } = this.ctx;
    db.tx(() => {
      const original = new Map(all.map((t) => [t.copy!, t.node.id]));
      const [blobs, thumbs]: [(string | null)[], string[]] = [[], []];
      for (const { node, copy: id } of all) {
        const [old, copy] = [nodes.row(node.id), nodes.row(id!)];
        const same = old && old.parent_id === node.parent_id && old.blob_id === node.blob_id && old.mount_id === node.mount_id;
        if (!same || old.trashed_at || !copy || copy.trashed_at) throw conflict('external_changed');
        blobs.push(old.blob_id);
        if (old.thumb) thumbs.push(old.thumb);
        // Things others already put into the copied folder.
        db.run('UPDATE nodes SET parent_id=? WHERE parent_id=?', old.id, copy.id);
        db.run('DELETE FROM nodes WHERE id=?', copy.id);
        nodes.place(old.id, copy.parent_id && (original.get(copy.parent_id) ?? copy.parent_id), copy.name);
        db.run(
          'UPDATE nodes SET mount_id=?, blob_id=?, thumb=NULL, mime=?, size=?, updated_at=? WHERE id=?',
          copy.mount_id, copy.blob_id, copy.mime, copy.size, copy.updated_at, old.id,
        );
        // Trashed on their own earlier: they stay where they are.
        db.run('UPDATE nodes SET parent_id=NULL WHERE parent_id=? AND trashed_at IS NOT NULL', old.id);
      }
      const target = nodes.row(all[0].node.id)!.mount_id;
      for (const { node } of all) {
        // Added to the original folder while it was being copied.
        if (db.get('SELECT 1 FROM nodes WHERE parent_id=? AND mount_id IS NOT ?', node.id, target)) throw conflict('external_changed');
      }
      nodes.log(user, all[0].node.id, 'move');
      storage.release(blobs);
      storage.dropThumbs(thumbs);
    });
  }

  /** Deletes moved originals, but only files that are still exactly what was copied and folders that end up empty. */
  private async clear(source: NodeRow, top: Tree) {
    const remote = this.remote(source.mount_id!);
    const wipe = async (t: Tree, e: Entry | undefined): Promise<boolean> => {
      if (!e) return true;
      try {
        if (e.link) await remote.unlink(t.path!, true);
        else if (t.content) {
          if (e.type !== 'file' || e.size !== t.content.size || e.mtime !== t.content.mtime) return false;
          await remote.unlink(t.path!);
        } else {
          const inside = new Map((await remote.list(t.path!, true)).map((c) => [c.name, c]));
          for (const c of t.children) await wipe(c, inside.get(c.node.name));
          await remote.rmdir(t.path!);
        }
        return true;
      } catch {
        return false;
      }
    };
    let done = false;
    await this.tidy(async () => {
      const beside = await remote.list(top.path!.slice(0, -1), true);
      done = await wipe(top, beside.find((e) => e.name === source.name));
      await this.refresh(source.parent_id);
    });
    if (!done) throw new ApiError(424, 'external_left');
  }

  // ---- disk space ----

  private measure(id: string): Promise<void> {
    const running = this.measuring.get(id);
    if (running) return running;
    const look = async (): Promise<Measured> => {
      try {
        const space = await this.remote(id).space();
        // Some file systems have no size of their own and say zero.
        return { space: space?.total ? space : null, problem: null };
      } catch (e) {
        // The machine answers, it only does not tell.
        if (isCode(e, 'external_failed', 'external_denied')) return { space: null, problem: null };
        return { space: null, problem: e instanceof ApiError ? e.code : 'external_offline' };
      }
    };
    const job: Promise<void> = look().then((m) => {
      // Otherwise the connection was changed or removed meanwhile.
      if (this.measuring.get(id) !== job) return;
      this.measuring.delete(id);
      this.measured.set(id, m);
    });
    this.measuring.set(id, job);
    return job;
  }

  /**
   * The user's connected folders and the disks they are on. A machine that is off can take long to give up on, so this
   * waits only `patience` ms and then reports what was known before, if anything.
   */
  async drives(user: User, patience = 2000) {
    const rows = this.ctx.db.all<{ id: string; node_id: string; name: string }>(
      // CROSS JOIN makes SQLite start from the few mounts instead of everything the user owns.
      'SELECT m.id, m.node_id, n.name FROM mounts m CROSS JOIN nodes n ON n.id=m.node_id WHERE n.owner_id=? AND n.trashed_at IS NULL ORDER BY m.created_at',
      user.id,
    );
    if (!rows.length) return [];
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((resolve) => (timer = setTimeout(resolve, patience)));
    await Promise.race([Promise.all(rows.map((m) => this.measure(m.id))), enough]);
    clearTimeout(timer);
    return rows.map((m) => {
      const { space, problem } = this.measured.get(m.id) ?? { space: null, problem: null };
      // With the disk unplugged, the size is that of whatever disk the empty folder is on.
      const unplugged = this.problems.get(m.id) === 'external_empty';
      return {
        id: m.node_id,
        name: m.name,
        space: unplugged ? null : space,
        problem: unplugged ? 'external_empty' : problem,
        pending: !this.measured.has(m.id),
      };
    });
  }

  // ---- administration ----

  list() {
    return this.ctx.db
      .all<MountRow & { name: string; owner_name: string }>(
        'SELECT m.*, n.name, u.name owner_name FROM mounts m JOIN nodes n ON n.id=m.node_id JOIN users u ON u.id=n.owner_id ORDER BY m.created_at',
      )
      .map((m) => {
        const secret = JSON.parse(m.secret) as RemoteSecret;
        return {
          id: m.id,
          nodeId: m.node_id,
          name: m.name,
          ownerName: m.owner_name,
          ...(JSON.parse(m.config) as RemoteConfig),
          // Passwords and keys never leave the server.
          hasPassword: !!secret.password,
          hasKey: !!secret.privateKey,
          problem: this.problems.get(m.id) ?? null,
        };
      });
  }

  /** Connects first and saves only what works. */
  async save(user: User, id: string | null, name: string, config: RemoteConfig, given: RemoteSecret, trustKey: string): Promise<{ id: string; nodeId: string }> {
    const { db, nodes } = this.ctx;
    const old = id ? this.mount(id) : null;
    const before = old ? (JSON.parse(old.config) as RemoteConfig) : null;
    let secret = given;
    if (old && before && !given.password && !given.privateKey) {
      // Otherwise editing the address would send the stored password to a machine it was not meant for.
      if (before.kind !== config.kind || before.host !== config.host || before.port !== config.port || before.username !== config.username) {
        throw badRequest('external_secret_required');
      }
      secret = JSON.parse(old.secret) as RemoteSecret;
    }
    if (!secret.password && !secret.privateKey) throw badRequest('external_secret_required');
    const sameServer = before?.kind === config.kind && before.host === config.host && before.port === config.port;
    const remote = connectRemote({ ...config, hostKey: trustKey || (sameServer ? before.hostKey : '') }, secret);
    try {
      await remote.list([]);
    } finally {
      remote.close();
    }
    const saved = [JSON.stringify({ ...config, hostKey: remote.fingerprint }), JSON.stringify(secret)] as const;
    const mount = db.tx(() => {
      if (old) {
        if (nodes.row(old.node_id)!.name !== name) {
          const n = nodes.row(old.node_id)!;
          nodes.place(n.id, n.parent_id, nodes.freeName(n.owner_id, n.parent_id, name, n.id));
        }
        db.run('UPDATE mounts SET config=?, secret=? WHERE id=?', ...saved, old.id);
        return { id: old.id, nodeId: old.node_id };
      }
      const mountId = newId();
      const nodeId = nodes.insert({ ownerId: user.id, parentId: null, type: 'folder', name: nodes.freeName(user.id, null, name), mountId });
      db.run('INSERT INTO mounts(id,node_id,config,secret,created_at) VALUES(?,?,?,?,?)', mountId, nodeId, ...saved, now());
      return { id: mountId, nodeId };
    });
    this.drop(mount.id);
    await this.refresh(mount.nodeId, true);
    void this.index(mount.id);
    return mount;
  }

  /** Disconnects a folder. Nothing on the other machine is touched. */
  disconnect(id: string) {
    const { db, storage } = this.ctx;
    this.mount(id);
    this.drop(id);
    db.tx(() => {
      const blobs = db.all<{ b: string }>('SELECT v.blob_id b FROM versions v JOIN nodes n ON n.id=v.node_id WHERE n.mount_id=?', id);
      const thumbs = db.all<{ thumb: string }>('SELECT thumb FROM nodes WHERE mount_id=? AND thumb IS NOT NULL', id);
      db.run('DELETE FROM mounts WHERE id=?', id);
      db.run('DELETE FROM nodes WHERE mount_id=?', id);
      storage.release(blobs.map((r) => r.b));
      storage.dropThumbs(thumbs.map((r) => r.thumb));
    });
  }
}
