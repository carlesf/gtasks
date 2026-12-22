import * as auth from './auth.js';
import * as D from './dates.js';
import { Api } from './api.js';
import { Store, UNDO_MS } from './store.js';

const $ = (id) => document.getElementById(id);
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat().filter((x) => x != null && x !== false));
  return e;
}
function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(NS, 'svg'), u = document.createElementNS(NS, 'use');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'ic'); s.setAttribute('aria-hidden', 'true');
  u.setAttribute('href', '#i-' + name); s.append(u);
  return s;
}

const params = new URLSearchParams(location.search);
const demo = params.has('demo');
const PREFS = demo ? 'gt.demoPrefs' : 'gt.prefs';
const prefs = { view: 'today', byDate: {}, lastList: null, ...JSON.parse(localStorage.getItem(PREFS) || '{}') };
const setPref = (k, v) => { prefs[k] = v; localStorage.setItem(PREFS, JSON.stringify(prefs)); };

// No prototype, so that a crafted ?view=constructor is not mistaken for a view.
const SMART = Object.assign(Object.create(null), { today: ['Today', 'today'], upcoming: ['Upcoming', 'upcoming'], all: ['All tasks', 'all'] });
const DATA = 'gt.data';
let me = null; // the account this window works for; never changes without a reload
let store, selected = null, query = '', dragging = null, doneOpen = false;
let newDue = null; // null = the view's default, '' = explicitly no date
let newList = null;
const leaving = new Set(); // just completed, still fading out
const narrow = matchMedia('(max-width: 760px)');

// ---------------------------------------------------------------- start-up
async function boot() {
  if (window.top !== window.self) return; // never run inside someone else's page
  // App shortcuts and shared text must survive a trip to Google and back.
  const shared = ['title', 'text', 'url'].map((k) => params.get(k)).filter(Boolean);
  if (shared.length || params.has('new') || params.has('view')) {
    sessionStorage.setItem('gt.intent', JSON.stringify({ text: [...new Set(shared)].join(' '), compose: shared.length > 0 || params.has('new'), view: params.get('view') }));
  }
  if (location.search && !demo) history.replaceState(null, '', location.pathname + location.hash);
  if (!demo && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  if (demo) {
    store = new Store({ storage: sessionStorage, key: 'gt.demo', onChange: render });
    if (!store.lists.length) seedDemo();
    start();
    return applyIntent();
  }
  const back = auth.consumeRedirect();
  if (!auth.configured()) return welcome('Google sign-in has not been set up yet. Add an OAuth client ID to app/js/config.js (the README walks through it), or look around with sample tasks first.', false);

  if (back && back.token) {
    try {
      const email = await auth.fetchEmail(back.token.value);
      if (await mayUse(email)) { auth.setAccount(email); auth.saveToken(back.token, email); }
    } catch {
      if (!auth.account()) return welcome('Google signed you in, but the connection dropped before we could finish. Please try again.');
    }
  }
  if (!auth.account()) {
    const why = { access_denied: 'Sign-in was cancelled. ', tasks_scope_denied: 'Access to Google Tasks was not ticked on Google’s page, and the app needs it. ' }[back && back.error]
      || (back && back.error ? `Sign-in did not work (${back.error}). ` : '');
    return welcome(why + 'Sign in to see your lists on your PC and your phone. Tasks go straight between this device and Google.');
  }
  me = auth.account();
  openData();
  start();
  if (auth.token(me)) { applyIntent(); store.sync({ pull: true }); }
  else if (back) { applyIntent(); store.sync(); } // renewal just failed: offer the button, do not loop
  else renew();
  setInterval(() => { if (!document.hidden) store.sync({ pull: true }); }, 5 * 60000);
  window.addEventListener('online', () => store.sync({ pull: true }));
  window.addEventListener('offline', render);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { saveDetails(); store.flushNow(); }
    else if (auth.token(me)) { if (Date.now() - store.state.syncedAt > 30000) store.sync({ pull: true }); }
    else renew();
  });
}
/** Each account has its own saved data and its own token, so that two windows on
 *  different accounts cannot send one person's changes to the other. */
