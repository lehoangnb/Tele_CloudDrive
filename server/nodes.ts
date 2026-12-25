import type { User } from './auth.ts';
import type { Ctx } from './context.ts';
import { ApiError, badRequest, conflict, forbidden, notFound } from './errors.ts';
import { cleanName, foldText, newId, now, safeName, splitExt } from './util.ts';

export type Role = 'viewer' | 'editor' | 'owner';
const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export interface NodeRow {
  id: string;
  owner_id: string;
  parent_id: string | null;
  type: 'folder' | 'file';
  name: string;
  mime: string;
  size: number;
  blob_id: string | null;
  created_at: number;
  updated_at: number;
  trashed_at: number | null;
  trash_root: string | null;
  /** Set for everything inside a folder on another machine, including that folder itself. */
  mount_id: string | null;
  /** Name of the thumbnail file for items without a blob. */
  thumb: string | null;
}

interface JoinedRow extends NodeRow {
  storage: 'local' | 'telegram' | null;
  target: 'local' | 'telegram' | null;
  last_error: string | null;
  encrypt: number | null;
  has_thumb: number | null;
  sent: number | null;
  owner_name: string;
  starred: number;
  shared: number;
  has_link: number;
  is_mount: number;
}

const ANCESTORS = `WITH RECURSIVE up(id, parent_id, depth) AS (
  SELECT id, parent_id, 0 FROM nodes WHERE id=?1
  UNION ALL SELECT n.id, n.parent_id, up.depth+1 FROM nodes n JOIN up ON n.id=up.parent_id)`;

const SUBTREE = `WITH RECURSIVE sub(id) AS (
  SELECT id FROM nodes WHERE id=?1
  UNION ALL SELECT n.id FROM nodes n JOIN sub ON n.parent_id=sub.id)`;

const TYPE_FILTERS: Record<string, string> = {
  folder: "n.type='folder'",
  image: "n.mime LIKE 'image/%'",
  video: "n.mime LIKE 'video/%'",
  audio: "n.mime LIKE 'audio/%'",
  pdf: "n.mime='application/pdf'",
  document:
    "(n.mime LIKE 'text/%' OR n.mime LIKE '%rtf' OR n.mime LIKE '%word%' OR n.mime LIKE '%opendocument%' OR n.mime LIKE '%ms-excel%' OR n.mime LIKE '%spreadsheet%' OR n.mime LIKE '%powerpoint%' OR n.mime LIKE '%presentation%')",
  archive: "(n.mime LIKE '%zip%' OR n.mime LIKE '%compressed%' OR n.mime LIKE '%tar%' OR n.mime LIKE '%rar%')",
};

export class Nodes {
  private ctx: Ctx;
  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  row(id: string): NodeRow | undefined {
    return this.ctx.db.get<NodeRow>('SELECT * FROM nodes WHERE id=?', id);
  }

  // ---- access ----

  roleOf(userId: string, node: NodeRow): Role | null {
    if (node.owner_id === userId) return 'owner';
    if (node.trashed_at) return null;
    const rows = this.ctx.db.all<{ role: Role }>(
      // CROSS JOIN makes SQLite start from the few folders above instead of everything shared with the user.
      `${ANCESTORS} SELECT s.role FROM up CROSS JOIN shares s ON s.node_id=up.id WHERE s.user_id=?2`,
      node.id,
      userId,
    );
    if (!rows.length) return null;
    return rows.some((r) => r.role === 'editor') ? 'editor' : 'viewer';
  }

  /** Loads a node the user may use at `min` level. Hidden nodes look the same as missing ones. */
  need(user: User, id: string, min: Role = 'viewer', opts: { trashed?: boolean } = {}): NodeRow {
    const node = this.row(id);
    const role = node && this.roleOf(user.id, node);
    if (!node || !role) throw notFound();
    if (!!node.trashed_at !== !!opts.trashed) throw node.trashed_at ? conflict('in_trash') : notFound();
    if (RANK[role] < RANK[min]) throw forbidden();
    return node;
  }

