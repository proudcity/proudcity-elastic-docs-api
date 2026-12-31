'use strict';

process.env.API_AUTH_USER = 'tester';
process.env.API_AUTH_PASS = 'secret';
process.env.REDIS = '127.0.0.1';
process.env.REDISPORT = '1';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const app = require('../app');

function status(port, authorization) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', 'content-length': 2 };
    if (authorization) headers.authorization = authorization;
    const req = http.request({ host: '127.0.0.1', port, path: '/send-attachments-auth', method: 'POST', headers },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end('{}');
  });
}

const basic = (pair) => 'Basic ' + Buffer.from(pair).toString('base64');

test('wrong credentials return 401, including wrong lengths (#328)', async (t) => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());

  const log = console.log;
  console.log = () => {};
  t.after(() => { console.log = log; });

  assert.strictEqual(await status(port), 401);
  assert.strictEqual(await status(port, basic('tester:wrong')), 401);
  assert.strictEqual(await status(port, basic('tester:s')), 401);
  assert.strictEqual(await status(port, basic('tester:' + 'x'.repeat(5000))), 401);
  assert.strictEqual(await status(port, basic('t:secret')), 401);
  assert.strictEqual(await status(port, basic('x'.repeat(5000) + ':secret')), 401);
  assert.strictEqual(await status(port, basic('tester:')), 401);
  assert.strictEqual(await status(port, 'Basic !!!not-base64'), 401);
  assert.strictEqual(await status(port, 'Bearer abc'), 401);
  assert.strictEqual(await status(port, basic('nocolon')), 401);
  assert.strictEqual(await status(port, basic('tester:secret')), 400, 'right credentials reach the handler');
});

test('body-parser errors keep their status, with no body and NODE_ENV unset', async (t) => {
  delete process.env.NODE_ENV;
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());

  const send = (body, type) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/send-attachments-auth', method: 'POST',
      headers: { 'content-type': type, 'content-length': Buffer.byteLength(body), authorization: basic('tester:secret') } },
    (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });

  const malformed = await send('{not json', 'application/json');
  assert.strictEqual(malformed.status, 400);
  assert.strictEqual(malformed.text, '');

  // Only JSON bodies are parsed: a urlencoded body reaches the handler empty.
  const log = console.log;
  console.log = () => {};
  let form;
  try { form = await send('path=x', 'application/x-www-form-urlencoded'); } finally { console.log = log; }
  assert.strictEqual(form.status, 400);
  assert.strictEqual(form.text, '');
});
