/**
 * Token-based session authentication.
 *
 * Replaces HTTP Basic Auth with opaque bearer tokens stored in an
 * in-memory Map with configurable TTL.
 */

import { scrypt, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_REAP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const PERSIST_DEBOUNCE_MS = 2000;

const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const TOKEN_LENGTH = 32;

/**
 * Hash a password with a random salt using scrypt.
 * @param {string} password
 * @returns {{ salt: string, hash: string }} hex-encoded salt and hash
 */
export function hashPassword(password) {
  const salt = randomBytes(SALT_LENGTH).toString('hex');
  const hash = scryptSync(password, salt, KEY_LENGTH).toString('hex');
  return { salt, hash };
}

/**
 * Verify a password against a stored salt+hash using timing-safe comparison.
 * Runs scrypt asynchronously on libuv's threadpool so logins do not block the event loop.
 * @param {string} password
 * @param {string} salt - hex-encoded
 * @param {string} hash - hex-encoded
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, salt, hash) {
  if (typeof password !== 'string' || typeof salt !== 'string' || typeof hash !== 'string') return false;
  const expected = Buffer.from(hash, 'hex');
  if (expected.length !== KEY_LENGTH) return false;
  const derived = await scryptAsync(password, salt, KEY_LENGTH);
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/**
 * Create a new session token and store it in the map.
 * @param {Map} tokenMap
 * @param {object} [options]
 * @param {boolean} [options.trusted] - If true, token never expires.
 * @returns {string} hex-encoded token
 */
export function createToken(tokenMap, { trusted = false } = {}) {
  const token = randomBytes(TOKEN_LENGTH).toString('hex');
  tokenMap.set(token, {
    expiresAt: trusted ? null : Date.now() + SESSION_TTL_MS,
    trusted,
  });
  return token;
}

/**
 * Delete a token from the map.
 * @param {Map} tokenMap
 * @param {string} token
 */
export function deleteToken(tokenMap, token) {
  tokenMap.delete(token);
}

/**
 * Revoke a token and immediately flush persisted token storage to disk so a
 * crash or restart cannot resurrect a just-logged-out session.
 * @param {Map} tokenMap
 * @param {string} token
 */
export function revokeToken(tokenMap, token) {
  const existed = tokenMap.delete(token);
  if (existed) flushTokenPersistence(tokenMap);
  return existed;
}

/**
 * Validate a token and return its metadata (`{ valid, trusted, expiresAt }`),
 * or null when absent or expired. Removes expired tokens as a side effect.
 * @param {Map} tokenMap
 * @param {string} token
 * @returns {{ valid: true, trusted: boolean, expiresAt: number | null } | null}
 */
export function getTokenInfo(tokenMap, token) {
  if (!token || !tokenMap.has(token)) return null;
  const entry = tokenMap.get(token);
  if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
    tokenMap.delete(token);
    return null;
  }
  return {
    valid: true,
    trusted: Boolean(entry.trusted),
    expiresAt: entry.expiresAt,
  };
}

/**
 * Validate a token: exists and not expired.
 * Trusted tokens (expiresAt === null) never expire.
 * Removes expired tokens as a side effect.
 * @param {Map} tokenMap
 * @param {string} token
 * @returns {boolean}
 */
function isValidToken(tokenMap, token) {
  return Boolean(getTokenInfo(tokenMap, token));
}

/**
 * Extract Bearer token from Authorization header.
 * @param {string|undefined} header
 * @returns {string|null}
 */
export function parseBearerToken(header) {
  if (!header || typeof header !== 'string') return null;
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return null;
  return parts[1];
}