  /** A folder new items go into. `null` is the root of the user's own drive. */
  needFolder(user: User, id: string | null): { id: string | null; ownerId: string } {
    if (id === null) return { id: null, ownerId: user.id };
    const f = this.need(user, id, 'editor');
    if (f.type !== 'folder') throw badRequest('not_a_folder');
    return { id: f.id, ownerId: f.owner_id };
  }

  /** Removing or moving an item changes its parent, so non-owners need edit rights there too. */
  needDetach(user: User, id: string): NodeRow {
    const node = this.need(user, id, 'editor');
    if (node.owner_id !== user.id) {
      const parent = node.parent_id && this.row(node.parent_id);
      if (!parent || RANK[this.roleOf(user.id, parent) ?? 'viewer'] < RANK.editor) throw forbidden();
    }
    return node;
  }

  isInside(id: string, ancestorId: string): boolean {
    return !!this.ctx.db.get(`${ANCESTORS} SELECT 1 FROM up WHERE id=?2`, id, ancestorId);
  }

  // ---- reading ----

  private select(userId: string, where: string, params: (string | number | null)[], tail = ''): JoinedRow[] {
    return this.ctx.db.all<JoinedRow>(
      `SELECT n.*, b.storage, b.target, b.last_error, b.encrypt, b.has_thumb, u.name owner_name,
        CASE WHEN b.target IS NOT NULL THEN (SELECT COALESCE(SUM(size),0) FROM blob_chunks WHERE blob_id=b.id) END sent,
        EXISTS(SELECT 1 FROM stars WHERE user_id=?1 AND node_id=n.id) starred,
        EXISTS(SELECT 1 FROM shares WHERE node_id=n.id) shared,
        EXISTS(SELECT 1 FROM links WHERE node_id=n.id) has_link,
        EXISTS(SELECT 1 FROM mounts WHERE node_id=n.id) is_mount
       FROM nodes n JOIN users u ON u.id=n.owner_id LEFT JOIN blobs b ON b.id=n.blob_id
       WHERE ${where} ${tail}`,
      userId,
      ...params,
    );
  }

  dto(r: JoinedRow, role: Role) {
    return {
      id: r.id,
      type: r.type,
      name: r.name,
      mime: r.mime,
      size: r.size,
      parentId: r.parent_id,
      ownerName: r.owner_name,
      role,
      starred: !!r.starred,
      shared: role === 'owner' && !!r.shared,
      hasLink: role === 'owner' && !!r.has_link,
      storage: r.mount_id && r.type === 'file' ? ('external' as const) : r.storage,
      /** Only files on Telegram, or on their way there, can be encrypted. */
      encrypted:
        !!r.blob_id && (r.storage === 'telegram' || r.target === 'telegram') && this.ctx.storage.encrypted({ id: r.blob_id, encrypt: r.encrypt }),
      external: !!r.mount_id,
      mount: !!r.is_mount,
      target: r.target,
      progress: r.target === 'telegram' && r.size ? this.ctx.worker.sent(r.blob_id!, r.sent ?? 0) / r.size : null,
      transferError: r.last_error,
      thumb: r.thumb ?? (r.has_thumb ? r.blob_id : null),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      trashedAt: r.trashed_at,
    };
  }

  one(user: User, id: string, opts: { trashed?: boolean } = {}) {
    const node = this.need(user, id, 'viewer', opts);
    return this.dto(this.select(user.id, 'n.id=?2', [id])[0], this.roleOf(user.id, node)!);
  }

