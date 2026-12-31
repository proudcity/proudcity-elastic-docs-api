'use strict';

// Strip anything that looks like embedded basic-auth credentials
// (scheme://user:pass@host) out of an error's message/stack before it
// hits the log, since app.js has no visibility into what a rejected
// promise or thrown error is carrying.
function sanitizeErrorForLog(err) {
  const raw = (err && err.stack) ? err.stack : String(err);
  return raw.replace(/:\/\/[^/@\s]+:[^/@\s]+@/g, '://[redacted]@');
}

// A crash now means a k8s restart with backoff, so both of these need to
// log before anything else happens.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection: ' + sanitizeErrorForLog(reason));
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception: ' + sanitizeErrorForLog(err));
  // Don't keep running with unknown state; exit so k8s restarts cleanly.
  process.exit(1);
});

global.__base = __dirname + '/';

const express = require('express'),
      http = require('http'),
      crypto = require('crypto'),
      bodyParser = require('body-parser'),
      // basic-auth 3 is ESM-only; require() of ESM is supported on Node >= 22.12.
      basicAuth = require('basic-auth');


global.config = require(__base + 'config');

const app = express();

// PCD439: don't advertise the framework in an X-Powered-By header.
app.disable('x-powered-by');

// Compares two fixed-length sha256 digests instead of the raw strings, so
// crypto.timingSafeEqual never throws on a length mismatch and a wrong-length
// guess can't be distinguished by timing from a wrong-value one.
function safeCompare(a, b) {
  const digestA = crypto.createHash('sha256').update(String(a)).digest();
  const digestB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

global.routeAuth = function (req, res, next) {
  function unauthorized(res) {
    res.set('WWW-Authenticate', 'Basic realm=Authorization Required');
    return res.status(401).send();
  };

  // basic-auth 3 parses a header string and throws on a non-string, so a
  // missing Authorization header has to become ''.
  var user = basicAuth.parse(req.headers.authorization || '');

  if (!user || !user.name || !user.pass) {
    return unauthorized(res);
  };

  const userMatches = safeCompare(user.name, process.env.API_AUTH_USER || '');
  const passMatches = safeCompare(user.pass, process.env.API_AUTH_PASS || '');

  if (userMatches && passMatches) {
    return next();
  } else {
    return unauthorized(res);
  };
};

// No CORS middleware: the only callers are WordPress backends, server to server (#330).
// No global body parser either: the only caller sends application/json, which
// is parsed on the one route that needs it, after auth.

// Test home route
app.get('/', function(req, res) {
    res.send('Hello');
});

// Init http. TLS terminates outside the pod; the service is ClusterIP-only (PCD438).
if (require.main === module) {
  const httpServer = http.createServer(app);
  httpServer.listen(config.port);

  // Node is PID 1 in the distroless image, so SIGTERM has no default handler
  // and the pod would wait out the whole grace period. Close and exit.
  // popMessage removes a job from Redis before the work starts, so wait for
  // the job in progress to finish (capped under the 30s
  // terminationGracePeriodSeconds) instead of dropping it.
  const SHUTDOWN_MAX_WAIT_MS = 25000;
  process.on('SIGTERM', () => {
    console.log('SIGTERM received; finishing current job and shutting down');
    setTimeout(() => process.exit(0), SHUTDOWN_MAX_WAIT_MS + 2000).unref();
    httpServer.close();
    httpServer.closeIdleConnections();
    require('./indexAttach')._internal.drainWorker(SHUTDOWN_MAX_WAIT_MS).then((idle) => {
      if (!idle) {
        console.log('Shutdown wait expired with a job still in progress');
      }
      process.exit(0);
    });
  });
}

const indexAttach = require('./indexAttach');

// PCD463: unauthenticated probe endpoint. It only pings Redis, never touches
// Elasticsearch or caller data, and never echoes error text. Only state
// changes are logged so kubelet probes don't flood the log.
let healthy = true;
app.get('/healthz', function(req, res) {
  indexAttach._internal.healthCheck().then(() => {
    if (!healthy) {
      healthy = true;
      console.log('Health check recovered: redis reachable');
    }
    res.send('ok');
  }).catch((err) => {
    if (healthy) {
      healthy = false;
      console.log('Health check failing: ' + indexAttach._internal.sanitizeForLog(String(err && err.message || err)));
    }
    res.status(503).send('redis unavailable');
  });
});

// PCD269: auth-required attachment indexing. The previous unauthenticated
// /send-attachments route was removed in phase E.2 after the soak window
// confirmed every active caller had migrated.
// The JSON parser sits after routeAuth so unauthenticated callers can't make
// the pod buffer a large body (PCD434).
app.post('/send-attachments-auth', routeAuth, bodyParser.json({ limit: config.maxJsonBody }), indexAttach);

// Final error handler: keep the status of errors raised by body-parser (400,
// 413, ...) and send no body, so no message or stack ever leaves the pod,
// whatever NODE_ENV is.
app.use((err, req, res, next) => {
  res.status(err.status || err.statusCode || 500).end();
});

module.exports = app;