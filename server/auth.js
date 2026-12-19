'use strict';
const crypto = require('node:crypto');

const SESSION_DAYS = 30;
const COOKIE = 'sid';

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), want.length);
  return crypto.timingSafeEqual(want, got);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function adminEmails() {
  return (process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function makeAuth(db) {
  async function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const expires = Date.now() + SESSION_DAYS * 864e5;
    await db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)', [token, userId, expires]);
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      expires: new Date(expires),
      path: '/',
    });
  }

  async function endSession(req, res) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) await db.run('DELETE FROM sessions WHERE token = $1', [token]);
    res.clearCookie(COOKIE, { path: '/' });
  }

  // Кладёт пользователя в req.user, если сессия действительна.
  async function loadUser(req, _res, next) {
    try {
      const token = parseCookies(req.headers.cookie)[COOKIE];
      const user = token
        ? await db.get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1 AND s.expires_at > $2', [token, Date.now()])
        : null;
      if (user) user.isAdmin = adminEmails().includes(user.email.toLowerCase());
      req.user = user || null;
      next();
    } catch (e) {
      next(e);
    }
  }

  function requireUser(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Войдите в аккаунт' });
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user?.isAdmin) return res.status(403).json({ error: 'Только для преподавателя' });
    next();
  }

  return { startSession, endSession, loadUser, requireUser, requireAdmin };
}

module.exports = { hashPassword, checkPassword, makeAuth, adminEmails };