  /** With `on`, the user's own items are only those kept there. */
  async list(user: User, parentId: string | null, on: 'local' | 'telegram' | null = null) {
    const away = on && (await this.keptElsewhere(user.id, parentId, on));
    const here = (r: JoinedRow) => !away || r.owner_id !== user.id || (!r.mount_id && !away.has(r.id));
    if (parentId === null) {
      const rows = this.select(user.id, 'n.owner_id=?1 AND n.parent_id IS NULL AND n.trashed_at IS NULL', []).filter(here);
      return { folder: null, crumbs: [], role: 'owner' as Role, items: rows.map((r) => this.dto(r, 'owner')) };
    }
    const folder = this.need(user, parentId);
    if (folder.type !== 'folder') throw badRequest('not_a_folder');
    const role = this.roleOf(user.id, folder)!;
    const rows = this.select(user.id, 'n.parent_id=?2 AND n.trashed_at IS NULL', [parentId]).filter(here);
    return {
      folder: this.one(user, parentId),
      crumbs: this.crumbs(user, folder),
      role,
      // An item inside may be shared separately with more rights than its folder.
      items: rows.map((r) => this.dto(r, role === 'viewer' ? this.roleOf(user.id, r)! : role)),
    };
  }

  /** Files in a folder that are not kept on `on`, and folders in it with files of which none are. What is empty takes no space anywhere. */
  private async keptElsewhere(ownerId: string, parentId: string | null, on: 'local' | 'telegram') {
    const rows = await this.ctx.db.slow<{ id: string }>(
      // Looks for nothing inside files, and leaves out folders on other machines, which may hold millions of them.
      `WITH RECURSIVE sub(top, id, type, blob_id) AS (
         SELECT id, id, type, blob_id FROM nodes
          WHERE owner_id=?1 AND ${parentId === null ? 'parent_id IS NULL AND ?2 IS NULL' : 'parent_id=?2'} AND trashed_at IS NULL AND mount_id IS NULL
         UNION ALL SELECT sub.top, n.id, n.type, n.blob_id FROM nodes n JOIN sub ON n.parent_id=sub.id AND sub.type<>'file'
          WHERE n.trashed_at IS NULL AND n.mount_id IS NULL)
       SELECT sub.top id FROM sub JOIN blobs b ON b.id=sub.blob_id WHERE b.size>0
       GROUP BY sub.top HAVING SUM(COALESCE(b.target,b.storage)=?3)=0`,
      ownerId, parentId, on,
    );
    return new Set(rows.map((r) => r.id));
  }

  private crumbs(user: User, node: NodeRow) {
    const out: { id: string; name: string }[] = [];
    for (let n: NodeRow | undefined = node; n; n = n.parent_id ? this.row(n.parent_id) : undefined) {
      if (n.owner_id !== user.id && !this.roleOf(user.id, n)) break;
      out.unshift({ id: n.id, name: n.name });
    }
    return out;
  }

  view(user: User, view: string) {
    const own = (rows: JoinedRow[]) => rows.map((r) => this.dto(r, 'owner'));
    switch (view) {
      case 'recent':
        return own(
          this.select(user.id, "n.owner_id=?1 AND n.type='file' AND n.trashed_at IS NULL", [], 'ORDER BY n.updated_at DESC LIMIT 100'),
        );
      case 'starred':
        return this.select(user.id, 'n.trashed_at IS NULL AND n.id IN (SELECT node_id FROM stars WHERE user_id=?1)', []).flatMap((r) => {
          const role = this.roleOf(user.id, r);
          return role ? [this.dto(r, role)] : [];
        });
      case 'trash':
        return own(this.select(user.id, 'n.owner_id=?1 AND n.trash_root=n.id', [], 'ORDER BY n.trashed_at DESC'));
      case 'shared':
        return this.select(user.id, 'n.trashed_at IS NULL AND n.id IN (SELECT node_id FROM shares WHERE user_id=?1)', []).map((r) =>
          this.dto(r, this.roleOf(user.id, r)!),
        );
      default:
        throw notFound();
    }
  }

