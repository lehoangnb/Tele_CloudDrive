import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { hashPassword, type User } from './auth.ts';
import type { Ctx } from './context.ts';
import { ApiError, badRequest, notFound } from './errors.ts';
import type { NodeRow } from './nodes.ts';
import { newId, now, optInt } from './util.ts';

export interface LinkRow {
  id: string;
  token: string;
  node_id: string;
  password_hash: string | null;
  expires_at: number | null;
  max_downloads: number | null;
  downloads: number;
  views: number;
  created_at: number;
}

export class Links {
  private ctx: Ctx;
  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  dto(l: LinkRow) {
    return {
      id: l.id,
      token: l.token,
      nodeId: l.node_id,
      hasPassword: !!l.password_hash,
      expiresAt: l.expires_at,
      maxDownloads: l.max_downloads,
      downloads: l.downloads,
      views: l.views,
      createdAt: l.created_at,
      active: this.active(l),
    };
  }

  private active(l: LinkRow) {
    return !(l.expires_at && l.expires_at < now()) && !(l.max_downloads && l.downloads >= l.max_downloads);
  }

  forNode(nodeId: string) {
    return this.ctx.db.all<LinkRow>('SELECT * FROM links WHERE node_id=? ORDER BY created_at DESC', nodeId).map((l) => this.dto(l));
  }

  mine(user: User) {
    return this.ctx.db
      .all<LinkRow & { name: string; type: string; mime: string }>(
        // CROSS JOIN makes SQLite start from the few links instead of everything the user owns.
        `SELECT l.*, n.name, n.type, n.mime FROM links l CROSS JOIN nodes n ON n.id=l.node_id
         WHERE n.owner_id=? AND n.trashed_at IS NULL ORDER BY l.created_at DESC`,
        user.id,
      )
      .map((l) => ({ ...this.dto(l), node: { id: l.node_id, name: l.name, type: l.type, mime: l.mime } }));
  }

  /** Reads options shared by create and update. `undefined` leaves a field unchanged. */
  private async options(body: Record<string, unknown>) {
    const pw = body.password;
    if (pw !== undefined && pw !== null && (typeof pw !== 'string' || !pw.length || pw.length > 200)) throw badRequest();
    return {
      password_hash: pw === undefined ? undefined : pw === null ? null : await hashPassword(pw as string),
      expires_at: optInt(body, 'expiresAt', 0, 8.64e15),
      max_downloads: optInt(body, 'maxDownloads', 1, 1e9),
    };
  }

  async create(user: User, nodeId: string, body: Record<string, unknown>) {
    this.ctx.nodes.need(user, nodeId, 'owner');
    const o = await this.options(body);
    const id = newId();
    this.ctx.db.run(
      'INSERT INTO links(id,token,node_id,password_hash,expires_at,max_downloads,created_at) VALUES(?,?,?,?,?,?,?)',
      id, randomBytes(16).toString('base64url'), nodeId, o.password_hash ?? null, o.expires_at ?? null, o.max_downloads ?? null, now(),
    );
    this.ctx.nodes.log(user, nodeId, 'link');
    return this.dto(this.byId(id)!);
  }

  private byId(id: string) {
    return this.ctx.db.get<LinkRow>('SELECT * FROM links WHERE id=?', id);
  }

  private own(user: User, id: string): LinkRow {
    const l = this.byId(id);
    const node = l && this.ctx.nodes.row(l.node_id);
    if (!l || node?.owner_id !== user.id) throw notFound();
    return l;
  }

  async update(user: User, id: string, body: Record<string, unknown>) {
    this.own(user, id);
    const o = await this.options(body);
    const l = { ...this.own(user, id), ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) } as LinkRow;
    this.ctx.db.run('UPDATE links SET password_hash=?, expires_at=?, max_downloads=? WHERE id=?', l.password_hash, l.expires_at, l.max_downloads, id);
    return this.dto(this.byId(id)!);
  }

  remove(user: User, id: string) {
    const l = this.own(user, id);
    this.ctx.db.run('DELETE FROM links WHERE id=?', id);
    this.ctx.nodes.log(user, l.node_id, 'unlink');
  }

  // ---- visitors ----

  /** Resolves a public token. Dead links and unknown tokens are told apart only by a generic "gone". */
  open(token: string): { link: LinkRow; node: NodeRow } {
    const link = this.ctx.db.get<LinkRow>('SELECT * FROM links WHERE token=?', token);
    const node = link && this.ctx.nodes.row(link.node_id);
    const owner = node && this.ctx.auth.user(node.owner_id);
    if (!link || !node || node.trashed_at || !owner || owner.disabled) throw notFound('link_not_found');
    if (!this.active(link)) throw new ApiError(410, 'link_expired');
    return { link, node };
  }

  private cookie(l: LinkRow) {
    return `cd_link_${l.id}`;
  }

  unlocked(req: FastifyRequest, l: LinkRow) {
    return !l.password_hash || this.ctx.auth.checkProof(req.cookies[this.cookie(l)], l.id, l.password_hash);
  }

  grant(req: FastifyRequest, reply: FastifyReply, l: LinkRow) {
    this.ctx.auth.setCookie(req, reply, this.cookie(l), this.ctx.auth.linkProof(l.id, l.password_hash!), 86400);
  }

  /** Resolves a token plus an item inside it, for visitors who passed the password check. */
  item(req: FastifyRequest, token: string, nodeId?: string): { link: LinkRow; root: NodeRow; node: NodeRow } {
    const { link, node: root } = this.open(token);
    if (!this.unlocked(req, link)) throw new ApiError(401, 'link_password_required');
    if (!nodeId || nodeId === root.id) return { link, root, node: root };
    const node = this.ctx.nodes.row(nodeId);
    if (!node || node.trashed_at || !this.ctx.nodes.isInside(nodeId, root.id)) throw notFound();
    return { link, root, node };
  }

  countDownload(l: LinkRow) {
    const ok = this.ctx.db.run(
      'UPDATE links SET downloads=downloads+1 WHERE id=? AND (max_downloads IS NULL OR downloads<max_downloads)',
      l.id,
    );
    if (!ok) throw new ApiError(410, 'link_expired');
  }

  countView(l: LinkRow) {
    this.ctx.db.run('UPDATE links SET views=views+1 WHERE id=?', l.id);
  }
}
