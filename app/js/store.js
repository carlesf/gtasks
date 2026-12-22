// Local-first state. Every change is applied and saved locally at once, and
// queued as an operation that is replayed to Google in order. Server state is
// only adopted while the queue is empty, so a refresh never undoes local work.
export const UNDO_MS = 6000;
const DONE_DAYS = 30;
const empty = () => ({ lists: [], tasks: {}, queue: [], syncedAt: 0 });
const uid = () => 'tmp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const fromApi = (t) => ({
  id: t.id, title: t.title || '', notes: t.notes || '', due: t.due ? t.due.slice(0, 10) : null,
  done: t.status === 'completed', completed: t.completed || null, parent: t.parent || null,
  position: t.position || '', link: (t.links && t.links[0] && t.links[0].link) || null,
});
const toApi = (f) => {
  const b = {};
  if ('title' in f) b.title = f.title;
  if ('notes' in f) b.notes = f.notes;
  if ('due' in f) b.due = f.due ? f.due + 'T00:00:00.000Z' : null;
  if ('done' in f) { b.status = f.done ? 'completed' : 'needsAction'; if (!f.done) b.completed = null; }
  return b;
};

export class Store {
  constructor({ api = null, storage, key = 'gt.data', onChange = () => {}, onRejected = () => {}, lock = (fn) => fn() }) {
    Object.assign(this, { api, storage, key, onChange, onRejected, lock });
    this.rev = 0; this.syncing = false; this.error = null; this.failures = 0;
    this.load();
  }
  load() {
    try { this.state = { ...empty(), ...JSON.parse(this.storage.getItem(this.key)) }; }
    catch { this.state = empty(); }
  }
  save() {
    try { this.storage.setItem(this.key, JSON.stringify(this.state)); this.unsaved = false; }
    catch { this.unsaved = true; this.error = { kind: 'blocked', message: 'This device is out of storage, so changes may be lost on close.' }; }
  }
  reset() { this.state = empty(); this.error = null; this.rev++; this.save(); this.onChange(); }

  // ---- reading
  get lists() { return this.state.lists; }
  get pending() { return this.state.queue.length; }
  tasks(list) { return this.state.tasks[list] || []; }
  all() { return this.lists.flatMap((l) => this.tasks(l.id).map((t) => ({ ...t, list: l.id }))); }
  find(id) {
    for (const l of this.lists) {
      const t = this.tasks(l.id).find((x) => x.id === id);
      if (t) return { ...t, list: l.id };
    }
    return null;
  }
  children(list, id) { return this.tasks(list).filter((t) => t.parent === id); }

  // ---- changing
  enqueue(op) {
    const full = { ...op, id: uid() };
    if (!this.api) return full;
    if (op.type === 'patch') {
      const prev = this.state.queue.find((o) => o.type === 'patch' && o.task === op.task && o.list === op.list && !o.sent);
      if (prev) { Object.assign(prev.fields, op.fields); return prev; }
    }
    this.state.queue.push(full);
    return full;
  }
  commit() {
    this.rev++; this.save(); this.onChange();
    if (this.api) this.schedule(600);
  }
  edit(list, id, fields) {
    const t = this.tasks(list).find((x) => x.id === id);
    if (t) { Object.assign(t, fields); this.enqueue({ type: 'patch', list, task: id, fields: { ...fields } }); }
  }