  async search(user: User, q: string, type: string) {
    const terms = foldText(q).split(/\s+/).filter(Boolean).slice(0, 8);
    const filter = TYPE_FILTERS[type];
    if (!terms.length && !filter) return [];
    const like = terms.map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
    const where = [
      'n.trashed_at IS NULL',
      // The plus keeps SQLite from using an index here: looking up most of the table one by one takes far longer than reading it.
      '(+n.owner_id=?1 OR n.id IN (SELECT id FROM reach))',
      ...like.map((_, i) => `n.search_name LIKE ?${i + 2} ESCAPE '\\'`),
      ...(filter ? [filter] : []),
    ].join(' AND ');
    const found = await this.ctx.db.slow<{ id: string }>(
      `WITH RECURSIVE reach(id) AS (
        SELECT node_id FROM shares WHERE user_id=?1
        UNION SELECT c.id FROM nodes c JOIN reach ON c.parent_id=reach.id)
       SELECT n.id FROM nodes n WHERE ${where} ORDER BY n.type DESC, n.updated_at DESC LIMIT 300`,
      user.id,
      ...like,
    );
    return this.select(
      user.id,
      'n.trashed_at IS NULL AND n.id IN (SELECT value FROM json_each(?2))',
      [JSON.stringify(found.map((r) => r.id))],
      'ORDER BY n.type DESC, n.updated_at DESC',
    ).flatMap((r) => {
      // Sharing may have ended while the search was running.
      const role = this.roleOf(user.id, r);
      return role ? [this.dto(r, role)] : [];
    });
  }

  async stats(id: string) {
    const [sums] = await this.ctx.db.slow<{ files: number; folders: number; bytes: number }>(
      // Reads each item once and looks for nothing inside files, since a folder may hold millions of them.
      `WITH RECURSIVE sub(id, type, size) AS (
         SELECT id, '', 0 FROM nodes WHERE id=?1
         UNION ALL SELECT n.id, n.type, n.size FROM nodes n JOIN sub ON n.parent_id=sub.id AND sub.type<>'file' WHERE n.trashed_at IS NULL)
       SELECT COALESCE(SUM(type='file'),0) files, COALESCE(SUM(type='folder'),0) folders, COALESCE(SUM(size),0) bytes FROM sub`,
      id,
    );
    return sums;
  }

  // ---- quota ----

  /** Copies share one blob and are counted once. Files on their way to Telegram already count as Telegram. */
  usage(userId: string): { local: number; telegram: number } {
    const rows = this.ctx.db.all<{ kind: 'local' | 'telegram'; bytes: number }>(
      // CROSS JOIN makes SQLite start from the versions instead of everything the user owns.
      `SELECT COALESCE(target,storage) kind, SUM(size) bytes FROM blobs WHERE id IN (
         SELECT blob_id FROM nodes WHERE owner_id=?1 AND blob_id IS NOT NULL
         UNION SELECT v.blob_id FROM versions v CROSS JOIN nodes n ON n.id=v.node_id WHERE n.owner_id=?1)
       GROUP BY kind`,
      userId,
    );
    const out = { local: 0, telegram: 0 };
    for (const r of rows) out[r.kind] = r.bytes;
    return out;
  }

  /** Quota limits server disk only; Telegram storage is not metered. */
  requireQuota(ownerId: string, extra: number, includePending = false) {
    const quota = this.ctx.auth.user(ownerId)!.quota;
    if (!quota) return;
    const pending = includePending
      ? this.ctx.db.get<{ n: number }>("SELECT COALESCE(SUM(size),0) n FROM uploads WHERE owner_id=? AND storage='local'", ownerId)!.n
      : 0;
    if (this.usage(ownerId).local + pending + extra > quota) throw new ApiError(507, 'quota_exceeded');
  }

  // ---- writing ----

  log(user: { name: string }, nodeId: string, action: string, detail = '') {
    this.ctx.db.run(
      'INSERT INTO activity(node_id,user_name,action,detail,created_at) VALUES(?,?,?,?,?)',
      nodeId, user.name, action, detail, now(),
    );
  }

  child(ownerId: string, parentId: string | null, name: string): NodeRow | undefined {
    return this.ctx.db.get<NodeRow>(
      'SELECT * FROM nodes WHERE owner_id=? AND parent_id IS ? AND name=? AND trashed_at IS NULL',
      ownerId, parentId, name,
    );
  }

