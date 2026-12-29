import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDashboardState } from './dashboard-state.mjs';
import { createGroupOrder, dashboardFrame } from './dashboard.mjs';
import { createTerminalView } from './terminal-view.mjs';

const a = '/alpha-project';
const b = '/beta-project';
const up = '\x1b[A', down = '\x1b[B';
const session = (title, directory) => ({ title, directory, created: 1, updated: 1 });

function screen(t, rows, onAction, env = {}, legend = false, onVisible) {
  let write, resize, frame;
  const input = {
    isTTY: true, resume() {}, pause() {}, off() {},
    on(name, fn) { if (name === 'data') write = fn; },
  };
  const output = {
    isTTY: true, columns: 80, rows,
    on(name, fn) { if (name === 'resize') resize = fn; },
    write(text) { frame = text; },
  };
  const view = createTerminalView({ input, output, env, onAction, legend, onVisible });
  t.after(view.close);
  return {
    render(items, options = {}) {
      const layout = dashboardFrame(items, { color: true, all: true, ...options });
      view.render(layout.lines, layout);
    },
    key(keys) { write(Buffer.from(keys)); },
    raw() { return frame; },
    resize(height) { output.rows = height; resize(); },
    width(columns) { output.columns = columns; resize?.(); },
    body() {
      return frame.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\r\n').slice(2)
        .map(line => line.replace(/ {2,}(?:-|[\d.]+K)$/, '').trimEnd());
    },
    rawBody() { return frame.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\r\n').slice(2); },
  };
}

test('onVisible reports session IDs intersecting the physical viewport on render, scroll and resize', t => {
  const visible = [];
  const ui = screen(t, 4, () => {}, {}, false, ids => visible.push(ids));
  const rows = [
    { id: 'favorite:raw-one', title: 'a very long title that wraps', directory: a, status: 'idle' },
    { id: 'raw-two', title: 'second', directory: a, status: 'idle' },
    { id: 'raw-three', title: 'third', directory: a, status: 'idle' },
  ];
  ui.width(20);
  ui.render(rows);
  assert.ok(visible.at(-1).includes('favorite:raw-one'));
  const count = visible.length;
  ui.render(rows);
  assert.equal(visible.length, count + 1, 'unchanged interactive render still reports visibility');
  ui.key(down);
  assert.ok(visible.at(-1).includes('raw-two'));
  ui.resize(6);
  assert.ok(visible.at(-1).includes('raw-two'));
  assert.ok(visible.at(-1).every(id => rows.some(row => row.id === id)), 'headers are excluded');
});

test('only unambiguous absolute root directories become gray headers above indented sessions', () => {
  const state = createDashboardState();
  const sessions = new Map([
    ['one', session('one', b)], ['two', session('two', a)], ['three', session('three', b)],
    ['child', { ...session('child', '/other'), parentID: 'one' }],
    ['relative', session('relative', 'some/path')], ['missing', session('missing')],
    ['unsafe', session('unsafe', '/bad\npath')], ['conflict', { ...session('conflict', a), ambiguous: true }],
  ]);
  state.sync({ sessions, running: ['child'] }, 100);
  const rows = state.rows(100);
  const { lines, items } = dashboardFrame(rows, { color: true });
  assert.deepEqual(lines.filter(line => line.startsWith('\x1b[90m')),
    [a, b, 'Unknown directory'].map(path => `\x1b[90m${path}\x1b[0m`));
  assert.deepEqual(items.filter(item => item.header).map(item => item.title), [a, b, 'Unknown directory']);
  assert.deepEqual(items.filter(item => !item.header).map(item => item.id),
    ['two', 'one', 'three', 'relative', 'missing', 'unsafe', 'conflict']);
  const plain = dashboardFrame(rows, { color: false });
  assert.equal(plain.lines[1], a);
  assert.match(plain.lines[2], /^  ● \[idle\] two {2,}-$/);
  assert.equal(plain.lines[3], b);
  assert.match(plain.lines[4], /^  ● \[running\] one {2,}-$/);
});

test('context counts stay aligned at the right edge and remain visible in narrow panes', t => {
  const rows = [
    { id: 'large', directory: '/work', title: 'a very long build title', status: 'running', contextTokens: 12_000 },
    { id: 'small', directory: '/work', title: 'review', status: 'idle', contextTokens: 1_200 },
    { id: 'tiny', directory: '/work', title: 'tiny', status: 'idle', contextTokens: 1 },
    { id: 'half', directory: '/work', title: 'half', status: 'idle', contextTokens: 500 },
    { id: 'million', directory: '/work', title: 'million', status: 'idle', contextTokens: 1_000_000 },
    { id: 'none', directory: '/work', title: 'other', status: 'finished' },
  ];
  const { lines } = dashboardFrame(rows, { color: false });
  assert.deepEqual(lines.slice(2), [
    '  ● [running] a very long build title     12K',
    '  ● [idle] review                        1.2K',
    '  ● [idle] tiny                        0.001K',
    '  ● [idle] half                          0.5K',
    '  ● [idle] million                      1000K',
    '  ● [finished] other                        -',
  ]);
  const working = dashboardFrame([
    { id: 'agent', directory: '/work', title: 'task', status: 'running', contextTokens: 50,
      work: { running: 1 } },
  ], { color: false });
  assert.match(working.lines[2], /^  \[background running\] \[agent running\] task {2,}0\.05K$/);
  const ui = screen(t, 5);
  ui.width(20);
  ui.render(rows);
  assert.ok(ui.rawBody().some(line => /very/.test(line)));
  const firstCount = ui.rawBody().find(line => /12K$/.test(line));
  assert.ok(firstCount);
  assert.equal(firstCount.length, 19);
});

test('right-edge counts and mixed-width titles reflow on resize without losing logical selection', t => {
  const ui = screen(t, 7);
  const rows = [
    { id: 'one', directory: '/work', title: 'Rīga 東京 ● wraps here', status: 'idle', contextTokens: 1200 },
    { id: 'two', directory: '/work', title: 'next', status: 'idle', contextTokens: 500 },
  ];
  ui.render(rows);
  ui.width(22);
  ui.resize(15);
  const raw = ui.rawBody().join('\n');
  const first = raw.replace(/ {2,}(?:1\.2K|0\.5K)/g, '').replace(/\n */g, '');
  assert.match(first, /Rīga/);
  assert.match(first, /東京/);
  assert.match(raw, /1\.2K/);
  ui.key(down);
  assert.ok(ui.body().join('\n').includes('next'));
  ui.width(40);
  assert.ok(ui.body().join('\n').includes('next'));
});

test('titles wrap at word boundaries and reflow at the new width', t => {
  const ui = screen(t, 8);
  ui.render([{ id: 'words', directory: '/x', title: 'alpha beta gamma', status: 'idle', contextTokens: 1200 }]);
  ui.width(20);
  const narrow = ui.body().join('\n');
  assert.match(narrow, /alpha/);
  assert.match(narrow, /beta/);
  assert.match(narrow, /gamma/);
  assert.doesNotMatch(narrow, /alph\na/);
  ui.width(40);
  assert.match(ui.body().join('\n'), /alpha beta gamma/);
});

test('very tall wrapped rows page through physical lines while arrows keep logical rows', t => {
  const ui = screen(t, 6);
  const long = 'a'.repeat(90);
  ui.render([
    { id: 'long', directory: '/x', title: long, status: 'idle', contextTokens: 1200 },
    { id: 'next', directory: '/x', title: 'next', status: 'idle', contextTokens: 500 },
  ]);
  ui.width(12);
  const beforePage = ui.raw();
  ui.key('\x1b[6~');
  assert.notEqual(ui.raw(), beforePage);
  ui.key(down);
  assert.ok(ui.body().some(line => line.includes('n')));
  ui.key('\x1b[5~');
  assert.ok(ui.body().length <= 4);
});

test('paging crosses both ends of an oversized wrapped row and SS3 arrows still navigate', t => {
  const ui = screen(t, 12);
  ui.width(12);
  ui.render([
    { id: 'long', directory: '/x', title: 'a'.repeat(90), status: 'idle' },
    { id: 'next', directory: '/x', title: 'next item', status: 'idle' },
  ]);
  ui.key(down);
  for (let i = 0; i < 24; i++) ui.key('\x1b[6~');
  assert.ok(ui.body().some(line => line.includes('ne')));
  ui.key('\x1bOA');
  assert.ok(ui.body().some(line => line.includes('a')));
});

test('interactive legend toggles, honors NO_COLOR and keeps rename caret in the viewport', t => {
  const ui = screen(t, 24, () => {}, { NO_COLOR: '1' }, true);
  ui.render([{ id: 'one', directory: '/x', title: 'one', status: 'idle' }]);
  assert.ok(ui.raw().includes('d/D twice hide'));
  assert.match(ui.raw(), /\x1b\[4m/);
  assert.doesNotMatch(ui.raw().split('\r\n').slice(-5).join('\n'), /\x1b\[[0-?]*m/);
  ui.key('?');
  assert.ok(!ui.raw().includes('d/D twice hide'));
  ui.key('?r' + 'a'.repeat(120));
  assert.match(ui.raw(), /▏/);
  assert.ok(ui.raw().split('\r\n').length <= 24);
});

test('default legend wraps complete controls at 80 and 42 columns and stays pinned below content', t => {
  const ui = screen(t, 24, () => {}, {}, true);
  const rows = Array.from({ length: 40 }, (_, i) =>
    ({ id: `row${i}`, directory: '/x', title: `session ${i}`, status: 'idle' }));
  ui.render(rows);
  const verify = () => {
    const raw = ui.raw().replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    for (const key of ['↑/↓ select', 'PgUp/PgDn page', 'Enter acknowledge', 'f/F favorite',
      'r/R/Ctrl+→ rename', 'b grab/drop; ↑/↓ move', 'd/D twice hide', 'Ctrl+D', 'delete globally',
      '→ twice compact', '← twice fork', 'Ctrl+R reset', 'Ctrl+X acknowledge', 'Esc cancel', 'Ctrl+C quit', 'q quit', '? toggle']) {
      assert.ok(raw.includes(key), `missing legend entry: ${key}`);
    }
    assert.ok(raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trimEnd().split('\r\n').at(-1).includes('? toggle'));
    assert.ok(raw.split('\r\n').length <= 24);
  };
  verify();
  ui.width(42);
  ui.resize(16);
  verify();
  ui.key('\x1b[6~');
  assert.ok(ui.body().some(line => line.includes('session')));
  ui.key('?');
  assert.ok(!ui.raw().includes('? toggle'));
});

test('one- and two-row terminals retain the selected item without a footer', t => {
  for (const height of [1, 2]) {
    let data, frame = '';
    const input = { isTTY: true, resume() {}, pause() {}, off() {}, on(name, fn) { if (name === 'data') data = fn; } };
    const output = { isTTY: true, columns: 80, rows: height, on() {}, write(text) { frame = text; } };
    const view = createTerminalView({ input, output, env: {}, legend: true });
    t.after(view.close);
    view.render(['header', 'selected-row'], { headerCount: 1, items: [{ id: 'one', title: 'selected-row' }] });
    assert.ok(frame.includes('selected-row'));
    assert.ok(!frame.includes('? toggle'));
  }
});

test('compact responsive legends keep selection visible and pinned at 20x8, 42x8 and 32x6', t => {
  for (const [columns, rows] of [[20, 8], [42, 8], [32, 6]]) {
    const ui = screen(t, rows, () => {}, { NO_COLOR: '1' }, true);
    ui.width(columns);
    const sessions = Array.from({ length: 20 }, (_, i) =>
      ({ id: `row${i}`, directory: '/x', title: `session ${i}`, status: 'idle' }));
    ui.render(sessions);
    for (let i = 0; i < 12; i++) ui.key('\x1b[6~');
    const raw = ui.raw();
    assert.ok(raw.includes('session'), `${columns}x${rows} lost selected row`);
    assert.ok(raw.includes('? legend') || raw.includes('?  q'), `${columns}x${rows} hid the toggle`);
    assert.ok(raw.includes('q quit') || raw.includes('?  q'), `${columns}x${rows} hid quit`);
    assert.match(raw, /\x1b\[4m/, `${columns}x${rows} selection is not visible in NO_COLOR`);
    const footer = raw.split('\r\n').at(-1);
    assert.doesNotMatch(footer, /\x1b\[[0-?]*m/);
  }
});

test('empty paging is safe, repeated PageDown reaches the final row, and 12-column counts keep two title cells', t => {
  const ui = screen(t, 5);
  ui.render([]);
  ui.key('\x1b[5~\x1b[6~');

  const rows = Array.from({ length: 8 }, (_, i) =>
    ({ id: `r${i}`, directory: '/x', title: `row${i}`, status: 'idle', contextTokens: 1 }));
  ui.render(rows);
  for (let i = 0; i < 10; i++) ui.key('\x1b[6~');
  assert.ok(ui.body().some(line => line.includes('row7')));
  assert.match(ui.raw(), /\x1b\[48;5;236m/);

  ui.width(12);
  ui.render([{ id: 'tiny', directory: '/x', title: 'tiny', status: 'idle', contextTokens: 1 }]);
  const first = ui.rawBody().find(line => line.endsWith('0.001K'));
  assert.ok(first);
  assert.equal(first.length, 11);
  assert.match(first, /^tin/);
});

test('Enter holds a scrolled slot through three real finished-to-idle reorders', t => {
  const events = [], actions = [];
  const order = createGroupOrder();
  const state = createDashboardState(event => events.push(event));
  const sessions = new Map(['other', 'green', 'first', 'second', 'third', 'gray'].map(id =>
    [id, { ...session(id, id === 'other' ? b : a), projectID: 'p' }]));
  state.sync({ sessions, running: ['other', 'green', 'first', 'second', 'third'] }, 100);
  state.sync({ sessions, running: ['green'] }, 110);
  const ui = screen(t, 5, action => {
    if (action.type === 'move') order.move(action);
    else {
      actions.push(action.id);
      state.action(action, 120);
    }
    ui.render(state.rows(120), { order });
  });
  ui.render(state.rows(110), { order });
  ui.key(up + 'b' + down + 'b\r' + down + '\r' + down);
  for (const id of ['first', 'second', 'third']) {
    assert.deepEqual(ui.body(), [`  ${a}`, '    ● green', `    ● ${id}`]);
    ui.key('\r');
  }
  assert.equal(ui.body()[2], '    ● third');
  ui.key('\r');
  assert.deepEqual(actions, ['first', 'second', 'third']);
  assert.deepEqual(state.rows(120).filter(row => row.status === 'idle').map(row => row.id),
    ['third', 'second', 'first', 'gray']);
  assert.deepEqual(state.rows(120).filter(row => row.status === 'finished').map(row => row.id), ['other']);
  assert.equal(events.length, 4);
});

test('page and arrow keys include headers; resize reveals label', t => {
  const ui = screen(t, 5);
  ui.render([a, b, b, b, b].map((directory, i) => ({ id: i, directory, title: `row${i}`, status: 'idle' })));
  ui.key('\x1b[6~');
  assert.equal(ui.body()[2], '    ● row4');
  ui.key('\x1b[5~');
  assert.deepEqual(ui.body(), [`  ${a}`, '    ● row0', `  ${b}`]);
  ui.resize(3);
  ui.key(down);
  assert.deepEqual(ui.body(), [`  ${b}`]);
  ui.key(down);
  assert.deepEqual(ui.body(), ['    ● row1']);
  ui.resize(4);
  assert.deepEqual(ui.body(), [`  ${b}`, '    ● row1']);
  ui.key(up);
  assert.deepEqual(ui.body(), [`  ${b}`, '    ● row1']);
  ui.key(up);
  assert.deepEqual(ui.body(), [`  ${a}`, '    ● row0']);
});

test('grab, move one block at a time, clamp, drop and retain order across refreshes', t => {
  const c = '/work';
  const actions = [];
  const order = createGroupOrder();
  const rows = [a, b, a, c, b].map((directory, i) =>
    ({ id: `header-session-${i}`, directory, title: `row${i}`, status: 'finished' }));
  const ui = screen(t, 12, action => {
    actions.push(action);
    assert.equal(action.type, 'move');
    order.move(action);
    ui.render(rows, { order });
  });
  ui.render(rows, { order });
  ui.key(up);
  ui.key('b' + up);
  assert.deepEqual(actions, [{ type: 'move', id: a, delta: -1 }]);
  const block = () => ui.body().map(line => line.slice(2).trimStart());
  const grabbed = `  ${a}`;
  assert.equal(ui.body()[0], grabbed);
  assert.match(ui.raw(), /\x1b\[48;2;255;232;210m/);
  assert.equal(ui.rawBody()[0].length, 79);
  assert.match(ui.rawBody()[0], /^  \/alpha-project/);
  ui.key(down);
  assert.deepEqual(block(), [b, '● row1', '● row4', a,
    '● row0', '● row2', c, '● row3']);
  assert.equal(ui.body()[3], grabbed);
  ui.render(rows.map(row => ({ ...row })), { order });
  assert.equal(ui.body()[3], grabbed);
  ui.key(down + down);
  assert.deepEqual(block(), [b, '● row1', '● row4', c,
    '● row3', a, '● row0', '● row2']);
  assert.equal(ui.body()[5], grabbed);
  ui.key(up + 'b');
  assert.equal(ui.body()[3], `  ${a}`);
  ui.key(down);
  assert.equal(ui.body()[4], '    ● row0');
  ui.render(rows.filter(row => row.directory !== b), { order });
  ui.render(rows.map(row => ({ ...row, status: 'idle' })), { order });
  assert.deepEqual(block(), [b, '● row1', '● row4', a,
    '● row0', '● row2', c, '● row3']);
  assert.equal(ui.body()[4], '    ● row0');
});

test('reset with no visible rows keeps acknowledgments and cannot restore missing sessions', t => {
  const events = [];
  const state = createDashboardState(event => events.push(event));
  const sessions = new Map(['done', 'pending', 'gone'].map(id =>
    [id, { ...session(id, a), projectID: 'p' }]));
  state.sync({ sessions, running: [...sessions.keys()] }, 100);
  state.sync({ sessions, running: [] }, 110);
  state.action({ type: 'acknowledge', id: 'done' }, 120);
  for (const id of sessions.keys()) state.action({ type: 'hide', id });
  sessions.delete('gone'); // The source no longer lists this fixture.
  state.sync({ sessions, running: [] }, 130);
  const ui = screen(t, 8, action => state.action(action));
  assert.deepEqual(state.rows(130), []);
  ui.render([]);
  ui.key('\x12');
  assert.deepEqual(state.rows(130).map(row => [row.id, row.status]),
    [['pending', 'finished'], ['done', 'idle']]);
  assert.equal(events.length, 3);
});

test('d colors only the selected wrapped session and expires automatically after two seconds', async t => {
  const ui = screen(t, 12, () => assert.fail('unexpected action'));
  ui.width(24);
  ui.render(['alpha beta gamma', 'other'].map((title, id) => ({ id, directory: '/x', title, status: 'idle' })));
  ui.key('\x1b]11;rgb:0000/0000/0000\x07');
  const normal = ui.raw();
  ui.key('d');
  const armed = ui.raw();
  const pink = '\x1b[48;2;255;220;230m';
  assert.deepEqual(armed.split('\r\n').map(line => line.includes(pink)),
    [false, false, false, true, true, false]);
  await delay(1750);
  assert.equal(ui.raw(), armed);
  await delay(350);
  assert.equal(ui.raw(), normal);
  ui.key('d');
  await delay(180);
  assert.equal(ui.raw(), armed);
});

test('d cancels on navigation or disappearance; repeats cannot confirm; only the same row hides', async t => {
  const actions = [];
  const ui = screen(t, 8, action => actions.push(action));
  const rows = ['one', 'two'].map(id => ({ id, title: id, directory: '/x', status: 'idle' }));
  ui.render(rows);
  ui.key('\x04dd');
  await delay(250);
  ui.key('d');
  for (let i = 0; i < 5; i++) {
    await delay(30);
    ui.key('d');
  }
  await delay(180);
  assert.deepEqual(actions, []);
  ui.key(down + 'd');
  await delay(180);
  ui.render(rows.slice(0, 1));
  ui.render(rows);
  ui.key(down + 'd');
  await delay(180);
  assert.deepEqual(actions, []);
  ui.key(up + 'd');
  await delay(180);
  assert.deepEqual(actions, []);
  ui.key('d');
  await delay(180);
  assert.deepEqual(actions, [{ type: 'hide', id: 'one' }]);
});

test('grab fills Favorite and every wrapped session line without shifting text', t => {
  const ui = screen(t, 12, () => assert.fail('unexpected action'));
  ui.width(32);
  ui.render([{ id: 's', title: 'alpha longer session title that wraps',
    favorite: true, directory: '/work', status: 'running', contextTokens: 12000 }]);
  const rows = ui.body();
  assert.equal(rows[0], '  Favorite');
  assert.equal(rows.length, 8);
  assert.equal(rows[4], '  /work');
  assert.deepEqual(rows.slice(1, 4), rows.slice(5));
  const tint = '\x1b[48;2;255;232;210m\x1b[38;2;74;48;32m';
  for (const header of [false, true]) {
    if (header) ui.key(up);
    ui.key('b');
    assert.deepEqual(ui.body(), rows);
    ui.raw().split('\r\n').slice(2).forEach((line, i) => {
      if (i >= 4 || (i === 0) !== header) return assert.ok(!line.includes(tint));
      assert.ok(line.startsWith(tint));
      assert.ok(line.includes('\x1b[K\x1b[0m'));
      assert.equal(ui.rawBody()[i].length, 31);
    });
    ui.key('b');
    assert.ok(!ui.raw().includes(tint));
  }
});

test('no-color grab omits the marker and clears when the grabbed group disappears', t => {
  const rows = [a, b].map((directory, i) => ({ id: `s${i}`, directory, title: `row${i}`, status: 'idle' }));
  const ui = screen(t, 6, () => assert.fail('unexpected action'), { NO_COLOR: '1' });
  ui.render(rows, { color: false });
  ui.key(up + 'b');
  assert.equal(ui.body()[0], `  [moving] ${a}`);
  assert.doesNotMatch(ui.rawBody().join('\n'), /B/);
  assert.doesNotMatch(ui.raw(), /\x1b\[[\d;]*m/);
  ui.render(rows.slice(1), { color: false });
  ui.key(up);
  assert.deepEqual(ui.body().slice(0, 2), [`  ${b}`, '    ● [idle] row1']);
});

test('favoriting successive directory rows holds the viewport and flashes only the selected occurrence', async t => {
  const state = createDashboardState();
  const sessions = new Map(Array.from({ length: 14 }, (_, i) =>
    [`s${i}`, session(`row${i}`, '/work')]));
  state.sync({ sessions, running: [] }, 100);
  const render = () => ui.render(state.rows(100));
  const ui = screen(t, 7, action => { state.action(action, 100); render(); });
  const highlight = () => ui.raw().split('\r\n').slice(2).flatMap((line, index) => {
    const color = line.match(/\x1b\[48;2;([\d;]+)m/);
    return color ? [[index, line.match(/row\d+/)?.[0], color[1]]] : [];
  });
  render();
  ui.key('\x1b]11;rgb:0000/0000/0000\x07');
  ui.key(down.repeat(8) + up);
  const normal = '26;38;51', darker = '21;30;41';
  assert.deepEqual(highlight(), [[3, 'row7', normal]]);
  const before = ui.body();
  ui.key('F');
  assert.deepEqual(ui.body(), before);
  assert.deepEqual(highlight(), [[3, 'row7', darker]]);
  ui.key(down);
  assert.deepEqual(highlight(), [[4, 'row8', normal]]);
  ui.key('f');
  render();
  assert.deepEqual(state.view().favorites, ['s7', 's8']);
  assert.deepEqual(ui.body(), before);
  assert.deepEqual(highlight(), [[4, 'row8', darker]]);
  await delay(1100);
  assert.deepEqual(highlight(), [[4, 'row8', normal]]);
  ui.resize(25);
  assert.equal(ui.body().filter(line => line.includes('row8')).length, 2);
  assert.deepEqual(highlight(), [[12, 'row8', normal]]);
  ui.key('f');
  assert.deepEqual(state.view().favorites, ['s7']);
  assert.deepEqual(highlight(), [[11, 'row8', darker]]);
});

test('favorite only acts on sessions and disarms hide; session grab moves and drops with visible feedback', t => {
  const actions = [];
  const ui = screen(t, 8, action => actions.push(action));
  const rows = [
    { id: 'one', directory: '/x', title: 'alpha beta gamma', status: 'idle', contextTokens: 1200 },
    { id: 'two', directory: '/x', title: 'next', status: 'idle', contextTokens: 500 },
  ];
  ui.width(24);
  ui.render(rows);
  ui.key('dF');
  assert.deepEqual(actions, [{ type: 'favorite', id: 'one' }]);
  assert.doesNotMatch(ui.raw(), /\x1b\[48;2;210;100;100m/);
  ui.key('b');
  const grabbed = ui.rawBody().join('\n');
  assert.doesNotMatch(grabbed, /B /);
  assert.match(ui.raw(), /\x1b\[48;2;255;232;210m/);
  assert.match(grabbed, /1\.2K/);
  assert.match(grabbed, /alpha/);
  ui.key(down);
  ui.key('b');
  assert.deepEqual(actions.slice(1), [{ type: 'move-session', id: 'one', delta: 1 }]);
  assert.doesNotMatch(ui.rawBody().join('\n'), /^B /m);
});

test('no-color session grab omits the marker and stale grabs clear', t => {
  const ui = screen(t, 8, () => {}, { NO_COLOR: '1' });
  const rows = [{ id: 'one', directory: '/x', title: 'a long title wraps', status: 'idle', contextTokens: 1200 }];
  ui.width(20);
  ui.render(rows);
  ui.key('b');
  assert.doesNotMatch(ui.rawBody().join('\n'), /B /);
  assert.doesNotMatch(ui.raw(), /\x1b\[48;2;255;232;210m/);
  assert.match(ui.rawBody().join('\n'), /1\.2K/);
  ui.render([]);
  ui.render(rows);
  assert.doesNotMatch(ui.rawBody().join('\n'), /B /);
});

test('clamp on removal, follow identity on refresh, ignore stale, background-running and empty slots', t => {
  const actions = [];
  const blue = { id: 'blue', title: 'blue', directory: b, status: 'finished' };
  const idle = { id: 'idle', title: 'idle', directory: b, status: 'idle' };
  const ui = screen(t, 8, action => { actions.push(action.id); ui.render([idle]); });
  ui.render([blue], { all: false, stale: 'offline' });
  ui.key('\r');
  ui.render([{ ...blue, work: { running: 1 } }]);
  ui.key('\r');
  ui.render([idle, blue]);
  assert.equal(ui.body()[2], '    ● blue');
  ui.key('\r\r');
  assert.equal(ui.body()[1], '    ● idle');
  ui.render([]);
  ui.key('\r');
  assert.deepEqual(actions, ['blue']);
});

test('r and R edit the selected title and submit rename only on Enter', t => {
  const actions = [];
  const ui = screen(t, 8, action => actions.push(action));
  ui.render([{ id: 'one', title: 'before', directory: '/x', status: 'idle' }]);
  ui.key('r');
  ui.key('\x7f\x7f\x7f\x7f\x7f\x7fafter\r');
  assert.deepEqual(actions, [{ type: 'rename', id: 'one', title: 'after' }]);
  ui.key('R');
  ui.key('next\r');
  assert.equal(actions[1].type, 'rename');
  ui.key('\x1b[1;5C');
  ui.key('\x1b');
  assert.equal(actions.length, 2);
});

test('D hides, Ctrl+D deletes only after the guarded confirmation, and Escape cancels', async t => {
  const actions = [];
  const ui = screen(t, 8, action => { actions.push(action); return true; });
  ui.render([{ id: 'one', title: 'one', directory: '/x', status: 'idle' }]);
  ui.key('D');
  assert.doesNotMatch(ui.raw(), /DELETE SESSION GLOBALLY/);
  ui.key('\x1b');
  await delay(150);
  assert.deepEqual(actions, []);
  ui.key('D');
  await delay(150);
  ui.key('D');
  await delay(150);
  assert.deepEqual(actions, [{ type: 'hide', id: 'one' }]);
  ui.key('\x04');
  assert.match(ui.raw(), /DELETE GLOBALLY: session \+ children/);
  assert.ok(ui.rawBody().some(line => line.includes('one')));
  ui.key('\x1b');
  await delay(50);
  assert.doesNotMatch(ui.raw(), /DELETE GLOBALLY:/);
  ui.key('\x04');
  await delay(150);
  ui.key('\x04');
  await delay(150);
  assert.deepEqual(actions[1], { type: 'delete', id: 'one' });
});

test('compact shifts the full wrapped row, guards repeats, and flashes purple only after acceptance', async t => {
  const actions = [];
  const ui = screen(t, 10, action => { actions.push(action); return true; });
  ui.width(28);
  ui.render([{ id: 'one', title: 'long title wraps at this width', directory: '/x', status: 'idle' }]);
  const initial = ui.rawBody().join('\n');
  ui.key('\x1b[C');
  const shifted = ui.rawBody().join('\n');
  assert.notEqual(shifted, initial);
  assert.match(shifted, /Compact/);
  for (const word of ['long', 'title', 'wraps', 'at', 'this', 'width']) assert.match(shifted, new RegExp(word));
  assert.match(shifted, /-/);
  ui.key('\x1b');
  await delay(50);
  assert.equal(ui.rawBody().join('\n'), initial);
  ui.key('\x1b[C');
  await delay(250);
  assert.deepEqual(actions, []);
  ui.key('\x1b[C');
  await delay(150);
  assert.deepEqual(actions, [{ type: 'compact', id: 'one' }]);
  assert.match(ui.raw(), /\x1b\[48;2;205;185;245m/);
  await delay(150);
  ui.key('\x1b[C');
  await delay(150);
  assert.equal(actions.length, 1, 'one right-arrow during the flash must not resubmit');
  await delay(1050);
  assert.doesNotMatch(ui.raw(), /\x1b\[48;2;205;185;245m/);
});

test('left arrows in CSI and SS3 fork with guarded blue and accepted-only purple feedback', async t => {
  const actions = [];
  const ui = screen(t, 10, action => { actions.push(action); return true; });
  ui.width(20);
  ui.render([{ id: 'one', title: 'selected session', directory: '/x', status: 'idle' }]);
  ui.key('\x1b[D');
  assert.match(ui.raw(), /Fork selected sess/);
  ui.key('\x1b');
  await delay(50);
  assert.doesNotMatch(ui.raw(), /Fork selected sess/);
  ui.key('\x1bOD');
  await delay(150);
  ui.key('\x1bOD');
  await delay(150);
  assert.deepEqual(actions, [{ type: 'fork', id: 'one' }]);
  assert.match(ui.raw(), /\x1b\[48;2;205;185;245m/);
  await delay(1050);
  assert.doesNotMatch(ui.raw(), /\x1b\[48;2;205;185;245m/);
});

test('compact failure clears without purple; timeout, navigation and reorder cancel pending confirmation', async t => {
  const actions = [];
  const ui = screen(t, 8, action => { actions.push(action); return false; }, { NO_COLOR: '1' });
  const rows = [
    { id: 'one', title: 'one', directory: '/x', status: 'idle' },
    { id: 'two', title: 'two', directory: '/x', status: 'idle' },
  ];
  ui.render(rows);
  ui.key('\x1b[C');
  await delay(150);
  ui.key('\x1b[C');
  await delay(180);
  assert.deepEqual(actions, [{ type: 'compact', id: 'one' }]);
  assert.doesNotMatch(ui.raw(), /Compact/);
  ui.key('\x1b[C');
  ui.key(down);
  await delay(150);
  assert.equal(actions.length, 1);
  ui.key('b');
  ui.key('\x1b');
  await delay(150);
  assert.equal(actions.length, 1);
  ui.key('\x1b[C');
  await delay(2050);
  assert.doesNotMatch(ui.raw(), /Compact/);
  assert.equal(actions.length, 1);
});
