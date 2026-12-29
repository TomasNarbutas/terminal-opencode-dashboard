import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDashboardState, favoriteKey, nextLocalMidnight } from './dashboard-state.mjs';
import { loadView, saveView } from './view-store.mjs';

const now = new Date(2026, 4, 1, 12).getTime();
const sessions = new Map(['/a', '/b', '/a', '/b', undefined, undefined].map((directory, i) =>
  [String(i), { title: String(i), directory, created: now - i, updated: now - i }]));
function open(saved, running = []) {
  const state = createDashboardState(undefined, saved);
  state.sync({ sessions, running }, now);
  return state;
}
const ids = state => [...state.groups(state.rows(now)).values()].map(rows => rows.map(row => row.id).join(''));
const move = (state, id, delta) => state.action({ type: 'move-session', id, delta }, now);

test('moves clamp within directory slots and survive priority changes and restart', () => {
  const state = open();
  assert.deepEqual(ids(state), ['02', '13', '45']);
  move(state, '0', -1);
  assert.deepEqual(state.view().sessionOrders, []);
  move(state, '0', 10);
  move(state, '5', -10);
  assert.deepEqual(ids(state), ['20', '13', '54']);
  assert.deepEqual(state.view().sessionOrders, [['/a', ['2', '0']], ['Unknown directory', ['5', '4']]]);
  state.sync({ sessions, running: ['0', '3'] }, now);
  assert.deepEqual(ids(state), ['20', '31', '54']);
  assert.deepEqual(ids(open(state.view(), ['0', '3'])), ['20', '31', '54']);
});

test('favorites span directories, persist past midnight and survive order reset until toggled off', () => {
  const state = open();
  for (const id of ['0', '1']) state.action({ type: 'favorite', id });
  move(state, favoriteKey('1'), -1);
  assert.deepEqual(state.view().sessionOrders, [['Favorite', ['1', '0']]]);
  const next = nextLocalMidnight(now);
  const restored = open(state.view());
  restored.sync({ sessions, running: [] }, next);
  assert.deepEqual(restored.groups(restored.rows(next)).get('Favorite'), [
    { id: '1', title: '1', directory: '/b', status: 'idle', favorite: true },
    { id: '0', title: '0', directory: '/a', status: 'idle', favorite: true },
  ]);
  restored.action({ type: 'reset' });
  assert.deepEqual(restored.rows(next).map(row => row.id), ['0', '1', '2', '3', '4', '5']);
  restored.action({ type: 'favorite', id: '0' });
  assert.deepEqual(restored.rows(next).filter(row => row.favorite).map(row => row.id), ['1']);
  assert.equal('favorite' in restored.rows(now)[0], false);
});

test('older sessions stay visible across restarts unless hidden; reset brings them back', () => {
  const first = open();
  first.action({ type: 'hide', id: '2' });
  const later = now + 90 * 86400000;
  const restored = createDashboardState(undefined, first.view());
  restored.sync({ sessions, running: [] }, later);
  assert.deepEqual(ids(restored), ['0', '13', '45']);
  restored.action({ type: 'reset' });
  assert.deepEqual(ids(restored), ['02', '13', '45']);
});

test('fork goes below source rather than first; unrelated activity still sorts automatically', () => {
  const state = open();
  state.action({ type: 'forked', id: '2', forkId: '6' });
  const rows = new Map(sessions);
  rows.set('6', { ...sessions.get('2'), created: now + 1, updated: now + 1 });
  state.sync({ sessions: rows, running: [] }, now + 1);
  assert.equal(ids(state)[0], '026');
  rows.get('6').forkOf = '2';
  rows.set('7', { ...rows.get('6'), created: now + 2, updated: now + 2 });
  rows.set('8', { ...rows.get('7'), forkOf: '7' });
  const restored = createDashboardState(undefined, state.view());
  restored.sync({ sessions: rows, running: [] }, now + 2);
  assert.equal(ids(restored)[0], '02786');
  restored.sync({ sessions: rows, running: ['2'] }, now + 3);
  assert.equal(ids(restored)[0], '27860');
  restored.action({ type: 'hide', id: '2' });
  assert.equal(ids(restored)[0], '7860');
});

test('fork from Favorite handles early list events and persists both manual positions', () => {
  const state = open({ favorites: ['0','2'], sessionOrders: [['Favorite', ['2','0']], ['/a', ['0','2']]] });
  const rows = new Map(sessions);
  rows.set('6', { ...sessions.get('2'), forkOf: '2', created: now + 1, updated: now + 1 });
  state.sync({ sessions: rows, running: [] }, now + 1);
  state.action({ type: 'forked', id: favoriteKey('2'), forkId: '6' });
  const restored = createDashboardState(undefined, state.view());
  restored.sync({ sessions: rows, running: [] }, now + 1);
  const groups = restored.groups(restored.rows());
  assert.deepEqual(groups.get('Favorite').map(row => row.id), ['2','6','0']);
  assert.deepEqual(groups.get('/a').map(row => row.id), ['0','2','6']);
});

test('directory and Favorite orders are independent; both occurrences act on the same session', () => {
  const state = open();
  for (const id of ['0', '2']) state.action({ type: 'favorite', id });
  move(state, '2', -1);
  assert.deepEqual(ids(state), ['20', '02', '13', '45']);
  move(state, favoriteKey('2'), -1);
  assert.deepEqual(ids(open(state.view())), ['20', '20', '13', '45']);
  const updated = new Map(sessions);
  updated.set('2', { ...updated.get('2'), title: 'renamed' });
  state.sync({ sessions: updated, running: [] }, now);
  const groups = state.groups(state.rows(now));
  assert.equal(groups.get('/a')[0], groups.get('Favorite')[0]);
  assert.equal(groups.get('/a')[0].title, 'renamed');
  state.action({ type: 'favorite', id: favoriteKey('2') });
  assert.deepEqual(ids(state), ['20', '0', '13', '45']);
});

test('confirmed server changes clear old aliases and deleted favorite references even after SSE', () => {
  const state = open({ aliases: [['0', 'old']], favorites: ['0'], sessionOrders: [['/a', ['0', '2']]] });
  state.action({ type: 'renamed', id: favoriteKey('0') });
  assert.deepEqual(state.view().aliases, []);
  state.sync({ sessions: new Map(), running: [] }, now);
  state.action({ type: 'deleted', id: '0' });
  assert.deepEqual(state.view().favorites, []);
  assert.deepEqual(state.view().sessionOrders, [['/a', ['2']]]);
});

test('view store accepts legacy files, round trips moves and favorites, rejects malformed fields', t => {
  const home = mkdtempSync(join(tmpdir(), 'session-order-'));
  const old = process.env.XDG_STATE_HOME;
  t.after(() => {
    if (old === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.XDG_STATE_HOME = home;
  const legacy = { order: ['/a'], aliases: [['0', 'zero']], hidden: ['4'] };
  assert.ok(saveView(legacy));
  const state = open(loadView());
  assert.equal(state.rows(now)[0].title, 'zero');
  move(state, '2', -1);
  state.action({ type: 'favorite', id: '1' });
  const view = { order: legacy.order, ...state.view() };
  assert.ok(saveView(view));
  assert.deepEqual(loadView(), view);
  for (const invalid of [{ favorites: [null] }, { sessionOrders: [['/a', '2']] },
    { sessionOrders: [['/a', ['\n']]] }]) {
    assert.ok(saveView({ ...view, ...invalid }));
    assert.deepEqual(loadView(), {});
  }
});
