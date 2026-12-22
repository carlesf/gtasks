import test from 'node:test';
import assert from 'node:assert/strict';
import { Api } from '../app/js/api.js';
import { Store } from '../app/js/store.js';

// A small in-memory imitation of the Google Tasks REST API.
function fakeGoogle() {
  const g = { lists: [{ id: 'L1', title: 'Main' }, { id: 'L2', title: 'Other' }], tasks: { L1: [], L2: [] }, log: [], n: 0, fail: null };
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  g.fetch = async (url, { method, body }) => {
    const u = new URL(url), p = u.pathname.replace('/tasks/v1', '').split('/').filter(Boolean), q = u.searchParams;
    const data = body ? JSON.parse(body) : null;
    if (method !== 'GET') g.log.push(method + ' ' + p.join('/'));
    if (g.fail) { const f = g.fail(method, p); if (f === 'net') throw new TypeError('net'); if (f) return reply(f.status, { error: { message: f.message || 'x', errors: [{ reason: f.reason }] } }); }
    if (p[0] === 'users') {
      if (method === 'GET') return reply(200, { items: g.lists.map((l) => ({ ...l })) });
      if (method === 'POST') { const l = { id: 'srvL' + ++g.n, title: data.title }; g.lists.push(l); g.tasks[l.id] = []; return reply(200, l); }
      g.lists = g.lists.filter((l) => l.id !== p[3]); return reply(204);
    }
    const arr = g.tasks[p[1]];
    if (!arr) return reply(404, {});
    const pos = () => arr.forEach((t, i) => { t.position = String(i).padStart(5, '0'); });
    const place = (list, t) => { const i = list.findIndex((x) => x.id === q.get('previous')); list.splice(i + 1, 0, t); };
    if (method === 'GET') {
      pos();
      const items = arr.filter((t) => q.get('showCompleted') === 'true' ? t.status === 'completed' : t.status !== 'completed');
      const start = Number(q.get('pageToken') || 0);
      return reply(200, { items: items.slice(start, start + 2), nextPageToken: start + 2 < items.length ? String(start + 2) : undefined });
    }
    if (method === 'POST' && p.length === 3) { const t = { id: 'srv' + ++g.n, status: 'needsAction', parent: q.get('parent') || undefined, ...data }; place(arr, t); return reply(200, t); }
    const i = arr.findIndex((t) => t.id === p[3]);
    if (i < 0) return reply(404, {});
    if (method === 'PATCH') return reply(200, Object.assign(arr[i], data));
    const [t] = arr.splice(i, 1);
    if (method === 'DELETE') return reply(204);
    t.parent = q.get('parent') || undefined;
    place(q.get('destinationTasklist') ? g.tasks[q.get('destinationTasklist')] : arr, t);
    return reply(200, t);
  };
  return g;
}
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
async function setup(seed) {
  const g = fakeGoogle();
  if (seed) seed(g);
  const storage = memory(), rejected = [];
  const auth = { token: 'T' };
  const api = new Api({ getToken: () => auth.token, fetch: g.fetch });
  const s = new Store({ api, storage, onRejected: (m) => rejected.push(m) });
  s.schedule = (ms, pull) => { s.wantPull = s.wantPull || pull; }; // drive syncing by hand
  await s.sync({ pull: true });
  return { g, s, storage, api, auth, rejected };
}
const seed3 = (g) => { g.tasks.L1 = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, title: id, status: 'needsAction' })); };

test('pull follows pages and keeps order', async () => {
  const { s } = await setup(seed3);
  assert.deepEqual(s.tasks('L1').map((t) => t.id), ['a', 'b', 'c', 'd', 'e']);
});

test('offline chain on a new list replays with real ids', async () => {
  const { g, s, storage, api } = await setup();
  g.fail = () => 'net';
  const l = s.addList('Trip');
  const p = s.addTask(l, { title: 'Pack', due: '2026-12-24' });
  s.addTask(l, { title: 'Socks', parent: p });
  s.addTask(l, { title: 'Hat', parent: p });
  s.updateTask(p, { title: 'Pack bags' });
  await s.sync();
  assert.equal(s.error.kind, 'retry');
  g.fail = null;
  const again = new Store({ api, storage }); // app restarted
  await again.sync({ pull: true });
  assert.equal(again.pending, 0);
  const id = again.lists.find((x) => x.title === 'Trip').id;
  const parent = again.tasks(id).find((t) => t.title === 'Pack bags');
  assert.equal(parent.due, '2026-12-24');
  assert.deepEqual(again.children(id, parent.id).map((t) => t.title), ['Socks', 'Hat']);
  assert.equal(JSON.stringify(again.state).includes('tmp-'), false);
});

