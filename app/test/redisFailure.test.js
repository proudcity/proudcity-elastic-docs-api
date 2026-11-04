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
const indexAttach = require('../indexAttach');
const { rsmq, createRedisQ, sendMessage, withTimeout } = indexAttach._internal;

const AUTH = 'Basic ' + Buffer.from('tester:secret').toString('base64');
const METHODS = ['listQueues', 'createQueue', 'sendMessage', 'popMessage'];

function stub(impl) {
  const originals = {};
  for (const m of METHODS) originals[m] = rsmq[m];
  Object.assign(rsmq, impl);
  return () => Object.assign(rsmq, originals);
}

async function noUnhandled() {
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(unhandled, []);
}

test('createRedisQ resolves on queueExists', async () => {
  const restore = stub({
    listQueues: (cb) => cb(null, []),
    createQueue: (opts, cb) => cb(Object.assign(new Error('exists'), { name: 'queueExists' })),
  });
  try {
    await createRedisQ();
  } finally { restore(); }
  await noUnhandled();
});

test('createRedisQ resolves when the queue is created', async () => {
  const restore = stub({ listQueues: (cb) => cb(null, []), createQueue: (opts, cb) => cb(null, 1) });
  try {
    await createRedisQ();
  } finally { restore(); }
  await noUnhandled();
});

test('createRedisQ rejects on an unexpected createQueue response', async () => {
  const restore = stub({ listQueues: (cb) => cb(null, []), createQueue: (opts, cb) => cb(null, 0) });
  try {
    await assert.rejects(withTimeout(createRedisQ(), 200), /Unexpected createQueue response: 0/);
  } finally { restore(); }
  await noUnhandled();
});

test('createRedisQ rejects on a generic createQueue error', async () => {
  const restore = stub({ listQueues: (cb) => cb(null, []), createQueue: (opts, cb) => cb(new Error('boom')) });
  try {
    await assert.rejects(withTimeout(createRedisQ(), 200), /boom/);
  } finally { restore(); }
  await noUnhandled();
});

test('createRedisQ rejects when listQueues errors', async () => {
  const restore = stub({ listQueues: (cb) => cb(new Error('down')) });
  const error = console.error;
  console.error = () => {};
  try {
    await assert.rejects(withTimeout(createRedisQ(), 200), /Can't reach redis/);
  } finally { console.error = error; restore(); }
  await noUnhandled();
});

test('sendMessage rejects without an unhandled rejection when redis is down', async () => {
  const restore = stub({
    sendMessage: (opts, cb) => cb(new Error('down')),
    listQueues: (cb) => cb(new Error('down')),
  });
  const error = console.error;
  console.error = () => {};
  try {
    await assert.rejects(withTimeout(sendMessage({}), 200), /Can't reach redis/);
  } finally { console.error = error; restore(); }
  await noUnhandled();
});

test('sendMessage retries through createRedisQ and succeeds', async () => {
  let sends = 0;
  const restore = stub({
    sendMessage: (opts, cb) => (++sends === 1 ? cb(new Error('no queue')) : cb(null, null)),
    listQueues: (cb) => cb(null, []),
    createQueue: (opts, cb) => cb(Object.assign(new Error('exists'), { name: 'queueExists' })),
  });
  const error = console.error;
  console.error = () => {};
  try {
    await withTimeout(sendMessage({}), 200);
    assert.strictEqual(sends, 2);
  } finally { console.error = error; restore(); }
  await noUnhandled();
});

function post(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/send-attachments-auth', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: AUTH } },
    (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
}

test('HTTP behavior when redis fails', async (t) => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());

  const body = JSON.stringify({
    path: 'beta/_doc/1?pipeline=beta-attachment',
    indexedPath: 'beta/_doc/1',
    post: { ID: 1, attachments: ['https://storage.googleapis.com/proudcity/a.pdf'] },
  });
  const quiet = () => {
    const log = console.log, error = console.error;
    console.log = () => {}; console.error = () => {};
    return () => { console.log = log; console.error = error; };
  };

  await t.test('real client with redis refused returns 503 within the timeout', async () => {
    const unquiet = quiet();
    const start = Date.now();
    let status;
    try { status = await post(port, body); } finally { unquiet(); }
    assert.strictEqual(status, 503);
    assert.ok(Date.now() - start < 300 + 1000, `took ${Date.now() - start}ms`);
    await noUnhandled();
  });

  await t.test('immediate redis errors return 503 quickly', async () => {
    const restore = stub({
      sendMessage: (opts, cb) => cb(new Error('down')),
      listQueues: (cb) => cb(new Error('down')),
    });
    const unquiet = quiet();
    const start = Date.now();
    let status;
    try { status = await post(port, body); } finally { unquiet(); restore(); }
    assert.strictEqual(status, 503);
    assert.ok(Date.now() - start < 200, `took ${Date.now() - start}ms`);
    await noUnhandled();
  });

  await t.test('successful send returns 200', async () => {
    const restore = stub({
      sendMessage: (opts, cb) => cb(null, 'id'),
      popMessage: (opts, cb) => cb(null, {}),
    });
    const unquiet = quiet();
    let status;
    try { status = await post(port, body); } finally { unquiet(); restore(); }
    assert.strictEqual(status, 200);
    await noUnhandled();
  });
});
