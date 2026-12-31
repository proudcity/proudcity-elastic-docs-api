'use strict';

const RedisSMQ = require('rsmq')
const { fetchAttachment } = require('./attachmentFetch');

const name = 'proudElastic';

// PCD463: reconnect to Redis forever instead of giving up after the redis
// client's default 1 hour retry budget (connect_timeout). A retry_strategy
// alone isn't enough, because the connect_timeout check still runs when it
// returns a number. connect_timeout is also used as the per-attempt socket
// timeout, and Node clamps timers above 2^31-1 ms to 1 ms, so Infinity would
// make every connect time out at once. 2147483647 (about 24.8 days) is the
// largest safe value.
const REDIS_CONNECT_TIMEOUT_MS = 2147483647;

// Back off 0.5s per attempt, capped at 5s.
function redisRetryStrategy({ attempt }) {
  return Math.min(attempt * 500, 5000);
}

// #366: the password is only passed when REDISPASSWORD is set (non-empty), so
// the image can roll out before docsapiredis requires auth. Never log it.
function buildRedisOptions(cfg) {
  const options = {
    host: cfg.redis,
    port: cfg.redisport,
    ns: name,
    retry_strategy: redisRetryStrategy,
    connect_timeout: REDIS_CONNECT_TIMEOUT_MS,
  };
  if (cfg.redispass) {
    options.password = cfg.redispass;
  }
  return options;
}

const rsmq = new RedisSMQ(buildRedisOptions(config));

// redis 3.1.2 attaches the failing command's arguments to reply errors
// (err.args), which for a failed AUTH is [password], and rsmq's own error
// listener prints the whole error object. Scrub args before any other
// listener sees the error (#366).
function scrubRedisError(err) {
  if (!err || typeof err !== 'object') {
    return;
  }
  delete err.args;
  if (Array.isArray(err.errors)) {
    err.errors.forEach(scrubRedisError);
  }
}
rsmq.redis.prependListener('error', scrubRedisError);

// Log only identifying fields of a Redis error, never the object itself.
function logRedisError(err, logger = console.error) {
  scrubRedisError(err);
  const parts = ['name', 'code', 'command'].map((k) => err && err[k]).filter(Boolean);
  const message = err && err.message || err;
  logger('Redis error: ' + sanitizeForLog(parts.concat(String(message)).join(' '), 300));
}

// Backstop: if the client ends anyway, exit so Kubernetes restarts the pod
// (same choice app.js makes for uncaught exceptions).
rsmq.redis.on('error', (err) => {
  if (err && err.code === 'CONNECTION_BROKEN') {
    console.error('Redis client gave up; exiting so Kubernetes restarts the pod');
    process.exit(1);
  }
});

// Sends whose sendMessage() promise hasn't settled. A send that timed out
// (503) still sits in the redis offline queue holding its payload, so this
// counts the underlying promise, not the timeout race.
const MAX_INFLIGHT_SENDS = 20;
let inflightSends = 0;

const HEALTH_TIMEOUT_MS = 1000;

const delay = 5;

let processing = false;
// Set on SIGTERM so the worker finishes its current job but pops no more.
let draining = false;

/**
 * Build Redis Queue
 */
function createRedisQ() {
  return new Promise((resolve, reject) => {
    rsmq.listQueues( function (err, queues) {
      if ( err ){
        logRedisError(err);
        reject(new Error('Can\'t reach redis: ' + (err && err.message || err)));
      }
      else if (!queues.length) {
        rsmq.createQueue({ qname: name, maxsize: -1 }, function (err, resp) {
          if (err) {
            // Another pod or an earlier call already created it.
            if (err.name === 'queueExists') {
              return resolve();
            }
            return reject(err);
          }
          if (resp===1) {
            console.log('Queue created: ' + name);
            return resolve();
          }
          reject(new Error('Unexpected createQueue response: ' + resp));
        });
      } else {
        console.log('Active queues: ' + queues.join( ',' ) )
        resolve();
      }
    });
  });
}

/**
 * Rejects if the promise hasn't settled within ms. The redis client queues
 * commands offline while Redis is down and only gives up after connect_timeout
 * (1 hour by default), so callbacks can take that long to fire.
 *
 * A 503 after a timeout doesn't mean the message wasn't enqueued: the offline
 * queue can still deliver it when Redis comes back. That's safe because the
 * worker PUTs to a fixed <index>/_doc/<id>, so a duplicate just overwrites.
 */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Resolves if Redis answers PING within HEALTH_TIMEOUT_MS. Touches nothing
 * else (no Elasticsearch, no caller data).
 */
