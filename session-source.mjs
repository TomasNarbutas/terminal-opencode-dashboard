import { setTimeout as delay } from 'node:timers/promises';
import { createContextUsage, usageEvents } from './context-usage.mjs';

const transitions = new Map([
  ['session.execution.started', true],
  ['session.execution.succeeded', false],
  ['session.execution.failed', false],
  ['session.execution.interrupted', false],
  ['session.idle', false],
]);
const listEvents = new Set([
  'session.created', 'session.deleted', 'session.renamed', 'session.forked',
]);
const ACTIVE_CHECK_MS = 2_000;
const eventPath = `/api/event?${new URLSearchParams(
  [...transitions.keys(), ...listEvents, ...usageEvents].map(type => ['types', type]),
)}`;

class RequestError extends Error {}
function authentication(password) {
  return password
    ? { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } : {};
}

async function request(origin, auth, path, accept, signal, method = 'GET', body) {
  const response = await fetch(new URL(path, origin), {
    headers: { Accept: accept, ...auth, ...(body && { 'Content-Type': 'application/json' }) },
    signal, redirect: 'error', method, body,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new RequestError(response.status === 401 ? 'Authentication required or rejected' : `HTTP ${response.status}`);
  }
  return response;
}

function validSessionID(id) {
  return typeof id === 'string' && id.trim() !== '' && id !== '.' && id !== '..' && id.isWellFormed();
}

export async function mutateSession({ origin, password }, { type, id, title }, signal) {
  if (!validSessionID(id)) {
    throw new Error('Invalid session ID');
  }
  let path = `/api/session/${encodeURIComponent(id)}`;
  let method, body;
  switch (type) {
    case 'rename':
      if (typeof title !== 'string') throw new Error('Invalid title');
      method = 'PATCH';
      body = JSON.stringify({ title });
      break;
    case 'delete':
      method = 'DELETE';
      break;
    case 'compact':
    case 'fork':
      method = 'POST';
      path += `/${type}`;
      body = '{}';
      break;
    default:
      throw new Error('Invalid session action');
  }
  const timeout = AbortSignal.timeout(10_000);
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' || !/^(127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)) {
      throw new RequestError('Expected a loopback server');
    }
    const response = await request(url, authentication(password), path, 'application/json',
      signal ? AbortSignal.any([signal, timeout]) : timeout, method, body);
    if (type === 'fork') {
      const newID = (await response.json())?.data?.id;
      if (!validSessionID(newID) || newID === id) throw new RequestError('Invalid fork response');
      return newID;
    }
    await response.body?.cancel();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if (type === 'fork' && error instanceof SyntaxError) throw new Error('Invalid fork response');
    throw new Error(signal?.aborted ? 'Request cancelled'
      : timeout.aborted ? 'Request timed out' : 'Network request failed');
  }
}
class SnapshotError extends Error {
  constructor(endpoint, reason) {
    super(`${endpoint}: ${reason}`);
  }
}

async function json(request, endpoint, signal, query = '') {
  const timeout = AbortSignal.timeout(10_000);
  let response;
  try {
    response = await request(endpoint + query, 'application/json', AbortSignal.any([signal, timeout]));
  } catch (error) {
    throw new SnapshotError(endpoint, error instanceof RequestError ? error.message
      : timeout.aborted ? 'request timed out' : 'network request failed');
  }
  try {
    return await response.json();
  } catch (error) {
    throw new SnapshotError(endpoint, timeout.aborted ? 'response timed out'
      : error instanceof SyntaxError ? 'invalid JSON' : 'response read failed');
  }
}

async function sessionList(request, signal) {
  const sessions = new Map();
  const cursors = new Set();
  const listPath = '/api/session';
  let next;
  do {
    const page = await json(request, listPath, signal, next ? `?${new URLSearchParams({ cursor: next })}` : '');
    if (!Array.isArray(page?.data)) throw new SnapshotError(listPath, 'invalid session list');
    for (const row of page.data) {
      if (typeof row?.id !== 'string' || !row.id || ('title' in row && typeof row.title !== 'string')
          || ('parentID' in row && (typeof row.parentID !== 'string' || !row.parentID))
          || !Number.isFinite(row.time?.created) || !Number.isFinite(row.time?.updated)) {
        throw new SnapshotError(listPath, 'invalid session row');
      }
      const forkOf = row.fork?.sessionID;
      sessions.set(row.id, {
        projectID: row.projectID, directory: row.location?.directory,
        title: row.title ?? '', parentID: row.parentID,
        ...(validSessionID(forkOf) && forkOf !== row.id && { forkOf }),
        revert: row.revert,
        created: row.time.created, updated: row.time.updated,
        busy: row.time.busy, idle: row.time.idle,
      });
    }
    next = page.cursor?.next;
    if (next != null && (typeof next !== 'string' || !next || cursors.has(next))) {
      throw new SnapshotError(listPath, 'invalid session cursor');
    }
    cursors.add(next);
  } while (next);
  return sessions;
}

async function activeSessions(request, signal) {
  const activePath = '/api/session/active';
  const data = (await json(request, activePath, signal))?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SnapshotError(activePath, 'invalid active sessions');
  const running = new Set();
  for (const [id, value] of Object.entries(data)) {
    if (value?.type !== 'running') throw new SnapshotError(activePath, 'invalid active state');
    running.add(id);
  }
  return running;
}

