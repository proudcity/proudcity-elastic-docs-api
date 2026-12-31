const DEFAULT_MAX_ATTACHMENT_BYTES = 104857600;

function parseMaxAttachmentBytes(raw) {
  if (raw === undefined) {
    return DEFAULT_MAX_ATTACHMENT_BYTES;
  }
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(`Invalid MAX_ATTACHMENT_BYTES "${raw}", falling back to ${DEFAULT_MAX_ATTACHMENT_BYTES}`);
    return DEFAULT_MAX_ATTACHMENT_BYTES;
  }
  return parsed;
}

const DEFAULT_REDIS_TIMEOUT_MS = 3000;
// Node resets timer delays above 2^31-1 ms to 1 ms, so keep this well inside.
const MIN_REDIS_TIMEOUT_MS = 100;
const MAX_REDIS_TIMEOUT_MS = 60000;

function parseRedisTimeoutMs(raw) {
  if (raw === undefined) {
    return DEFAULT_REDIS_TIMEOUT_MS;
  }
  const trimmed = String(raw).trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(parsed) || parsed < MIN_REDIS_TIMEOUT_MS || parsed > MAX_REDIS_TIMEOUT_MS) {
    console.warn(`Invalid REDIS_TIMEOUT_MS "${raw}", falling back to ${DEFAULT_REDIS_TIMEOUT_MS}`);
    return DEFAULT_REDIS_TIMEOUT_MS;
  }
  return parsed;
}

const DEFAULT_MAX_JSON_BODY = '10mb';

// Same validation idea as MAX_ATTACHMENT_BYTES: body-parser throws at
// startup on a bad limit, so a typo in the env must not crashloop the pod.
function parseMaxJsonBody(raw) {
  if (raw === undefined) {
    return DEFAULT_MAX_JSON_BODY;
  }
  const value = String(raw).trim();
  const match = /^(\d+)(b|kb|mb)?$/i.exec(value);
  if (!match || parseInt(match[1], 10) <= 0) {
    console.warn(`Invalid MAX_JSON_BODY "${raw}", falling back to ${DEFAULT_MAX_JSON_BODY}`);
    return DEFAULT_MAX_JSON_BODY;
  }
  return value;
}

const DEFAULT_ATTACHMENT_URL_PREFIXES = ['https://storage.googleapis.com/proudcity/'];

// Comma-separated absolute URL prefixes that attachments may be fetched
// from. Each is normalized to origin + pathname, which is what the
// validator compares against, and must end in "/" so "/proudcity" can't
// match "/proudcityevil".
function parseAttachmentUrlPrefixes(raw) {
  if (raw === undefined) {
    return DEFAULT_ATTACHMENT_URL_PREFIXES.slice();
  }
  const prefixes = [];
  raw.split(',').map((entry) => entry.trim()).filter(Boolean).forEach((entry) => {
    let url;
    try {
      url = new URL(entry);
    } catch (e) {
      url = null;
    }
    const valid = url
      && (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username && !url.password && !url.search && !url.hash
      && url.pathname.endsWith('/')
      // A bare origin would allow every path on the host (for GCS, every
      // public bucket), so require at least one path segment.
      && url.pathname !== '/';
    if (!valid) {
      console.warn(`Ignoring invalid ATTACHMENT_URL_PREFIXES entry "${entry.slice(0, 120)}"`);
      return;
    }
    prefixes.push(url.origin + url.pathname);
  });
  if (!prefixes.length) {
    console.warn('No valid ATTACHMENT_URL_PREFIXES entries, falling back to the default');
    return DEFAULT_ATTACHMENT_URL_PREFIXES.slice();
  }
  return prefixes;
}

module.exports = {
  'port': process.env.PORT !== undefined ? parseInt(process.env.PORT) : 8084,
  'elasticsearch': process.env.ELASTIC !== undefined ? `http://${process.env.ELASTIC}` : 'http://localhost',
  'redis': process.env.REDIS !== undefined ? process.env.REDIS : 'localhost',
  'redispass': process.env.REDISPASSWORD,
  'redisport': process.env.REDISPORT !== undefined ? parseInt(process.env.REDISPORT) : 6379,
  'maxAttachmentBytes': parseMaxAttachmentBytes(process.env.MAX_ATTACHMENT_BYTES),
  'redisTimeoutMs': parseRedisTimeoutMs(process.env.REDIS_TIMEOUT_MS),
  'maxJsonBody': parseMaxJsonBody(process.env.MAX_JSON_BODY),
  'attachmentUrlPrefixes': parseAttachmentUrlPrefixes(process.env.ATTACHMENT_URL_PREFIXES),
}