  addTask(list, { title, notes = '', due = null, parent = null }) {
    const t = { id: uid(), title, notes, due, done: false, completed: null, parent, position: '', link: null };
    let previous = null;
    if (!this.state.tasks[list]) this.state.tasks[list] = [];
    if (parent) { // subtasks go last, top-level tasks go first (as Google does)
      const sib = this.children(list, parent);
      previous = sib.length ? sib[sib.length - 1].id : null;
      this.tasks(list).push(t);
    } else this.tasks(list).unshift(t);
    this.enqueue({ type: 'add', list, task: t.id, parent, previous, fields: { title, notes, due } });
    this.commit();
    return t.id;
  }
  updateTask(id, fields) {
    const t = this.find(id);
    if (!t || !Object.keys(fields).some((k) => t[k] !== fields[k])) return;
    this.edit(t.list, id, fields);
    this.commit();
  }
  /** Completing a task completes its open subtasks. Returns an undo function. */
  setDone(id, done) {
    const t = this.find(id);
    if (!t) return () => {};
    const ids = [id, ...(done ? this.children(t.list, id).filter((c) => !c.done).map((c) => c.id) : [])];
    const apply = (value) => {
      for (const x of ids) {
        const cur = this.find(this.resolve(x));
        if (cur) this.edit(cur.list, cur.id, { done: value, completed: value ? new Date().toISOString() : null });
      }
      this.commit();
    };
    apply(done);
    return () => apply(!done);
  }
  /** Deletion is held back for UNDO_MS so that undo is a true undo. */
  deleteTask(id) {
    const t = this.find(id);
    if (!t) return () => {};
    const gone = new Set([id, ...this.children(t.list, id).map((c) => c.id)]);
    const removed = this.tasks(t.list).map((task, i) => ({ task, i })).filter((x) => gone.has(x.task.id));
    this.state.tasks[t.list] = this.tasks(t.list).filter((x) => !gone.has(x.id));
    const notBefore = Date.now() + UNDO_MS;
    const ops = [...gone].reverse().map((task) => this.enqueue({ type: 'delete', list: t.list, task, notBefore }).id);
    this.commit();
    return () => {
      if (this.state.queue.some((o) => ops.includes(o.id) && o.sent)) return false;
      if (this.api && this.state.queue.filter((o) => ops.includes(o.id)).length < ops.length) return false;
      this.state.queue = this.state.queue.filter((o) => !ops.includes(o.id));
      for (const { task, i } of removed) {
        task.id = this.resolve(task.id);
        if (task.parent) task.parent = this.resolve(task.parent);
        this.tasks(t.list).splice(i, 0, task);
      }
      this.commit();
      return true;
    };
  }
  /** Places a task right after `previous` (null = first) among its siblings. */
  reorder(id, previous) {
    const t = this.find(id);
    if (!t || previous === id) return;
    const arr = this.tasks(t.list);
    const [task] = arr.splice(arr.findIndex((x) => x.id === id), 1);
    const first = arr.findIndex((x) => x.parent === task.parent);
    arr.splice(previous ? arr.findIndex((x) => x.id === previous) + 1 : Math.max(first, 0), 0, task);
    this.enqueue({ type: 'move', list: t.list, task: id, parent: t.parent, previous });
    this.commit();
  }
  moveToList(id, dest) {
    const t = this.find(id);
    if (!t || t.list === dest) return;
    const group = this.tasks(t.list).filter((x) => x.id === id || x.parent === id);
    this.state.tasks[t.list] = this.tasks(t.list).filter((x) => !group.includes(x));
    const task = group.find((x) => x.id === id);
    const kids = group.filter((x) => x !== task);
    task.parent = null;
    this.state.tasks[dest] = [task, ...kids, ...this.tasks(dest)];
    this.enqueue({ type: 'move', list: t.list, task: id, parent: null, previous: null, dest });
    let previous = null;
    for (const k of kids) { // quiet: Google may already have carried it along with its parent
      this.enqueue({ type: 'move', list: t.list, task: k.id, parent: id, previous, dest, quiet: true });
      previous = k.id;
    }
    this.commit();
  }

  addList(title) {
    const id = uid();
    this.lists.push({ id, title });
    this.state.tasks[id] = [];
    this.enqueue({ type: 'addList', list: id, title });
    this.commit();
    return id;
  }
  renameList(id, title) {
    const l = this.lists.find((x) => x.id === id);
    if (!l) return;
    l.title = title;
    this.enqueue({ type: 'renameList', list: id, title });
    this.commit();
  }
  deleteList(id) {
    this.state.lists = this.lists.filter((l) => l.id !== id);
    delete this.state.tasks[id];
    this.state.queue = this.state.queue.filter((o) => o.sent || o.list !== id || o.type === 'addList' || o.dest);
    this.enqueue({ type: 'deleteList', list: id });
    this.commit();
  }