function openData() {
  const key = `${DATA}:${me}`, old = localStorage.getItem(DATA); // the first version did not name the account
  if (old && !localStorage.getItem(key)) localStorage.setItem(key, old);
  clearData(key);
  const api = new Api({ getToken: () => auth.token(me), onExpired: () => { if (auth.token(me)) auth.dropToken(); } });
  const lock = navigator.locks ? (fn) => navigator.locks.request('gt.sync', fn) : undefined;
  store = new Store({ api, storage: localStorage, key, onChange: render, lock, onRejected: (m) => toast('Google refused a change: ' + m) });
  window.addEventListener('storage', (e) => {
    if (auth.account() !== me) location.reload();
    else if (e.key === key) { store.load(); store.rev++; render(); }
  });
}
function clearData(except) {
  for (const k of Object.keys(localStorage)) if ((k === DATA || k.startsWith(DATA + ':')) && k !== except) localStorage.removeItem(k);
}
/** Switching accounts discards the previous one's local copy; ask if that would lose changes. */
async function mayUse(email) {
  const prev = auth.account();
  if (!prev || prev === email) return true;
  let unsent = 0;
  try { unsent = JSON.parse(localStorage.getItem(`${DATA}:${prev}`) || localStorage.getItem(DATA)).queue.length; } catch { /* nothing saved */ }
  return !unsent || Boolean(await ask({ title: 'Switch account?', text: `You signed in as ${email}, but changes made as ${prev} have not reached Google yet. Switching will lose them.`, ok: 'Switch and lose them', bad: true }));
}
/** Fetch a fresh token without interrupting someone who is typing. */
async function renew() {
  const busy = () => selected || $('newTitle').value || $('dialog').open || query || document.activeElement === $('newTitle');
  if (!busy() && await auth.googleReachable() && !busy()) auth.signIn({ silent: true });
  else { applyIntent(); store.sync(); }
}
function welcome(text, canSignIn = true) {
  $('welcomeText').textContent = text;
  $('signIn').hidden = !canSignIn;
  $('signIn').onclick = () => auth.signIn();
  $('demo').onclick = () => { location.search = '?demo'; };
  $('welcome').hidden = false;
}
function start() {
  $('app').hidden = false;
  wire(); render();
}
function applyIntent() {
  const intent = JSON.parse(sessionStorage.getItem('gt.intent') || 'null');
  if (!intent) return;
  sessionStorage.removeItem('gt.intent');
  if (SMART[intent.view]) setView(intent.view);
  if (intent.compose) { $('newTitle').value = intent.text; $('newTitle').focus(); openComposer(true); }
}

