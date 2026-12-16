'use strict';

const zlib = require('node:zlib');
const { randomUUID } = require('node:crypto');
const PREFIX = '[SubDL 429 Diagnostic]';
const LIMIT = 8192;
const entries = new WeakMap();
const diagnosed = new WeakSet();
const daily = new WeakMap();
const hosts = new Set(['subdl.strem.top', 'subdl-stremio.vercel.app', 'dl.subdl.com', 'subdl.com', 'www.subdl.com', 'api.subdl.com',
  'dl.strem.io', 'subs.strem.io', 'opensubtitles-v3.strem.io', 'opensubtitles.org', 'opensubtitles.com', 'subsource.net', 'wyzie.io']);
const isSubDL = host => /(?:^|\.)subdl\.com$/.test(host) || host === 'subdl.strem.top' || host === 'subdl-stremio.vercel.app';
const safeHost = host => hosts.has(host) || /^subs\d{1,3}\.strem\.io$/.test(host) ? host : '[withheld]';
const safeInt = value => /^\d{1,10}$/.test(String(value ?? '')) ? String(value) : undefined;
const safeDate = value => /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d\d:\d\d:\d\d GMT$/.test(value);
const media = value => /^(application\/(?:json|problem\+json|octet-stream)|text\/(?:html|plain|json))(?:\s*;|$)/i.exec(value)?.[1]?.toLowerCase();
const rateWord = /^(?:limit|limits|remaining|reset|retry|after|at|in|policy|window|used|usage|quota|count|scope|requests?|downloads?|daily|minute|second|monthly|global|ip|account|search|total|burst|per)$/;
const allowedPolicy = /^(?:(?:"(?:default|standard|global|ip|account|daily|download|downloads|request|requests|search|api|anonymous)"|\d{1,10})(?:\s*;\s*(?:q|r|t|w|burst|window|limit|remaining|reset)=\d{1,10})*)(?:\s*,\s*(?:(?:"(?:default|standard|global|ip|account|daily|download|downloads|request|requests|search|api|anonymous)"|\d{1,10})(?:\s*;\s*(?:q|r|t|w|burst|window|limit|remaining|reset)=\d{1,10})*))*$/i;

function reportHeaders(headers) {
  const out = {};
  let other = 0;
  for (const [key, raw] of Object.entries(headers || {})) {
    const name = key.toLowerCase();
    const value = (typeof raw === 'string' || typeof raw === 'number' || (Array.isArray(raw) && raw.every(v => typeof v === 'string')))
      ? String(raw).trim() : '';
    if (/^(?:x-)?rate-?limit(?:-|$)/.test(name)) {
      const suffix = name.replace(/^(?:x-)?rate-?limit-?/, '');
      if (suffix && !suffix.split('-').every(word => rateWord.test(word))) { other++; continue; }
      out[name] = value.length <= 240 && (allowedPolicy.test(value) || safeDate(value)) ? value : '[withheld]';
    } else if (name === 'retry-after') out[name] = safeInt(value) || (safeDate(value) ? value : '[withheld]');
    else if (name === 'server') out[name] = /^(?:cloudflare|nginx|apache|caddy|subdl|render|envoy|cloudfront|openresty)(?:\/\d{1,3}(?:\.\d{1,3}){0,3})?$/i.test(value) ? value : '[withheld]';
    else if (name === 'cf-ray') out[name] = /^[a-f0-9]{16,32}-[a-z]{3}$/i.test(value) ? value : '[withheld]';
    else if (name === 'cf-cache-status') out[name] = /^(?:HIT|MISS|DYNAMIC|BYPASS|EXPIRED|STALE|UPDATING|REVALIDATED|NONE|UNKNOWN)$/i.test(value) ? value : '[withheld]';
    else if (name === 'cf-error-type' || name === 'cf-error-origin') out[name] = /^(?:\d{3,5}|cloudflare|origin|edge|rate[_ -]?limit(?:ed|ing)?|access[_ -]?denied|waf|challenge|1015[_ -]rate[_ -]?limited)$/i.test(value) ? value : '[withheld]';
    else if (name === 'content-type') out[name] = media(value) || '[withheld]';
  }
  if (other) out.otherRateLimitHeadersWithheld = other;
  return out;
}