  freeName(ownerId: string, parentId: string | null, name: string, exceptId?: string): string {
    const taken = (n: string) => {
      const c = this.child(ownerId, parentId, n);
      return !!c && c.id !== exceptId;
    };
    if (!taken(name)) return name;
    const [base, ext] = splitExt(name);
    for (let i = 1; ; i++) {
      const candidate = `${base} (${i})${ext}`;
      if (!taken(candidate)) return candidate;
    }
  }

  insert(n: {
    ownerId: string; parentId: string | null; type: 'folder' | 'file'; name: string;
    mime?: string; size?: number; blobId?: string; mountId?: string | null; updatedAt?: number;
  }): string {
    const id = newId();
    const t = n.updatedAt ?? now();
    this.ctx.db.run(
      'INSERT INTO nodes(id,owner_id,parent_id,type,name,search_name,mime,size,blob_id,mount_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      id, n.ownerId, n.parentId, n.type, n.name, foldText(n.name), n.mime ?? '', n.size ?? 0, n.blobId ?? null, n.mountId ?? null, t, t,
    );
    return id;
  }

  createFolder(user: User, parentId: string | null, rawName: unknown): string {
    const parent = this.needFolder(user, parentId);
    const name = cleanName(rawName);
    return this.ctx.db.tx(() => {
      if (this.child(parent.ownerId, parent.id, name)) throw conflict('name_taken');
      const id = this.insert({ ownerId: parent.ownerId, parentId: parent.id, type: 'folder', name });
      this.log(user, id, 'create');
      return id;
    });
  }

  /** Walks or creates a folder path, used when uploading whole directories. */
  ensurePath(user: User, parentId: string | null, parts: unknown[]): string | null {
    const start = this.needFolder(user, parentId);
    const names = parts.map(cleanName);
    return this.ctx.db.tx(() => {
      let at = start.id;
      for (const name of names) {
        const hit = this.child(start.ownerId, at, name);
        if (hit?.type === 'folder') at = hit.id;
        else {
          at = this.insert({
            ownerId: start.ownerId,
            parentId: at,
            type: 'folder',
            name: this.freeName(start.ownerId, at, name),
          });
          this.log(user, at, 'create');
        }
      }
      return at;
    });
  }

  rename(user: User, id: string, rawName: unknown, mimeOf: (name: string) => string) {
    const node = this.need(user, id, 'editor');
    const name = cleanName(rawName);
    if (name === node.name) return;
    this.ctx.db.tx(() => {
      const other = this.child(node.owner_id, node.parent_id, name);
      if (other && other.id !== id) throw conflict('name_taken');
      this.ctx.db.run(
        'UPDATE nodes SET name=?, search_name=?, mime=?, updated_at=? WHERE id=?',
        name, foldText(name), node.type === 'file' ? mimeOf(name) : '', now(), id,
      );
      this.log(user, id, 'rename', node.name);
    });
  }

  move(user: User, ids: string[], parentId: string | null) {
    this.ctx.db.tx(() => {
      const dest = this.needFolder(user, parentId);
      for (const id of ids) {
        const node = this.needDetach(user, id);
        if (node.owner_id !== dest.ownerId) throw conflict('cross_owner_move');
        if (node.parent_id === dest.id) continue;
        if (dest.id && this.isInside(dest.id, id)) throw conflict('move_into_self');
        this.place(id, dest.id, this.freeName(node.owner_id, dest.id, node.name));
        this.log(user, id, 'move');
      }
    });
  }

  place(id: string, parentId: string | null, name: string) {
    this.ctx.db.run('UPDATE nodes SET parent_id=?, name=?, search_name=? WHERE id=?', parentId, name, foldText(name), id);
  }

