// Thin Google Tasks REST client. `kind` on errors tells the store what to do:
//   auth     - sign in again      retry - try later, keep the change
//   blocked  - setup problem      rejected - Google refused this one change
const BASE = 'https://tasks.googleapis.com/tasks/v1';

export class ApiError extends Error {
  constructor(kind, message, status) { super(message); this.kind = kind; this.status = status; }
}

export function classify(status, reason = '') {
  if (status === 401) return 'auth';
  if (status === 429 || status >= 500 || /rateLimit|quota/i.test(reason)) return 'retry';
  if (status === 403 && /accessNotConfigured|insufficient|SERVICE_DISABLED/i.test(reason)) return 'blocked';
  return 'rejected';
}

export class Api {
  constructor({ getToken, onExpired = () => {}, fetch: f = (...a) => fetch(...a) }) { this.getToken = getToken; this.onExpired = onExpired; this.fetch = f; }
  ready() { return Boolean(this.getToken()); }

  async call(method, path, { query, body } = {}) {
    const tok = this.getToken();
    if (!tok) throw new ApiError('auth', 'Signed out', 401);
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) if (v != null) q.set(k, v);
    let res;
    try {
      res = await this.fetch(`${BASE}${path}${q.toString() ? '?' + q : ''}`, {
        method,
        headers: { Authorization: 'Bearer ' + tok, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
    } catch { throw new ApiError('retry', 'No connection', 0); }
    if (res.status === 401) this.onExpired();
    if (res.ok) return res.status === 204 ? null : res.json();
    const err = (await res.json().catch(() => ({}))).error || {};
    const reason = [err.status, ...(err.errors || []).map((e) => e.reason)].join(' ');
    throw new ApiError(classify(res.status, reason), err.message || 'HTTP ' + res.status, res.status);
  }

  async all(path, query) {
    const items = [];
    let pageToken;
    do {
      const r = await this.call('GET', path, { query: { maxResults: 100, ...query, pageToken } });
      items.push(...(r.items || []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return items;
  }

  lists() { return this.all('/users/@me/lists'); }
  addList(title) { return this.call('POST', '/users/@me/lists', { body: { title } }); }
  renameList(id, title) { return this.call('PATCH', '/users/@me/lists/' + enc(id), { body: { title } }); }
  deleteList(id) { return this.call('DELETE', '/users/@me/lists/' + enc(id)); }

  openTasks(list) { return this.all(`/lists/${enc(list)}/tasks`, { showCompleted: false, showAssigned: true }); }
  doneTasks(list, since) {
    return this.all(`/lists/${enc(list)}/tasks`,
      { showCompleted: true, showHidden: true, showAssigned: true, completedMin: since });
  }
  addTask(list, body, parent, previous) {
    return this.call('POST', `/lists/${enc(list)}/tasks`, { query: { parent, previous }, body });
  }
  patchTask(list, id, body) { return this.call('PATCH', `/lists/${enc(list)}/tasks/${enc(id)}`, { body }); }
  deleteTask(list, id) { return this.call('DELETE', `/lists/${enc(list)}/tasks/${enc(id)}`); }
  moveTask(list, id, { parent, previous, dest }) {
    return this.call('POST', `/lists/${enc(list)}/tasks/${enc(id)}/move`,
      { query: { parent, previous, destinationTasklist: dest } });
  }
}
const enc = encodeURIComponent;
