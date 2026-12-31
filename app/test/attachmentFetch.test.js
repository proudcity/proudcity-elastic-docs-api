'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const { createAttachmentFetcher, buildBlockList } = require('../attachmentFetch');

const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }];
const GCS = 'https://storage.googleapis.com/proudcity/';

function blockedFetcher(resolve) {
  return createAttachmentFetcher({
    prefixes: [GCS, 'https://allowed.test/'],
    resolve: resolve || (async () => PUBLIC_IP),
  });
}

function assertBlocked(fn, pattern) {
  assert.throws(fn, (err) => err.code === 'ATTACHMENT_URL_BLOCKED' && (!pattern || pattern.test(err.message)));
}

test('internal ES host and localhost are rejected by the allowlist', () => {
  const f = blockedFetcher();
  assertBlocked(() => f.validateAttachmentUrl('http://elasticsearch-client.elasticsearch:9200/_cat/indices'), /not allowlisted/);
  assertBlocked(() => f.validateAttachmentUrl('http://localhost:9200/'), /not allowlisted/);
  assertBlocked(() => f.validateAttachmentUrl('https://storage.googleapis.com.evil.example/proudcity/a.pdf'), /not allowlisted/);
});

test('IP literals are rejected', () => {
  const f = createAttachmentFetcher({ prefixes: ['http://127.0.0.1/', 'http://169.254.169.254/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/'] });
  for (const u of ['http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/']) {
    assertBlocked(() => f.validateAttachmentUrl(u), /blocked address/);
  }
});

test('decimal, hex and octal IP forms are rejected even when a prefix would allow them', () => {
  const f = createAttachmentFetcher({ prefixes: ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://0x7f.1/'] });
  for (const u of ['http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://0x7f.1/']) {
    assertBlocked(() => f.validateAttachmentUrl(u), /blocked address/);
  }
});

test('block list covers expected ranges and IPv4-mapped IPv6', () => {
  const list = buildBlockList();
  for (const [addr, fam] of [['10.27.248.119', 'ipv4'], ['172.16.0.1', 'ipv4'], ['192.168.1.1', 'ipv4'], ['100.64.0.1', 'ipv4'], ['0.0.0.0', 'ipv4'], ['255.255.255.255', 'ipv4'], ['fe80::1', 'ipv6'], ['::ffff:10.0.0.1', 'ipv6'], ['64:ff9b::a00:1', 'ipv6']]) {
    assert.ok(list.check(addr, fam), addr);
  }
  // Review 2026-11-03 (I2): IPv4-compatible, IPv4-translated, local-use NAT64,
  // site-local, Teredo and discard.
  for (const addr of ['::7f00:1', '::ffff:0:7f00:1', '64:ff9b:1::1', 'fec0::1', '2001::1', '100::1']) {
    assert.ok(list.check(addr, 'ipv6'), addr);
  }
  assert.ok(!list.check('93.184.216.34', 'ipv4'));
  // GCS's real IPv6 space stays allowed.
  assert.ok(!list.check('2607:f8b0:4005:80b::201b', 'ipv6'));
});

test('credentials, prefix confusion and path traversal are rejected', () => {
  const f = blockedFetcher();
  assertBlocked(() => f.validateAttachmentUrl('https://user:pw@storage.googleapis.com/proudcity/a.pdf'), /credentials/);
  assertBlocked(() => f.validateAttachmentUrl('https://storage.googleapis.com/proudcityevil/a.pdf'), /not allowlisted/);
  assertBlocked(() => f.validateAttachmentUrl('https://storage.googleapis.com/proudcity/../other/a.pdf'), /not allowlisted/);
  assertBlocked(() => f.validateAttachmentUrl('http://storage.googleapis.com/proudcity/a.pdf'), /not allowlisted/);
  assertBlocked(() => f.validateAttachmentUrl('https://storage.googleapis.com:8443/proudcity/a.pdf'), /not allowlisted/);
  assertBlocked(() => f.validateAttachmentUrl(null), /not a string/);
  assertBlocked(() => f.validateAttachmentUrl(GCS + 'a'.repeat(3000)), /too long/);
  assertBlocked(() => f.validateAttachmentUrl('not a url'), /unparseable/);
});

test('allowed GCS URL passes', () => {
  const f = blockedFetcher();
  assert.strictEqual(f.validateAttachmentUrl(GCS + '2026/a.pdf').href, GCS + '2026/a.pdf');
});

function callLookup(f, host, opts) {
  return new Promise((resolve) => {
    const args = opts === undefined ? [host] : [host, opts];
    f.lookup(...args, (err, a, b) => resolve({ err, a, b }));
  });
}

test('lookup returns the stubbed public IP in both callback shapes', async () => {
  const f = blockedFetcher();
  const single = await callLookup(f, 'storage.googleapis.com', {});
  assert.deepStrictEqual([single.err, single.a, single.b], [null, '93.184.216.34', 4]);
  const all = await callLookup(f, 'storage.googleapis.com', { all: true });
  assert.deepStrictEqual(all.a, PUBLIC_IP);
  const noOpts = await callLookup(f, 'storage.googleapis.com');
  assert.strictEqual(noOpts.a, '93.184.216.34');
});

test('lookup rejects private, mixed and link-local answers', async () => {
  for (const answers of [
    [{ address: '10.27.248.119', family: 4 }],
    [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }],
    [{ address: 'fe80::1', family: 6 }],
  ]) {
    const f = blockedFetcher(async () => answers);
    for (const opts of [{}, { all: true }]) {
      const r = await callLookup(f, 'storage.googleapis.com', opts);
      assert.ok(r.err && r.err.code === 'ATTACHMENT_URL_BLOCKED', JSON.stringify(answers));
    }
  }
});

// Local server on 127.0.0.1. The injected resolver/blockList let tests reach
// it under an allowlisted name; the default fetcher can never do this.
function startServer(handler) {
  const hits = { count: 0 };
  const server = http.createServer((req, res) => { hits.count++; handler(req, res); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, port: server.address().port })));
}

