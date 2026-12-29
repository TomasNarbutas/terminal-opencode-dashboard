import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { mutateSession } from './session-source.mjs';

async function fixture(t, status = 200, result = '{}') {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({
      method: req.method, path: req.url, body,
      auth: req.headers.authorization, content: req.headers['content-type'],
    });
    if (status === 307) res.setHeader('Location', '/redirected');
    res.writeHead(status === 200 && req.method !== 'POST' ? 204 : status);
    res.end(status === 200 ? result : 'private server detail');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, calls };
}

test('authenticated session actions encode one segment and send only the expected fields', async t => {
  const { origin, calls } = await fixture(t);
  const server = { origin, password: 'secret' };
  const id = 'a/b ?#%';
  const title = 'New "title"';
  for (const type of ['rename', 'delete', 'compact']) {
    await mutateSession(server, { type, id, title }, new AbortController().signal);
  }
  const path = '/api/session/a%2Fb%20%3F%23%25';
  const auth = `Basic ${Buffer.from('opencode:secret').toString('base64')}`;
  const content = 'application/json';
  assert.deepEqual(calls, [
    { method: 'PATCH', path, auth, content, body: JSON.stringify({ title }) },
    { method: 'DELETE', path, auth, content: undefined, body: '' },
    { method: 'POST', path: `${path}/compact`, auth, content, body: '{}' },
  ]);
});

test('fork posts an empty object once and returns the new session ID', async t => {
  const server = await fixture(t, 200, '{"data":{"id":"new"}}');
  server.password = 'secret';
  assert.equal(await mutateSession(server, { type: 'fork', id: 'a/b', title: 'ignored' }), 'new');
  assert.deepEqual(server.calls, [{
    method: 'POST', path: '/api/session/a%2Fb/fork', body: '{}',
    auth: `Basic ${Buffer.from('opencode:secret').toString('base64')}`, content: 'application/json',
  }]);
});

test('fork rejects malformed or unusable results without leaking details or retrying', async t => {
  const ids = [undefined, null, 42, '', ' ', '.', '..', '\ud800', 'source'];
  for (const result of ['private detail', '{"id":"new"}', ...ids.map(id => JSON.stringify({ data: { id } }))]) {
    const server = await fixture(t, 200, result);
    await assert.rejects(mutateSession(server, { type: 'fork', id: 'source' }), { message: 'Invalid fork response' });
    assert.equal(server.calls.length, 1);
  }
});

test('fork reports HTTP rejection without retrying', async t => {
  const server = await fixture(t, 409);
  await assert.rejects(mutateSession(server, { type: 'fork', id: 's' }), { message: 'HTTP 409' });
  assert.equal(server.calls.length, 1);
});

for (const [status, message] of [
  [401, 'Authentication required or rejected'], [409, 'HTTP 409'],
  [500, 'HTTP 500'], [307, 'Network request failed'],
]) {
  test(`HTTP ${status} is sanitized and never followed`, async t => {
    const server = await fixture(t, status);
    await assert.rejects(mutateSession(server, { type: 'compact', id: 's' }), { message });
    assert.equal(server.calls.length, 1);
    assert.equal(server.calls[0].auth, undefined);
  });
}

test('invalid actions, dot segments, nonlocal origins and cancellation send nothing', async t => {
  const server = await fixture(t);
  for (const id of ['', '.', '..', '\ud800']) {
    await assert.rejects(mutateSession(server, { type: 'delete', id }), /Invalid session ID/);
  }
  await assert.rejects(mutateSession(server, { type: 'rename', id: 's' }), /Invalid title/);
  await assert.rejects(mutateSession(server, { type: 'other', id: 's' }), /Invalid session action/);
  const action = { type: 'delete', id: 's' };
  await assert.rejects(mutateSession({ origin: 'http://example.invalid' }, action), /loopback/);
  await assert.rejects(mutateSession(server, action, AbortSignal.abort('private')), /Request cancelled/);
  assert.deepEqual(server.calls, []);
});
