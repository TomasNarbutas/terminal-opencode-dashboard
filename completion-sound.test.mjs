import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { completionHandler, playCompletionSound } from './dashboard.mjs';
import { createDashboardState } from './dashboard-state.mjs';

test('only visible root finishes chime, once per run, even without a publisher', () => {
  let sounds = 0;
  const handler = completionHandler(true, undefined, () => sounds++);
  const state = createDashboardState(handler, { hidden: ['hidden'] });
  const time = Date.now();
  const root = { projectID: 'project', created: time, updated: time };
  const sessions = new Map([['root', root], ['child', { ...root, parentID: 'root' }], ['hidden', root]]);
  const sync = (running, status) => state.sync({ sessions, running,
    work: status ? [{ origin: 'root', status, time }] : [] }, time);
  sync([]);
  sync(['hidden']);
  sync([], 'running');
  sync([], 'success');
  assert.equal(sounds, 0);
  sync(['root', 'child'], 'running');
  sync(['child'], 'running');
  assert.equal(sounds, 0);
  sync([], 'running');
  assert.equal(sounds, 1);
  state.rows();
  sync([], 'success');
  state.action({ type: 'acknowledge', id: 'root' });
  sync([]);
  assert.equal(sounds, 1);
  sync(['root']);
  sync([]);
  assert.equal(sounds, 2);
});

test('piped output keeps publisher unchanged', () => {
  const publish = () => {};
  assert.equal(completionHandler(false, publish, assert.fail), publish);
});

function isolate(t) {
  const previous = process.env.XDG_STATE_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-volume-'));
  process.env.XDG_STATE_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function volume(...args) {
  return spawnSync(join(import.meta.dirname, 'dashboard'), ['volume', ...args], { encoding: 'utf8' });
}

test('launcher updates the next chime, including mute and player default', t => {
  const dir = isolate(t);
  const file = join(dir, 'terminal-opencode-dashboard', 'volume.json');
  const calls = [];
  const play = () => playCompletionSound((command, args) => {
    calls.push([command, ...args]);
    return { once() {}, unref() {} };
  });
  const sound = '/usr/share/sounds/freedesktop/stereo/complete.oga';
  assert.equal(volume().stdout, 'player default\n');
  for (const [level, scaled] of [[50, 32768], [0, 0], [100, 65536], [2, 1311]]) {
    const result = volume(String(level));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${level}%\n`);
    assert.equal(volume().stdout, `${level}%\n`);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')), level);
    play();
    assert.deepEqual(calls.splice(0), level ? [['paplay', `--volume=${scaled}`, sound]] : []);
  }
  for (const invalid of ['{', '"50"', '101', '-1', '0.5', 'null']) {
    writeFileSync(file, invalid);
    assert.equal(volume().stdout, 'player default\n');
    play();
    assert.deepEqual(calls.splice(0), [['paplay', sound]]);
  }
});

test('invalid commands preserve volume and failed saves report an error', t => {
  const dir = isolate(t);
  assert.equal(volume('25').status, 0);
  for (const args of [[''], ['-1'], ['101'], ['1.5'], ['1e1'], ['50%'], ['0', 'extra']]) {
    assert.equal(volume(...args).status, 2);
    assert.equal(readFileSync(join(dir, 'terminal-opencode-dashboard', 'volume.json'), 'utf8'), '25');
  }
  process.env.XDG_STATE_HOME = join(dir, 'terminal-opencode-dashboard', 'volume.json');
  const failed = volume('50');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /failed to save volume/);
});

test('failed playback does not interrupt publisher delivery', t => {
  isolate(t);
  const events = [];
  let onError;
  let command;
  const handler = completionHandler(true, event => events.push(event), () => playCompletionSound((...args) => {
    command = args;
    if (onError) throw new Error('spawn failed');
    return { once(name, fn) { if (name === 'error') onError = fn; }, unref() {} };
  }));
  const event = { sessionID: 'root', backgroundRunning: true };
  handler(event);
  assert.deepEqual(command, ['paplay', ['/usr/share/sounds/freedesktop/stereo/complete.oga'], { stdio: 'ignore' }]);
  onError(new Error('missing player'));
  handler(event);
  assert.deepEqual(events, [event, event]);
});