test('consecutive edits merge into one request', async () => {
  const { g, s } = await setup(seed3);
  s.updateTask('a', { title: 'x' }); s.updateTask('a', { title: 'xy', notes: 'n' });
  await s.sync();
  assert.equal(g.log.length, 1);
  assert.equal(g.tasks.L1[0].title, 'xy');
});

test('completing includes subtasks, and undo reverts both', async () => {
  const { g, s } = await setup((g) => { g.tasks.L1 = [{ id: 'p', title: 'p' }, { id: 'k', title: 'k', parent: 'p' }]; });
  const undo = s.setDone('p', true);
  await s.sync();
  assert.ok(g.tasks.L1.every((t) => t.status === 'completed'));
  undo(); await s.sync();
  assert.ok(g.tasks.L1.every((t) => t.status === 'needsAction' && t.completed === null));
});

test('undone delete never reaches Google; expired one does', async () => {
  const { g, s } = await setup(seed3);
  const undo = s.deleteTask('b');
  await s.sync({ pull: true });
  assert.equal(s.find('b'), null, 'refresh must not resurrect it');
  assert.equal(undo(), true);
  assert.deepEqual(s.tasks('L1').map((t) => t.id), ['a', 'b', 'c', 'd', 'e']);
  await s.sync();
  assert.equal(g.log.length, 0);
  s.deleteTask('b'); s.flushNow();
  while (s.syncing) await new Promise((r) => setTimeout(r, 1));
  assert.equal(g.tasks.L1.some((t) => t.id === 'b'), false);
});

test('reorder matches the server order', async () => {
  const { g, s } = await setup(seed3);
  s.reorder('d', 'a'); s.reorder('e', null);
  const local = s.tasks('L1').map((t) => t.id);
  assert.deepEqual(local, ['e', 'a', 'd', 'b', 'c']);
  await s.sync();
  assert.deepEqual(g.tasks.L1.map((t) => t.id), local);
});

test('moving lists carries subtasks', async () => {
  const { g, s } = await setup((g) => { g.tasks.L1 = [{ id: 'p' }, { id: 'k1', parent: 'p' }, { id: 'k2', parent: 'p' }]; });
  s.moveToList('p', 'L2');
  await s.sync();
  assert.equal(g.tasks.L1.length, 0);
  assert.deepEqual(g.tasks.L2.filter((t) => t.parent === 'p').map((t) => t.id), ['k1', 'k2']);
});

test('an edit made during a refresh survives it', async () => {
  const { g, s } = await setup(seed3);
  let once = true;
  g.fail = (m) => { if (m === 'GET' && once) { once = false; s.updateTask('a', { title: 'new' }); } return null; };
  await s.sync({ pull: true });
  assert.equal(s.find('a').title, 'new');
  assert.equal(g.tasks.L1[0].title, 'new');
});

test('expired sign-in keeps changes; a refused change is dropped and reported', async () => {
  const { g, s, auth, rejected } = await setup(seed3);
  auth.token = null; s.updateTask('a', { title: 'kept' }); await s.sync();
  assert.equal(s.error.kind, 'auth'); assert.equal(s.pending, 1);
  auth.token = 'T'; await s.sync();
  assert.equal(g.tasks.L1[0].title, 'kept');
  g.fail = (m) => (m === 'PATCH' ? { status: 400, message: 'nope' } : null);
  s.updateTask('a', { title: 'bad' }); await s.sync();
  assert.deepEqual(rejected, ['nope']);
  assert.equal(s.find('a').title, 'kept');
  g.fail = () => ({ status: 403, reason: 'accessNotConfigured' });
  s.updateTask('a', { title: 'later' }); await s.sync();
  assert.equal(s.error.kind, 'blocked'); assert.equal(s.pending, 1);
});
