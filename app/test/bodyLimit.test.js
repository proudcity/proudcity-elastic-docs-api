'use strict';

process.env.API_AUTH_USER = 'tester';
process.env.API_AUTH_PASS = 'secret';
process.env.REDIS = '127.0.0.1';
process.env.REDISPORT = '1';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const app = require('../app');

const AUTH = 'Basic ' + Buffer.from('tester:secret').toString('base64');

function post(port, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/send-attachments-auth', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } },
    (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    // The server may answer and close before the whole body is written.
    req.on('error', (err) => (err.code === 'ECONNRESET' || err.code === 'EPIPE' ? resolve(null) : reject(err)));
    req.end(body);
  });
}

function jsonOfSize(bytes) {
  return JSON.stringify({ path: 'bad', post: { attachments: ['x'], pad: 'a'.repeat(bytes) } });
}

test('body limits', async (t) => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());

  await t.test('authenticated 500KB body reaches the handler (400, not 413)', async () => {
    assert.strictEqual(await post(port, jsonOfSize(500 * 1024), { authorization: AUTH }), 400);
  });

  await t.test('authenticated 11MB body returns 413', async () => {
    assert.strictEqual(await post(port, jsonOfSize(11 * 1024 * 1024), { authorization: AUTH }), 413);
  });

  await t.test('unauthenticated 11MB body returns 401', async () => {
    assert.strictEqual(await post(port, jsonOfSize(11 * 1024 * 1024), {}), 401);
  });
});
