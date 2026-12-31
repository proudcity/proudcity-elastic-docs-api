'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

function loadConfig(env) {
  const saved = {};
  for (const k of ['MAX_JSON_BODY', 'ATTACHMENT_URL_PREFIXES', 'REDIS_TIMEOUT_MS', 'REDISPASSWORD']) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  Object.assign(process.env, env);
  const modPath = require.resolve('../config');
  delete require.cache[modPath];
  const warn = console.warn;
  const warnings = [];
  console.warn = (m) => warnings.push(m);
  try {
    return { config: require('../config'), warnings };
  } finally {
    console.warn = warn;
    delete require.cache[modPath];
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
}

test('MAX_JSON_BODY defaults to 10mb', () => {
  assert.strictEqual(loadConfig({}).config.maxJsonBody, '10mb');
});

test('MAX_JSON_BODY accepts integers and units', () => {
  for (const v of ['1048576', '512kb', '2MB', '100b']) {
    assert.strictEqual(loadConfig({ MAX_JSON_BODY: v }).config.maxJsonBody, v);
  }
});

test('garbage MAX_JSON_BODY falls back to 10mb with a warning', () => {
  for (const v of ['banana', '0', '-5mb', '10gb', '', '1.5mb']) {
    const { config, warnings } = loadConfig({ MAX_JSON_BODY: v });
    assert.strictEqual(config.maxJsonBody, '10mb', v);
    assert.strictEqual(warnings.length, 1, v);
  }
});

test('MAX_JSON_BODY=1kb makes a 2KB body return 413', async () => {
  // Fresh process so app.js reads the env at require time.
  const script = `
    process.env.API_AUTH_USER='u'; process.env.API_AUTH_PASS='p'; process.env.REDISPORT='1';
    const http=require('http'); const app=require('./app');
    const s=http.createServer(app).listen(0,'127.0.0.1',()=>{
      const body=JSON.stringify({pad:'a'.repeat(2048)});
      const r=http.request({host:'127.0.0.1',port:s.address().port,path:'/send-attachments-auth',method:'POST',
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(body),authorization:'Basic '+Buffer.from('u:p').toString('base64')}},
        (res)=>{console.log('STATUS '+res.statusCode);process.exit(0);});
      r.end(body);
    });`;
  const out = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, MAX_JSON_BODY: '1kb' }, encoding: 'utf8', timeout: 15000,
  });
  assert.match(out.stdout, /STATUS 413/, out.stderr);
});

test('REDIS_TIMEOUT_MS defaults to 3000', () => {
  assert.strictEqual(loadConfig({}).config.redisTimeoutMs, 3000);
});

test('REDIS_TIMEOUT_MS accepts a positive integer', () => {
  assert.strictEqual(loadConfig({ REDIS_TIMEOUT_MS: '1500' }).config.redisTimeoutMs, 1500);
});

test('garbage REDIS_TIMEOUT_MS falls back to 3000 with a warning', () => {
  for (const v of ['abc', '0', '1e4', '3000ms', '-5', '99', '60001', '99999999999']) {
    const { config, warnings } = loadConfig({ REDIS_TIMEOUT_MS: v });
    assert.strictEqual(config.redisTimeoutMs, 3000, v);
    assert.strictEqual(warnings.length, 1, v);
  }
});

test('ATTACHMENT_URL_PREFIXES defaults to the proudcity bucket', () => {
  assert.deepStrictEqual(loadConfig({}).config.attachmentUrlPrefixes, ['https://storage.googleapis.com/proudcity/']);
});

test('ATTACHMENT_URL_PREFIXES parsing edge cases', () => {
  const def = ['https://storage.googleapis.com/proudcity/'];
  let r = loadConfig({ ATTACHMENT_URL_PREFIXES: 'https://a.example/x/, https://b.example/y/' });
  assert.deepStrictEqual(r.config.attachmentUrlPrefixes, ['https://a.example/x/', 'https://b.example/y/']);
  // Missing trailing slash, relative, credentials, bad scheme are skipped.
  r = loadConfig({ ATTACHMENT_URL_PREFIXES: 'https://a.example/x,/rel/,https://u:p@a.example/,ftp://a.example/,https://ok.example/z/' });
  assert.deepStrictEqual(r.config.attachmentUrlPrefixes, ['https://ok.example/z/']);
  assert.strictEqual(r.warnings.length, 4);
  // None valid -> default.
  r = loadConfig({ ATTACHMENT_URL_PREFIXES: 'nonsense,https://a.example/x' });
  assert.deepStrictEqual(r.config.attachmentUrlPrefixes, def);
  r = loadConfig({ ATTACHMENT_URL_PREFIXES: '' });
  assert.deepStrictEqual(r.config.attachmentUrlPrefixes, def);
  // Normalization: default port and case.
  r = loadConfig({ ATTACHMENT_URL_PREFIXES: 'HTTPS://Storage.Googleapis.com:443/proudcity/' });
  assert.deepStrictEqual(r.config.attachmentUrlPrefixes, def);
  // A bare origin would allow the whole host (every public GCS bucket).
  r = loadConfig({ ATTACHMENT_URL_PREFIXES: 'https://storage.googleapis.com,https://storage.googleapis.com/' });
  assert.deepStrictEqual(r.config.attachmentUrlPrefixes, def);
});

test('REDISPASSWORD is read into config.redispass', () => {
  assert.strictEqual(loadConfig({}).config.redispass, undefined);
  assert.strictEqual(loadConfig({ REDISPASSWORD: 'pw' }).config.redispass, 'pw');
});

test('RedisSMQ options carry a password only when one is set', () => {
  process.env.API_AUTH_USER = 'tester';
  process.env.API_AUTH_PASS = 'secret';
  process.env.REDIS = '127.0.0.1';
  process.env.REDISPORT = '1';
  require('../app'); // sets global.config, which indexAttach reads
  const { buildRedisOptions } = require('../indexAttach')._internal;
  const base = { redis: 'h', redisport: 1 };
  assert.ok(!('password' in buildRedisOptions(base)));
  assert.ok(!('password' in buildRedisOptions({ ...base, redispass: '' })));
  assert.strictEqual(buildRedisOptions({ ...base, redispass: 'pw' }).password, 'pw');
});
