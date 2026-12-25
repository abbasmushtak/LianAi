'use strict';
/**
 * LAYAN 2.0 — URL Guard (SSRF protection).
 *
 * Only HTTP/HTTPS allowed. Rejects localhost, private, loopback, link-local,
 * reserved and cloud-metadata destinations; validates DNS resolution of the
 * actual hostname; revalidates every redirect; limits redirects, response
 * size and timeout. Never forwards sensitive headers or API keys.
 */
const dns = require('node:dns').promises;
const net = require('node:net');

const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB for text/metadata fetches
const DEFAULT_TIMEOUT_MS = 10000;

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  '169.254.169.254',
  'instance-data',
]);

function isBlockedIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;                 // 0.0.0.0/8, 10/8, 127/8
    if (a === 100 && b >= 64 && b <= 127) return true;                    // CGNAT 100.64/10
    if (a === 169 && b === 254) return true;                             // link-local + metadata
    if (a === 172 && b >= 16 && b <= 31) return true;                    // 172.16/12
    if (a === 192 && b === 168) return true;                             // 192.168/16
    if (a === 192 && b === 0) return true;                               // 192.0/24, 192.0.2/24 (doc)
    if (a === 198 && (b === 18 || b === 19)) return true;                 // benchmark ranges
    if (a >= 224) return true;                                            // multicast/reserved/broadcast
    return false;
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === '::1' || normalized === '::') return true;       // loopback/unspecified
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
    if (normalized.startsWith('fe80')) return true;                     // link-local
    if (normalized.startsWith('ff')) return true;                         // multicast
    if (normalized.startsWith('::ffff:')) {                              // IPv4-mapped
      const mapped = normalized.slice(7);
      if (net.isIPv4(mapped)) return isBlockedIp(mapped);
    }
    if (normalized.startsWith('64:ff9b:')) return true;                    // well-known NAT64 prefix
    return false;
  }
  return true; // unknown family: fail closed
}

async function resolveHost(hostname) {
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    return records.map((r) => r.address);
  } catch (e) {
    return [];
  }
}

/**
 * Validate a URL string and its DNS destination.
 * Returns { ok, url?, platform?, errorCode?, reason? }.
 */
async function validateUrl(rawUrl, { allowPrivate = false } = {}) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch (e) {
    return { ok: false, errorCode: 'INVALID_URL', reason: 'URL غير صالح' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, errorCode: 'INVALID_URL', reason: 'HTTP/HTTPS فقط مسموح' };
  }
  if (url.username || url.password) {
    return { ok: false, errorCode: 'INVALID_URL', reason: 'روابط تحتوي على بيانات دخول مرفوضة' };
  }
  const hostname = url.hostname.toLowerCase();
  if (METADATA_HOSTS.has(hostname)) {
    return { ok: false, errorCode: 'SSRF_RISK', reason: 'وجهة metadata سحابية محظورة' };
  }
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/.test(hostname)) {
    return { ok: false, errorCode: 'SSRF_RISK', reason: 'اسم مضيف داخلي محظور' };
  }
  // Literal IP?
  if (net.isIP(hostname)) {
    if (!allowPrivate && isBlockedIp(hostname)) {
      return { ok: false, errorCode: 'SSRF_RISK', reason: 'عنوان IP داخلي أو محجوز محظور' };
    }
  } else {
    const addresses = await resolveHost(hostname);
    if (!addresses.length) {
      return { ok: false, errorCode: 'DNS_FAILURE', reason: 'تعذر حل اسم المضيف' };
    }
    if (!allowPrivate && addresses.some(isBlockedIp)) {
      return { ok: false, errorCode: 'SSRF_RISK', reason: 'يحل الاسم إلى وجهة داخلية محظورة' };
    }
  }
  url.hash = '';
  return { ok: true, url: url.toString(), hostname };
}

/**
 * Safe fetch with redirect revalidation, size cap and timeout.
 * `fetcher` defaults to global fetch; injectable for tests.
 */
async function safeFetch(rawUrl, { fetcher, signal, maxRedirects = MAX_REDIRECTS, maxBytes = MAX_RESPONSE_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const doFetch = fetcher || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    const err = new Error('FETCH_UNAVAILABLE'); err.code = 'FETCH_UNAVAILABLE'; throw err;
  }
  let current = String(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateUrl(current);
    if (!check.ok) {
      const err = new Error(check.reason || 'URL blocked');
      err.code = check.errorCode || 'URL_BLOCKED';
      throw err;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    let response;
    try {
      response = await doFetch(check.url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'text/html,application/json,application/xhtml+xml,*/*' },
      });
    } catch (e) {
      clearTimeout(timer);
      if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
        const err = new Error('TIMEOUT'); err.code = 'TIMEOUT'; throw err;
      }
      const err = new Error('LINK_UNAVAILABLE'); err.code = 'LINK_UNAVAILABLE'; throw err;
    } finally {
      clearTimeout(timer);
    }
    const status = Number(response.status);
    if (status >= 300 && status < 400) {
      const location = response.headers && typeof response.headers.get === 'function' ? response.headers.get('location') : null;
      if (!location) {
        const err = new Error('LINK_UNAVAILABLE'); err.code = 'LINK_UNAVAILABLE'; throw err;
      }
      current = new URL(location, check.url).toString(); // revalidated on next loop iteration
      continue;
    }
    if (status < 200 || status >= 300) {
      const err = new Error(`LINK_UNAVAILABLE (HTTP ${status})`); err.code = 'LINK_UNAVAILABLE'; err.status = status; throw err;
    }
    // Enforce size cap on Content-Length when present, and on the body after read.
    const declared = Number(response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
      const err = new Error('RESPONSE_TOO_LARGE'); err.code = 'FILE_TOO_LARGE'; throw err;
    }
    const contentType = String(response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-type') || '' : '');
    if (typeof response.arrayBuffer !== 'function') {
      const err = new Error('LINK_UNAVAILABLE'); err.code = 'LINK_UNAVAILABLE'; throw err;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      const err = new Error('RESPONSE_TOO_LARGE'); err.code = 'FILE_TOO_LARGE'; throw err;
    }
    return { url: check.url, status, contentType, body: buffer };
  }
  const err = new Error('Too many redirects'); err.code = 'REDIRECT_LIMIT'; throw err;
}

module.exports = { validateUrl, safeFetch, isBlockedIp, MAX_REDIRECTS, MAX_RESPONSE_BYTES, DEFAULT_TIMEOUT_MS };
