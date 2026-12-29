import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createGroupOrder, dashboardFrame } from './dashboard.mjs';
import { createDashboardState } from './dashboard-state.mjs';

test('one session has two occurrences through running, finished and acknowledged states', () => {
  const state = createDashboardState();
  const now = Date.now();
  const sessions = new Map([['s', { directory: '/work', title: 'Build', created: now, updated: now }]]);
  const check = status => {
    const rows = state.rows(now);
    assert.deepEqual(rows.map(row => row.status), [status]);
    const { items } = dashboardFrame(rows, {});
    assert.deepEqual(items.map(item => item.title), ['Favorite', 'Build', '/work', 'Build']);
    assert.notEqual(items[1].id, items[3].id);
    for (const i of [1, 3]) assert.equal(items[i].canAcknowledge, status === 'finished');
    return items[1].id;
  };
  state.sync({ sessions, running: ['s'] }, now);
  state.action({ type: 'favorite', id: 's' }, now);
  check('running');
  state.sync({ sessions, running: [] }, now);
  state.action({ type: 'acknowledge', id: check('finished') }, now);
  check('idle');
});

test('Favorite starts above saved directory order and can be moved as a section', () => {
  const rows = ['/a', '/b', '/c'].map(directory => ({
    directory, id: `session${directory}`, title: directory, status: 'idle', favorite: directory === '/c',
  }));
  const order = createGroupOrder(['/b', '/a']);
  const headers = () => dashboardFrame(rows, { order }).items.filter(item => item.header).map(item => item.title);
  assert.deepEqual(headers(), ['Favorite', '/b', '/a', '/c']);
  order.move({ id: 'Favorite', delta: 1 });
  assert.deepEqual(headers(), ['/b', 'Favorite', '/a', '/c']);
  rows[2].favorite = false;
  assert.deepEqual(headers(), ['/b', '/a', '/c']);
  rows[2].favorite = true;
  assert.deepEqual(headers(), ['/b', 'Favorite', '/a', '/c']);
});

