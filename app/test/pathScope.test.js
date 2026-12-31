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
const { rsmq, MAX_ATTACHMENTS } = require('../indexAttach')._internal;

const AUTH = 'Basic ' + Buffer.from('tester:secret').toString('base64');
const ATTACHMENTS = ['https://storage.googleapis.com/proudcity/a.pdf'];

function post(port, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/send-attachments-auth', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: AUTH } },
    (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
}

test('path and indexedPath must agree (PCD435)', async (t) => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());

  const origSend = rsmq.sendMessage, origPop = rsmq.popMessage;
  let sent = 0;
  rsmq.sendMessage = (opts, cb) => { sent++; cb(null, 'id'); };
  rsmq.popMessage = (opts, cb) => cb(null, {});
  const log = console.log;
  console.log = () => {};
  t.after(() => { rsmq.sendMessage = origSend; rsmq.popMessage = origPop; console.log = log; });

  const valid = (over = {}) => ({
    path: 'beta/_doc/5?pipeline=beta-attachment',
    indexedPath: 'beta/_doc/5',
    post: { ID: 5, attachments: ATTACHMENTS },
    ...over,
  });

  await t.test('valid WordPress shape returns 200', async () => {
    assert.strictEqual(await post(port, valid()), 200);
  });

  await t.test('exactly MAX_ATTACHMENTS returns 200', async () => {
    const list = Array.from({ length: MAX_ATTACHMENTS }, () => ATTACHMENTS[0]);
    assert.strictEqual(await post(port, valid({ post: { ID: 5, attachments: list } })), 200);
  });

  await t.test('string post.ID returns 200', async () => {
    assert.strictEqual(await post(port, valid({ post: { ID: '5', attachments: ATTACHMENTS } })), 200);
  });

  const rejected = {
    'different index': { indexedPath: 'petaluma-ca/_doc/5' },
    'different doc id': { indexedPath: 'beta/_doc/6' },
    'pipeline for another index': { path: 'beta/_doc/5?pipeline=petaluma-ca-attachment' },
    'post.ID differs from doc id': { post: { ID: 6, attachments: ATTACHMENTS } },
    'missing post.ID': { post: { attachments: ATTACHMENTS } },
    'post.ID with trailing characters': { post: { ID: '5\r\nx', attachments: ATTACHMENTS } },
    'post.ID as an array': { post: { ID: [5], attachments: ATTACHMENTS } },
    'attachments as an object with a huge length': { post: { ID: 5, attachments: { length: 10000000 } } },
    'attachments as a string': { post: { ID: 5, attachments: 'https://storage.googleapis.com/proudcity/a.pdf' } },
    'non-string attachment element': { post: { ID: 5, attachments: [ATTACHMENTS[0], { x: 1 }] } },
    'too many attachments': { post: { ID: 5, attachments: Array.from({ length: MAX_ATTACHMENTS + 1 }, () => ATTACHMENTS[0]) } },
    'empty attachments': { post: { ID: 5, attachments: [] } },
    'missing attachments': { post: { ID: 5 } },
    'indexedPath with trailing slash': { indexedPath: 'beta/_doc/5/' },
    'indexedPath with a query': { indexedPath: 'beta/_doc/5?pipeline=beta-attachment' },
    'indexedPath not a string': { indexedPath: ['beta/_doc/5'] },
    'path with extra query': { path: 'beta/_doc/5?pipeline=beta-attachment&x=1' },
  };
  for (const [name, over] of Object.entries(rejected)) {
    await t.test(`${name} returns 400 and queues nothing`, async () => {
      const before = sent;
      assert.strictEqual(await post(port, valid(over)), 400);
      assert.strictEqual(sent, before);
    });
  }

  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(unhandled, []);
});