let pendingPing = null;
function healthCheck() {
  // While disconnected, a PING would sit in the offline queue, so every probe
  // during an outage would add one. Fail fast instead.
  // `ready`, not `connected`: redis 3 sets connected as soon as the socket
  // opens, but commands still go to the offline queue until the ready check
  // (and AUTH) pass. A wrong password can hold that state indefinitely.
  if (!rsmq.redis.ready) {
    return Promise.reject(new Error('redis not ready'));
  }
  // Concurrent probes share one PING.
  if (!pendingPing) {
    pendingPing = withTimeout(new Promise((resolve, reject) => {
      rsmq.redis.ping((err, reply) => (err ? reject(err) : resolve(reply)));
    }), HEALTH_TIMEOUT_MS).finally(() => { pendingPing = null; });
  }
  return pendingPing;
}

/**
 * Gets a doc from elastic
 */
function getIndexedDoc(task) {
  const path = `${task.indexedPath}?_source_includes=attachments&_source_excludes=*data,*content`;
  
  return getElastic(path)
    .then((result) => {
      if (!result.found || !result._source) {
        return null;
      }
      return result._source;
    });
}

/**
 * Requests doc, encodes to base64.
 * Buffers in memory instead of a temp file; enforces MAX_ATTACHMENT_BYTES
 * both against Content-Length (when present) and against the bytes
 * actually read, so an oversized body never gets fully buffered.
 * Resolves { encoded, bytes } so callers can track a download budget.
 */
function getEncodedDoc(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);

  return fetchAttachment(url, { signal: controller.signal })
    .then((res) => {
      if (!res.ok) {
        controller.abort();
        throw new Error(`status ${res.status}`);
      }

      const contentLength = res.headers.get('content-length');
      if (contentLength && Number(contentLength) > config.maxAttachmentBytes) {
        controller.abort();
        throw new Error(`content-length ${contentLength} exceeds ${config.maxAttachmentBytes} byte cap`);
      }

      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;

      const read = () => reader.read().then(({ done, value }) => {
        if (done) {
          const buffer = Buffer.concat(chunks);
          // Drop the individual read buffers now that they're copied
          // into the single concatenated buffer.
          chunks.length = 0;
          return buffer;
        }
        received += value.length;
        if (received > config.maxAttachmentBytes) {
          controller.abort();
          throw new Error(`body exceeded ${config.maxAttachmentBytes} byte cap`);
        }
        chunks.push(value);
        return read();
      });

      return read();
    })
    .then((buffer) => {
      // Release the raw bytes as soon as the base64 copy exists.
      const encoded = buffer.toString('base64');
      const bytes = buffer.length;
      return { encoded, bytes };
    })
    .finally(() => clearTimeout(timer));
}

/**
 * Attaches base64 encoding to post attachments
 * Downloads run sequentially (concurrency 1) and share a per-task byte
 * budget of config.maxAttachmentBytes: once that budget is used up, any
 * remaining attachments are dropped without attempting a download.
 * @TODO deal with multple docs?
 */
function attachEncodedDocs(task, indexed) {
  /**
   * Gets the saved attachment data for a given file name
   */
  const getIndexedData = (attachment) => {
    if (!indexed || !indexed.attachments || !indexed.attachments.length) {
      return null;
    }
    return indexed.attachments
      .filter(item => item.file === attachment)
      .reduce((prev, curr) => curr || prev, null);
  };

  return new Promise((resolve, reject) => {
    if (task.post && task.post.attachments && task.post.attachments.length) {
      const attachments = task.post.attachments;
      // Do we even need to post?
      let newAttachment = false;
      let budgetRemaining = config.maxAttachmentBytes;

      // Walk the attachments one at a time instead of firing every
      // download in parallel, so a single task can't pile up several
      // large in-flight buffers at once.
      const runSequential = (index) => {
        if (index >= attachments.length) {
          return Promise.resolve();
        }

        const attachment = attachments[index];

        // Already have this doc?
        const indexedData = getIndexedData(attachment);
        if (indexedData) {
          console.log('Doc already exists in elastic: ' + redactUrlForLog(attachment));
          attachments[index] = indexedData;
          return runSequential(index + 1);
        }

        if (budgetRemaining <= 0) {
          console.log(`Dropping attachment ${redactUrlForLog(attachment)}: per-task download budget exhausted`);
          attachments[index] = null;
          return runSequential(index + 1);
        }

        // Get encoded
        console.log('Fetching and encoding: ' + redactUrlForLog(attachment));
        return getEncodedDoc(attachment)
          .then(({ encoded, bytes }) => {
            console.log('Encode success: ' + redactUrlForLog(attachment));
            attachments[index] = { file: attachment, data: encoded };
            // Set flag
            newAttachment = true;
            budgetRemaining -= bytes;
          })
          .catch((error) => {
            console.log(`Dropping attachment ${redactUrlForLog(attachment)}: ${sanitizeForLog(String(error && error.message || error))}`);
            attachments[index] = null;
          })
          .then(() => runSequential(index + 1));
      };

      runSequential(0)
        .then(() => {
          // Compact: drop the nulls left by failed/dropped downloads
          // instead of leaving holes that JSON.stringify would turn into
          // null.
          task.post.attachments = task.post.attachments.filter(Boolean);
          if (!newAttachment) {
            // Nothing new
            return reject('Post has no new attachments');
          } else if (!task.post.attachments.length) {
            // Errors occurred
            return reject('After encoding, post no longer has any attachments');
          }
          resolve(task.post);
        })
        .catch((error) => {
          console.log(sanitizeForLog(String(error && error.message || error)));
          reject(error.message);
        });
    } else {
      reject('No attachments');
    }
  });
}