test('session edits, favorites, section and session order survive reopen and reset', { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dashboard-view-'));
  const sentinel = join(home, 'unrelated');
  await writeFile(sentinel, 'keep');
  const time = { created: Date.now(), updated: Date.now() };
  const sessions = ['Alpha', 'Beta', 'Gamma'].map((title, i) => ({
    id: `session-${i}`, title, time, location: { directory: `/dir${i}` },
  }));
  const writes = [];
  let denyDelete = true;
  let denyFork = true;
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (req.method !== 'GET') {
      writes.push(`${req.method} ${path}`);
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.method === 'PATCH') {
        const { title } = JSON.parse(body);
        if (title.endsWith('-fail')) return res.writeHead(403).end();
        sessions[0].title = title;
        return res.writeHead(204).end();
      }
      if (req.method === 'POST' && path.endsWith('/fork')) {
        if (denyFork) return res.writeHead(409).end();
        const source = sessions[1];
        const fork = { ...source, id: 'ses_copy', title: 'Copy', fork: { sessionID: source.id },
          time: { created: Date.now(), updated: Date.now() } };
        sessions.unshift(fork);
        return res.end(JSON.stringify({ data: fork }));
      }
      if (req.method === 'POST') {
        return res.end(JSON.stringify({ data: { id: 'msg_1', type: 'compaction', sessionID: sessions[0].id } }));
      }
      assert.equal(req.method, 'DELETE');
      if (denyDelete) return res.writeHead(409).end();
      sessions.shift();
      return res.writeHead(204).end();
    }
    if (path === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.write('data: {"type":"server.connected"}\n\n');
    }
    const data = path === '/api/session'
      ? req.headers.authorization ? sessions.map(row => ({ ...row, projectID: 'other' })) : sessions
      : path === '/api/session/active' ? {} : [];
    res.end(JSON.stringify({ data }));
  });
  let child;
  t.after(async () => {
    child?.kill();
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  // Use fresh processes and real terminal parsing, with pipes standing in for a TTY.
  function open(conflicting = false) {
    child = spawn(process.execPath, ['--input-type=module', '-e', `
      process.stdin.isTTY = process.stdout.isTTY = true;
      const { runDashboard } = await import('./dashboard.mjs');
      const origin = 'http://127.0.0.1:${server.address().port}';
      if (${conflicting}) await runDashboard(['--all'], {
        discover: async () => ({servers: [{key:'first',origin}, {key:'second',origin,password:'other'}]}),
      });
      else await runDashboard([origin, '--no-legend']);
    `], {
      cwd: import.meta.dirname,
      env: { ...process.env, TERM: 'xterm', XDG_STATE_HOME: home, XDG_RUNTIME_DIR: home, OPENCODE_PASSWORD: '' },
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
    return async (keys, expected) => {
      if (keys) child.stdin.write(keys);
      let frame;
      for (let i = 0; i < 100; i++) {
        frame = output.split('\x1b[2J').at(-1).replace(/\x1b\[[\d;]*[A-Za-z]/g, '');
        if (expected.test(frame)) return frame;
        if (child.exitCode !== null) break;
        await delay(30);
      }
      assert.match(frame, expected);
    };
  }
  async function quit() {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.stdin.write('q');
    assert.equal(await exited, 0);
  }
  const defaults = /Alpha.*Beta.*Gamma/s;
  const edited = /Beta.*Alpha-global/s;
  const up = '\x1b[A', down = '\x1b[B';
  let expect = open();
  await expect('', defaults);
  await expect('R', /Rename: Alpha/);
  await expect('-fail\r', /rename failed:.*Alpha.*Beta/s);
  assert.equal(sessions[0].title, 'Alpha');
  await expect('r', /Rename: Alpha/);
  await expect('-global\r', /Alpha-global.*Beta/s);
  assert.equal(sessions[0].title, 'Alpha-global');
  await expect(up + 'b' + down + 'b', edited);
  child.stdin.write(down + down + down + 'D');
  await delay(300);
  await expect('D', /^(?!.*Gamma).*Beta.*Alpha-global/s);
  assert.deepEqual(writes, ['PATCH /api/session/session-0', 'PATCH /api/session/session-0']);
  await quit();

  expect = open();
  assert.doesNotMatch(await expect('', edited), /Gamma/);
  await expect('\x12', /Alpha-global.*Beta.*Gamma/s);
  await quit();

  // A rename made elsewhere must not be masked by a local alias.
  sessions[0].title = 'Alpha';
  expect = open();
  assert.doesNotMatch(await expect('', defaults), /-global/);
  await expect('\x04r', /Rename: Alpha/);
  await expect('\x1b', /^(?!.*Rename:).*Alpha.*Beta.*Gamma/s);
  const one = /Favorite.*Alpha[^\n]*\n +\/dir0.*Alpha.*\/dir1.*Beta/s;
  await expect('F', one);
  const both = /Favorite.*Alpha.*Beta.*\/dir0.*Alpha.*\/dir1.*Beta.*\/dir2.*Gamma/s;
  const moved = /Favorite.*Beta.*Alpha.*\/dir0.*Alpha.*\/dir1.*Beta.*\/dir2.*Gamma/s;
  const frame = await expect(down + down + 'f', both);
  assert.equal(frame.match(/Beta/g).length, 2);
  await expect(up.repeat(4) + 'b' + up + 'b', moved);
  await quit();

  expect = open();
  await expect('', moved);
  await expect('\x12', both);
  await expect('f', one);
  const restored = await expect(up + up + 'F', /^(?!.*Favorite).*\/dir0.*Alpha.*\/dir1.*Beta.*\/dir2.*Gamma/s);
  assert.doesNotMatch(restored, /Favorite/);
  await quit();
  expect = open();
  await expect('', defaults);
  await expect('f', one);
  await quit();
  expect = open();
  await expect('', one);
  const right = '\x1b[C';
  await expect(right, /Compact/);
  await delay(200);
  child.stdin.write(right);
  await delay(500);
  assert.equal(writes[2], 'POST /api/session/session-0/compact');
  child.stdin.write('\x04');
  await delay(250);
  await expect('\x04', /delete failed: HTTP 409.*Favorite.*Alpha.*\/dir0.*Alpha/s);
  denyDelete = false;
  child.stdin.write('\x04');
  await delay(250);
  await expect('\x04', /^(?!.*(?:Alpha|Favorite)).*Beta.*Gamma/s);
  assert.deepEqual(writes.slice(3), Array(2).fill('DELETE /api/session/session-0'));
  await quit();
  expect = open(true);
  await expect('', /Unknown directory.*Beta/s);
  child.stdin.write('\x04');
  await delay(250);
  await expect('\x04', /delete: no unambiguous live source/);
  await quit();
  assert.equal(writes.length, 5);
  // The server lists the new fork first, with no SSE notification. The
  // dashboard must refresh and place it under Gamma, in both sections.
  sessions[1].location = sessions[0].location;
  sessions[1].time = { created: 1, updated: 1 };
  expect = open();
  await expect('', /Beta.*Gamma/s);
  await expect(down + 'f', /Favorite.*Gamma.*Beta.*Gamma/s);
  await quit();
  expect = open();
  await expect('', /Favorite.*Gamma.*Beta.*Gamma/s);
  const left = '\x1b[D';
  await expect(left, /Fork .*Gamma/s);
  await delay(200);
  await expect(left, /fork failed: HTTP 409.*Gamma.*Beta.*Gamma/s);
  denyFork = false;
  await expect(left, /Fork .*Gamma/s);
  await delay(200);
  const forked = /Favorite.*Gamma[^\n]*\n[^\n]*Copy.*\/dir1.*Beta.*Gamma[^\n]*\n[^\n]*Copy/s;
  await expect(left, forked);
  await quit();
  expect = open();
  await expect('', forked);
  await quit();
  assert.deepEqual(writes.slice(5), Array(2).fill('POST /api/session/session-2/fork'));
  assert.equal(await readFile(sentinel, 'utf8'), 'keep');
});
