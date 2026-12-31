'use strict';

const net = require('node:net');
const test = require('node:test');
const assert = require('node:assert');

const PASSWORD = 'SuperSecretPW123';

test('a failed Redis AUTH never puts the password in the logs (#366)', async (t) => {
  const server = net.createServer((socket) => {
    socket.on('data', (d) => {
      socket.write(/AUTH/i.test(d.toString())
        ? '-WRONGPASS invalid username-password pair or user is disabled.\r\n'
        : '+PONG\r\n');
    });
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  process.env.API_AUTH_USER = 'tester';
  process.env.API_AUTH_PASS = 'secret';
  process.env.REDIS = '127.0.0.1';
  process.env.REDISPORT = String(server.address().port);
  process.env.REDISPASSWORD = PASSWORD;

  const captured = [];
  const originals = {};
  for (const m of ['log', 'error', 'warn', 'info']) {
    originals[m] = console[m];
    console[m] = (...args) => captured.push(args.map((a) => require('node:util').inspect(a, { depth: 5 })).join(' '));
  }
  t.after(() => { Object.assign(console, originals); server.close(); });

  require('../app');
  const { rsmq, logRedisError } = require('../indexAttach')._internal;

  // Exercise the path the client takes, plus the helper with an error carrying args.
  rsmq.listQueues(() => {});
  await new Promise((r) => setTimeout(r, 700));
  logRedisError(Object.assign(new Error('WRONGPASS'), { args: [PASSWORD], command: 'AUTH', code: 'WRONGPASS' }));
  rsmq.redis.emit('error', Object.assign(new Error('boom'), { args: [PASSWORD], errors: [{ args: [PASSWORD] }] }));

  Object.assign(console, originals);
  assert.ok(captured.length > 0, 'expected some log output');
  assert.ok(!captured.join('\n').includes(PASSWORD), 'password leaked into logs');
});
