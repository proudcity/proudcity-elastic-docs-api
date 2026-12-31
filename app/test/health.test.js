'use strict';

process.env.API_AUTH_USER = 'tester';
process.env.API_AUTH_PASS = 'secret';
process.env.REDIS = '127.0.0.1';
process.env.REDISPORT = '1';
process.env.REDIS_TIMEOUT_MS = '300';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const unhandled = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

const app = require('../app');
const { rsmq, redisRetryStrategy, REDIS_CONNECT_TIMEOUT_MS, MAX_INFLIGHT_SENDS } = require('../indexAttach')._internal;

const AUTH = 'Basic ' + Buffer.from('tester:secret').toString('base64');

function request(port, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function quiet() {
  const log = console.log, error = console.error;
  console.log = () => {}; console.error = () => {};
  return () => { console.log = log; console.error = error; };
}

test('retry_strategy backs off but never past 5s', () => {
  for (const attempt of [1, 10, 10_000]) {
    const delay = redisRetryStrategy({ attempt });
    assert.strictEqual(typeof delay, 'number');
    assert.ok(delay > 0 && delay <= 5000, `attempt ${attempt} -> ${delay}`);
  }
});

test('connect_timeout is the largest value Node timers accept', () => {
  assert.strictEqual(REDIS_CONNECT_TIMEOUT_MS, 2147483647);
  assert.strictEqual(rsmq.redis.connect_timeout, 2147483647);
});

test('CONNECTION_BROKEN exits the process', () => {
  const exit = process.exit;
  const unquiet = quiet();
  let code;
  process.exit = (c) => { code = c; };
  try {
    rsmq.redis.emit('error', Object.assign(new Error('gave up'), { code: 'CONNECTION_BROKEN' }));
  } finally { process.exit = exit; unquiet(); }
  assert.strictEqual(code, 1);
});

test('other redis errors do not exit the process', () => {
  const exit = process.exit;
  let called = false;
  process.exit = () => { called = true; };
  const unquiet = quiet();
  try {
    rsmq.redis.emit('error', new Error('some other failure'));
  } finally { process.exit = exit; unquiet(); }
  assert.strictEqual(called, false);
});

test('/healthz and the backlog cap', async (t) => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());

  const origPing = rsmq.redis.ping;
  const origReady = Object.getOwnPropertyDescriptor(rsmq.redis, 'ready');
  const setReady = (value) => Object.defineProperty(rsmq.redis, 'ready', { get: () => value, set: () => {}, configurable: true });
  setReady(true);
  t.after(() => {
    rsmq.redis.ping = origPing;
    if (origReady) Object.defineProperty(rsmq.redis, 'ready', origReady); else delete rsmq.redis.connected;
  });

  await t.test('200 ok when redis answers, no auth, no X-Powered-By', async () => {
    rsmq.redis.ping = (cb) => cb(null, 'PONG');
    const res = await request(port, { path: '/healthz', method: 'GET' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.text, 'ok');
    assert.strictEqual(res.headers['x-powered-by'], undefined);
  });

  await t.test('503 without leaking the error', async () => {
    rsmq.redis.ping = (cb) => cb(new Error('secret-internal-detail'));
    const unquiet = quiet();
    let res;
    try { res = await request(port, { path: '/healthz', method: 'GET' }); } finally { unquiet(); }
    assert.strictEqual(res.status, 503);
    assert.ok(!res.text.includes('secret-internal-detail'));
  });

  await t.test('503 within 1.5s when ping never answers', async () => {
    rsmq.redis.ping = () => {};
    const unquiet = quiet();
    const start = Date.now();
    let res;
    try { res = await request(port, { path: '/healthz', method: 'GET' }); } finally { unquiet(); }
    assert.strictEqual(res.status, 503);
    assert.ok(Date.now() - start < 1500, `took ${Date.now() - start}ms`);
  });

  await t.test('503 without queueing a PING when redis is not connected', async () => {
    let pings = 0;
    rsmq.redis.ping = () => { pings++; };
    setReady(false);
    const unquiet = quiet();
    let res;
    try { res = await request(port, { path: '/healthz', method: 'GET' }); } finally { unquiet(); setReady(true); }
    assert.strictEqual(res.status, 503);
    assert.strictEqual(pings, 0);
  });

  await t.test('concurrent probes share one PING', async () => {
    let pings = 0;
    rsmq.redis.ping = (cb) => { pings++; setTimeout(() => cb(null, 'PONG'), 50); };
    const results = await Promise.all(Array.from({ length: 5 }, () => request(port, { path: '/healthz', method: 'GET' })));
    assert.ok(results.every((r) => r.status === 200));
    assert.strictEqual(pings, 1);
    rsmq.redis.ping = (cb) => cb(null, 'PONG');
    assert.strictEqual((await request(port, { path: '/healthz', method: 'GET' })).status, 200);
  });

  await t.test('backlog cap answers 503 at once, then recovers', async () => {
    const origSend = rsmq.sendMessage, origPop = rsmq.popMessage;
    const pending = [];
    rsmq.sendMessage = (opts, cb) => { pending.push(cb); };
    rsmq.popMessage = (opts, cb) => cb(null, {});
    const unquiet = quiet();
    const body = JSON.stringify({
      path: 'beta/_doc/1?pipeline=beta-attachment',
      indexedPath: 'beta/_doc/1',
      post: { ID: 1, attachments: ['https://storage.googleapis.com/proudcity/a.pdf'] },
    });
    const send = () => request(port, { path: '/send-attachments-auth', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: AUTH } }, body);
    try {
      // The first MAX_INFLIGHT_SENDS time out (503 after REDIS_TIMEOUT_MS) but stay in flight.
      const first = await Promise.all(Array.from({ length: MAX_INFLIGHT_SENDS }, send));
      assert.ok(first.every((r) => r.status === 503));
      assert.strictEqual(pending.length, MAX_INFLIGHT_SENDS);

      const start = Date.now();
      const over = await send();
      assert.strictEqual(over.status, 503);
      assert.ok(Date.now() - start < 150, `took ${Date.now() - start}ms`);
      assert.strictEqual(pending.length, MAX_INFLIGHT_SENDS, 'rsmq must not be called over the cap');

      // Settle the hung sends; the counter drains and requests are accepted again.
      pending.forEach((cb) => cb(null, null));
      await new Promise((r) => setImmediate(r));
      rsmq.sendMessage = (opts, cb) => cb(null, null);
      const after = await send();
      assert.strictEqual(after.status, 200);
    } finally {
      unquiet();
      rsmq.sendMessage = origSend;
      rsmq.popMessage = origPop;
    }
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(unhandled, []);
  });
});

test('drainWorker resolves immediately when the worker is idle', async () => {
  const { drainWorker } = require('../indexAttach')._internal;
  const started = Date.now();
  assert.strictEqual(await drainWorker(1000), true);
  assert.ok(Date.now() - started < 500);
});
