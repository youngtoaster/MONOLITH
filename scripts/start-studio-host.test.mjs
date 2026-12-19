import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createStudioHostControl, studioHostPort } from './start-studio-host.mjs';

test('the host launcher defaults to the Studio port and parses only one explicit port', () => {
  assert.equal(studioHostPort([]), 31955);
  assert.equal(studioHostPort(['--port', '12345']), 12345);
  for (const args of [['--port'], ['--port', '0'], ['--port', '65536'], ['--port', '1.5'],
      ['--listen', '0.0.0.0'], ['--port', '00'], ['--port', '1234', 'extra']]) {
    assert.throws(() => studioHostPort(args), /Usage/);
  }
});

test('the private host key is local, noncacheable and unavailable to another origin', async () => {
  const key = 'A'.repeat(43);
  const server = createStudioHostControl(key, 31955);
  assert.throws(() => createStudioHostControl('<'.repeat(43), 31955));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const request = (route, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}${route}`, { headers, method }, async (res) => {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers });
      });
      req.on('error', reject).end();
    });
    const local = await request('/');
    assert.equal(local.status, 200);
    assert.equal(local.headers['cache-control'], 'no-store');
    assert.match(local.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.match(local.body, new RegExp(`value="${key}"`));
    assert.match(local.body, /127\.0\.0\.1:31955/);
    for (const req of [
      request('/', { Host: 'rebinding.example' }),
      request('/', { 'Sec-Fetch-Site': 'cross-site' }),
      request('/', { 'Sec-Fetch-Site': 'same-site' }),
      request('/anything'),
      request('/', {}, 'POST'),
    ]) {
      const result = await req;
      assert.ok(result.status >= 400);
      assert.ok(!result.body.includes(key));
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
