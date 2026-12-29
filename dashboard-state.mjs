import { basename } from 'node:path';

export function localMidnight(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function nextLocalMidnight(now) {
  const date = new Date(localMidnight(now));
  date.setDate(date.getDate() + 1);
  return date.getTime();
}

// Keep genealogy intact. Cache resolved roots (including missing parents and
// cycles) so a deep subtree does not require walking each ancestor repeatedly.
function rootLookup(sessions) {
  const cache = new Map();
  return id => {
    const path = new Set();
    let root;
    while (sessions.has(id) && !path.has(id)) {
      if (cache.has(id)) {
        root = cache.get(id);
        break;
      }
      path.add(id);
      const { parentID } = sessions.get(id);
      if (!parentID) {
        root = id;
        break;
      }
      id = parentID;
    }
    for (const visited of path) cache.set(visited, root);
    return root;
  };
}

const group = { running: 0, unknown: 1, finished: 2, idle: 3 };
export const favoriteSection = 'Favorite';
const directoryGroup = row => row.directory ?? 'Unknown directory';
// View-only key. Saved state and all session operations use the real id.
const favoritePrefix = '\0favorite:';
export const favoriteKey = id => favoritePrefix + id;
export const sessionId = key => key.startsWith(favoritePrefix) ? key.slice(favoritePrefix.length) : key;

// Keep untouched forks with their source without freezing the rest of the
// section into a manual order. Running and finished rows keep their priority.
function placeForks(members, states, confirmed) {
  if (!members.some(row => confirmed.has(row.id) || states.get(row.id)?.forkOf)) return members;
  const children = new Map(), ids = new Set(members.map(row => row.id));
  const roots = [];
  for (const row of members) {
    const source = confirmed.get(row.id) ?? states.get(row.id)?.forkOf;
    if (!source || !ids.has(source) || row.status !== 'idle' || row.work?.running) {
      roots.push(row);
      continue;
    }
    if (!children.has(source)) children.set(source, []);
    children.get(source).push(row);
  }
  if (!children.size) return members;
  for (const siblings of children.values()) {
    siblings.sort((a, b) => states.get(b.id).created - states.get(a.id).created);
  }
  const stack = roots.reverse(), ordered = [];
  while (stack.length) {
    const row = stack.pop();
    ordered.push(row);
    const forks = children.get(row.id);
    if (forks) for (let i = forks.length - 1; i >= 0; i--) stack.push(forks[i]);
  }
  // Malformed ancestry must never make a row disappear.
  return ordered.length === members.length ? ordered : members;
}

export function groupRows(rows, orders = new Map()) {
  const groups = new Map();
  function append(key, row) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const row of rows) {
    append(directoryGroup(row), row);
    if (row.favorite) append(favoriteSection, row);
  }
  for (const [key, members] of groups) {
    if (!orders.has(key)) continue;
    const ranks = new Map(orders.get(key).map((id, i) => [id, i]));
    const rank = row => ranks.get(row.id) ?? ranks.size;
    members.sort((a, b) => rank(a) - rank(b));
  }
  return groups;
}

