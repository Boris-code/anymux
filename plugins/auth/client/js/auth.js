/**
 * Client-side auth token management.
 * Pairs with the inline <head> early-hash stripper in page.json — provides the
 * Auth global and consumes any relay/handoff URL fragment before Theme/Api load.
 */

/* eslint-disable no-unused-vars */
var Auth = {
  _TOKEN_KEY: 'tmux_auth_token',
  _RELAY_KEY: 'tmux_relay_login',

  getToken: function () {
    try { return localStorage.getItem(this._TOKEN_KEY); } catch (_e) { return null; }
  },

  setToken: function (token) {
    try { localStorage.setItem(this._TOKEN_KEY, token); } catch (_e) {}
  },

  clearToken: function () {
    try { localStorage.removeItem(this._TOKEN_KEY); } catch (_e) {}
  },

  /** Returns headers object with Authorization if token exists. */
  headers: function () {
    var token = this.getToken();
    if (token) {
      return { 'Authorization': 'Bearer ' + token };
    }
    return {};
  },

  /** Returns query string fragment 'token=xxx' or empty string. */
  wsTokenParam: function () {
    var token = this.getToken();
    return token ? 'token=' + encodeURIComponent(token) : '';
  },

  /** POST logout, revoke server-side, clear local token & relay flag, replace to login. */
  logout: function () {
    var token = this.getToken();
    var headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = 'Bearer ' + token;

    return fetch('/api/auth/logout', { method: 'POST', headers: headers })
      .then(function (res) {
        if (!res || !res.ok) {
          throw new Error('服务端登出失败（HTTP ' + (res ? res.status : 0) + '）');
        }
        Auth.clearToken();
        try { localStorage.removeItem(Auth._RELAY_KEY); } catch (_e) {}
        if (typeof window !== 'undefined' && window.location) {
          if (typeof window.location.replace === 'function') window.location.replace('/login.html');
          else window.location.href = '/login.html';
        }
        return { ok: true };
      })
      .catch(function (err) {
        var message = (err && err.message) || '网络连接失败，未能通知服务端注销登录状态';
        Auth.lastLogoutError = message;
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[Auth] logout failed:', err);
        }
        if (typeof window !== 'undefined' && window.AppShell && typeof window.AppShell.toast === 'function') {
          window.AppShell.toast(message);
        }
        try {
          if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
            document.dispatchEvent(new CustomEvent('tmux-auth-logout-error', { detail: { message: message } }));
          }
        } catch (_e) {}
        return { ok: false, error: message };
      });
  },
};

// Adopt a token or relay context handed off via the URL fragment (#handoff= or
// #relay=1). Runs synchronously in <head> before Theme, Api, or first paint:
// - Stashes any distinct pre-existing local token in window.__prevAuthToken so
//   a stale relay token cannot kick an already-authenticated user to /login.html.
// - Applies valid relay theme cleanly (never writing 'undefined') including over
//   existing v4 appearance storage so first paint matches the relay palette.
// - Always strips the fragment from URL/history even when storage is blocked.
(function adoptHandoffToken() {
  var rawHash = '';
  if (typeof window !== 'undefined' && typeof window.__earlyAuthHash === 'string' && window.__earlyAuthHash) {
    rawHash = window.__earlyAuthHash;
    try { delete window.__earlyAuthHash; } catch (_e) { window.__earlyAuthHash = ''; }
  } else {
    rawHash = (window.location && window.location.hash) || '';
  }
  if (!rawHash || rawHash.indexOf('#/') === 0) return;
  var fragment = new URLSearchParams(rawHash.slice(1));
  var token = fragment.get('handoff');
  var isRelay = fragment.get('relay') === '1';
  if (!token && !isRelay) return;

  function applyRelayThemeToStorage(theme) {
    if (!theme || theme === 'undefined' || theme === 'null' || !/^[a-z][a-z0-9-]{0,63}$/.test(theme)) return;
    window.__relayEntryTheme = theme;
    try { localStorage.setItem('tmux_theme', theme); } catch (_e) {}
    try {
      var rawV4 = localStorage.getItem('anymux_appearance_v4');
      if (rawV4) {
        var parsed = JSON.parse(rawV4);
        if (parsed && typeof parsed === 'object') {
          var isMobile = false;
          try {
            isMobile = /\b(?:AnymuxAndroid|TmuxPanelAndroid)\//.test((window.navigator && window.navigator.userAgent) || '')
              || (typeof window.matchMedia === 'function' && (
                window.matchMedia('(max-width: 767px)').matches
                || window.matchMedia('(pointer: coarse) and (max-height: 560px) and (max-width: 1023px)').matches
              ));
          } catch (_e) {}
          var profile = isMobile ? 'mobile' : 'web';
          if (!parsed.themes || typeof parsed.themes !== 'object') parsed.themes = {};
          var slot = parsed.themes[profile] && typeof parsed.themes[profile] === 'object'
            ? parsed.themes[profile]
            : { updatedAt: 0 };
          slot.mode = 'manual';
          slot.themeId = theme;
          parsed.themes[profile] = slot;
          localStorage.setItem('anymux_appearance_v4', JSON.stringify(parsed));
        }
      }
    } catch (_e) {}
    try {
      if (window.Theme && typeof window.Theme.apply === 'function') {
        window.Theme.apply(theme, { sync: false });
      }
    } catch (_e) {}
  }

  try {
    if (token) {
      var prev = Auth.getToken();
      if (prev && prev !== token) {
        window.__prevAuthToken = prev;
      }
      Auth.setToken(token);
    }
    var theme = fragment.get('theme');
    try {
      // Old relay deployments omit the flow flag. Android only receives a
      // handoff through its configured bootstrap; Swift setup handoffs stay direct.
      if (isRelay
        || (token && /\b(?:AnymuxAndroid|TmuxPanelAndroid)\//.test((window.navigator && window.navigator.userAgent) || ''))) {
        localStorage.setItem(Auth._RELAY_KEY, '1');
      }
    } catch (_e) {}
    applyRelayThemeToStorage(theme);
  } catch (_e) {}
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch (_e) {}
})();