// ---------------------------------------------------------------- rendering
function currentList() { return store.lists.find((l) => l.id === prefs.view) || null; }
function setView(view) {
  closeDetails(); setPref('view', view); query = ''; $('search').value = ''; $('searchBar').hidden = true;
  newDue = null; newList = null; doneOpen = false;
  render(); $('scroll').scrollTop = 0;
}
function render() {
  if (!store || $('app').hidden || dragging) return;
  prefs.view = store.resolve(prefs.view);
  if (!SMART[prefs.view] && !currentList()) prefs.view = 'today';
  if (selected) { selected = store.resolve(selected); if (!store.find(selected)) return closeDetails(); }
  const active = document.activeElement, focusKey = active && active.dataset && active.dataset.key;
  renderSidebar(); renderHeader(); renderTasks(); renderChips(); renderDetails();
  if (focusKey && !document.contains(active)) {
    const again = document.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
}
function renderSidebar() {
  const open = store.all().filter((t) => !t.done), t0 = D.today();
  const count = { today: open.filter((t) => t.due && t.due <= t0).length, upcoming: open.filter((t) => t.due && t.due > t0).length, all: open.length };
  const nav = (id, name, ic, n) => h('button', { className: 'nav', type: 'button', 'aria-current': prefs.view === id ? 'page' : null, 'data-key': 'nav-' + id,
    onclick: () => { closeDrawer(); setView(store.resolve(id)); } }, icon(ic), h('span', {}, name), n ? h('span', { className: 'n' }, String(n)) : null);
  $('sidebar').replaceChildren(
    ...Object.entries(SMART).map(([id, [name, ic]]) => nav(id, name, ic, count[id])),
    h('hr'),
    ...store.lists.map((l) => nav(l.id, l.title, 'list', open.filter((t) => t.list === l.id).length)),
    h('button', { className: 'nav add', type: 'button', 'data-key': 'nav-add', onclick: async () => {
      closeDrawer();
      const name = await ask({ title: 'New list', input: '', ok: 'Create list' });
      if (name) setView(store.addList(name));
    } }, icon('plus'), h('span', {}, 'New list')),
    h('div', { className: 'who' }, h('span', {}, demo ? 'Sample tasks' : me),
      h('button', { type: 'button', onclick: demo ? () => { location.href = location.pathname; } : signOut }, demo ? 'Leave' : 'Sign out')),
  );
}
async function signOut() {
  saveDetails();
  const lost = store.pending ? ' Some changes have not reached Google yet and will be lost.' : '';
  if (!await ask({ title: 'Sign out?', text: 'Your tasks are removed from this device and stay in Google.' + lost, ok: 'Sign out', bad: Boolean(lost) })) return;
  store.reset(); auth.signOut(); clearData(); localStorage.removeItem(PREFS); location.reload();
}
function renderHeader() {
  const list = currentList();
  $('title').textContent = query ? 'Search' : list ? list.title : SMART[prefs.view][0];
  document.title = $('title').textContent + ' · GTasks';
  $('listMenu').hidden = !list || Boolean(query);
  const s = $('status'), n = store.pending, waiting = n ? ` · ${n} to send` : '';
  let text = '', cls = '', tip = 'Sync now';
  if (!navigator.onLine) { text = 'Offline' + waiting; tip = 'Changes are saved here and sent later'; }
  else if (store.syncing) { cls = 'busy'; tip = 'Syncing'; }
  else if (store.error) {
    if (store.error.kind === 'auth') { cls = 'warn'; text = 'Reconnect' + waiting; tip = 'Your Google session expired'; }
    else if (store.error.kind === 'blocked') { cls = 'warn'; text = 'Sync problem'; tip = store.error.message; }
    else { text = 'Retrying' + waiting; tip = store.error.message; }
  }
  s.className = cls; s.title = tip; s.setAttribute('aria-label', text || tip); s.hidden = demo;
  s.replaceChildren(icon('sync'), text);
}
const dueKey = (t) => t.due || '9999';
const byDue = (a, b) => (dueKey(a) < dueKey(b) ? -1 : dueKey(a) > dueKey(b) ? 1 : 0);

function renderTasks() {
  const all = store.all(), out = [], list = currentList();
  const listName = Object.fromEntries(store.lists.map((l) => [l.id, l.title]));
  const visible = (t) => !t.done || leaving.has(t.id);
  const flat = (items, o = {}) => h('ul', {}, items.map((t) => taskItem(t, { where: listName[t.list], ...o })));
  // Top-level tasks with their subtasks; a subtask whose parent is done stands alone.
  const tree = (open, o = {}) => {
    const ids = new Set(open.map((t) => t.id));
    return h('ul', {}, open.filter((t) => !ids.has(t.parent)).sort(o.dated ? byDue : () => 0)
      .map((t) => taskItem(t, { ...o, subs: open.filter((c) => c.parent === t.id) })));
  };
  if (query) {
    const words = query.toLowerCase().split(/\s+/);
    const hits = all.filter((t) => words.every((w) => (t.title + '\n' + t.notes).toLowerCase().includes(w)));
    const open = hits.filter(visible), done = hits.filter((t) => !visible(t));
    if (open.length) out.push(flat(open));
    if (done.length) out.push(h('h2', {}, 'Completed'), flat(done));
    if (!hits.length) out.push(emptyNote('Nothing found', 'Search covers titles and notes, including tasks completed in the last 30 days.'));
  } else if (!store.lists.length) {
    out.push(emptyNote(store.error ? 'Your tasks have not loaded yet' : 'Fetching your tasks', store.error ? 'They will appear once the app reaches Google.' : ''));
  } else if (list) {
    const tasks = all.filter((t) => t.list === list.id), open = tasks.filter(visible), dated = Boolean(prefs.byDate[list.id]);
    out.push(open.length ? tree(open, { dated, sortable: !dated }) : emptyNote('Nothing to do here', 'Add a task below.'));
    const done = tasks.filter((t) => !visible(t)).sort((a, b) => (a.completed < b.completed ? 1 : -1));
    if (done.length) out.push(h('details', { open: doneOpen, ontoggle: (e) => { doneOpen = e.target.open; } },
      h('summary', {}, `Completed in the last 30 days (${done.length})`), h('ul', {}, done.map((t) => taskItem(t)))));
  } else if (prefs.view === 'all') {
    for (const l of store.lists) {
      const open = all.filter((t) => t.list === l.id && visible(t));
      if (open.length) out.push(h('h2', {}, l.title), tree(open));
    }
    if (!out.length) out.push(emptyNote('No open tasks', 'Add one below.'));
  } else {
    const t0 = D.today(), dated = all.filter((t) => t.due && visible(t)).sort(byDue);
    if (prefs.view === 'today') {
      const late = dated.filter((t) => t.due < t0), now = dated.filter((t) => t.due === t0);
      if (late.length) out.push(h('h2', { className: 'late' }, 'Overdue'), flat(late));
      if (late.length && now.length) out.push(h('h2', {}, 'Today'));
      if (now.length) out.push(flat(now, { hideDue: true }));
      if (!out.length) out.push(emptyNote('Nothing due today', 'Tasks you add here are due today.'));
    } else {
      const days = new Map();
      for (const t of dated) if (t.due > t0) days.set(t.due, [...(days.get(t.due) || []), t]);
      for (const [day, items] of days) out.push(h('h2', {}, D.label(day)), flat(items, { hideDue: true }));
      if (!out.length) out.push(emptyNote('Nothing scheduled', 'Tasks with a future date show up here.'));
    }
  }
  $('tasks').replaceChildren(...out);
}
const emptyNote = (a, b) => h('div', { className: 'empty' }, h('b', {}, a), b);

function taskItem(t, { where, sortable = false, subs = [], hideDue = false, inPanel = false } = {}) {
  const meta = [], p = inPanel ? 'p' : '';
  if (t.due && !hideDue) meta.push(h('span', { className: t.done ? '' : t.due < D.today() ? 'late' : t.due === D.today() ? 'now' : '' }, D.label(t.due)));
  if (where) { const parent = t.parent && store.find(t.parent); meta.push(h('span', {}, where + (parent ? ' / ' + parent.title : ''))); }
  if (t.notes && !inPanel) meta.push(h('span', { className: 'note' }, t.notes.split('\n')[0]));
  return h('li', { className: `task${t.done ? ' done' : ''}${leaving.has(t.id) ? ' leaving' : ''}`, 'data-id': t.id, 'data-sort': sortable },
    h('div', { className: 'row' + (selected === t.id ? ' sel' : '') },
      h('button', { className: 'check', type: 'button', role: 'checkbox', 'aria-checked': String(t.done), 'aria-label': 'Done: ' + t.title,
        'data-key': p + 'c-' + t.id, onclick: () => toggle(store.resolve(t.id), !t.done) }, h('i', {}, icon('check'))),
      h('button', { className: 'body', type: 'button', 'data-key': p + 'b-' + t.id, onclick: () => openDetails(store.resolve(t.id)) },
        h('b', {}, t.title || 'Untitled'), meta.length ? h('div', { className: 'meta' }, meta) : null)),
    subs.length ? h('ul', { className: 'subs' }, subs.map((s) => taskItem(s, { sortable, hideDue }))) : null);
}
function toggle(id, done) {
  saveDetails();
  const t = store.find(id);
  if (!t) return;
  if (done) {
    const ids = [id, ...store.children(t.list, id).filter((c) => !c.done).map((c) => c.id)];
    ids.forEach((x) => leaving.add(x));
    setTimeout(() => { ids.forEach((x) => { leaving.delete(x); leaving.delete(store.resolve(x)); }); render(); }, 420);
  }
  const undo = store.setDone(id, done);
  if (done) toast('Task completed', undo);
}
function removeTask(id) {
  closeDetails();
  toast('Task deleted', store.deleteTask(id));
}

// ---------------------------------------------------------------- composer
function dateChips(value, set, key) {
  const opts = [['Today', D.today()], ['Tomorrow', D.inDays(1)], ['Next Monday', D.nextMonday()]].filter(([, d], i) => i < 2 || d !== D.inDays(1));
  const custom = value && !opts.some(([, d]) => d === value);
  const input = h('input', { type: 'date', value: value || '', tabIndex: -1, 'aria-hidden': 'true', onchange: (e) => set(e.target.value || null) });
  return [
    ...opts.map(([name, d]) => h('button', { type: 'button', className: 'chip' + (value === d ? ' on' : ''), 'aria-pressed': String(value === d), 'data-key': key + name, onclick: () => set(value === d ? null : d) }, name)),
    h('button', { type: 'button', className: 'chip' + (custom ? ' on' : ''), 'data-key': key + 'pick', onclick: () => input.showPicker() }, custom ? D.label(value) : 'Pick date', input),
    custom ? h('button', { type: 'button', className: 'chip', onclick: () => set(null) }, 'No date') : null,
  ].filter(Boolean);
}
const targetList = () => currentList() || store.lists.find((l) => l.id === store.resolve(newList || prefs.lastList)) || store.lists[0];
const composerDue = () => (newDue === null && prefs.view === 'today' ? D.today() : newDue || null);
function openComposer(on) { $('composer').classList.toggle('open', on); renderChips(); }
function renderChips() {
  const box = $('newChips');
  if (!$('composer').classList.contains('open') || (document.activeElement.tagName === 'SELECT' && box.contains(document.activeElement))) return;
  const chips = dateChips(composerDue(), (d) => { newDue = d || ''; renderChips(); $('newTitle').focus(); }, 'n-');
  if (!currentList() && store.lists.length) chips.push(h('select', { className: 'chip', 'aria-label': 'Add to list', onchange: (e) => { newList = e.target.value; setPref('lastList', newList); $('newTitle').focus(); } },
    store.lists.map((l) => h('option', { value: l.id, selected: targetList().id === l.id }, l.title))));
  box.replaceChildren(...chips);
}
function submitNew(e) {
  e.preventDefault();
  const title = $('newTitle').value.trim(), list = targetList(), due = composerDue();
  if (!title) return $('newTitle').focus();
  if (!list) return toast('Your lists have not loaded yet. Try again in a moment.');
  $('newTitle').value = ''; newDue = null;
  store.addTask(list.id, { title, due });
  const seen = !query && (currentList() || prefs.view === 'all' || (prefs.view === 'today' ? due && due <= D.today() : due > D.today()));
  if (!seen) toast('Added to ' + list.title);
  else if (currentList()) $('scroll').scrollTop = 0;
}

// ---------------------------------------------------------------- details
let shown = null, saveTimer; // shown: the task text as last drawn into the panel
function openDetails(id) {
  saveDetails();
  const fresh = !selected;
  if (fresh) history.pushState({ overlay: true }, '');
  selected = id; shown = null; render();
  $('details').classList.toggle('rise', fresh);
  if (!narrow.matches && selected) $('dTitle').focus({ preventScroll: true });
}
function closeDetails(fromBack = false) {
  if (!selected) return;
  saveDetails();
  selected = null; shown = null;
  if (!fromBack && history.state && history.state.overlay) history.back();
  render();
}
function saveDetails() {
  clearTimeout(saveTimer);
  if (!selected || !shown || !store.find(selected)) return;
  const title = $('dTitle').value.replace(/\s*\n\s*/g, ' ').trim(), notes = $('dNotes').value, f = {};
  if (title && title !== shown.title) f.title = shown.title = title;
  if (notes !== shown.notes) f.notes = shown.notes = notes;
  if (Object.keys(f).length) store.updateTask(selected, f);
}
const grow = (el) => { el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; };
const subItems = (t) => store.children(t.list, t.id).map((s) => taskItem({ ...s, list: t.list }, { inPanel: true }));
function renderDetails() {
  const box = $('details'), t = selected && store.find(selected);
  updateScrim();
  if (!t) { box.hidden = true; return; }
  // While a field is in use, leave the fields alone and refresh only what surrounds them.
  const focused = document.activeElement;
  if (shown && box.contains(focused) && focused.matches('textarea, #newSub, select')) {
    if ($('dSubs')) $('dSubs').replaceChildren(...subItems(t));
    return;
  }
  shown = { title: t.title, notes: t.notes };
  const area = (id, label, value, max, extra = {}) => h('textarea', { id, value, 'aria-label': label, placeholder: label, rows: 1, maxLength: max,
    oninput: (e) => { grow(e.target); clearTimeout(saveTimer); saveTimer = setTimeout(saveDetails, 700); }, onblur: saveDetails, ...extra });
  const parent = t.parent && store.find(t.parent);
  const top = box.scrollTop;
  box.replaceChildren(...[
    h('div', { className: 'bar' },
      h('button', { className: 'icon', type: 'button', 'aria-label': 'Close', onclick: () => closeDetails() }, icon('close')),
      h('div', {},
        h('button', { className: 'text', type: 'button', onclick: () => { const id = selected; closeDetails(); toggle(id, !t.done); } }, t.done ? 'Mark not done' : 'Mark done'),
        h('button', { className: 'icon', type: 'button', 'aria-label': 'Delete task', title: 'Delete task', onclick: () => removeTask(selected) }, icon('trash')))),
    area('dTitle', 'Title', t.title, 1024, { onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } } }),
    h('div', { className: 'group' }, h('p', {}, 'Due'), h('div', { className: 'chips' }, dateChips(t.due, (d) => { saveDetails(); store.updateTask(selected, { due: d }); }, 'd-'))),
    area('dNotes', 'Notes', t.notes, 8192),
    t.link && /^https:\/\//.test(t.link) ? h('a', { href: t.link, target: '_blank', rel: 'noreferrer' }, 'Open linked item') : null,
    t.parent ? null : h('div', { className: 'group' }, h('p', {}, 'Subtasks'), h('ul', { id: 'dSubs' }, subItems(t)),
      h('input', { id: 'newSub', placeholder: 'Add a subtask', 'aria-label': 'Add a subtask', enterKeyHint: 'done', maxLength: 1024, autocomplete: 'off', onkeydown: (e) => {
        const title = e.target.value.trim();
        if (e.key !== 'Enter' || !title) return;
        e.target.value = '';
        const cur = store.find(selected);
        store.addTask(cur.list, { title, parent: cur.id });
      } })),
    parent ? h('button', { type: 'button', className: 'quiet', onclick: () => openDetails(store.resolve(parent.id)) }, 'Part of ' + parent.title) : null,
    t.parent ? null : h('label', { className: 'f' }, 'List', h('select', { className: 'wide', onchange: (e) => { const to = e.target.value; e.target.blur(); store.moveToList(selected, store.resolve(to)); } },
      store.lists.map((l) => h('option', { value: l.id, selected: l.id === t.list }, l.title)))),
  ].filter(Boolean));
  box.hidden = false;
  grow($('dTitle')); grow($('dNotes'));
  box.scrollTop = top;
}

