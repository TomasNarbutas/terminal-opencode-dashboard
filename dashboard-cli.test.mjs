import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { discoverServers, DiscoveryError } from './server-discovery.mjs';

const cwd = import.meta.dirname;
const env = { ...process.env, TERM: 'xterm', XDG_STATE_HOME: '/dev/null', XDG_RUNTIME_DIR: '', DASHBOARD_OPENCODE_BIN: '/dev/null' };

test('discovery rejects relative or missing executable paths without echoing them',
  { skip: process.platform !== 'linux' }, async t => {
    const saved = process.env.DASHBOARD_OPENCODE_BIN;
    t.after(() => {
      if (saved === undefined) delete process.env.DASHBOARD_OPENCODE_BIN;
      else process.env.DASHBOARD_OPENCODE_BIN = saved;
    });
    for (const path of ['private-path', '/dev/null/private-path']) {
      process.env.DASHBOARD_OPENCODE_BIN = path;
      await assert.rejects(discoverServers(), error => {
        assert.ok(error instanceof DiscoveryError);
        assert.match(error.message, /DASHBOARD_OPENCODE_BIN/);
        assert.doesNotMatch(error.message, /private-path/);
        return true;
      });
    }
  });

test('launcher documents legend controls and rejects invalid flags or targets', () => {
  const run = (...args) => spawnSync('./dashboard', args, { cwd, env, encoding: 'utf8', timeout: 3000 });
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--no-legend/);
  assert.match(help.stdout, /\? to toggle/);
  for (const args of [['--legend', '--no-legend'], ['--bogus'], ['--all', '--all'],
    ['--no-legend', 'http://example.invalid:8000'], ['http://127.0.0.1:65536']]) {
    assert.equal(run(...args).status, 2, args.join(' '));
  }
});

for (const args of [[], ['--legend', '--all'], ['--no-legend']]) {
  test(`interactive startup ${args.join(' ') || '(default)'} and live toggle`, { timeout: 5000 }, async t => {
    // Exercise the real options and terminal adapter, never local server discovery.
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { runDashboard } from './dashboard.mjs';
      process.stdin.isTTY = process.stdout.isTTY = true;
      process.stdout.columns = 80;
      process.stdout.rows = 24;
      await runDashboard(${JSON.stringify(args)}, { discover: async () => ({ servers: [] }) });
    `], { cwd, env });
    t.after(() => child.kill());
    const exit = once(child, 'exit');
    let output = '';
    const frames = [];
    for await (const chunk of child.stdout) {
      output += chunk;
      const frame = output.split('\x1b[2J').at(-1);
      if (!frame.includes('no local servers found') || !frame.includes('\x1b[J')) continue;
      frames.push(frame.replace(/\x1b\[[\d;]*[A-Za-z]/g, ''));
      output = '';
      child.stdin.write(frames.length === 1 ? '?' : 'q');
    }
    assert.equal((await exit)[0], 0);
    assert.equal(frames.length, 2);
    const visible = args.includes('--no-legend') ? 1 : 0;
    assert.equal(frames[visible].split('\r\n').length, 24);
    assert.match(frames[visible], /\?/);
    assert.doesNotMatch(frames[1 - visible], /\?/);
  });
}
