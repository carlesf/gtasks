import test from 'node:test';
import assert from 'node:assert/strict';

// Just enough browser for auth.js.
const data = new Map();
globalThis.localStorage = {
  getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k),
};
globalThis.location = { href: 'https://app.test/gtasks/', pathname: '/gtasks/', hash: '', assign(u) { this.went = u; }, replace(u) { this.went = u; } };
globalThis.history = { replaceState: () => { location.hash = ''; } };
if (!globalThis.crypto) globalThis.crypto = (await import('node:crypto')).webcrypto;
const auth = await import('../app/js/auth.js');

const reply = (state, extra = '') => { location.hash = `#state=${state}&access_token=TOK&expires_in=3600&scope=openid https://www.googleapis.com/auth/tasks${extra}`; };

test('a forged reply is rejected', () => {
  data.clear(); data.set('gt.oauthState', 'REAL'); reply('FORGED');
  assert.equal(auth.consumeRedirect().error, 'state_mismatch');
  assert.equal(data.has('gt.token'), false);
});

test('a reply works once, and is not stored before its account is known', () => {
  data.clear(); data.set('gt.oauthState', 'REAL'); reply('REAL');
  const r = auth.consumeRedirect();
  assert.equal(r.token.value, 'TOK');
  assert.equal(data.has('gt.token'), false);
  assert.equal(location.hash, '');
  reply('REAL');
  assert.equal(auth.consumeRedirect().error, 'state_mismatch');
});

test('a token only serves the account it was issued to', () => {
  data.clear();
  auth.saveToken({ value: 'BOB', exp: Date.now() + 1e6 }, 'bob@example.com');
  assert.equal(auth.token('alice@example.com'), null);
  assert.equal(auth.token(null), null);
  assert.equal(auth.token('bob@example.com'), 'BOB');
  data.set('gt.token', JSON.stringify({ value: 'OLD', exp: Date.now() + 1e6 })); // from an earlier version
  assert.equal(auth.token('alice@example.com'), null);
  assert.equal(auth.token(undefined), null);
});

test('sign-in asks for tasks and email only', () => {
  data.clear(); auth.signIn();
  const q = new URL(location.went).searchParams;
  assert.equal(q.get('scope'), 'openid email https://www.googleapis.com/auth/tasks');
  assert.equal(q.has('include_granted_scopes'), false);
  assert.equal(q.get('state'), data.get('gt.oauthState'));
});