// ---------------------------------------------------------------- overlays
// Overlays push a history entry so that Android's back gesture closes them.
function openDrawer() { $('sidebar').classList.add('open'); history.pushState({ overlay: true }, ''); updateScrim(); }
function closeDrawer(fromBack = false) {
  if (!$('sidebar').classList.contains('open')) return;
  $('sidebar').classList.remove('open'); updateScrim();
  if (!fromBack && history.state && history.state.overlay) history.back();
}
function updateScrim() { $('scrim').hidden = !($('sidebar').classList.contains('open') || (selected && narrow.matches)); }

let toastTimer;
function toast(text, undo) {
  clearTimeout(toastTimer);
  const el = $('toast'), hide = () => { el.hidden = true; };
  el.replaceChildren(h('span', {}, text), h('button', { type: 'button', onclick: () => { hide(); if (undo && undo() === false) toast('Too late to undo: Google already has it'); } }, undo ? 'Undo' : 'OK'));
  el.hidden = false;
  toastTimer = setTimeout(hide, UNDO_MS - 500);
}
function ask({ title, text, input, ok, bad }) {
  return new Promise((done) => {
    const d = $('dialog');
    const field = input === undefined ? null : h('input', { value: input, 'aria-label': 'List name', maxLength: 1024, autocomplete: 'off' });
    const finish = (v) => { d.close(); done(v); };
    d.replaceChildren(h('form', { onsubmit: (e) => { e.preventDefault(); const v = field ? field.value.trim() : true; if (v) finish(v); } },
      h('h2', {}, title), text ? h('p', {}, text) : null, field,
      h('div', { className: 'actions' }, h('button', { type: 'button', className: 'btn', onclick: () => finish(null) }, 'Cancel'), h('button', { className: 'btn ' + (bad ? 'bad' : 'go') }, ok))));
    d.oncancel = () => done(null);
    d.showModal();
    if (field) { field.focus(); field.select(); }
  });
}
function listMenu() {
  const l = currentList(), d = $('dialog'), dated = prefs.byDate[l.id];
  const item = (name, fn, cls = '') => h('button', { type: 'button', className: 'menuitem ' + cls, onclick: () => { d.close(); fn(store.resolve(l.id)); } }, name);
  d.oncancel = null;
  d.replaceChildren(h('h2', {}, l.title),
    item(dated ? 'Sort by my order' : 'Sort by date', (id) => { setPref('byDate', { ...prefs.byDate, [id]: !dated }); render(); }),
    item('Rename list', async (id) => { const n = await ask({ title: 'Rename list', input: l.title, ok: 'Rename' }); if (n) store.renameList(store.resolve(id), n); }),
    item('Delete list', async (id) => {
      const n = store.tasks(id).filter((t) => !t.done).length;
      if (await ask({ title: `Delete “${l.title}”?`, text: `${n ? `Its ${n} open ${n === 1 ? 'task' : 'tasks'} will be deleted too. ` : ''}This cannot be undone.`, ok: 'Delete list', bad: true })) { store.deleteList(store.resolve(id)); setView('today'); }
    }, 'bad-text'),
    h('div', { className: 'actions' }, h('button', { type: 'button', className: 'btn', onclick: () => d.close() }, 'Close')));
  d.showModal();
}

