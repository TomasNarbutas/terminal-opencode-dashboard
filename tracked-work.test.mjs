import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { createDashboardState, nextLocalMidnight } from './dashboard-state.mjs';

const run = promisify(execFile);
const here = path => fileURLToPath(new URL(path, import.meta.url));
async function until(read, predicate) {
  for (let i = 0; i < 160; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for fixture state');
}
const json = async path => {
  try { return JSON.parse(await readFile(path)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};

test('real launcher and dashboard, with isolated state and a read-only fake OpenCode server', { timeout: 30_000 }, async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dashboard-work-'));
  const env = { ...process.env, XDG_STATE_HOME: tmp, XDG_RUNTIME_DIR: tmp, NO_COLOR: '1', OPENCODE_PASSWORD: '' };
  const title = 'Root ' + 'long title '.repeat(15);
  const time = { created: Date.now(), updated: Date.now() };
  let active = true, available = true;
  const requests = [], streams = new Set(), gates = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    requests.push(`${req.method} ${path}`);
    if (!available) { res.writeHead(503).end(); return; }
    if (path === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      streams.add(res);
      res.on('close', () => streams.delete(res));
      res.write('data: {"type":"server.connected"}\n\n');
    } else {
      const data = path === '/api/session/active' ? active ? { child: { type: 'running' } } : {} : [
        { id: 'root', title, time }, { id: 'child', title: 'Child', parentID: 'root', time },
      ];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data }));
    }
  });
  let view, output = '';
  const expectFrame = regex => until(() => output.split('OpenCode sessions').at(-1)
    .split('\n').find(line => line.trimStart().startsWith('[background'))?.trimStart(),
    line => regex.test(line) && / {2,}-$/.test(line));
  const track = async (id, program, ...args) => {
    // Both the launcher and its invoking shell exit before this returns.
    const { stdout } = await run('/bin/sh', ['-c', '"$@"; rc=$?; exit "$rc"', 'fixture',
      here('./dashboard'), 'track', id, '--', program, ...args], { env, timeout: 3000 });
    const dir = stdout.trim().match(/^Tracked work registered: (.+)$/)?.[1];
    assert.ok(dir?.startsWith(join(tmp, 'terminal-opencode-dashboard', 'jobs', 'job-')));
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    for (const file of ['job.json', 'output.log']) assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
    return dir;
  };
  const end = dir => until(() => json(join(dir, 'exit.json')), Boolean);
  try {
    const gate = join(tmp, 'release');
    gates.push(gate);
    const running = await track('child', '/bin/sh', '-c',
      'echo attached; for i in $(seq 1 200); do [ ! -f "$1" ] || exit 0; sleep .1; done; exit 99',
      'fixture', gate);
    const record = await json(join(running, 'job.json'));
    assert.equal(record.origin, 'child');
    assert.match(record.ticks, /^\d+$/);
    assert.ok(record.bootId);
    assert.equal(await until(() => readFile(join(running, 'output.log'), 'utf8'), Boolean), 'attached\n');
    assert.equal(await json(join(running, 'exit.json')), undefined);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    view = spawn(process.execPath, [here('./dashboard.mjs'), `http://127.0.0.1:${server.address().port}`], { env });
    view.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    await expectFrame(/^\[background running\] \[agent running\] Root/);
    active = false;
    await expectFrame(/^\[background running\] \[agent idle\] Root/);
    assert.doesNotMatch(output, /\[finished\].*background running/);

    // Simulate PID reuse by pairing the still-live fixture PID with wrong start ticks.
    await writeFile(join(running, 'job.json'), JSON.stringify({ ...record, ticks: String(BigInt(record.ticks) + 1n) }));
    await expectFrame(/^\[background unknown\] .*Root/);
    await writeFile(join(running, 'job.json'), JSON.stringify(record));
    await expectFrame(/^\[background running\] \[agent idle\] Root/);

    await writeFile(gate, '');
    assert.equal((await end(running)).code, 0);
    await expectFrame(/^\[background success\] .*Root/);
    // Simulate loss of completion evidence after exit, independently of mismatch.
    await rm(join(running, 'exit.json'));
    await expectFrame(/^\[background unknown\] .*Root/);

    const fastOk = await track('root', 'true');
    const fastFail = await track('child', '/bin/sh', '-c', 'echo fail >&2; exit 7');
    assert.equal((await end(fastOk)).code, 0);
    assert.equal((await end(fastFail)).code, 7);
    assert.equal(await readFile(join(fastFail, 'output.log'), 'utf8'), 'fail\n');
    await expectFrame(/^\[background unknown, failure, success\] .*Root/);
    const alien = await track('not-known-to-opencode', '/bin/false');
    assert.equal((await end(alien)).code, 1);
    const staleGate = join(tmp, 'stale-release');
    gates.push(staleGate);
    const staleJob = await track('root', '/bin/sh', '-c',
      'for i in $(seq 1 200); do [ ! -f "$1" ] || exit 0; sleep .1; done; exit 99', 'fixture', staleGate);
    await expectFrame(/^\[background running, unknown, failure, success\] \[agent idle\]/);
    available = false;
    for (const stream of streams) stream.destroy();
    await expectFrame(/^\[background running, unknown, failure, success\] \[agent unknown\]/);
    await writeFile(staleGate, '');
    await end(staleJob);
    await expectFrame(/^\[background unknown, failure, success ×2\] \? Root/);
    assert.ok(requests.length > 0);
    assert.ok(requests.every(request => /^GET \/api\/(?:event|session(?:\/active|\/root\/message)?)$/.test(request)));
  } finally {
    for (const gate of gates) await writeFile(gate, '');
    if (view && view.exitCode === null && view.signalCode === null) {
      const exited = new Promise(resolve => view.once('exit', resolve));
      view.kill();
      await exited;
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('tracked result ages out at midnight but the session stays visible', () => {
  const dashboard = createDashboardState();
  const before = new Date(2026, 11, 25, 23).getTime(), midnight = nextLocalMidnight(before);
  const sessions = new Map([
    ['parent', { title: 'Parent', created: before - 1, updated: before - 1 }],
    ['child', { parentID: 'parent', created: before - 1, updated: before - 1 }],
  ]);
  const sync = (status, time, now) => dashboard.sync({
    sessions, running: [], work: [{ origin: 'child', time, status }],
  }, now);
  sync('running', before, midnight + 1);
  assert.deepEqual(dashboard.rows(midnight + 1)[0].work, { running: 1 });
  sync('success', midnight + 2, midnight + 2);
  assert.deepEqual(dashboard.rows(midnight + 2)[0].work, { success: 1 });
  const next = nextLocalMidnight(midnight);
  dashboard.sync({ sessions, running: [] }, next);
  assert.deepEqual(dashboard.rows(next), [{ id: 'parent', title: 'Parent', status: 'idle' }]);
});

test('explicit-source stale freeze preserves untracked observed-end history', () => {
  const dashboard = createDashboardState();
  const now = Date.now();
  const sessions = new Map([['legacy', { title: 'Legacy', created: now, updated: now }]]);
  dashboard.sync({ sessions, running: ['legacy'] }, now);
  dashboard.sync({ sessions, running: [], unknown: ['legacy'], freezeUntracked: true }, now);
  assert.equal(dashboard.rows(now)[0].status, 'running'); // The renderer masks it as stale.
  dashboard.sync({ sessions, running: [] }, now);
  assert.deepEqual(dashboard.rows(now), [{ id: 'legacy', title: 'Legacy', status: 'finished' }]);
});