// Normalize all SSE newline forms, including CRLF split across chunks.
async function readEvents(body, onBytes, onEvent) {
  const decoder = new TextDecoder();
  let pending = '', data = [], size = 0, skipLF = false, eventName = '';
  for await (const chunk of body) {
    onBytes();
    let text = decoder.decode(chunk, { stream: true });
    if (!text) continue;
    if (skipLF && text.startsWith('\n')) text = text.slice(1);
    skipLF = text.endsWith('\r');
    const lines = (pending + text.replace(/\r\n?/g, '\n')).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (line === '') {
        if (eventName === 'effect/http-api/stream/failure') throw new Error('Server event stream failed');
        if (data.length) onEvent(JSON.parse(data.join('\n')));
        data = [];
        size = 0;
        eventName = '';
      } else if (line === 'event' || line.startsWith('event:')) {
        eventName = line.slice(6).replace(/^ /, '');
      } else if (line === 'data' || line.startsWith('data:')) {
        const value = line.slice(5).replace(/^ /, '');
        size += value.length + 1;
        if (size > 1024 * 1024) throw new Error('Oversized event');
        data.push(value);
      }
    }
    if (pending.length > 1024 * 1024) throw new Error('Oversized event line');
  }
  throw new Error('Event stream closed');
}

function apply(running, id, active) {
  if (active) running.add(id);
  else running.delete(id);
}

async function connect(request, stop, update, observe, metadataInterval) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, stop]);
  const usage = createContextUsage(id => json(request,
    `/api/session/${encodeURIComponent(id)}/message`, signal, '?order=desc&limit=8'), signal);
  let view;
  let nextMetadata = Infinity;
  let timer, interval, connected = false, refreshTask, listDirty = false, activeDirty = false, overlay;
  const lookedUp = new Set();
  let failure = 'disconnected';
  const abort = reason => {
    failure = reason;
    controller.abort();
  };
  const watch = ms => {
    clearTimeout(timer);
    timer = setTimeout(() => abort('event stream timed out'), ms);
  };
  function checkUnknown(id, sessions) {
    if (sessions.has(id) || lookedUp.has(id)) return;
    lookedUp.add(id);
    listDirty = true;
  }
  function refresh(list = false) {
    if (list) listDirty = true;
    if (refreshTask || signal.aborted) return;
    refreshTask = (async () => {
      while ((listDirty || activeDirty) && !signal.aborted) {
        const reloadList = listDirty;
        listDirty = activeDirty = false;
        const revision = usage.revision;
        const sessions = reloadList ? await sessionList(request, signal) : view.sessions;
        if (signal.aborted) return;
        if (reloadList && metadataInterval) nextMetadata = Date.now() + metadataInterval;
        // List invalidations arriving during pagination need another list.
        if (listDirty) continue;
        // Only overlay events concurrent with the active read, not earlier
        // events that the newer active snapshot has already superseded.
        overlay = new Map();
        const running = await activeSessions(request, signal);
        if (signal.aborted) return;
        for (const [id, active] of overlay) apply(running, id, active);
        overlay = undefined;
        if (listDirty) continue;
        for (const id of lookedUp) {
          if (!running.has(id) || sessions.has(id)) lookedUp.delete(id);
        }
        for (const id of running) checkUnknown(id, sessions);
        if (reloadList) usage.sync(sessions, revision);
        view = { sessions, running, contextTokens: usage.contextTokens, refreshSessions: () => refresh(true) };
        update('', view);
      }
    })().catch(error => {
      if (!signal.aborted) abort(error instanceof SnapshotError ? error.message : 'snapshot unavailable');
    }).finally(() => {
      refreshTask = undefined;
      if ((listDirty || activeDirty) && !signal.aborted) refresh();
    });
  }
  try {
    watch(10_000);
    const response = await request(eventPath, 'text/event-stream', signal);
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
      await response.body?.cancel();
      throw new Error('Not an event stream');
    }
    await readEvents(response.body, () => { if (connected) watch(60_000); }, event => {
      if (event.type === 'server.connected' && !connected) {
        connected = true;
        watch(60_000);
        update('refreshing');
        refresh(true);
        interval = setInterval(() => {
          if (!refreshTask) {
            activeDirty = true;
            refresh(Date.now() >= nextMetadata);
          }
        }, ACTIVE_CHECK_MS);
      } else if (connected && transitions.has(event.type)) {
        const id = event.data?.sessionID ?? event.durable?.aggregateID;
        if (typeof id !== 'string' || !id) throw new Error('Invalid session event');
        const active = transitions.get(event.type);
        overlay?.set(id, active);
        observe(id);
        if (view) {
          apply(view.running, id, active);
          update('', view);
        }
        // A transition can precede the corresponding list event, including
        // an idle/finish for a session created by a different runtime.
        if (!view?.sessions.has(id)) refresh(true);
      } else if (connected && listEvents.has(event.type)) {
        refresh(true);
      } else if (connected && usageEvents.has(event.type)) {
        usage.event(event);
      }
    });
  } catch (error) {
    if (!signal.aborted && error.message === 'Authentication required or rejected') failure = error.message;
  } finally {
    clearTimeout(timer);
    clearInterval(interval);
    controller.abort();
    if (!stop.aborted) update(failure);
  }
}

export async function runSessionSource({ origin, password }, { signal, update, observe, metadataInterval }) {
  const send = request.bind(null, origin, authentication(password));
  while (!signal.aborted) {
    await connect(send, signal, update, observe, metadataInterval);
    if (!signal.aborted) await delay(1_000, undefined, { signal }).catch(() => {});
  }
}
