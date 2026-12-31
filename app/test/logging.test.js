'use strict';

process.env.API_AUTH_USER = 'tester';
process.env.API_AUTH_PASS = 'secret';
process.env.REDIS = '127.0.0.1';
process.env.REDISPORT = '1';
process.env.REDIS_TIMEOUT_MS = '300';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const app = require('../app');
const { redactUrlForLog, sanitizeForLog, describeElasticError } = require('../indexAttach')._internal;

const AUTH = 'Basic ' + Buffer.from('tester:secret').toString('base64');

test('redactUrlForLog drops userinfo, query and fragment', () => {
  const out = redactUrlForLog('https://u:p@storage.googleapis.com/proudcity/a.pdf?X-Goog-Signature=abc#f');
  assert.ok(!out.includes('u:p'));
  assert.ok(!out.includes('X-Goog-Signature'));
  assert.ok(!out.includes('#f'));
  assert.ok(out.includes('storage.googleapis.com/proudcity/a.pdf'));
});

test('redactUrlForLog keeps a marker that a query existed', () => {
  assert.ok(redactUrlForLog('https://example.com/a.pdf?sig=SECRET').endsWith('?…'));
  assert.ok(!redactUrlForLog('https://example.com/a.pdf').includes('?'));
});

test('redactUrlForLog handles unparseable values without CR/LF or the query', () => {
  const out = redactUrlForLog('not a url\r\nFAKE LINE?secret=1');
  assert.ok(!/[\r\n]/.test(out));
  assert.ok(!out.includes('secret'));
});

test('redactUrlForLog strips userinfo from unparseable values', () => {
  assert.ok(!redactUrlForLog('//user:pass@[bad host/x').includes('pass'));
});

test('redactUrlForLog echoes nothing for non-http(s) or unparseable URLs', () => {
  assert.strictEqual(redactUrlForLog('user:secret@storage.googleapis.com/x?sig=1'), '[unparseable url]');
  assert.strictEqual(redactUrlForLog('http://u:pa/ss@[bad/x'), '[unparseable url]');
  assert.strictEqual(redactUrlForLog('ftp://u:p@host/x'), '[unparseable url]');
  assert.strictEqual(redactUrlForLog('not a url\r\nFAKE LINE?secret=1'), '[unparseable url]');
});

test('sanitizeForLog strips C1 and bidi characters', () => {
  const out = sanitizeForLog('a\u009bb\u202ec\u2066d\u2028e\u007ff');
  assert.strictEqual(out, 'a?b?c?d?e?f');
});

test('describeElasticError logs only type and reason, without query strings', () => {
  const body = JSON.stringify({ error: { type: 'mapper_parsing_exception', reason: 'bad value https://h/x?sig=SECRET here', root_cause: [{ x: 'LEAK' }] }, status: 400 });
  const out = describeElasticError(body);
  assert.ok(out.includes('mapper_parsing_exception'));
  assert.ok(!out.includes('SECRET') && !out.includes('LEAK'));
});

test('describeElasticError sanitizes, strips and caps unparseable bodies', () => {
  const out = describeElasticError('plain\r\nFAKE https://h/x?sig=SECRET ' + 'z'.repeat(2000));
  assert.ok(!/[\r\n]/.test(out) && !out.includes('SECRET'));
  assert.ok(out.length <= 500);
});

test('redactUrlForLog rejects non-strings', () => {
  assert.strictEqual(redactUrlForLog(42), '[non-string]');
  assert.strictEqual(redactUrlForLog(undefined), '[non-string]');
});

test('redactUrlForLog caps long URLs at 120 characters', () => {
  assert.ok(redactUrlForLog('https://example.com/' + 'a'.repeat(1000)).length <= 120);
});

test('sanitizeForLog honors the max and strips control characters', () => {
  assert.strictEqual(sanitizeForLog('x'.repeat(1000), 500).length, 500);
  assert.strictEqual(sanitizeForLog('x'.repeat(1000)).length, 120);
  assert.strictEqual(sanitizeForLog('a\r\nb'), 'a??b');
});

function request(port, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('responses carry no X-Powered-By header (PCD439)', async (t) => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());

  const home = await request(port, { path: '/', method: 'GET' });
  assert.strictEqual(home.statusCode, 200);
  assert.strictEqual(home.headers['x-powered-by'], undefined);

  const noAuth = await request(port, { path: '/send-attachments-auth', method: 'POST' });
  assert.strictEqual(noAuth.statusCode, 401);
  assert.strictEqual(noAuth.headers['x-powered-by'], undefined);

  const body = JSON.stringify({});
  const log = console.log;
  console.log = () => {};
  let bad;
  try {
    bad = await request(port, { path: '/send-attachments-auth', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: AUTH } }, body);
  } finally { console.log = log; }
  assert.strictEqual(bad.statusCode, 400);
  assert.strictEqual(bad.headers['x-powered-by'], undefined);
});