export function createDashboardState(onFinished, saved = {}) {
  const states = new Map();
  const confirmedForks = new Map();
  const favorites = new Set(saved.favorites), sessionOrders = new Map(saved.sessionOrders);
  const hidden = new Set(saved.hidden), aliases = new Map(saved.aliases), observed = new Map();
  let sequence = 0;
  return {
    observe(id, now = Date.now()) {
      observed.set(id, now);
    },
    sync({ sessions, running, unknown = [], completed = [], work = [], staleSessions = [], freezeUntracked = false }, now = Date.now()) {
      const start = localMidnight(now);
      const rootOf = rootLookup(sessions);
      const activeRoots = new Set();
      const unknownRoots = new Set();
      const completedRoots = new Set();
      const activity = new Map();
      const workByRoot = new Map(), staleRoots = new Set();
      for (const id of staleSessions) staleRoots.add(rootOf(id));
      for (const job of work) {
        const root = rootOf(job.origin);
        if (root === undefined) continue;
        const entry = workByRoot.get(root) ?? { counts: {}, time: -Infinity };
        entry.counts[job.status] = (entry.counts[job.status] ?? 0) + 1;
        entry.time = Math.max(entry.time, job.time);
        workByRoot.set(root, entry);
      }
      for (const id of running) {
        const root = rootOf(id);
        if (root !== undefined) activeRoots.add(root);
      }
      for (const id of unknown) {
        const root = rootOf(id);
        if (root !== undefined) unknownRoots.add(root);
      }
      for (const id of completed) {
        const root = rootOf(id);
        if (root !== undefined) completedRoots.add(root);
      }
      for (const [id, session] of sessions) {
        const root = rootOf(id);
        if (root === undefined) continue;
        activity.set(root, Math.max(activity.get(root) ?? -Infinity,
          session.created, session.updated, observed.get(id) ?? -Infinity,
          Number.isFinite(session.busy) ? session.busy : -Infinity,
          Number.isFinite(session.idle) ? session.idle : -Infinity));
      }
      for (const [id, time] of observed) {
        if (time < start) observed.delete(id);
      }
      for (const id of states.keys()) {
        if (freezeUntracked && !states.get(id).work) continue;
        if (!sessions.has(id) || sessions.get(id).parentID) states.delete(id);
      }
      const revision = ++sequence;
      for (const [id, session] of sessions) {
        if (session.parentID) continue;
        const previous = states.get(id);
        const tracked = workByRoot.get(id);
        if (freezeUntracked && !tracked && !previous?.work) continue;
        const status = activeRoots.has(id) ? 'running'
          : unknownRoots.has(id) || (tracked && staleRoots.has(id)) ? 'unknown'
          : previous && (previous.status === 'unknown' ? completedRoots.has(id) : previous.status !== 'idle')
            ? 'finished' : 'idle';
        const changed = status !== previous?.status;
        const seen = changed && status !== 'idle' ? now : previous?.seen ?? -Infinity;
        const recent = Math.max(activity.get(id), seen, tracked?.time ?? -Infinity);
        const entry = !previous || changed;
        states.set(id, {
          title: session.title,
          created: session.created,
          forkOf: session.forkOf,
          directory: !session.ambiguous && typeof session.directory === 'string'
            && session.directory.startsWith('/') && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(session.directory)
            ? session.directory : undefined,
          projectID: session.ambiguous || staleRoots.has(id) || unknownRoots.has(id) ? undefined : session.projectID,
          status,
          work: tracked?.counts,
          seen,
          rank: entry ? (changed && status !== 'idle' ? now : Math.min(recent, now)) : previous.rank,
          revision: entry ? revision : previous.revision,
        });
        if (onFinished && previous?.status === 'running' && status === 'finished'
            && !hidden.has(id) && previous.projectID && previous.projectID === states.get(id).projectID) {
          onFinished({
            at: now, sessionID: id, projectID: previous.projectID,
            projectLabel: typeof session.directory === 'string' ? basename(session.directory) : '',
            sessionLabel: aliases.get(id) ?? session.title,
            backgroundRunning: Boolean(tracked?.counts.running),
          });
        }
      }
    },
    rows() {
      return [...states]
        .filter(([id]) => !hidden.has(id))
        .sort(([, a], [, b]) => (a.work?.running ? 0 : group[a.status]) - (b.work?.running ? 0 : group[b.status])
          || b.rank - a.rank || b.revision - a.revision)
        .map(([id, state]) => ({ id, title: aliases.get(id) ?? state.title, status: state.status,
          ...(favorites.has(id) ? { favorite: true } : {}),
          ...(state.directory ? { directory: state.directory } : {}),
          ...(state.work ? { work: state.work } : {}) }));
    },
    groups(rows) {
      const groups = groupRows(rows, sessionOrders);
      for (const [section, members] of groups) {
        if (!sessionOrders.has(section)) groups.set(section, placeForks(members, states, confirmedForks));
      }
      return groups;
    },
    view() {
      return { hidden: [...hidden], aliases: [...aliases], favorites: [...favorites],
        sessionOrders: [...sessionOrders].map(([key, ids]) => [key, [...ids]]) };
    },
    action({ type, id, delta, forkId }, now = Date.now()) {
      if (type === 'reset') {
        hidden.clear();
        aliases.clear();
        sessionOrders.clear();
        return;
      }
      const inFavorite = typeof id === 'string' && id.startsWith(favoritePrefix);
      if (inFavorite) id = sessionId(id);
      // The server's deletion event can arrive before the HTTP response.
      if (type === 'deleted') {
        states.delete(id);
        confirmedForks.delete(id);
        favorites.delete(id);
        hidden.delete(id);
        aliases.delete(id);
        for (const [section, ids] of sessionOrders) {
          if (ids.includes(id)) sessionOrders.set(section, ids.filter(member => member !== id));
        }
        return;
      }
      if (type === 'renamed') {
        aliases.delete(id);
        return;
      }
      const state = states.get(id);
      if (!state || hidden.has(id)) return;
      if (type === 'forked') {
        // The list event can arrive before or after the HTTP response.
        confirmedForks.set(forkId, id);
        const sections = [directoryGroup(state)];
        if (inFavorite && favorites.has(id)) {
          favorites.add(forkId);
          sections.push(favoriteSection);
        }
        for (const section of sections) {
          const order = sessionOrders.get(section);
          if (!order) continue;
          const ids = order.filter(member => member !== forkId);
          if (!ids.includes(id)) {
            const known = new Set(ids);
            for (const member of this.groups(this.rows()).get(section) ?? []) {
              if (!known.has(member.id) && member.id !== forkId) ids.push(member.id);
            }
          }
          ids.splice(ids.indexOf(id) + 1, 0, forkId);
          sessionOrders.set(section, ids);
        }
        return;
      }
      if (type === 'favorite' && !favorites.delete(id)) favorites.add(id);
      if (type === 'move-session' && Number.isInteger(delta)) {
        const key = inFavorite ? favoriteSection : directoryGroup(state);
        const ids = (this.groups(this.rows(now)).get(key) ?? []).map(row => row.id);
        const from = ids.indexOf(id);
        const to = Math.max(0, Math.min(ids.length - 1, from + delta));
        if (from < 0 || from === to) return;
        ids.splice(from, 1);
        ids.splice(to, 0, id);
        sessionOrders.set(key, ids);
      }
      if (type === 'hide') hidden.add(id);
      if (type === 'acknowledge' && state.status === 'finished' && !state.work?.running) {
        state.status = 'idle';
        state.rank = now;
        state.revision = ++sequence;
      }
    },
  };
}
