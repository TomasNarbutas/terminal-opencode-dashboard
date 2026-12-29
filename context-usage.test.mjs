import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createContextUsage } from './context-usage.mjs';

const tokens = { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } };
const assistant = { type: 'assistant', tokens };
const rows = new Map([['root', {}], ['child', { parentID: 'root' }]]);
function setup(load) {
  const usage = createContextUsage(load, new AbortController().signal);
  usage.sync(rows, usage.revision);
  return usage;
}

test('cache-only reads skip cold roots but return seeded usage', async () => {
  const calls = [];
  const usage = setup(async id => { calls.push(id); return { data: [assistant] }; });
  assert.equal(usage.contextTokens('root', false), undefined);
  await tick();
  assert.deepEqual(calls, []);
  usage.contextTokens('root');
  await tick();
  assert.equal(usage.contextTokens('root', false), 15);
  assert.deepEqual(calls, ['root']);
});

test('lazy root seeds are bounded, deduplicated and never polled on failure', async () => {
  const calls = [];
  const usage = setup(async id => { calls.push(id); await tick(); throw Error(); });
  usage.sync(new Map([...rows, ['a', {}], ['b', {}], ['c', {}]]), usage.revision);
  for (const id of ['child', 'missing', 'root', 'root', 'a', 'b', 'c']) {
    assert.equal(usage.contextTokens(id), undefined);
  }
  assert.deepEqual(calls, ['root', 'a', 'b']);
  await tick();
  usage.contextTokens('root');
  assert.deepEqual(calls, ['root', 'a', 'b', 'c']);
});

test('live usage wins over late history and resets on completed compaction', async () => {
  const usage = setup(async () => ({ data: [] }));
  const read = () => usage.contextTokens('root');
  const send = (type, extra) => usage.event({ type, data: { sessionID: 'root', ...extra } });
  read();
  send('session.step.ended', { tokens });
  await tick();
  assert.equal(read(), 15);
  send('session.step.failed', { tokens: { ...tokens, input: 8 } });
  assert.equal(read(), 15);
  send('session.step.failed', { tokens: { ...tokens, input: 8 }, cost: 0 });
  assert.equal(read(), 22);
  send('session.compaction.ended', { tokens });
  assert.equal(read(), undefined);
  send('session.step.ended', { tokens: { ...tokens, input: -1 } });
  assert.equal(read(), undefined);
});

test('newest-first history respects completed compaction and strict revert boundaries', async () => {
  const revert = { messageID: 'cut' };
  const data = [{ type: 'compaction', status: 'completed' }, { ...assistant, id: 'cut',
    tokens: { ...tokens, input: 20 } }, { type: 'compaction', status: 'failed' }, assistant];
  const usage = setup(async () => ({ data }));
  async function read() {
    usage.contextTokens('root');
    await tick();
    return usage.contextTokens('root');
  }
  usage.sync(new Map([['root', { revert: { messageID: 'missing' } }]]), 0);
  assert.equal(await read(), undefined);
  usage.event({ type: 'session.revert.staged', data: { sessionID: 'root', revert } });
  usage.sync(rows, 0);
  assert.equal(await read(), 15);
  usage.event({ type: 'session.revert.cleared', data: { sessionID: 'root' } });
  assert.equal(await read(), undefined);
});