// Project recognized diagnostic language, not arbitrary text echoed by the server.
const reasons = [
  [/\b(?:(?:maximum of |limited to |limit of )?(\d{1,5}) downloads? (?:per|a) (day|hour|minute)(?: per ip(?: address)?)?)\b/gi, m => m.toLowerCase()],
  [/\b(?:ip(?: address)? (?:has )?(?:been )?(?:temporarily )?(?:rate limited|blocked|banned)|(?:per ip|per-ip|by ip)(?: address)?)\b/gi, m => m.toLowerCase()],
  [/\b(?:you (?:have )?(?:reached|exceeded) (?:your |the )?(?:(?:daily|anonymous|download|request|search) ){0,3}(?:limit|quota)|maximum number of (?:downloads|requests)(?: reached| exceeded)?)\b/gi, m => m.toLowerCase()],

  [/\btoo many (?:download|search|api) requests\b/gi, m => m.toLowerCase()],
  [/\btoo many requests\b/gi, () => 'too many requests'],
  [/\b(?:anonymous|unauthenticated|direct|daily|hourly|per[- ]ip|ip|account|concurrent|download|search|api|request|global|free|paid) (?:download |request )?(?:quota|rate limit|limit)(?: (?:has been )?(?:reached|exceeded|exhausted))?\b/gi, m => m.toLowerCase()],
  [/\b(?:rate limit(?:ed|ing)?|quota (?:exhausted|exceeded|reached)|temporarily (?:blocked|banned)|access denied|try again later|retry later|slow down|you are being rate limited|download limit exceeded)\b/gi, m => m.toLowerCase()],
  [/\b(?:error\s*(?:code\s*[:#]?\s*)?1015|cloudflare rate limiting)\b/gi, () => 'Cloudflare rate-limit marker'],
  [/\b(?:rate_limit(?:_exceeded|_reached)?|too_many_requests|(?:daily_)?download_(?:limit|quota)_(?:exceeded|reached|exhausted)|ip_rate_limited|download_token_required)\b/gi, m => m.toLowerCase()],
  [/(?:تجاوز حد التنزيل|نفدت حصة التنزيل|طلبات كثيرة|أعد المحاولة لاحقًا)/gu, m => m]
];
function snippets(text) {
  const found = new Set();
  for (const [pattern, normalize] of reasons) {
    for (const match of text.matchAll(pattern)) {
      found.add(normalize(match[0]));
      if (found.size >= 6) return [...found];
    }
  }
  return [...found];
}
function bodyReport(response, contentType, onJson) {
  let raw = response.data;
  if (!(Buffer.isBuffer(raw) || raw instanceof Uint8Array || typeof raw === 'string')) {
    return { state: raw == null ? 'empty' : 'unsupported_body_type' };
  }
  let bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const body = { bytes: bytes.length };
  if (!bytes.length) return { ...body, state: 'empty' };
  const encoding = String(response.headers?.['content-encoding'] || 'identity').trim().toLowerCase();
  if (encoding !== 'identity') {
    const decoders = { gzip: zlib.gunzipSync, 'x-gzip': zlib.gunzipSync, br: zlib.brotliDecompressSync, deflate: zlib.inflateSync };
    const decode = Object.hasOwn(decoders, encoding) ? decoders[encoding] : null;
    if (!decode || bytes.length > LIMIT) return { ...body, state: 'encoded_body_withheld' };
    try { bytes = decode(bytes, { maxOutputLength: LIMIT }); }
    catch { return { ...body, state: 'decode_failed_or_oversize' }; }
  }
  const text = bytes.subarray(0, LIMIT).toString('utf8').trim();
  body.truncated = bytes.length > LIMIT;
  body.type = /json/.test(contentType || '') || /^(?:\{|\[)/.test(text) ? 'json'
    : contentType === 'text/html' || /^(?:<!doctype|<html|<head|<title|<body)/i.test(text) ? 'html' : 'text';
  const bodyFields = new Set(['error', 'errors', 'message', 'reason', 'detail', 'details', 'title', 'status', 'code', 'type', 'description', 'error_code', 'error_message']);
  const fields = {};
  let matches = [];
  if (body.type === 'json') {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { ...body, state: 'invalid_or_truncated_json' }; }
    onJson(parsed);
    const visit = (node, depth, field) => {
      if (depth > 4 || matches.length >= 12) return;
      if (Array.isArray(node)) { node.slice(0, 8).forEach(item => visit(item, depth + 1, field)); return; }
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node).slice(0, 24)) if (bodyFields.has(k)) visit(v, depth + 1, k);
      } else if (field) {
        const m = typeof node === 'string' ? snippets(node) : [];
        matches.push(...m);
        const value = m.length ? m : /^(?:status|code|error_code)$/.test(field) &&
          (typeof node === 'boolean' || [429, 1015, '429', '1015'].includes(node)) ? node : '[withheld]';
        if (!Object.hasOwn(fields, field) || fields[field] === '[withheld]') fields[field] = value;
      }
    };
    visit(parsed, 0, typeof parsed === 'string' ? 'message' : undefined);
    body.fields = fields;
  } else {
    const visible = body.type === 'html'
      ? text.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ').replace(/<[^<>]*>/g, ' ').replace(/&(?:nbsp|#160|#xA0);/gi, ' ')
      : text;
    matches = snippets(visible.replace(/\s+/g, ' '));
  }
  const excerpt = [...new Set(matches)].slice(0, 6);
  return { ...body, state: excerpt.length ? 'redacted_excerpt' : 'no_safe_reason', ...(excerpt.length && { excerpt }) };
}

function contextFields(context) {
  const { targetId, trackNum, format, stage } = context || {};
  const match = typeof targetId === 'string' && /^(tt\d{1,12}|kitsu:\d{1,10})(?::(\d{1,6}):(\d{1,6}))?$/.exec(targetId);
  return {
    ...(match && { work: match[1] }),
    season: match?.[2] || safeInt(context?.season),
    episode: match?.[3] || safeInt(context?.episode),
    track: /^\d{1,3}$/.test(String(trackNum ?? '')) ? String(trackNum) : undefined,
    format: ['srt', 'ass'].includes(format) ? format : undefined,
    stage: ['original', 'verify', 'ready', 'persist', 'alternative', 'translation'].includes(stage) ? stage : undefined
  };
}

function observe(entry, context) {
  try {
    const fields = contextFields(context);
    if (!(fields.work || fields.stage || fields.track)) return;
    const state = entries.get(entry) || { waiters: [] };
    if (state.ids || state.waiters.length >= 5) return;
    if (!state.waiters.some(x => JSON.stringify(x) === JSON.stringify(fields))) state.waiters.push(fields);
    entries.set(entry, state);
  } catch { /* Diagnostic context must not change cache behavior. */ }
}

function fresh(initial, final, error, context, entry) {
  try {
    const response = error.response;
    diagnosed.add(error);
    const requestId = randomUUID();
    const archiveId = /^\/(?:subtitle\/)?(\d{1,10}-\d{1,10})(?:\.zip)?$/i.exec(initial.pathname)?.[1]
      || /^\/subtitle\/(\d{1,10}\/\d{1,10})$/i.exec(initial.pathname)?.[1];
    const ids = { requestId, source: 'subdl', status: 429, initialHost: safeHost(initial.hostname), finalHost: safeHost(final.hostname), archiveId };
    const headers = reportHeaders(response.headers);
    const body = bodyReport(response, headers['content-type'], data => {
      // Only the provider's explicit anonymous daily denial. Never infer
      // exhaustion from HTTP status, an excerpt or Cloudflare markup.
      if (initial.origin !== 'https://dl.subdl.com' || final.href !== initial.href ||
          initial.search || initial.hash || !/^\/subtitle\/\d+-\d+\.zip$/.test(initial.pathname) ||
          response.status !== 429 || headers['x-ratelimit-remaining'] !== '0' ||
          headers['x-ratelimit-limit'] !== '300' ||
          (data?.error?.code ?? data?.error ?? data?.code) !== 'download_limit_exceeded') return;
      const retry = headers['retry-after'];
      const ms = safeInt(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      daily.set(error, Number.isFinite(ms) ? Math.min(86400000, Math.max(1000, ms)) : 30000);
    });
    const primary = contextFields(context);
    const joined = (entry && entries.get(entry)?.waiters || []).filter(x => JSON.stringify(x) !== JSON.stringify(primary));
    if (entry) entries.set(entry, { ids, seenCache: false });
    console.log(PREFIX + ' ' + JSON.stringify({ ...ids, ...primary, origin: 'http', ...(joined.length && { joined }), headers, body }));
  } catch { /* Diagnostics must never affect the original rejection. */ }
}

function cached(entry, context) {
  try {
    const info = entries.get(entry);
    if (!info?.ids || info.seenCache) return;
    info.seenCache = true;
    console.log(PREFIX + ' ' + JSON.stringify({ ...info.ids, ...contextFields(context), origin: 'cache' }));
  } catch { /* Diagnostics must never affect cache reuse. */ }
}

module.exports = { dailyDelay: error => daily.get(error), isSubDL, fresh, cached, observe, diagnosed: error => diagnosed.has(error) };