// ---------------------------------------------------------------- drag to reorder
// Mouse: drag a row. Touch: press and hold, then drag. Keyboard: Alt+Up/Down.
function wireDrag(box) {
  let press = null;
  const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
  const clearMarks = () => box.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
  const begin = () => {
    dragging = { li: press.li, y: press.y, scroll: $('scroll').scrollTop, target: null };
    press.li.classList.add('dragging'); document.body.classList.add('drag');
    if (press.touch && navigator.vibrate) navigator.vibrate(12);
  };
  const end = (drop) => {
    if (press) clearTimeout(press.timer);
    press = null;
    if (!dragging) return;
    const { li, target } = dragging;
    clearMarks(); li.classList.remove('dragging'); li.style.transform = ''; document.body.classList.remove('drag');
    dragging = null;
    window.addEventListener('click', swallow, { capture: true, once: true }); // the drop is not a click
    setTimeout(() => window.removeEventListener('click', swallow, true), 50);
    if (drop && target) store.reorder(store.resolve(li.dataset.id), target.previous && store.resolve(target.previous)); else render();
  };
  box.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('li[data-sort]');
    if (!li || e.button || e.target.closest('.check')) return;
    const touch = e.pointerType !== 'mouse';
    press = { li, x: e.clientX, y: e.clientY, touch, timer: touch ? setTimeout(() => { if (document.contains(li)) begin(); }, 350) : 0 };
  });
  window.addEventListener('pointermove', (e) => {
    if (press && !dragging) {
      const far = Math.hypot(e.clientX - press.x, e.clientY - press.y);
      if (press.touch) { if (far > 8) end(false); return; }
      if (far < 6 || !document.contains(press.li)) return;
      begin();
    }
    if (!dragging) return;
    const sc = $('scroll'), r = sc.getBoundingClientRect(), { li } = dragging;
    if (e.clientY < r.top + 40) sc.scrollTop -= 10; else if (e.clientY > r.bottom - 40) sc.scrollTop += 10;
    li.style.transform = `translateY(${e.clientY - dragging.y + sc.scrollTop - dragging.scroll}px)`;
    clearMarks();
    const sib = [...li.parentElement.children].filter((x) => x !== li);
    if (!sib.length) return;
    const next = sib.findIndex((x) => { const b = x.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
    const last = sib[sib.length - 1];
    if (next === -1) { last.classList.add('drop-after'); dragging.target = { previous: last.dataset.id }; }
    else { sib[next].classList.add('drop-before'); dragging.target = { previous: next ? sib[next - 1].dataset.id : null }; }
  });
  window.addEventListener('pointerup', () => end(true));
  window.addEventListener('pointercancel', () => end(false));
  box.addEventListener('touchmove', (e) => { if (dragging) e.preventDefault(); }, { passive: false });
  box.addEventListener('contextmenu', (e) => { if (press && press.touch) e.preventDefault(); });
  box.addEventListener('keydown', (e) => {
    const li = e.target.closest('li[data-sort]');
    if (!li || !e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const row = [...li.parentElement.children], i = row.indexOf(li);
    if (e.key === 'ArrowUp' && i > 0) store.reorder(li.dataset.id, i > 1 ? row[i - 2].dataset.id : null);
    if (e.key === 'ArrowDown' && i < row.length - 1) store.reorder(li.dataset.id, row[i + 1].dataset.id);
  });
}

// ---------------------------------------------------------------- events
function wire() {
  $('menu').append(icon('menu')); $('searchBtn').append(icon('search')); $('listMenu').append(icon('more')); $('add').append(icon('send'));
  $('menu').onclick = openDrawer;
  $('scrim').onclick = () => { closeDrawer(); closeDetails(); };
  $('listMenu').onclick = listMenu;
  $('status').onclick = () => {
    if (store.error && store.error.kind === 'auth') { saveDetails(); auth.signIn(); return; }
    if (store.error && store.error.kind === 'blocked') toast(store.error.message);
    store.sync({ pull: true });
  };
  const search = (on) => { $('searchBar').hidden = !on; if (on) $('search').focus(); else { $('search').value = ''; query = ''; render(); } };
  $('searchBtn').onclick = () => search($('searchBar').hidden);
  $('search').oninput = (e) => { query = e.target.value.trim(); render(); };
  $('composer').onsubmit = submitNew;
  $('newTitle').onfocus = () => openComposer(true);
  $('composer').addEventListener('focusout', () => setTimeout(() => {
    if (!$('composer').contains(document.activeElement) && !$('newTitle').value && document.hasFocus()) openComposer(false);
  }, 150));
  // Keep the on-screen keyboard up while tapping date chips.
  $('newChips').addEventListener('pointerdown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  window.addEventListener('popstate', () => { closeDrawer(true); closeDetails(true); });
  narrow.addEventListener('change', updateScrim);
  wireDrag($('tasks'));
  document.addEventListener('keydown', (e) => {
    if ($('dialog').open) return;
    if (e.key === 'Escape') {
      if ($('sidebar').classList.contains('open')) closeDrawer();
      else if (selected) closeDetails();
      else if (!$('searchBar').hidden) search(false);
      else document.activeElement.blur();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.matches('input, textarea, select')) return;
    if (e.key === 'n') { e.preventDefault(); $('newTitle').focus(); }
    if (e.key === '/') { e.preventDefault(); search(true); }
  });
  let day = D.today(); // roll over at midnight
  setInterval(() => { if (D.today() !== day) { day = D.today(); render(); } }, 60000);
}

function seedDemo() {
  const s = store, d = D.inDays;
  const home = s.addList('Home'), work = s.addList('Work'), read = s.addList('Reading');
  for (const [title, due, notes] of [['Fix the dripping tap', null, 'Needs a 12 mm washer'], ['Renew library card', d(3)], ['Water the plants', d(0)], ['Call the dentist', d(-2), 'Ask about the Thursday slot']]) s.addTask(home, { title, due, notes });
  const trip = s.addTask(home, { title: 'Pack for the mountains', due: d(1) });
  for (const title of ['Wool socks', 'Head torch', 'Thermos']) s.addTask(home, { title, parent: trip });
  for (const [title, due] of [['Tidy up the shared folder', null], ['Send the invoice for November', d(0)], ['Prepare slides for the review', d(6)]]) s.addTask(work, { title, due });
  s.addTask(read, { title: 'The Left Hand of Darkness' });
  s.setDone(s.addTask(home, { title: 'Buy light bulbs' }), true);
}

boot();
