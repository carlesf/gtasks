// Google sign-in by full-page redirect (OAuth 2.0 for client-side web apps).
// Redirects are used rather than popups because popups are unreliable in
// installed Android PWAs. There is no server, so Google issues only one-hour
// access tokens; they are renewed with a silent `prompt=none` round trip.
import { CLIENT_ID } from './config.js';

const SCOPE = 'openid email https://www.googleapis.com/auth/tasks';
const USERINFO = 'https://www.googleapis.com/oauth2/v3/userinfo';
const TOKEN = 'gt.token', ACCOUNT = 'gt.account', STATE = 'gt.oauthState';

export const configured = () => Boolean(CLIENT_ID);
export const redirectUri = () => new URL('./', location.href.split(/[?#]/)[0]).href;
export const account = () => localStorage.getItem(ACCOUNT);
export const setAccount = (email) => localStorage.setItem(ACCOUNT, email);

/** The stored token, but only if it was issued to this very account. */
export function token(email) {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN));
    return email && t && t.email === email && t.exp > Date.now() ? t.value : null;
  } catch { return null; }
}
export const saveToken = (t, email) => localStorage.setItem(TOKEN, JSON.stringify({ ...t, email }));
export const dropToken = () => localStorage.removeItem(TOKEN);
export function signOut() { dropToken(); localStorage.removeItem(ACCOUNT); }

export function signIn({ silent = false } = {}) {
  const state = crypto.randomUUID();
  localStorage.setItem(STATE, state);
  const q = new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: redirectUri(), response_type: 'token',
    scope: SCOPE, state,
  });
  if (account()) q.set('login_hint', account());
  if (silent) q.set('prompt', 'none');
  else if (!account()) q.set('prompt', 'select_account');
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + q;
  if (silent) location.replace(url); else location.assign(url);
}

/** Reads Google's reply from the URL fragment. Returns null, {token} or {error}.
 * The token is not stored: the caller must first find out whose it is. */
export function consumeRedirect() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.has('state')) return null;
  history.replaceState(null, '', location.pathname);
  const expected = localStorage.getItem(STATE);
  localStorage.removeItem(STATE);
  if (!expected || p.get('state') !== expected) return { error: 'state_mismatch' };
  if (p.has('error')) return { error: p.get('error') };
  if (!p.get('access_token')) return { error: 'no_token' };
  if (!(p.get('scope') || '').includes('/auth/tasks')) return { error: 'tasks_scope_denied' };
  return { token: { value: p.get('access_token'), exp: Date.now() + (Number(p.get('expires_in')) - 60) * 1000 } };
}

export async function fetchEmail(value) {
  const r = await fetch(USERINFO, { headers: { Authorization: 'Bearer ' + value } });
  const email = r.ok && (await r.json()).email;
  if (!email) throw new Error('userinfo ' + r.status);
  return email;
}

/** navigator.onLine can lie; make sure Google is reachable before leaving the page. */
export async function googleReachable() {
  if (!navigator.onLine) return false;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4000);
  try { await fetch(USERINFO, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }); return true; }
  catch { return false; }
  finally { clearTimeout(timer); }
}