  copy(user: User, ids: string[], parentId: string | null) {
    this.ctx.db.tx(() => {
      const dest = this.needFolder(user, parentId);
      const before = this.usage(dest.ownerId).local;
      // Read everything first so copying a folder into itself cannot loop.
      type Tree = { node: NodeRow; children: Tree[] };
      const read = (node: NodeRow): Tree => ({
        node,
        children:
          node.type === 'folder'
            ? this.ctx.db.all<NodeRow>('SELECT * FROM nodes WHERE parent_id=? AND trashed_at IS NULL', node.id).map(read)
            : [],
      });
      const write = (t: Tree, parent: string | null, name: string): string => {
        const id = this.insert({
          ownerId: dest.ownerId,
          parentId: parent,
          type: t.node.type,
          name,
          mime: t.node.mime,
          size: t.node.size,
          blobId: t.node.blob_id ?? undefined,
        });
        for (const c of t.children) write(c, id, c.node.name);
        return id;
      };
      for (const tree of ids.map((id) => read(this.need(user, id)))) {
        const id = write(tree, dest.id, this.freeName(dest.ownerId, dest.id, tree.node.name));
        this.log(user, id, 'copy', tree.node.name);
      }
      if (this.usage(dest.ownerId).local > before) this.requireQuota(dest.ownerId, 0);
    });
  }

  star(user: User, id: string, on: boolean) {
    this.need(user, id);
    if (on) this.ctx.db.run('INSERT OR IGNORE INTO stars(user_id,node_id) VALUES(?,?)', user.id, id);
    else this.ctx.db.run('DELETE FROM stars WHERE user_id=? AND node_id=?', user.id, id);
  }

  trash(user: User, ids: string[]) {
    this.ctx.db.tx(() => {
      for (const id of ids) {
        const row = this.row(id);
        if (row?.trashed_at && row.owner_id === user.id) continue;
        this.needDetach(user, id);
        this.ctx.db.run(
          `${SUBTREE} UPDATE nodes SET trashed_at=?2, trash_root=?1 WHERE id IN (SELECT id FROM sub) AND trashed_at IS NULL`,
          id, now(),
        );
        this.log(user, id, 'trash');
      }
    });
  }

  /** Loads an item that can be restored or deleted: one that was trashed itself, not along with its folder. */
  needTrashed(user: User, id: string): NodeRow {
    const node = this.need(user, id, 'owner', { trashed: true });
    if (node.trash_root !== id) throw badRequest();
    return node;
  }

  restore(user: User, ids: string[]) {
    this.ctx.db.tx(() => {
      for (const id of ids) {
        const node = this.needTrashed(user, id);
        const parent = node.parent_id ? this.row(node.parent_id) : null;
        const parentId = parent && !parent.trashed_at ? parent.id : null;
        this.untrash(user, id, parentId, this.freeName(node.owner_id, parentId, node.name));
      }
    });
  }

  untrash(user: User, id: string, parentId: string | null, name: string) {
    this.ctx.db.tx(() => {
      this.place(id, parentId, name);
      this.ctx.db.run('UPDATE nodes SET trashed_at=NULL, trash_root=NULL WHERE trash_root=?', id);
      this.log(user, id, 'restore');
    });
  }

  trashOf(userId: string): NodeRow[] {
    return this.ctx.db.all<NodeRow>('SELECT * FROM nodes WHERE owner_id=? AND trash_root=id', userId);
  }

  expiredTrash(): NodeRow[] {
    const days = this.ctx.settings.int('trash_days');
    if (!days) return [];
    return this.ctx.db.all<NodeRow>('SELECT * FROM nodes WHERE trash_root=id AND trashed_at<?', now() - days * 86400_000);
  }