/** Direct loopback access only; neither proxy headers nor browser origins confer trust. */
export function isTrustedLocalRequest(req, { isServiceToken = null } = {}) {
  const headers = req.headers || {};
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return false;
  const host = headers.host;
  if (typeof host !== 'string' || !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) return false;
  if (['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'x-twp-hub-call', 'x-anymux-hub-call'].some(key => headers[key] !== undefined)) return false;
  if (headers['sec-fetch-site'] && !['none', 'same-origin'].includes(headers['sec-fetch-site'])) return false;
  try {
    const url = new URL(`${req.socket.encrypted ? 'https' : 'http'}://${host}`);
    if (Number(url.port || (req.socket.encrypted ? 443 : 80)) !== req.socket.localPort) return false;
    if (headers.origin !== undefined && headers.origin !== url.origin) return false;
    if (headers.referer !== undefined && new URL(headers.referer).origin !== url.origin) return false;
    // A paired Node is never promoted to a logged-in Hub user, even over SSH forwarding.
    if (isServiceToken && [parseBearerToken(headers.authorization), new URL(req.url, url).searchParams.get('token')].some(token => token && isServiceToken(token))) return false;
    return true;
  } catch { return false; }
}

/**
 * Express middleware that requires a valid Bearer token.
 * For HTML requests (Accept: text/html), redirects to /login.html.
 * For API requests, returns 401 JSON.
 *
 * @param {Map} tokenMap
 * @param {{ isServiceToken?: (token: string) => boolean, allowLocal?: (req: object) => boolean }} [options]
 *   isServiceToken accepts a hub's node token alongside login tokens.
 * @returns {import('express').RequestHandler}
 */
export function tokenAuth(tokenMap, { isServiceToken = null, allowLocal = null } = {}) {
  return (req, res, next) => {
    if (allowLocal?.(req)) {
      req.authInfo = { local: true, trusted: true, service: false };
      return next();
    }
    const accept = req.headers.accept || '';
    // ?token= exists for <img>/<iframe> src and other subresource loads that
    // cannot set an Authorization header. It is refused for HTML navigation so
    // tokens never land in page URLs, browser history, or Referer headers.
    const token = parseBearerToken(req.headers.authorization)
      || (accept.includes('text/html') ? null : req.query.token)
      || null;

    const info = getTokenInfo(tokenMap, token);
    if (info) {
      req.authInfo = { local: false, trusted: info.trusted, service: false };
      next();
      return;
    }
    if (token && isServiceToken && isServiceToken(token)) {
      req.authInfo = { local: false, trusted: false, service: true };
      next();
      return;
    }

    if (accept.includes('text/html')) {
      res.redirect('/login.html');
      return;
    }

    res.status(401).json({
      success: false,
      data: null,
      error: 'Authentication required',
    });
  };
}

/**
 * Validate a WebSocket upgrade request. Browsers can only pass ?token=; a hub
 * relaying the socket sends its node token as a Bearer header instead.
 *
 * @param {Map} tokenMap
 * @param {import('http').IncomingMessage} req
 * @param {{ isServiceToken?: (token: string) => boolean, allowLocal?: (req: object) => boolean }} [options]
 * @returns {boolean}
 */
export function wsTokenAuth(tokenMap, req, { isServiceToken = null, allowLocal = null } = {}) {
  if (allowLocal?.(req)) return true;
  const bearer = parseBearerToken(req.headers.authorization);
  if (bearer && isServiceToken && isServiceToken(bearer)) return true;
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch {
    return false;
  }
  const token = url.searchParams.get('token');
  return isValidToken(tokenMap, token);
}

/**
 * Start a periodic reaper that removes expired tokens from the map.
 * Trusted tokens (expiresAt === null) are never reaped.
 * @param {Map} tokenMap
 * @returns {ReturnType<typeof setInterval>} timer handle (for cleanup)
 */
export function startTokenReaper(tokenMap) {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [token, entry] of tokenMap) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        tokenMap.delete(token);
      }
    }
  }, TOKEN_REAP_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

// --- Token Persistence ---

let _persistPath = null;
let _persistTimer = null;

/**
 * Initialise file-backed persistence for the token map.
 * Call once at startup — loads existing tokens from disk and installs
 * a debounced writer so every mutation is eventually flushed.
 *
 * @param {Map} tokenMap
 * @param {string} filePath - absolute path to the JSON file
 */
