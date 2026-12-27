'use strict';

const { randomBytes } = require('node:crypto');
const { AppError } = require('./errors');
const { safeSecretEqual } = require('./http');

const ADMIN_COOKIE = 'bingo_admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function readCookie(req, name) {
  const header = req.get('cookie');
  if (!header) return null;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function sessionCookie(value, maxAge, secureCookie, clear = false) {
  const parts = [
    `${ADMIN_COOKIE}=${value}`,
    'Path=/admin',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
  ];
  if (secureCookie) parts.push('Secure');
  if (clear) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  return parts.join('; ');
}

function createAdminAuth({
  password,
  secureCookie = false,
  now = () => Date.now(),
  sessionTtlMs = SESSION_TTL_MS,
}) {
  const sessions = new Map();

  function pruneExpired() {
    const timestamp = now();
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= timestamp) sessions.delete(token);
    }
  }

  function isAuthenticated(req) {
    const token = readCookie(req, ADMIN_COOKIE);
    if (!token) return false;

    const expiresAt = sessions.get(token);
    if (!expiresAt) return false;
    if (expiresAt <= now()) {
      sessions.delete(token);
      return false;
    }

    req.adminSessionToken = token;
    return true;
  }

  function requireAuth(req, res, next) {
    if (isAuthenticated(req)) return next();
    if (['GET', 'HEAD'].includes(req.method)) {
      return res.redirect(302, '/admin/login');
    }
    return next(new AppError(
      401,
      'Votre session administrateur est absente ou a expiré.',
      'admin_auth_required',
    ));
  }

  function verifyPassword(received) {
    return typeof received === 'string' && safeSecretEqual(received, password);
  }

  function startSession(req, res) {
    const previousToken = readCookie(req, ADMIN_COOKIE);
    if (previousToken) sessions.delete(previousToken);
    pruneExpired();

    const token = randomBytes(32).toString('base64url');
    sessions.set(token, now() + sessionTtlMs);
    req.adminSessionToken = token;
    res.append('Set-Cookie', sessionCookie(
      token,
      Math.max(0, Math.floor(sessionTtlMs / 1000)),
      secureCookie,
    ));
    return token;
  }

  function endSession(req, res) {
    const token = readCookie(req, ADMIN_COOKIE) || req.adminSessionToken;
    if (token) sessions.delete(token);
    req.adminSessionToken = null;
    res.append('Set-Cookie', sessionCookie('', 0, secureCookie, true));
  }

  return {
    isAuthenticated,
    requireAuth,
    verifyPassword,
    startSession,
    endSession,
  };
}

module.exports = { ADMIN_COOKIE, SESSION_TTL_MS, createAdminAuth, readCookie };
