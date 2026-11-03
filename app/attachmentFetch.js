'use strict';

// SSRF guard for attachment downloads (PCD434). No side effects on load, so
// tests can require it without Redis.
//
// GKE pod (10.24.0.0/14), service (10.27.240.0/20) and node (10.128.0.x)
// ranges all sit inside 10.0.0.0/8, so the RFC 1918 rule covers in-cluster
// Elasticsearch and the metadata server (169.254.169.254) without extra config.

const dns = require('dns');
const net = require('net');
const { fetch, Agent } = require('undici');
const defaultConfig = require('./config');

const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 5;

function buildBlockList() {
  const list = new net.BlockList();
  [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
    ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
    ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 4], ['240.0.0.0', 4],
  ].forEach(([addr, prefix]) => list.addSubnet(addr, prefix, 'ipv4'));
  [
    // ::/96 covers ::, ::1 and IPv4-compatible (::a.b.c.d); ::ffff:0:0:0/96 is
    // IPv4-translated. Also site-local, Teredo, discard and local-use NAT64.
    ['::', 96], ['::1', 128], ['::ffff:0:0:0', 96], ['fc00::', 7], ['fe80::', 10],
    ['fec0::', 10], ['ff00::', 8], ['100::', 64], ['2001::', 32],
    ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['2001:db8::', 32],
  ].forEach(([addr, prefix]) => list.addSubnet(addr, prefix, 'ipv6'));
  return list;
}

const defaultBlockList = buildBlockList();

function isBlockedAddress(blockList, address) {
  const family = net.isIP(address);
  if (!family) {
    return true;
  }
  return blockList.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

function blocked(reason) {
  const err = new Error('ATTACHMENT_URL_BLOCKED ' + reason);
  err.code = 'ATTACHMENT_URL_BLOCKED';
  return err;
}

/**
 * Options are test-only dependency injection, not a runtime switch:
 *   prefixes  allowed URL prefixes (origin + pathname form)
 *   blockList net.BlockList of forbidden addresses
 *   resolve   (hostname) => Promise<[{address, family}]>
 */
function createAttachmentFetcher(options = {}) {
  const prefixes = options.prefixes || defaultConfig.attachmentUrlPrefixes;
  const blockList = options.blockList || defaultBlockList;
  const resolve = options.resolve
    || ((hostname) => dns.promises.lookup(hostname, { all: true }));

  function validateAttachmentUrl(value) {
    if (typeof value !== 'string') {
      throw blocked('not a string');
    }
    if (value.length > MAX_URL_LENGTH) {
      throw blocked('url too long');
    }
    let url;
    try {
      url = new URL(value);
    } catch (e) {
      throw blocked('unparseable url');
    }
    if (url.username || url.password) {
      throw blocked('credentials in url');
    }
    // Node skips lookup() for IP literals, so they have to be checked here.
    // URL parsing has already normalized decimal/hex/octal forms.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isBlockedAddress(blockList, host)) {
      throw blocked('blocked address');
    }
    const candidate = url.origin + url.pathname;
    if (!prefixes.some((prefix) => candidate.startsWith(prefix))) {
      throw blocked('url not allowlisted');
    }
    return url;
  }

  // Runs at connect time, so the socket goes to an address we checked
  // (no DNS rebinding window). Rejects if any resolved address is blocked.
  function lookup(hostname, opts, cb) {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    resolve(hostname).then((addresses) => {
      if (!addresses.length || addresses.some((a) => isBlockedAddress(blockList, a.address))) {
        return cb(blocked('blocked address'));
      }
      if (opts && opts.all) {
        return cb(null, addresses.map((a) => ({ address: a.address, family: a.family })));
      }
      return cb(null, addresses[0].address, addresses[0].family);
    }, (err) => cb(err));
  }

  const dispatcher = new Agent({ connect: { lookup } });

  async function fetchAttachment(value, fetchOptions = {}) {
    let current = value;
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      const url = validateAttachmentUrl(current);
      let res;
      try {
        res = await fetch(url, { ...fetchOptions, redirect: 'manual', dispatcher });
      } catch (err) {
        if (err && err.cause && err.cause.code === 'ATTACHMENT_URL_BLOCKED') {
          throw err.cause;
        }
        throw err;
      }
      if (res.status < 300 || res.status >= 400) {
        return res;
      }
      const location = res.headers.get('location');
      if (res.body) {
        await res.body.cancel().catch(() => {});
      }
      if (!location) {
        return res;
      }
      current = new URL(location, url).href;
    }
    throw blocked('too many redirects');
  }

  return { validateAttachmentUrl, fetchAttachment, lookup };
}

const defaultFetcher = createAttachmentFetcher();

module.exports = {
  createAttachmentFetcher,
  buildBlockList,
  validateAttachmentUrl: defaultFetcher.validateAttachmentUrl,
  fetchAttachment: defaultFetcher.fetchAttachment,
};
