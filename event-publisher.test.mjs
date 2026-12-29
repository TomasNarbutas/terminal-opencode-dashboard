import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { createDashboardState } from './dashboard-state.mjs';
import { startPublisher } from './event-publisher.mjs';

async function fixture(t) {
  const runtime = await mkdtemp(join(tmpdir(), 'dashboard-'));
  const path = join(runtime, 'terminal-opencode-dashboard', 'events.sock');
  const sockets = [], servers = [];
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    for (const server of servers) await server.close();
    await rm(runtime, { recursive: true });
  });
  async function start() {
    const server = await startPublisher(runtime);
    assert.ok(server);
    servers.push(server);
    return server;
  }
  function connect(publisher = null, after = 0) {
    const socket = createConnection(path);
    sockets.push(socket);
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(JSON.stringify({ v: 1, type: 'listen', publisher, after }) + '\n');
    return async () => JSON.parse((await lines.next()).value);
  }
  return { runtime, path, start, connect };
}

test('private singleton, stale socket recovery and non-socket refusal', async t => {
  const { runtime, path, start } = await fixture(t);
  const server = await start();
  assert.equal((await stat(join(path, '..'))).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await startPublisher(runtime), null);
  await server.close();
  execFileSync(process.execPath, ['-e', `require('node:net').createServer().listen(process.argv[1], () => process.exit())`, path]);
  await (await start()).close();
  await writeFile(path, 'keep');
  assert.equal(await startPublisher(runtime), null);
  assert.equal(await readFile(path, 'utf8'), 'keep');
});

test('live baseline, replay window, overflow, epoch mismatch and bounded framing', { timeout: 5000 }, async t => {
  const { start, path, connect } = await fixture(t);
  const { publish } = await start();
  const event = { at: 1, sessionID: 'root', projectID: 'p', projectLabel: 'a\nb', sessionLabel: 'x'.repeat(200) };
  publish({ ...event, sessionID: 'bad\0' });
  publish(event);
  const live = connect();
  const ready = await live();
  assert.equal(ready.seq, 1);
  for (let i = 0; i < 128; i++) publish(event);
  const replay = connect(ready.publisher, 1);
  assert.deepEqual(await replay(), ready);
  for (let seq = 2; seq <= 129; seq++) {
    const frame = await replay();
    assert.deepEqual(frame, await live());
    assert.equal(frame.seq, seq);
    assert.equal(frame.sessionLabel.length, 96);
    assert.equal(frame.projectLabel, 'a b');
  }
  assert.equal((await connect(ready.publisher, 0)()).seq, 129);
  assert.equal((await connect('old', 1)()).seq, 129);
  const bad = createConnection(path);
  bad.write('x'.repeat(4096));
  await once(bad, 'close');
});

test('root directory and blank title fall back to IDs; line separators never enter replay', { timeout: 5000 }, async t => {
  const { start, connect } = await fixture(t);
  const { publish } = await start();
  const { publisher } = await connect()();
  publish({ at: 1, sessionID: 'a\u2028b', projectID: 'p' });
  publish({ at: 1, sessionID: 's', projectID: 'a\u2029b' });
  const state = createDashboardState(publish);
  const sessions = new Map([['s', { directory: '/', projectID: 'p', title: '\t\u200b', created: 1, updated: 1 }]]);
  state.sync({ sessions, running: ['s'] });
  state.sync({ sessions, running: [] });
  const replay = connect(publisher, 0);
  assert.equal((await replay()).seq, 0);
  const frame = await replay();
  assert.equal(frame.seq, 1);
  assert.equal(frame.projectLabel, 'p');
  assert.equal(frame.sessionLabel, 's');
  assert.equal((await connect()()).seq, 1);
});

test('merged root completion only; running tracked work is separate', () => {
  const events = [], state = createDashboardState(event => events.push(event));
  const root = { title: 'root', directory: '/a/b', projectID: 'p', created: 1, updated: 1 };
  const sessions = new Map([['r', root], ['c', { ...root, parentID: 'r' }]]);
  const sync = (running = [], extra = {}) => state.sync({ sessions, running, ...extra }, 100);
  sync(); sync(['c', 'r']); sync(['c']);
  sync([], { work: [{ origin: 'c', status: 'running', time: 99 }] });
  sync(); state.action({ type: 'acknowledge', id: 'r' }); sync();
  sync(['c']); sync([], { unknown: ['c'] }); sync([], { completed: ['c'] });
  sync(['r']); sync([], { staleSessions: ['c'] });
  sync(['r']); root.ambiguous = true; sync(); root.ambiguous = false;
  sync(['r']); state.action({ type: 'hide', id: 'r' }); sync();
  assert.deepEqual(events, [{ at: 100, sessionID: 'r', projectID: 'p', projectLabel: 'b', sessionLabel: 'root', backgroundRunning: true }]);
});
