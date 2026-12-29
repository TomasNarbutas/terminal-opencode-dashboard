import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createContextUsage } from './context-usage.mjs';
import { dashboardFrame } from './dashboard.mjs';
import { createTerminalView } from './terminal-view.mjs';

test('dumb terminals and pipes emit only unpadded snapshots even with --legend', t => {
  const layout = dashboardFrame([
    { id: 'one', directory: '/test', title: 'Build', status: 'idle', contextTokens: 12000 },
  ], { color: false });
  for (const [isTTY, TERM] of [[true, 'dumb'], [false, 'xterm']]) {
    let text = '';
    const output = { isTTY, columns: 80, rows: 24, write(chunk) { text += chunk; } };
    const view = createTerminalView({ input: { isTTY: true }, output, env: { TERM }, legend: true });
    t.after(view.close);
    assert.equal(view.interactive, false);
    view.render(layout.lines, layout);
    view.render(layout.lines, layout);
    assert.equal(text, layout.lines.join('\n') + '\n');
    assert.match(text, /\[idle\] Build +12K\n$/);
  }
});

test('highlighted and ordinary rows share the right edge through terminal resizes', t => {
  let resize, key, frame;
  const input = {
    isTTY: true, resume() {}, pause() {}, off() {},
    on(name, fn) { if (name === 'data') key = text => fn(Buffer.from(text)); },
  };
  const output = {
    isTTY: true, columns: 80, rows: 30, off() {},
    on(name, fn) { if (name === 'resize') resize = fn; },
    write(text) { frame = text; },
  };
  const actions = [];
  // This fixture checks the unpadded body, including every continuation line.
  const terminal = createTerminalView({ input, output, legend: false, env: {}, onAction: action => actions.push(action) });
  t.after(terminal.close);
  const layout = dashboardFrame([
    { id: 'a', title: 'Rīga', contextTokens: 12000 },
    { id: 'b', title: '東京', contextTokens: 1200 },
    { id: 'c', title: 'LongUnbrokenSessionNameWithoutSpaces' },
  ].map(row => ({ directory: '/test', status: 'finished', ...row })), { color: true });
  terminal.render(layout.lines, layout);
  assert.doesNotMatch(frame, />/);
  key('\x1b]11;rgb:0000/0000/0000\x07');
  for (const columns of [80, 22, 36, 90]) {
    output.columns = columns;
    resize();
    key('\x1b[B');
    const body = frame.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').split('\r\n').slice(3);
    assert.doesNotMatch(body.join('\n'), />/);
    const counts = body.filter(line => / {2,}(?:12K|1\.2K|-)$/.test(line));
    assert.equal(counts.length, 3, body.join('\n'));
    for (const line of counts) {
      // These two ideographs take two terminal cells each; ī and ● take one.
      assert.equal(line.replace(/[東京]/g, 'xx').length, columns - 1, line);
    }
    const firstCell = body[2].indexOf('Long');
    assert.ok(firstCell >= 0);
    if (columns === 22) assert.ok(body.length > 3);
    for (const continuation of body.slice(3)) {
      assert.equal(continuation.search(/\S/), firstCell);
      assert.ok(continuation.trimEnd().length <= columns - 1 - 2 - 5);
    }
    const title = body.slice(2).join('').replace(/[\s●-]/g, '');
    assert.equal(title, 'LongUnbrokenSessionNameWithoutSpaces');
  }
  // The selected session now exceeds the entire two-line body. Reflow and
  // periodic renders must not turn its continuation lines into session slots.
  output.rows = 4;
  output.columns = 22;
  resize();
  terminal.render(layout.lines, layout);
  key('\r');
  key('\x1b[A\r');
  assert.deepEqual(actions, [{ type: 'acknowledge', id: 'c' }, { type: 'acknowledge', id: 'b' }]);

  output.rows = 30;
  output.columns = 12;
  resize();
  const narrow = frame.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').split('\r\n').slice(3);
  const ends = narrow.filter(line => / {2,}(?:12K|1\.2K|-)$/.test(line));
  assert.equal(ends.length, 3, narrow.join('\n'));
  for (const line of ends) assert.equal(line.replace(/[東京]/g, 'xx').length, 11, line);

  const tiny = dashboardFrame([
    { id: 'b', directory: '/test', title: 'ABCD', status: 'idle', contextTokens: 1 },
  ], { color: true });
  terminal.render(tiny.lines, tiny);
  const first = frame.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').split('\r\n')[3];
  assert.equal(first, 'ABC  0.001K');
  assert.equal(first.length, 11);

  // Eight title cells: each word fits, but the next word must move intact.
  const words = dashboardFrame([
    { id: 'b', directory: '/test', title: 'Rīga 東京 alpha beta', status: 'finished', contextTokens: 1200 },
    { id: 'd', directory: '/test', title: 'Next', status: 'idle', contextTokens: 12000 },
  ], { color: true });
  output.columns = 22;
  terminal.render(words.lines, words);
  const styledRows = () => frame.split('\r\n').slice(3);
  const plainRows = () => styledRows().map(line => line.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').trim());
  assert.match(plainRows()[0], /^● Rīga {2,}1\.2K$/);
  assert.deepEqual(plainRows().slice(1, 4), ['東京', 'alpha', 'beta']);
  assert.match(plainRows()[4], /^● Next {2,}12K$/);
  const highlighted = () => styledRows().map(line => line.includes('\x1b[48;2;'));
  assert.deepEqual(highlighted(), [true, true, true, true, false]);
  output.columns = 48;
  resize();
  assert.deepEqual(highlighted(), [true, false]);
  assert.match(plainRows()[0], /^● Rīga 東京 alpha beta {2,}1\.2K$/);
  key('\x1b[B');
  assert.deepEqual(highlighted(), [false, true]);
  assert.doesNotMatch(frame, />/);
});

test('bounded newest-first seeds agree with the OpenCode v2.6.4 chronological TUI selector', async () => {
  const kinds = [
    { type: 'user' }, { type: 'assistant' },
    { type: 'assistant', tokens: { input: 100, output: 2, reasoning: 3, cache: { read: 4, write: 5 } } },
    { type: 'compaction', status: 'completed' }, { type: 'compaction', status: 'failed' },
  ];
  const { signal } = new AbortController();
  for (let n = 0; n < kinds.length ** 4; n++) {
    const messages = Array.from({ length: 4 }, (_, i) => {
      const kind = kinds[Math.floor(n / kinds.length ** i) % kinds.length];
      return { ...kind, id: `m${i}`, tokens: kind.tokens && { ...kind.tokens, input: 100 + i } };
    });
    for (const boundary of [undefined, 'm0', 'm1', 'm2', 'm3', 'missing']) {
      // packages/client/src/solid/usage.ts: lastAssistantWithUsage
      const end = boundary ? messages.findIndex(m => m.id === boundary) : messages.length;
      const cut = messages.findLastIndex((m, i) => m.type === 'compaction' && m.status === 'completed' && i < end);
      const last = messages.findLast((m, i) => m.type === 'assistant' && m.tokens && i > cut && i < end);
      const usage = createContextUsage(async () => ({ data: messages.toReversed() }), signal);
      usage.sync(new Map([['s', { revert: boundary && { messageID: boundary } }]]), 0);
      usage.contextTokens('s');
      await Promise.resolve();
      assert.equal(usage.contextTokens('s'), last ? last.tokens.input + 14 : undefined, `case ${n}, boundary ${boundary}`);
    }
  }
});

const isolatedEnv = { HOME: '/dev/null', XDG_STATE_HOME: '/dev/null', TERM: 'xterm', NO_COLOR: '1' };

test('terminal dashboard seeds visible roots once, then follows server steps without a TUI', { timeout: 15000 }, async t => {
  const time = { created: Date.now(), updated: Date.now() };
  const tokens = { input: 7000, output: 1000, reasoning: 500, cache: { read: 3000, write: 500 } };
  const root = { id: 'root', title: 'Unopened', time, tokens: { ...tokens, input: 95000 } };
  const requests = [];
  let stream, types;
  const send = (type, data) => stream.write(`data: ${JSON.stringify({ type, data })}\n\n`);
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname === '/api/event') {
      types = searchParams.getAll('types');
      stream = res.writeHead(200, { 'content-type': 'text/event-stream' });
      return send('server.connected');
    }
    const reply = data => res.end(JSON.stringify({ data }));
    if (pathname === '/api/session') return reply([
      root, { id: 'missing', title: 'Unavailable', time },
      { id: 'child', parentID: root.id, time }, { id: 'old', title: 'Archived history', time: { created: 1, updated: 1 } },
    ]);
    if (pathname === '/api/session/active') return reply({});
    requests.push([pathname, searchParams.get('order'), searchParams.get('limit')]);
    if (pathname !== '/api/session/root/message') return res.writeHead(503).end();
    reply([{ id: 'idle', type: 'idle' }, { id: 'a', type: 'assistant', tokens },
      { id: 'before', type: 'assistant', tokens: { ...tokens, input: 4000 } }]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('./dashboard.mjs', import.meta.url)), `http://127.0.0.1:${server.address().port}`,
  ], { env: isolatedEnv });
  t.after(() => {
    child.kill();
    server.close();
    server.closeAllConnections();
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const frame = () => output.split('OpenCode sessions').at(-1);
  async function expectCount(count) {
    const pattern = new RegExp(`^.*Unopened {2,}${count}$`, 'm');
    for (let i = 0; i < 80 && !pattern.test(frame()); i++) await delay(50);
    assert.match(frame(), pattern);
    assert.match(frame(), /Archived history {2,}-$/m);
    assert.match(frame(), /Unavailable {2,}-$/m);
    const rows = frame().split('\n').filter(line => /Unopened|Unavailable/.test(line));
    assert.equal(rows[0].length, rows[1].length);
    assert.doesNotMatch(frame(), /finished|running|STALE/);
  }
  await expectCount('12K');
  for (const type of ['step.ended', 'step.failed', 'compaction.ended', 'revert.staged', 'revert.cleared', 'revert.committed'])
    assert.ok(types.includes(`session.${type}`), type);
  send('session.step.ended', { sessionID: 'root', assistantMessageID: 'b', tokens: { ...tokens, input: 11000 } });
  send('session.step.ended', { sessionID: 'child', assistantMessageID: 'c', tokens });
  await expectCount('16K');
  send('session.compaction.ended', { sessionID: 'root', tokens });
  await expectCount('-');
  assert.deepEqual(requests.sort(), [
    ['/api/session/old/message', 'desc', '8'],
    ['/api/session/missing/message', 'desc', '8'], ['/api/session/root/message', 'desc', '8'],
  ].sort());
  root.revert = { messageID: 'a' };
  send('session.revert.staged', { sessionID: 'root', revert: root.revert });
  await expectCount('9K');
  delete root.revert;
  send('session.revert.cleared', { sessionID: 'root' });
  await expectCount('12K');
  assert.equal(requests.length, 5);
});