  /** Forgets trashed items for good. Files on other machines must have been deleted there first. */
  purge(roots: string[]) {
    if (!roots.length) return;
    const { db, storage } = this.ctx;
    db.tx(() => {
      const blobs: string[] = [];
      for (const root of roots) {
        storage.dropThumbs(db.all<{ thumb: string }>('SELECT thumb FROM nodes WHERE trash_root=? AND thumb IS NOT NULL', root).map((r) => r.thumb));
        blobs.push(
          ...db.all<{ b: string }>(
            `SELECT blob_id b FROM nodes WHERE trash_root=?1 AND blob_id IS NOT NULL
             UNION SELECT v.blob_id FROM versions v JOIN nodes n ON n.id=v.node_id WHERE n.trash_root=?1`,
            root,
          ).map((r) => r.b),
        );
        // Items trashed on their own before their folder was keep their own place in the trash.
        db.run(
          `UPDATE nodes SET parent_id=NULL WHERE parent_id IN (SELECT id FROM nodes WHERE trash_root=?1)
           AND COALESCE(trash_root,'')<>?1`,
          root,
        );
        db.run('DELETE FROM nodes WHERE trash_root=?', root);
      }
      storage.release(blobs);
    });
  }

  deleteUser(userId: string) {
    const { db, storage } = this.ctx;
    db.tx(() => {
      const blobs = db.all<{ b: string }>(
        `SELECT blob_id b FROM nodes WHERE owner_id=?1 AND blob_id IS NOT NULL
         UNION SELECT v.blob_id FROM versions v JOIN nodes n ON n.id=v.node_id WHERE n.owner_id=?1`,
        userId,
      );
      storage.dropThumbs(db.all<{ thumb: string }>('SELECT thumb FROM nodes WHERE owner_id=? AND thumb IS NOT NULL', userId).map((r) => r.thumb));
      db.run('DELETE FROM nodes WHERE owner_id=?', userId);
      this.ctx.uploads.dropAll('user_id=?1 OR owner_id=?1', userId);
      db.run('DELETE FROM users WHERE id=?', userId);
      storage.release(blobs.map((r) => r.b));
    });
  }

  // ---- files and versions ----

  /** Registers an uploaded blob, either as a new file or as the next version of an existing one. */
  addFile(
    user: User,
    f: { ownerId: string; parentId: string | null; replaceId: string | null; name: string; mime: string; blobId: string; size: number; storage: 'local' | 'telegram'; conflict: string; direct?: boolean; encrypt?: number | null },
  ): string {
    const { db } = this.ctx;
    return db.tx(() => {
      db.run(
        'INSERT INTO blobs(id,size,storage,target,encrypt,created_at) VALUES(?,?,?,?,?,?)',
        f.blobId, f.size, f.direct ? 'telegram' : 'local', !f.direct && f.storage === 'telegram' && f.size > 0 ? 'telegram' : null, f.encrypt ?? null, now(),
      );
      const existing = f.replaceId
        ? this.row(f.replaceId)
        : f.conflict === 'replace'
          ? this.child(f.ownerId, f.parentId, f.name)
          : undefined;
      if (existing?.type === 'file' && !existing.trashed_at) {
        this.pushVersion(existing, f.blobId, f.size);
        this.log(user, existing.id, 'version');
        return existing.id;
      }
      const id = this.insert({
        ownerId: f.ownerId,
        parentId: f.parentId,
        type: 'file',
        name: this.freeName(f.ownerId, f.parentId, f.name),
        mime: f.mime,
        size: f.size,
        blobId: f.blobId,
      });
      this.log(user, id, 'upload');
      return id;
    });
  }

  private pushVersion(node: NodeRow, blobId: string, size: number) {
    this.ctx.db.run('UPDATE nodes SET blob_id=?, size=?, updated_at=? WHERE id=?', blobId, size, now(), node.id);
    this.addVersion(node, node.blob_id!, node.size);
  }

  /** Files an earlier state of `node` in its history and drops the oldest ones beyond the limit. */
  addVersion(node: NodeRow, blobId: string, size: number) {
    const { db, storage, settings } = this.ctx;
    db.run('INSERT INTO versions(id,node_id,blob_id,size,created_at) VALUES(?,?,?,?,?)', newId(), node.id, blobId, size, node.updated_at);
    const old = db.all<{ id: string; blob_id: string }>(
      'SELECT id, blob_id FROM versions WHERE node_id=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?',
      node.id, settings.int('max_versions'),
    );
    for (const v of old) db.run('DELETE FROM versions WHERE id=?', v.id);
    storage.release(old.map((v) => v.blob_id));
  }

