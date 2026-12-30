import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

const sessionName = '__Host-radar-session';
const loginName = '__Host-radar-login';
const cookieFlags = '; Path=/; HttpOnly; Secure; SameSite=Lax';
const thirtyDays = 30 * 86400;
const randomToken = () => randomBytes(32).toString('base64url');

function cookie(req, name) {
  return req.headers.cookie?.match(new RegExp('(?:^|;\\s*)' + name + '=([A-Za-z0-9_-]{43})(?:;|$)'))?.[1];
}

export function safeNext(value) {
  if (typeof value !== 'string' || (value !== '/web' && !/^\/web(?:\/|\?)/.test(value)) || value.length > 1500 ||
    /[\\\u0000-\u0020]/.test(value)) return '/web';
  const url = new URL(value, 'https://radar.invalid');
  if (url.pathname !== '/web' && !url.pathname.startsWith('/web/')) return '/web';
  if (['/web/login', '/web/logout'].includes(url.pathname)) return '/web';
  return url.pathname + url.search;
}

const equal = (a, b) => a.length === b.length && timingSafeEqual(a, b);
export function webSessions(db, username, passwordHash) {
  const ref = db.prepare('SELECT 1 FROM web_sessions WHERE digest=? AND expires_at>?');
  const remove = db.prepare('DELETE FROM web_sessions WHERE digest=?');
  const insert = db.prepare('INSERT INTO web_sessions(digest,expires_at) VALUES (?,?)');
  const prune = db.prepare('DELETE FROM web_sessions WHERE expires_at<=?');
  const sign = (context, value) => createHmac('sha256', passwordHash).update(username + '\0' + context + '\0' + value).digest('hex');

  async function credentials(user, password) {
    if (typeof user !== 'string' || typeof password !== 'string' || user.length > 256 || password.length > 1024) return false;
    const correctPassword = await bcrypt.compare(password, passwordHash);
    return correctPassword && equal(Buffer.from(user), Buffer.from(username));
  }

  return {
    credentials,
    current(req) {
      const raw = cookie(req, sessionName);
      if (!raw) return null;
      const digest = sign('session', raw);
      return ref.get(digest, Date.now()) ? digest : null;
    },
    challenge(reply) {
      const nonce = randomToken();
      reply.header('set-cookie', loginName + '=' + nonce + cookieFlags + '; Max-Age=600');
      return nonce;
    },
    allowsLogin(req) {
      const nonce = cookie(req, loginName);
      return req.headers['sec-fetch-site'] !== 'cross-site' && nonce && req.body?.csrf === nonce;
    },
    start(req, reply, remember) {
      const raw = randomToken();
      const now = Date.now();
      db.transaction(() => {
        prune.run(now);
        const previous = cookie(req, sessionName);
        if (previous) remove.run(sign('session', previous));
        insert.run(sign('session', raw), now + (remember ? thirtyDays * 1000 : 12 * 3600000));
      }).immediate();
      reply.header('set-cookie', [sessionName + '=' + raw + cookieFlags + (remember ? '; Max-Age=' + thirtyDays : ''),
        loginName + '=' + cookieFlags + '; Max-Age=0']);
    },
    logoutToken(digest) {
      return sign('logout', digest);
    },
    end(req, reply) {
      const digest = this.current(req);
      if (!digest || req.headers['sec-fetch-site'] === 'cross-site' || typeof req.body?.csrf !== 'string' ||
          !equal(Buffer.from(req.body.csrf), Buffer.from(this.logoutToken(digest)))) return false;
      remove.run(digest);
      reply.header('set-cookie', sessionName + '=' + cookieFlags + '; Max-Age=0');
      return true;
    },
  };
}
