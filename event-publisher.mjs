import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { once } from 'node:events';

const limit = 4096;
const idOK = id => typeof id === 'string' && id.trim().length > 0 && id.length <= 256 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(id);
const label = value => String(typeof value === 'string' ? value : '')
  .replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, ' ').trim().slice(0, 96).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
const line = data => JSON.stringify(data) + '\n';

async function listen(server, path) {
  server.listen(path);
  await once(server, 'listening');
  server.unref();
}

async function clearStale(path, uid) {
  const stat = await lstat(path, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isSocket() || stat.uid !== BigInt(uid)) throw Error('Unsafe socket');
  const probe = createConnection(path);
  probe.setTimeout(500, () => probe.destroy(Error('Timeout')));
  try {
    await once(probe, 'connect');
    throw Error('Already listening');
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
  } finally {
    probe.destroy();
  }
  const current = await lstat(path, { bigint: true });
  if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeNs !== stat.ctimeNs) throw Error('Socket changed');
  await unlink(path);
}

export async function startPublisher(runtime = process.env.XDG_RUNTIME_DIR) {
  if (process.platform !== 'linux' || !runtime || !isAbsolute(runtime)) return null;
  const publisher = randomUUID(), ring = [], clients = new Set(), listeners = new Set();
  let seq = 0;
  const guard = createServer(socket => socket.destroy());
  const server = createServer(socket => {
    clients.add(socket);
    socket.unref();
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { clients.delete(socket); listeners.delete(socket); });
    const timer = setTimeout(() => socket.destroy(), 3000).unref();
    socket.on('close', () => clearTimeout(timer));
    let input = Buffer.alloc(0);
    socket.on('data', chunk => {
      if (listeners.has(socket) || input.length + chunk.length > limit) return socket.destroy();
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf(10);
      if (end < 0 && input.length < limit) return;
      if (end !== input.length - 1) return socket.destroy();
      let msg;
      try { msg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input)); }
      catch { return socket.destroy(); }
      if (msg?.v !== 1 || msg.type !== 'listen' || !Number.isSafeInteger(msg.after) || msg.after < 0 ||
          !(msg.publisher === null ? msg.after === 0 : idOK(msg.publisher))) return socket.destroy();
      clearTimeout(timer);
      const baseline = msg.publisher === publisher && msg.after >= seq - ring.length && msg.after <= seq ? msg.after : seq;
      const replay = ring.slice(ring.length - (seq - baseline));
      // A single bounded replay may exceed the stream high water mark. Never
      // enqueue another frame until it drains; a slow reader can reconnect.
      socket.write(line({ v: 1, type: 'ready', publisher, seq: baseline }) + replay.join(''));
      listeners.add(socket);
    });
  });
  server.maxConnections = guard.maxConnections = 32;
  const stop = s => new Promise(resolve => s.close(() => resolve()));
  async function close() {
    for (const socket of clients) socket.destroy();
    if (server.listening) await stop(server);
    if (guard.listening) await stop(guard);
  }
  server.on('error', () => void close());
  guard.on('error', () => void close());
  try {
    const uid = process.getuid();
    const dir = join(runtime, 'terminal-opencode-dashboard'), path = join(dir, 'events.sock');
    if (Buffer.byteLength(path) > 107) return null;
    for (const name of [runtime, dir]) {
      if (name === dir) await mkdir(dir, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      const stat = await lstat(name);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) return null;
      // Linux releases abstract names on process death, even after SIGKILL.
      if (name === dir) await listen(guard, `\0terminal-opencode-dashboard-${uid}-${stat.dev}-${stat.ino}`);
    }
    await clearStale(path, uid);
    await listen(server, path);
    await chmod(path, 0o600);
  } catch {
    await close();
    return null;
  }
  function publish({ at, sessionID, projectID, projectLabel, sessionLabel, backgroundRunning }) {
    if (!server.listening || !idOK(sessionID) || !idOK(projectID) || !Number.isSafeInteger(at) || at < 0) return;
    const frame = line({ v: 1, type: 'session.finished', publisher, seq: seq + 1, at, sessionID, projectID,
      projectLabel: label(projectLabel) || label(projectID), sessionLabel: label(sessionLabel) || label(sessionID),
      backgroundRunning: Boolean(backgroundRunning) });
    if (Buffer.byteLength(frame) > limit) return;
    seq++;
    ring.push(frame);
    if (ring.length > 128) ring.shift();
    for (const socket of listeners) {
      if (socket.writableNeedDrain || !socket.writable) socket.destroy();
      else socket.write(frame);
    }
  }
  return { publish, close };
}