  versions(nodeId: string) {
    return this.ctx.db.all<{ id: string; size: number; createdAt: number }>(
      'SELECT id, size, created_at createdAt FROM versions WHERE node_id=? ORDER BY created_at DESC, rowid DESC',
      nodeId,
    );
  }

  version(nodeId: string, id: string) {
    const v = this.ctx.db.get<{ id: string; blob_id: string; size: number }>('SELECT * FROM versions WHERE id=? AND node_id=?', id, nodeId);
    if (!v) throw notFound();
    return v;
  }

  restoreVersion(user: User, nodeId: string, versionId: string) {
    const node = this.need(user, nodeId, 'editor');
    this.ctx.db.tx(() => {
      const v = this.version(nodeId, versionId);
      this.ctx.db.run('DELETE FROM versions WHERE id=?', versionId);
      this.pushVersion(node, v.blob_id, v.size);
      this.log(user, nodeId, 'version_restore');
    });
  }

  deleteVersion(user: User, nodeId: string, versionId: string) {
    this.need(user, nodeId, 'editor');
    this.ctx.db.tx(() => {
      const v = this.version(nodeId, versionId);
      this.ctx.db.run('DELETE FROM versions WHERE id=?', versionId);
      this.ctx.storage.release([v.blob_id]);
    });
  }

  /** Queues files (and everything inside folders) to be moved to another storage. */
  setStorage(user: User, ids: string[], to: 'local' | 'telegram'): number {
    const { db, storage, settings, worker } = this.ctx;
    if (to === 'telegram' && !settings.telegramReady) throw conflict('telegram_disabled');
    const changed = db.tx(() => {
      const owners = new Set<string>();
      let n = 0;
      for (const id of ids) {
        const node = this.need(user, id, 'owner');
        owners.add(node.owner_id);
        const blobs = db.all<{ id: string; storage: string; target: string | null }>(
          `${SUBTREE} SELECT DISTINCT b.id, b.storage, b.target FROM nodes n JOIN blobs b ON b.id=n.blob_id
           WHERE n.id IN (SELECT id FROM sub) AND n.trashed_at IS NULL AND b.size>0 AND COALESCE(b.target,b.storage)<>?2`,
          id, to,
        );
        for (const b of blobs) {
          // Asking for the storage it is already on means "cancel the pending transfer".
          if (b.storage === to && to === 'local') storage.dropChunks(b.id);
          db.run(
            'UPDATE blobs SET target=?, attempts=0, next_attempt_at=0, last_error=NULL WHERE id=?',
            b.storage === to ? null : to, b.id,
          );
          n++;
        }
        if (blobs.length) this.log(user, id, 'storage', to);
      }
      if (to === 'local') for (const o of owners) this.requireQuota(o, 0);
      return n;
    });
    worker.kick();
    return changed;
  }

  /** Flattens a selection into archive paths. Folders end with "/". */
  archiveEntries(ids: string[]): { path: string; node: NodeRow }[] {
    const out: { path: string; node: NodeRow }[] = [];
    const seen = new Set<string>();
    const walk = (node: NodeRow, prefix: string) => {
      const own = safeName(node.name);
      let name = own;
      const [base, ext] = splitExt(own);
      for (let i = 1; seen.has(prefix + name); i++) name = `${base} (${i})${ext}`;
      seen.add(prefix + name);
      if (node.type === 'file') {
        out.push({ path: prefix + name, node });
        return;
      }
      out.push({ path: `${prefix}${name}/`, node });
      for (const c of this.ctx.db.all<NodeRow>('SELECT * FROM nodes WHERE parent_id=? AND trashed_at IS NULL ORDER BY name', node.id)) {
        walk(c, `${prefix}${name}/`);
      }
    };
    for (const id of ids) {
      const n = this.row(id);
      if (n && !n.trashed_at) walk(n, '');
    }
    return out;
  }
}