/**
 * Sends to elastic
 */
function getElastic(path) {
  const url = `${config.elasticsearch}:9200/${path}`;

  return fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  }).then((res) => {
    if (res.status === 200) {
      return res.json();
    }
    return res.text().then((body) => {
      console.log('Elasticsearch error: ' + describeElasticError(body));
      throw new Error('Failed getting from elastic');
    });
  });
}

/**
 * Sends to elastic
 */
function sendElastic(path, post) {
  const url = `${config.elasticsearch}:9200/${path}`;
  console.log(`Attemping to index post ID: ${sanitizeForLog(String(post.ID))}, to url: ${url}`);

  return fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(post),
    signal: AbortSignal.timeout(120_000),
  }).then((res) => {
    if (res.ok) {
      return;
    }
    return res.text().then((body) => {
      console.log('Elasticsearch error: ' + describeElasticError(body));
      throw new Error('Failed sending to elastic');
    });
  });
}

/**
 * Send to the server
 */
function postToElastic(message) {

  console.log('Post to elastic beginning');

  const erroring = (reason) => {
    console.log('Post failed: ' + sanitizeForLog(String(reason)));
    processing = false;
    nextInQueue();
  }

  let task;
  try {
    task = JSON.parse(message.message);
  } catch(e) {
    console.log(sanitizeForLog(String(e && e.message || e)));
    return erroring('Initial parse failed');
  }

  // Run
  getIndexedDoc(task).then((indexed) => {
    attachEncodedDocs(task, indexed).then((post) => {
      sendElastic(task.path, post).then(() => {
        console.log(`Success post ID: ${sanitizeForLog(String(post.ID))}, to path: ${sanitizeForLog(String(task.path))}`);
        processing = false;
        nextInQueue();
      }).catch(erroring);
    }).catch(erroring);
  }).catch((error) => erroring(error && error.message || error));
}

/**
 * Run down the queue
 */
function nextInQueue() {
  if (!processing && !draining) {
    processing = true;
    rsmq.popMessage({ qname: name }, function (err, message) {
      if ( err ){
        logRedisError(err, console.log);
        processing = false;
        return
      }
      // Queue finished
      if (!message.id) {
        processing = false;
        return
      }
      // List how many remaining
      rsmq.getQueueAttributes({ qname: name }, function (err, resp) {
        if ( err ) {
          return;
        }

        console.log('Queue msgs remaining: ' + resp.msgs);
      });
      // Post it
      postToElastic(message);
    });
  }
}

// Don't index all at once
let postingTimeout = null;


/**
 * Actually send
 */
function processSending(json) {
  return new Promise((resolve, reject) => {
    rsmq.sendMessage({qname: name, message: JSON.stringify(json), delay: (delay - 1) }, function (err, resp) {
        if ( err ) {
          logRedisError(err);
          return reject(err);
          // Encountered error, try creating index
        } 

        if (resp) {
          clearTimeout(postingTimeout);
          console.log('Message sent. ID:', resp);
          postingTimeout = setTimeout(() => {
            nextInQueue();
          }, (delay * 1000));
        }

        return resolve();
    });
  });
}

/**
 * Try to send, maybe create queue
 */
function sendMessage(json) {
  // Nope maybe we don't have queue yet
  return processSending(json).catch(() => createRedisQ().then(() => processSending(json)));
}

// Legitimate shapes, derived from wp-proud-search-elastic:
//   payload.path        = "<index>/_doc/<id>?pipeline=<index>-attachment"
//   payload.indexedPath = "<index>/_doc/<id>"
// Index names are lowercase slugs like "san-rafael-ca".
//
// PCD435: the two paths must also agree with each other and with post.ID.
// indexedPath is read and path is written, so letting them name different
// indexes would copy one tenant's attachments into another's document. This
// assumes the default pipeline name (<index>-attachment); a caller that sets
// the ep_documents_pipeline_id filter would be rejected here.
const PATH_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}\/_doc\/\d+\?pipeline=[a-z0-9][a-z0-9_-]{0,62}-attachment$/;
const INDEXED_PATH_REGEX = /^([a-z0-9][a-z0-9_-]{0,62})\/_doc\/(\d+)$/;

