import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from './context.ts';
import { ApiError, badRequest } from './errors.ts';
import { newId, now } from './util.ts';

export interface User {
  id: string;
  username: string;
  name: string;
  password_hash: string;
  role: 'admin' | 'user';
  quota: number;
  default_storage: 'local' | 'telegram';
  disabled: number;
  created_at: number;
}

const COOKIE = 'cd_session';
const SESSION_MS = 30 * 86400_000;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('base64')}:${(await derive(password, salt)).toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, key] = stored.split(':').map((p) => Buffer.from(p, 'base64'));
  return timingSafeEqual(await derive(password, salt), key);
}

/** Compared against when the username is unknown, so response time does not reveal valid accounts. */
const DUMMY = `${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(32).toString('base64')}`;

export function checkPassword(p: unknown): string {
  if (typeof p !== 'string' || p.length < 8 || p.length > 200) throw badRequest('weak_password');
  return p;
}

export function checkUsername(u: unknown): string {
  if (typeof u !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/.test(u)) throw badRequest('invalid_username');
  return u;
}

/** Counts failures per key and refuses further attempts until the window passes. */
export class Throttle {
  private hits = new Map<string, { n: number; until: number }>();
  check(key: string, max: number) {
    const h = this.hits.get(key);
    if (h && h.until > now() && h.n >= max) {
      throw new ApiError(429, 'too_many_attempts', { retryAfter: Math.ceil((h.until - now()) / 1000) });
    }
  }
  fail(key: string, windowMs = 15 * 60_000) {
    if (this.hits.size > 10_000) {
      for (const [k, h] of this.hits) if (h.until <= now()) this.hits.delete(k);
    }
    const h = this.hits.get(key);
    if (!h || h.until <= now()) this.hits.set(key, { n: 1, until: now() + windowMs });
    else h.n++;
  }
  clear(key: string) {
    this.hits.delete(key);
  }
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class Auth {
  private ctx: Ctx;
  throttle = new Throttle();
  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  userCount(): number {
    return this.ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM users')!.n;
  }

  async createUser(input: { username: string; name?: string; password: string; role: 'admin' | 'user'; quota?: number }) {
    const { db, settings } = this.ctx;
    const username = checkUsername(input.username);
    const hash = await hashPassword(checkPassword(input.password));
    if (db.get('SELECT 1 FROM users WHERE username=?', username)) throw new ApiError(409, 'username_taken');
    const id = newId();
    db.run(
      'INSERT INTO users(id,username,name,password_hash,role,quota,default_storage,created_at) VALUES(?,?,?,?,?,?,?,?)',
      id,
      username,
      (input.name || username).trim().slice(0, 80) || username,
      hash,
      input.role,
      input.quota ?? settings.int('default_quota'),
      settings.telegramReady ? settings.get('default_storage') : 'local',
      now(),
    );
    return this.user(id)!;
  }

  user(id: string): User | undefined {
    return this.ctx.db.get<User>('SELECT * FROM users WHERE id=?', id);
  }

  async login(req: FastifyRequest, username: string, password: string): Promise<User> {
    const ipKey = `ip:${req.ip}`;
    const userKey = `login:${req.ip}|${username.toLowerCase()}`;
    this.throttle.check(ipKey, 100);
    this.throttle.check(userKey, 10);
    const user = this.ctx.db.get<User>('SELECT * FROM users WHERE username=?', username);
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY);
    if (!user || !ok) {
      this.throttle.fail(ipKey);
      this.throttle.fail(userKey);
      throw new ApiError(401, 'wrong_credentials');
    }
    if (user.disabled) throw new ApiError(403, 'account_disabled');
    this.throttle.clear(userKey);
    return user;
  }

  startSession(req: FastifyRequest, reply: FastifyReply, userId: string) {
    const token = randomBytes(32).toString('base64url');
    this.ctx.db.run(
      'INSERT INTO sessions(id,token_hash,user_id,ip,user_agent,created_at,seen_at,expires_at) VALUES(?,?,?,?,?,?,?,?)',
      newId(),
      sha(token),
      userId,
      req.ip,
      String(req.headers['user-agent'] || '').slice(0, 300),
      now(),
      now(),
      now() + SESSION_MS,
    );
    this.setCookie(req, reply, COOKIE, token, SESSION_MS / 1000);
  }

  setCookie(req: FastifyRequest, reply: FastifyReply, name: string, value: string, maxAge: number) {
    reply.setCookie(name, value, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: req.protocol === 'https',
      maxAge,
    });
  }

  endSession(req: FastifyRequest, reply: FastifyReply) {
    const token = req.cookies[COOKIE];
    if (token) this.ctx.db.run('DELETE FROM sessions WHERE token_hash=?', sha(token));
    reply.clearCookie(COOKIE, { path: '/' });
  }

  current(req: FastifyRequest): { user: User; sessionId: string } | null {
    const token = req.cookies[COOKIE];
    if (!token) return null;
    const { db } = this.ctx;
    const s = db.get<{ id: string; user_id: string; seen_at: number }>(
      'SELECT id,user_id,seen_at FROM sessions WHERE token_hash=? AND expires_at>?',
      sha(token),
      now(),
    );
    const user = s && this.user(s.user_id);
    if (!s || !user || user.disabled) return null;
    if (now() - s.seen_at > 3600_000) {
      db.run('UPDATE sessions SET seen_at=?, ip=? WHERE id=?', now(), req.ip, s.id);
    }
    return { user, sessionId: s.id };
  }

  /** Proof that a visitor entered a link password; changes when the password does. */
  linkProof(linkId: string, passwordHash: string): string {
    return createHmac('sha256', this.ctx.settings.get('secret')).update(`${linkId}\n${passwordHash}`).digest('base64url');
  }

  checkProof(given: string | undefined, linkId: string, passwordHash: string): boolean {
    const want = Buffer.from(this.linkProof(linkId, passwordHash));
    const got = Buffer.from(given || '');
    return got.length === want.length && timingSafeEqual(got, want);
  }
}