function localFetcher(port, extra = {}) {
  return createAttachmentFetcher({
    prefixes: [`http://allowed.test:${port}/`],
    blockList: new net.BlockList(),
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    ...extra,
  });
}

test('fetch succeeds and follows 2 allowed redirects', async () => {
  const { server, hits, port } = await startServer((req, res) => {
    if (req.url === '/a') { res.writeHead(302, { location: '/b' }); return res.end(); }
    if (req.url === '/b') { res.writeHead(302, { location: `http://allowed.test:${port}/c` }); return res.end(); }
    res.end('pdf-bytes');
  });
  try {
    const res = await localFetcher(port).fetchAttachment(`http://allowed.test:${port}/a`);
    assert.strictEqual(await res.text(), 'pdf-bytes');
    assert.strictEqual(hits.count, 3);
  } finally { server.close(); }
});

test('allowlisted name resolving to a private address is blocked with 0 hits', async () => {
  const { server, hits, port } = await startServer((req, res) => res.end('secret'));
  try {
    const f = localFetcher(port, { blockList: buildBlockList(), resolve: async () => [{ address: '10.27.248.119', family: 4 }] });
    await assert.rejects(f.fetchAttachment(`http://allowed.test:${port}/x`), (e) => e.code === 'ATTACHMENT_URL_BLOCKED');
    assert.strictEqual(hits.count, 0);
  } finally { server.close(); }
});

test('allowlisted name resolving to loopback is blocked by the default block list', async () => {
  const { server, hits, port } = await startServer((req, res) => res.end('secret'));
  try {
    const f = localFetcher(port, { blockList: buildBlockList() });
    await assert.rejects(f.fetchAttachment(`http://allowed.test:${port}/x`), (e) => e.code === 'ATTACHMENT_URL_BLOCKED');
    assert.strictEqual(hits.count, 0);
  } finally { server.close(); }
});