  // ---- syncing
  schedule(ms, pull = false) {
    this.wantPull = this.wantPull || pull;
    const at = Date.now() + ms;
    if (this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => { this.timer = null; this.sync(); }, ms);
  }
  /** Commit held-back deletions now, e.g. because the app is being closed. */
  flushNow() {
    if (!this.pending) return;
    for (const o of this.state.queue) delete o.notBefore;
    this.save();
    this.sync();
  }
  async sync({ pull = false } = {}) {
    this.wantPull = this.wantPull || pull;
    if (!this.api) return;
    if (this.syncing) { this.again = true; return; }
    if (!this.api.ready()) { this.error = { kind: 'auth', message: 'Sign in again to sync' }; this.onChange(); return; }
    this.syncing = true; this.onChange();
    try {
      await this.lock(async () => {
        if (!this.unsaved) this.load(); // another window may have synced meanwhile
        do {
          this.again = false;
          await this.flush();
          if (this.wantPull && !this.pending) await this.pull();
        } while (this.again);
      });
      this.error = null; this.failures = 0;
    } catch (e) {
      this.error = { kind: e.kind || 'blocked', message: e.message };
      if (e.kind === 'retry') this.schedule(Math.min(300000, 5000 * 2 ** this.failures++));
    } finally { this.syncing = false; this.onChange(); }
  }
  async flush() {
    while (this.pending) {
      const op = this.state.queue[0];
      const wait = (op.notBefore || 0) - Date.now();
      if (wait > 0) { this.schedule(wait + 50); return; }
      op.sent = true; this.save();
      let res = null, failed = null;
      try { res = await this.send(op); }
      catch (e) {
        if (e.kind !== 'rejected') throw e;
        const missingOk = op.quiet || op.type === 'delete' || op.type === 'deleteList';
        if (!(missingOk && (e.status === 404 || e.status === 410))) failed = e;
      }
      this.state.queue = this.state.queue.filter((o) => o.id !== op.id);
      if (failed) {
        // Anything built on a refused creation can never succeed either.
        if (op.type === 'add') this.state.queue = this.state.queue.filter((o) => o.task !== op.task && o.parent !== op.task);
        if (op.type === 'addList') this.state.queue = this.state.queue.filter((o) => o.list !== op.list && o.dest !== op.list);
        this.wantPull = true;
        this.onRejected(failed.message);
      } else if (res && res.id) {
        if (op.type === 'addList') this.remap(op.list, res.id);
        else if (op.task && res.id !== op.task) this.remap(op.task, res.id);
      }
      this.save();
    }
  }
  send(op) {
    const a = this.api;
    switch (op.type) {
      case 'add': return a.addTask(op.list, toApi(op.fields), op.parent, op.previous);
      case 'patch': return a.patchTask(op.list, op.task, toApi(op.fields));
      case 'delete': return a.deleteTask(op.list, op.task);
      case 'move': return a.moveTask(op.list, op.task, op);
      case 'addList': return a.addList(op.title);
      case 'renameList': return a.renameList(op.list, op.title);
      case 'deleteList': return a.deleteList(op.list);
    }
  }
  /** Swap a temporary id for Google's everywhere it is referenced. */
  remap(from, to) {
    this.ids = this.ids || new Map();
    this.ids.set(from, to);
    for (const l of this.lists) if (l.id === from) l.id = to;
    if (this.state.tasks[from]) { this.state.tasks[to] = this.state.tasks[from]; delete this.state.tasks[from]; }
    for (const arr of Object.values(this.state.tasks)) for (const t of arr) {
      if (t.id === from) t.id = to;
      if (t.parent === from) t.parent = to;
    }
    for (const o of this.state.queue) for (const k of ['list', 'task', 'parent', 'previous', 'dest']) if (o[k] === from) o[k] = to;
    this.onChange();
  }
  resolve(id) { return (this.ids && this.ids.get(id)) || id; }

  async pull() {
    const rev = this.rev;
    const since = new Date(Date.now() - DONE_DAYS * 864e5).toISOString();
    const lists = (await this.api.lists()).map((l) => ({ id: l.id, title: l.title }));
    const tasks = {};
    await Promise.all(lists.map(async (l) => {
      const [open, done] = await Promise.all([this.api.openTasks(l.id), this.api.doneTasks(l.id, since)]);
      const byId = new Map([...open, ...done].filter((t) => !t.deleted).map((t) => [t.id, fromApi(t)]));
      tasks[l.id] = [...byId.values()].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
    }));
    if (rev !== this.rev) { this.again = true; return; } // edited meanwhile: send that first, then refetch
    Object.assign(this.state, { lists, tasks, syncedAt: Date.now() });
    this.wantPull = false;
    this.save();
  }
}