export function initTokenPersistence(tokenMap, filePath) {
  _persistPath = filePath;

  // Load from disk
  try {
    const raw = readFileSync(filePath, 'utf8');
    const entries = JSON.parse(raw);
    const now = Date.now();
    for (const [token, entry] of entries) {
      // Skip non-trusted tokens that have expired while the server was down
      if (entry.expiresAt !== null && now >= entry.expiresAt) continue;
      tokenMap.set(token, entry);
    }
  } catch (_e) {
    // File doesn't exist yet or is corrupt — start fresh
  }

  // Wrap mutating methods to trigger persistence
  const origSet = tokenMap.set.bind(tokenMap);
  const origDelete = tokenMap.delete.bind(tokenMap);

  tokenMap.set = function (k, v) {
    const result = origSet(k, v);
    schedulePersist(tokenMap);
    return result;
  };
  tokenMap.delete = function (k) {
    const result = origDelete(k);
    schedulePersist(tokenMap);
    return result;
  };
}

function schedulePersist(tokenMap) {
  if (!_persistPath) return;
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    persistNow(tokenMap);
  }, PERSIST_DEBOUNCE_MS);
  _persistTimer.unref?.();
}

/** Persist pending login/logout changes before a managed service exits. */
export function flushTokenPersistence(tokenMap) {
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = null;
  persistNow(tokenMap);
}

function persistNow(tokenMap) {
  if (!_persistPath) return;
  let tmpPath = null;
  try {
    mkdirSync(dirname(_persistPath), { recursive: true });
    const entries = [...tokenMap.entries()];
    // Session tokens are live credentials: owner-only, atomically written via temp file + rename.
    tmpPath = `${_persistPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(entries), { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, _persistPath);
    tmpPath = null;
  } catch (_e) {
    if (tmpPath) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    // Best-effort — log nothing to avoid noise
  }
}

// --- Login rate limiting ---

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCK_MS = 10 * 60 * 1000;
const LOGIN_RATE_LIMITER_MAX_ENTRIES = 2048;

/**
 * Per-IP login rate limiter.
 *
 * Check `isBlocked` BEFORE doing any password hashing: scrypt is deliberately
 * slow, so an unthrottled login endpoint is also a CPU denial-of-service.
 * After `maxFailures` failures inside a rolling `windowMs` the IP is locked for
 * `lockMs`; a successful login clears the record.
 *
 * @param {object} [options]
 * @param {number} [options.windowMs]
 * @param {number} [options.maxFailures]
 * @param {number} [options.lockMs]
 * @returns {{
 *   isBlocked: (ip: string) => number | null,
 *   recordFailure: (ip: string) => void,
 *   recordSuccess: (ip: string) => void,
 * }} `isBlocked` returns the lock expiry epoch ms, or null when not blocked.
 */
export function createLoginRateLimiter({
  windowMs = LOGIN_WINDOW_MS,
  maxFailures = LOGIN_MAX_FAILURES,
  lockMs = LOGIN_LOCK_MS,
} = {}) {
  const state = new Map(); // ip -> { count, windowStart, lockedUntil }

  const clearIfStale = (ip, entry, now) => {
    if (entry.lockedUntil !== null && now >= entry.lockedUntil) {
      state.delete(ip);
      return true;
    }
    if (entry.lockedUntil === null && now - entry.windowStart > windowMs) {
      state.delete(ip);
      return true;
    }
    return false;
  };

  return {
    isBlocked(ip) {
      const entry = state.get(ip);
      if (!entry) return null;
      const now = Date.now();
      if (clearIfStale(ip, entry, now)) return null;
      return entry.lockedUntil;
    },

    recordFailure(ip) {
      const now = Date.now();
      let entry = state.get(ip);
      if (!entry || clearIfStale(ip, entry, now)) {
        entry = { count: 0, windowStart: now, lockedUntil: null };
      }
      entry.count += 1;
      if (entry.count >= maxFailures) {
        entry.lockedUntil = now + lockMs;
        entry.count = 0;
        entry.windowStart = now;
      }
      state.delete(ip);
      state.set(ip, entry);
      if (state.size > LOGIN_RATE_LIMITER_MAX_ENTRIES) {
        for (const [k, v] of state) {
          clearIfStale(k, v, now);
        }
        while (state.size > LOGIN_RATE_LIMITER_MAX_ENTRIES) {
          const oldestKey = state.keys().next().value;
          if (oldestKey === undefined) break;
          state.delete(oldestKey);
        }
      }
    },

    recordSuccess(ip) {
      state.delete(ip);
    },
  };
}