test('redirects to blocked targets are rejected', async () => {
  for (const target of ['http://169.254.169.254/latest/meta-data/', 'http://evil.example/x', 'http://[::1]/']) {
    const { server, port } = await startServer((req, res) => { res.writeHead(302, { location: target }); res.end(); });
    try {
      const f = localFetcher(port);
      await assert.rejects(f.fetchAttachment(`http://allowed.test:${port}/x`), (e) => e.code === 'ATTACHMENT_URL_BLOCKED', target);
    } finally { server.close(); }
  }
});

test('redirect to an allowlisted name resolving to 10.x is rejected', async () => {
  const second = await startServer((req, res) => res.end('secret'));
  const port2 = second.port;
  const first = await startServer((req, res) => { res.writeHead(302, { location: `http://internal.test:${port2}/x` }); res.end(); });
  try {
    const g = createAttachmentFetcher({
      prefixes: [`http://allowed.test:${first.port}/`, `http://internal.test:${port2}/`],
      blockList: (() => { const b = new net.BlockList(); b.addSubnet('10.0.0.0', 8, 'ipv4'); return b; })(),
      resolve: async (host) => [{ address: host === 'internal.test' ? '10.0.0.9' : '127.0.0.1', family: 4 }],
    });
    await assert.rejects(g.fetchAttachment(`http://allowed.test:${first.port}/x`), (e) => e.code === 'ATTACHMENT_URL_BLOCKED');
    assert.strictEqual(second.hits.count, 0);
  } finally { first.server.close(); second.server.close(); }
});

test('more than 5 redirects is rejected, exactly 5 is allowed', async () => {
  const { server, port } = await startServer((req, res) => {
    const n = parseInt(req.url.slice(1), 10);
    if (n > 0) { res.writeHead(302, { location: `/${n - 1}` }); return res.end(); }
    res.end('done');
  });
  try {
    const f = localFetcher(port);
    const ok = await f.fetchAttachment(`http://allowed.test:${port}/5`);
    assert.strictEqual(await ok.text(), 'done');
    await assert.rejects(f.fetchAttachment(`http://allowed.test:${port}/6`), (e) => /too many redirects/.test(e.message));
  } finally { server.close(); }
});

test('https to http redirect is rejected', async () => {
  const { server, port } = await startServer((req, res) => { res.writeHead(302, { location: `http://allowed.test:${port}/x` }); res.end(); });
  try {
    // Prefix allows https only; the redirect target is http, so it fails the prefix check.
    const f = createAttachmentFetcher({
      prefixes: ['https://allowed.test/'],
      blockList: new net.BlockList(),
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const url = f.validateAttachmentUrl('https://allowed.test/a');
    assert.ok(url);
    assertBlocked(() => f.validateAttachmentUrl(`http://allowed.test:${port}/x`), /not allowlisted/);
  } finally { server.close(); }
});

test('online: PCD427 parity PDF downloads', { skip: !process.env.DOCSAPI_ONLINE_TESTS }, async () => {
  const { fetchAttachment } = require('../attachmentFetch');
  const url = process.env.DOCSAPI_ONLINE_URL || GCS + 'beta/uploads/2021/08/Agenda-July-12-2021-final.pdf';
  const res = await fetchAttachment(url);
  assert.ok(res.ok, `status ${res.status}`);
  await res.body.cancel();
});

test('PoC URLs from #322 are rejected', () => {
  const f = blockedFetcher();
  assertBlocked(() => f.validateAttachmentUrl('http://169.254.169.254/'), /blocked address|not allowlisted/);
  assertBlocked(() => f.validateAttachmentUrl('http://elasticsearch:9200/_cat/indices'), /not allowlisted/);
});