// Most posts carry a handful of attachments; cap the list so a caller can't
// make one task fetch an unbounded number of files (#322/#323).
const MAX_ATTACHMENTS = 50;

// Truncate + strip control chars (C0, C1, line/paragraph separators, bidi
// overrides) so a rejected value can't poison the log line.
function sanitizeForLog(value, max = 120) {
  if (typeof value !== 'string') {
    return '[non-string]';
  }
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?').slice(0, max);
}

// Anything that doesn't parse as http(s) is not echoed at all, since we can't
// tell which part is a credential.
// Elasticsearch error bodies can echo caller field values, so log only the
// error type and reason, with query strings stripped. Unparseable bodies are
// stripped, sanitized and capped.
function describeElasticError(body) {
  const strip = (text) => String(text).replace(/\?[^\s"']*/g, '');
  try {
    const parsed = JSON.parse(body);
    const error = parsed && parsed.error;
    if (error && typeof error === 'object') {
      return sanitizeForLog(strip(`${error.type}: ${error.reason}`), 500);
    }
  } catch (e) {
    // fall through to the raw form
  }
  return sanitizeForLog(strip(body), 500);
}

// Logs a caller-supplied URL as origin + path only. Userinfo, query string and
// fragment are dropped entirely: a signed URL's query is the secret part, and
// the path alone identifies the file (PCD436). A "?..." marker shows a query
// existed.
function redactUrlForLog(value) {
  if (typeof value !== 'string') {
    return '[non-string]';
  }
  let url;
  try {
    url = new URL(value);
  } catch (e) {
    return '[unparseable url]';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return '[unparseable url]';
  }
  return sanitizeForLog(url.origin + url.pathname + (url.search ? '?\u2026' : ''));
}

/**
 * Express response
 */
const handleRequest = (req, res) => {
  let payload = req.body;
  if (!payload || !payload.path || !payload.post || !payload.post.attachments || !payload.post.attachments.length) {
    console.log('Insufficient data to index: ' + sanitizeForLog(payload && payload.path));
    return res.status(400).send();
  }

  const attachments = payload.post.attachments;
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS
      || !attachments.every((a) => typeof a === 'string')) {
    console.log('Rejected payload.post.attachments: ' + sanitizeForLog(payload.path));
    return res.status(400).send();
  }

  if (!PATH_REGEX.test(payload.path)) {
    console.log('Rejected payload.path shape: ' + sanitizeForLog(payload.path));
    return res.status(400).send();
  }

  const indexedMatch = typeof payload.indexedPath === 'string' && INDEXED_PATH_REGEX.exec(payload.indexedPath);
  if (!indexedMatch) {
    console.log('Rejected payload.indexedPath shape: ' + sanitizeForLog(payload.indexedPath));
    return res.status(400).send();
  }

  const [, index, id] = indexedMatch;
  if (payload.path !== `${payload.indexedPath}?pipeline=${index}-attachment`
      || !['number', 'string'].includes(typeof payload.post.ID)
      || String(payload.post.ID) !== id) {
    console.log(`Rejected path/indexedPath mismatch: ${sanitizeForLog(payload.path)} vs ${sanitizeForLog(payload.indexedPath)}`);
    return res.status(400).send();
  }

  if (inflightSends >= MAX_INFLIGHT_SENDS) {
    console.log('Queue backlog full; rejecting ' + sanitizeForLog(payload.path));
    return res.status(503).send();
  }

  // Send message
  const queued = sendMessage(payload);
  inflightSends++;
  const settled = () => { inflightSends--; };
  queued.then(settled, settled);

  withTimeout(queued, config.redisTimeoutMs).then(() => {
    res.send();
  }).catch((error) => {
    console.log(`Failed to queue ${sanitizeForLog(payload.path)}: ${sanitizeForLog(String(error && error.message || error))}`);
    res.status(503).send();
  });
}

/**
 * Graceful shutdown: stop popping new jobs and resolve once the job in
 * progress (popMessage already removed it from Redis) has finished, or after
 * maxWaitMs, whichever comes first. Resolves true if the worker went idle.
 */
function drainWorker(maxWaitMs) {
  draining = true;
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (!processing) return resolve(true);
      if (Date.now() - started >= maxWaitMs) return resolve(false);
      setTimeout(check, 100);
    };
    check();
  });
}

handleRequest._internal = {
  rsmq, drainWorker, createRedisQ, sendMessage, withTimeout, redactUrlForLog, sanitizeForLog,
  buildRedisOptions, logRedisError, MAX_ATTACHMENTS, describeElasticError, redisRetryStrategy, REDIS_CONNECT_TIMEOUT_MS, MAX_INFLIGHT_SENDS, healthCheck,
};

module.exports = handleRequest