for (const interactive of [false, true]) {
  const mode = interactive ? 'eight-row viewport' : '50-row snapshot';
  test(`old history seeds only the ${mode}`, { timeout: 15000 }, async t => {
    const history = Array.from({ length: 70 }, (_, i) => ({
      id: `old${i}`, title: `Historical ${i}`, time: { created: 1000 - i, updated: 1000 - i },
    }));
    const requests = [];
    const server = createServer((req, res) => {
      const { pathname } = new URL(req.url, 'http://localhost');
      const reply = data => res.end(JSON.stringify({ data }));
      if (pathname === '/api/event') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.write('data: {"type":"server.connected"}\n\n');
      }
      if (pathname === '/api/session') return reply(history);
      if (pathname === '/api/session/active') return reply({});
      const match = pathname.match(/^\/api\/session\/(old\d+)\/message$/);
      if (!match) return res.writeHead(404).end();
      requests.push(match[1]);
      reply([{ type: 'assistant', tokens: { input: 12000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }]);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    // Simulate a TTY on child pipes without opening the user's terminal.
    const tty = interactive ? ['--import', `data:text/javascript,${encodeURIComponent(`
      process.stdin.isTTY = true;
      Object.assign(process.stdout, { isTTY: true, rows: 8, columns: 100 });
    `)}`] : [];
    const child = spawn(process.execPath, [...tty,
      fileURLToPath(new URL('./dashboard.mjs', import.meta.url)), `http://127.0.0.1:${server.address().port}`,
    ], { env: isolatedEnv });
    t.after(() => {
      child.kill();
      server.close();
      server.closeAllConnections();
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    async function waitFor(predicate) {
      for (let i = 0; i < 100 && !predicate(); i++) await delay(50);
      assert.ok(predicate(), output.slice(-1500));
    }
    if (!interactive) {
      await waitFor(() => requests.length >= 50 && output.includes('Historical 69'));
      await delay(200);
      assert.deepEqual(requests.sort(), history.slice(0, 50).map(row => row.id).sort());
      return;
    }
    await waitFor(() => /Historical 0 +12K/.test(output.replace(/\x1b\[[\d;]*m/g, '')));
    await delay(200);
    const initial = requests.length;
    assert.ok(initial > 0 && initial <= 8, `initial seeds: ${initial}`);
    child.stdin.write('\x1b[6~\x1b[6~');
    await waitFor(() => requests.length > initial);
    assert.equal(new Set(requests).size, requests.length);
    assert.ok(requests.length < history.length);
  });
}
