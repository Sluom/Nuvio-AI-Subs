const { TSUBDL, sourceId } = require('../core/source-identity');
const {
  axios, delay, acquireKey, deadKeys, keyCooldowns, cooldownForStatus, isGeminiAuthFailure,
  normalizeGeminiModelId, SAFETY_SETTINGS_OFF, DEFAULT_GEMINI_API_URL, GEMINI_CLIENT_HEADER,
  MAX_AI_RESPONSE_BYTES, httpAgent, httpsAgent, parseIdTranslations, buildChunkContext,
  needsTranslation, loadLineCache, getLineCache, dropLineCaches, aliveKeyCount, MAX_MISSING_RETRIES, fetchAndExtractSub,
  extractCuesUniversal, normalizeLineBreakArtifacts, ASS_DEFAULT_HEADER, subtitleUrl
} = require('./ai').shared;
const db = require('../core/core').database;
const readingTiming = (() => {
'use strict';

const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const timestamp = '[0-9]{2,}:[0-5][0-9]:[0-5][0-9][,.][0-9]{3}';
const timeLine = new RegExp('^(\uFEFF?[ \\t]*)(' + timestamp + ')([ \\t]*-->[ \\t]*)(' + timestamp + ')([ \\t]*(?:X1:[0-9]+[ \\t]+X2:[0-9]+[ \\t]+Y1:[0-9]+[ \\t]+Y2:[0-9]+[ \\t]*)?)$');
// Split using captured EOLs so offsets refer to the untouched string.
function scan(text, collectText = false) {
  const lines = text.split(/(\r\n|\n|\r)/);
  const rows = [];
  let offset = 0, i = 0;
  const advance = () => { offset += lines[i].length + (lines[i + 1]?.length || 0); i += 2; };
  while (i < lines.length) {
    if (!lines[i].trim()) { advance(); continue; }
    if (/^\uFEFF?[ \t]*[0-9]+[ \t]*$/.test(lines[i])) advance();
    if (i >= lines.length) return null;
    const m = timeLine.exec(lines[i]);
    if (!m) return null;
    const start = millis(m[2]), end = millis(m[4]);
    if (start === null || end === null || end < start) return null;
    const endAt = offset + m[1].length + m[2].length + m[3].length;
    advance();
    const first = offset;
    let last = first;
    while (i < lines.length && lines[i].trim()) {
      // A missing separator makes the next time boundary ambiguous.
      if (/^[ \t]*[0-9]+:[0-9]+:[0-9]+.*-->/.test(lines[i])) return null;
      last = offset + lines[i].length;
      advance();
    }
    rows.push({ start, end, startToken: m[2], endToken: m[4], endAt, hasText: last > first,
      ...(collectText ? { text: text.slice(first, last) } : {}) });
  }
  return rows;
}

function millis(token) {
  const n = token.length;
  const value = Number(token.slice(0, n - 10)) * 3600000 + Number(token.slice(n - 9, n - 7)) * 60000 +
    Number(token.slice(n - 6, n - 4)) * 1000 + Number(token.slice(n - 3));
  return Number.isSafeInteger(value) ? value : null;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' };
const ignored = /[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu;
const hasVisible = /[^\p{M}\p{Default_Ignorable_Code_Point}]/u;
function visibleCount(text) {
  const visible = text.replace(/\r\n?|\u2028|\u2029|\\+[nN]/gu, '\n')
    .replace(/<br[ \t]*\/?>/gi, '\n')
    .replace(/<!--[^]*?-->|<\/?[a-z][\w-]*(?:[ \t]+(?:[^<>"'\r\n]|"[^"\r\n]*"|'[^'\r\n]*')*)?[ \t]*\/?>|\{\\[^{}\r\n]*\}/gi, '')
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (raw, dec, hex, name) => {
      if (name) return Object.hasOwn(entities, name.toLowerCase()) ? entities[name.toLowerCase()] : raw;
      const cp = Number.parseInt(dec || hex, dec ? 10 : 16);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : raw;
    })
    .replace(/\u0640/g, '')
    .replace(ignored, c => /[\n\t\r\u0085\u200c\u200d\ufe0e\ufe0f\u{e0020}-\u{e007f}]/u.test(c) ? c : '')
    .replace(/[\p{White_Space}\uFEFF]/gu, c => c === '\n' ? c : ' ')
    .replace(/ +/g, ' ').replace(/ *\n */g, '\n').trim();
  // In this restricted ASCII/Arabic set every non-mark is one grapheme.
  // Keep the general path for joining scripts, emoji and other clusters.
  if (/^[\x20-\x7e\n،؛؟\u0620-\u063f\u0641-\u065f\u0660-\u066f\u0670-\u06d3]*$/u.test(visible)) {
    return visible.replace(/\p{M}/gu, '').length;
  }
  let count = 0;
  for (const { segment } of segmenter.segment(visible)) if (hasVisible.test(segment)) count++;
  return count;
}

function compute(charCount, duration, gap) {
  const mod = charCount % 5;
  const rounded = charCount - mod + (mod >= 3 ? 5 : 0);
  const target = Math.min(rounded * 50, 7000);
  const needed = Math.max(0, target - duration);
  // ceil(gap * 2/5) without binary rounding or overflow from multiplying gap.
  const relative = Math.floor(gap / 5) * 2 + Math.ceil((gap % 5) * 2 / 5);
  const reserve = Math.min(rounded * 6, relative);
  return { rounded, target, needed, reserve, extension: Math.max(0, Math.min(needed, gap - reserve)) };
}

function nextLimits(rows) {
  const order = rows.map((_, i) => i);
  if (rows.some((row, i) => i && row.start < rows[i - 1].start)) order.sort((a, b) => rows[a].start - rows[b].start);
  const limits = new Array(rows.length);
  let earlierEnd = -1;
  for (let left = 0; left < order.length;) {
    const start = rows[order[left]].start;
    let right = left, end = -1, peers = 0;
    while (right < order.length && rows[order[right]].start === start) {
      const e = rows[order[right++]].end;
      if (e > end) { end = e; peers = 1; }
      else if (e === end) peers++;
    }
    const next = right < order.length ? rows[order[right]].start : null;
    for (let i = left; i < right; i++) {
      const id = order[i], own = rows[id].end;
      // Extending underneath a longer cue enlarges its original overlap.
      // A tied simultaneous end could also grow both cues' overlap.
      limits[id] = next !== null && own >= earlierEnd && own === end && peers === 1 ? next : null;
    }
    earlierEnd = Math.max(earlierEnd, end);
    left = right;
  }
  return limits;
}

function* planSteps(text) {
  const begin = performance.now();
  const rows = scan(text, true);
  if (!rows?.length) return null;
  const afterScan = performance.now();
  const counts = new Array(rows.length);
  let count = 0, phase = afterScan;
  for (let i = 0; i < rows.length; i++) {
    counts[i] = visibleCount(rows[i].text);
    if (rows.length > 512 && i % 128 === 127) {
      count += performance.now() - phase;
      yield;
      phase = performance.now();
    }
  }
  const afterCount = performance.now();
  count += afterCount - phase;
  const limits = nextLimits(rows);
  const afterLimits = performance.now();
  const changes = rows.map((row, i) => compute(counts[i], row.end - row.start, Math.max(0, (limits[i] ?? row.end) - row.end)));
  const finish = performance.now();
  return { rows, changes, ms: { scan: afterScan - begin, count, bounds: afterLimits - afterCount, math: finish - afterLimits } };
}

function planReading(text) {
  const steps = planSteps(text);
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}

async function planReadingAsync(text) {
  const steps = planSteps(text);
  let step;
  while (!(step = steps.next()).done) await new Promise(resolve => setImmediate(resolve));
  return step.value;
}

async function streamPlan(text, cues) {
  if (!cues.length || !cues.every(c => c.srtTiming)) return null;
  const plan = await planReadingAsync(text);
  if (!plan) return null;
  const ids = [];
  for (let i = 0; i < plan.rows.length; i++) if (plan.rows[i].hasText) ids.push(i);
  if (ids.length !== cues.length || ids.some((id, i) => {
    const row = plan.rows[id];
    return cues[i].srtTiming[0] !== row.startToken || cues[i].srtTiming[1] !== row.endToken;
  })) return null;
  return { plan, ids };
}

function renderTime(value, token) {
  const t = Math.floor(value / 1000), pad = (n, w = 2) => String(n).padStart(w, '0');
  return pad(Math.floor(t / 3600), token.indexOf(':')) + ':' + pad(Math.floor(t / 60) % 60) + ':' +
    pad(t % 60) + token.at(-4) + pad(value % 1000, 3);
}

function replaceEnds(text, rows, edits) {
  const pieces = [];
  let from = 0;
  for (const [i, end] of edits) {
    const row = rows[i];
    pieces.push(text.slice(from, row.endAt), end);
    from = row.endAt + row.endToken.length;
  }
  pieces.push(text.slice(from));
  return pieces.join('');
}

// Independent output check: parse again and walk original/candidate spans,
// including everything outside the authorized end tokens, byte for byte.
function verifyEnds(base, candidate, rows, edits, limits) {
  const output = scan(candidate);
  if (!output || output.length !== rows.length) return false;
  let a = 0, b = 0, e = 0;
  for (let i = 0; i < rows.length; i++) {
    const before = rows[i], after = output[i];
    const edit = edits[e]?.[0] === i ? edits[e++] : null;
    if (after.start !== before.start || after.end < before.end ||
      (edit ? (after.endToken !== edit[1] || after.end !== edit[2] || after.end > limits[i]) : after.endToken !== before.endToken)) return false;
    if (base.slice(a, before.endAt) !== candidate.slice(b, after.endAt)) return false;
    a = before.endAt + before.endToken.length;
    b = after.endAt + after.endToken.length;
  }
  return e === edits.length && base.slice(a) === candidate.slice(b);
}

function digest(content) { return createHash('sha256').update(content).digest('hex'); }

function applyReading(base, plan, ids) {
  const fallback = { content: base };
  if (!plan) return fallback;
  const begin = performance.now();
  const rows = scan(base);
  if (!rows) return fallback;
  if (!ids) ids = plan.rows.map((_, i) => i);
  if (rows.length !== ids.length) return fallback;
  const limits = nextLimits(rows), edits = [];
  let sufficient = 0, full = 0, partial = 0, noGap = 0, max = 0, sum = 0, previous = -1;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i], source = plan.rows[id], row = rows[i];
    if (!source || id <= previous) return fallback;
    previous = id;
    // The historical renderer may truncate both timestamps to centiseconds.
    // Preserve its start and never manufacture a different timing alignment.
    const agrees = (a, b) => a === b || a - a % 10 === b;
    if (!agrees(source.start, row.start) || !agrees(source.end, row.end)) return fallback;
    const { needed, extension } = plan.changes[id];
    if (!needed) { sufficient++; continue; }
    const end = source.end + extension;
    if (!extension || limits[i] === null || end > limits[i] || end < row.end) { noGap++; continue; }
    edits.push([i, renderTime(end, row.endToken), end, row.endToken, source.endToken]);
    if (needed === extension) full++; else partial++;
    max = Math.max(max, extension);
    sum += extension;
  }
  const content = edits.length ? replaceEnds(base, rows, edits) : base;
  const afterApply = performance.now();
  if (edits.length && !verifyEnds(base, content, rows, edits, limits)) return fallback;
  const readingTiming = edits.length ? {
    v: 1, optimized: digest(content), baseline: digest(base),
    ends: edits.map(([i, , , baseline, source]) => [i, baseline, source])
  } : undefined;
  const apply = afterApply - begin;
  const verify = performance.now() - afterApply;
  return { content, readingTiming, stats: { total: plan.rows.length, rendered: rows.length, omitted: plan.rows.length - rows.length,
    sufficient, full, partial, noGap, max, average: full + partial ? sum / (full + partial) : 0,
    ms: { ...plan.ms, apply, verify } } };
}

// Restore the exact pre-optimizer SRT from its saved record; no correction or source download.
function restoreReadingTiming(content, metadata, { originalEnds = false } = {}) {
  if (metadata?.v !== 1 || !Array.isArray(metadata.ends) || digest(content) !== metadata.optimized) return null;
  const rows = scan(content);
  if (!rows) return null;
  let previous = -1;
  const valid = new RegExp('^' + timestamp + '$');
  for (const entry of metadata.ends) {
    if (!Array.isArray(entry)) return null;
    const [i, token, original] = entry;
    if (!Number.isSafeInteger(i) || i <= previous || !rows[i] || typeof token !== 'string' || !valid.test(token) ||
        typeof original !== 'string' || !valid.test(original)) return null;
    previous = i;
  }
  const restored = replaceEnds(content, rows, metadata.ends);
  if (digest(restored) !== metadata.baseline) return null;
  return originalEnds ? replaceEnds(content, rows, metadata.ends.map(([i, , source]) => [i, source])) : restored;
}

function logReading(stats) {
  if (!stats) return;
  const { ms, average, ...counts } = stats;
  const round = n => Math.round(n * 1000) / 1000;
  const totalMs = round(Object.values(ms).reduce((a, b) => a + b, 0));
  console.log('[ARA SRT reading] ' + JSON.stringify({ ...counts, average: round(average),
    countMs: round(ms.count), calculateApplyMs: round(ms.bounds + ms.math + ms.apply), totalMs }));
}

return { visibleCount, compute, planReading, planReadingAsync, streamPlan, applyReading, restoreReadingTiming, logReading };
})();
const { validId: validAraId, mapKeys: araMapKeys } = require('../core/core-support').araClear;
const { resolveEpInfoForUrl, getRawArabicSubContent } = require('../sources/araFetch');

const {
  fixMarks, propagateNames, collectNameCandidates, classifyNames, nameKey,
  TRANSLATOR_MODE, translatorFlags, splitGluedPrefixes, wrapMaddaNames, collectNameCandidatesT,
  propagateNamesT, applyReplaceRules, buildNameBook, applyNameBook, makeBook,
  describeBook, mergeSeriesNames, applyPins, applyNameExclusions, keepSplitEntity, isolateNamePrefixes, restoreNestedVoice, regluePrefixMarks, restoreWholeVoice,
  bookKey
} = require('./name-book');
const { applySubtitleFixes, applyStoredAraFixes, fixStoredAssPunctuation, ASS_DLG_RE } = require('./subtitle-fixes');

function shortModel(m) {
  const s = String(m || '').replace(/^models\//, '').trim();
  if (isMistralModel(s)) return 'Mistral';
  let r = s.match(/^gemini-(\d+(?:\.\d+)?)-flash-lite/i);
  if (r) return r[1] + ' لايت';
  r = s.match(/^gemini-(\d+(?:\.\d+)?)-flash/i);
  if (r) return r[1] + ' فلاش';
  return s;
}

const CORRECTOR_STRIP_BRACKETS = true;
const CORRECTOR_WRAP_AT = 42;
const CORRECTOR_CHUNK = 300;
const CORRECTOR_MAX_WORKERS = 16;
const CORRECTOR_LAUNCH_GROUP = 8;
const CORRECTOR_LAUNCH_DELAY_MS = 3000;
const LONG_TRACK_THRESHOLD = 1600;
const LONG_TRACK_CHUNK = 400;
const LONG_TRACK_LAUNCH_DELAY_MS = 5000;
const LONG_TRACK_MISSING_CHUNK = 100;
const LONG_TRACK_MISSING_WAIT_MS = 5000;
const GEMINI_CORRECTION_ATTEMPTS = 4;
const CORRECTOR_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_WAIT_MS = 10000;
const HEDGE_AFTER_FAILS = 2;
const GEMINI_PROVIDER_ROUNDS = 3;
const GEMINI_RESCUE_ROUNDS = 3;

// Mistral requests, key rotation and rate limits.
const { createHash } = require('crypto');

const parseKeys = raw => [...new Set(String(raw || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
const keyHash = key => createHash('sha256').update(String(key).trim(), 'utf8').digest('hex');
const authorized = (keys, hashes) => Array.isArray(keys) && keys.some(key => typeof key === 'string' && hashes.includes(keyHash(key)));
const estimateTokens = text => {
  let ascii = 0, other = 0;
  for (const c of String(text || '')) { if (c.codePointAt(0) < 128) ascii++; else other++; }
  return Math.ceil(ascii / 3 + other * 1.4) + 32;
};

function retryAfterMs(headers, now = Date.now()) {
  const raw = headers && (typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after']);
  if (raw == null || String(raw).trim() === '') return null;
  const value = String(raw).trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.max(0, Math.ceil(Number(value) * 1000));
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

// Mistral may return the answer as a string or as an array of chunks (text / thinking).
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content.filter(c => typeof c === 'string' || (c && c.type === 'text' && typeof c.text === 'string'));
  return parts.length ? parts.map(c => (typeof c === 'string' ? c : c.text)).join('') : null;
}

// Fallback for replies whose inner quotation marks were not escaped (invalid JSON). Every line still goes
// through the corrector's normal word-preservation checks afterwards.
function lenientIdTexts(raw) {
  const text = String(raw || '').replace(/```(?:json)?/gi, '');
  const re = /\{\s*"id"\s*:\s*(\d+)\s*,\s*"text"\s*:\s*"([\s\S]*?)"\s*\}(?=\s*(?:,\s*\{\s*"id"|\]|$))/g;
  const map = new Map();
  let m;
  while ((m = re.exec(text)) !== null) {
    const t = m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    if (t) map.set(Number(m[1]), t);
  }
  return map.size ? map : null;
}

function createMistralProvider({ axios, model, keys, maxWorkers, maxOutputTokens, reasoningEffort, tpm, rpm, minGapMs = 0, maxPerKey = 1, onDeadKey = () => {}, timeout = 60000, maxWait = 60000, httpAgent, httpsAgent }) {
  const pool = parseKeys(Array.isArray(keys) ? keys.join(',') : keys);
  const dead = new Set(), cooldown = new Map(), busy = new Map();
  const usage = [];
  let cursor = 0, active = 0, orgUntil = 0, lastStart = 0, rateHits = 0;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const alive = () => pool.filter(key => !dead.has(key)).length;
  const enabled = () => alive() > 0;
  function prune(now) { while (usage.length && usage[0].at <= now - 60000) usage.shift(); }
  async function acquire(tokens, cancelled) {
    const deadline = Date.now() + maxWait;
    while (Date.now() <= deadline) {
      if (cancelled && cancelled()) return { status: 'cancelled' };
      if (!enabled()) return { status: 'no_keys' };
      const now = Date.now();
      prune(now);
      const used = usage.reduce((sum, x) => sum + x.tokens, 0);
      if (active < maxWorkers && now >= orgUntil && now >= lastStart + minGapMs && (!tpm || used + tokens <= tpm) && (!rpm || usage.length < rpm)) {
        for (let i = 0; i < pool.length; i++) {
          const key = pool[cursor++ % pool.length];
          if (dead.has(key) || (busy.get(key) || 0) >= maxPerKey || (cooldown.get(key) || 0) > now) continue;
          busy.set(key, (busy.get(key) || 0) + 1);
          active++;
          const entry = { at: now, tokens };
          lastStart = now;
          usage.push(entry);
          return { key, entry };
        }
      }
      await sleep(Math.min(250, Math.max(1, deadline - now)));
    }
    return { status: 'api_exhausted' };
  }
  async function request(prompt, { expectedOutputTokens = 512, temperature = 0.1, cancelled, onAttempt } = {}) {
    if (cancelled && cancelled()) return { status: 'cancelled' };
    const inputTokens = estimateTokens(prompt) + 64;
    const outputTokens = Math.max(128, Math.ceil(expectedOutputTokens));
    if (outputTokens > maxOutputTokens || (tpm && inputTokens + outputTokens > tpm)) {
      console.log(`[Mistral split] estimated input=${inputTokens} output=${outputTokens}`);
      return { status: 'too_large' };
    }
    const lease = await acquire(inputTokens + outputTokens, cancelled);
    if (!lease.key) {
      if (lease.status !== 'cancelled') console.log(`[Mistral] ${lease.status}: no available key within request budget`);
      return { status: lease.status };
    }
    const { key, entry } = lease;
    try {
      if (cancelled && cancelled()) { entry.tokens = 0; return { status: 'cancelled' }; }
      if (typeof onAttempt === 'function') onAttempt();
      const response = await axios.post('https://api.mistral.ai/v1/chat/completions', {
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature,
        max_tokens: outputTokens,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {})
      }, {
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        timeout, httpAgent, httpsAgent, maxContentLength: 20 * 1024 * 1024
      });
      const actual = response.data?.usage?.total_tokens;
      if (Number.isFinite(actual) && actual >= 0) entry.tokens = actual;
      const choice = response.data?.choices?.[0];
      if (choice?.finish_reason === 'length') {
        console.log(`[Mistral] Truncated response via ...${key.slice(-4)}`);
        return { status: 'too_large' };
      }
      rateHits = 0;
      const text = contentText(choice?.message?.content);
      if (typeof text !== 'string' || !text.trim() || (choice.finish_reason && choice.finish_reason !== 'stop')) return { status: 'bad_format' };
      return { status: 'ok', text, keySuffix: key.slice(-4) };
    } catch (e) {
      const status = Number(e?.response?.status || 0);
      if (status === 401) {
        entry.tokens = 0;
        if (!dead.has(key)) {
          dead.add(key);
          const suffix = key.slice(-4);
          console.log(`[Mistral dead key] ...${suffix} (HTTP 401)`);
          try { onDeadKey(suffix); } catch {}
        }
        return { status: enabled() ? 'retry' : 'no_keys' };
      }
      if (status === 429) {
        entry.tokens = 0;
        rateHits++;
        const cd = Math.max(1000, retryAfterMs(e.response?.headers) ?? Math.min(60000, 5000 * 2 ** Math.min(rateHits - 1, 4)));
        orgUntil = Math.max(orgUntil, Date.now() + cd);
        console.log(`[Mistral rate limit] ...${key.slice(-4)} retry after ${Math.ceil(cd / 1000)}s`);
        return { status: 'retry' };
      }
      if (status === 413 || (status === 400 && /context.length|too many tokens|token limit|request too large|maximum context|reduce.*tokens/i.test(String(e.response?.data?.error?.message || '')))) {
        entry.tokens = 0;
        return { status: 'too_large' };
      }
      if (status === 400 || status === 403 || status === 404 || status === 422) {
        entry.tokens = 0;
        console.log(`[Mistral request error] ...${key.slice(-4)} HTTP ${status}`);
        return { status: 'config_error' };
      }
      cooldown.set(key, Date.now() + 3000);
      console.log(`[Mistral transient error] ...${key.slice(-4)} HTTP ${status || 'network'}`);
      return { status: 'retry' };
    } finally {
      if ((busy.get(key) || 0) <= 1) busy.delete(key); else busy.set(key, busy.get(key) - 1);
      active--;
    }
  }
  return { request, enabled, alive, estimateTokens };
}

const MISTRAL_MODEL = String(process.env.MISTRAL_MODEL || '').trim() || 'mistral-small-latest';
const MISTRAL_CORRECTOR_CHUNK = 60;
const MISTRAL_CORRECTOR_WORKERS = 6;
const MISTRAL_NAMES_CHUNK = 60;
const MISTRAL_NAMES_WORKERS = 3;
const MISTRAL_CLASSIFY_BATCH = 60;
const MISTRAL_CLASSIFY_WORKERS = 3;
const MISTRAL_PROVIDER_ROUNDS = 3;
const MISTRAL_RESCUE_ROUNDS = 3;
const MISTRAL_MAX_COMPLETION_TOKENS = 8192;
const MISTRAL_REASONING_EFFORT = process.env.MISTRAL_REASONING_EFFORT !== undefined
  ? String(process.env.MISTRAL_REASONING_EFFORT).trim().toLowerCase()
  : (/^mistral-small/i.test(MISTRAL_MODEL) ? 'none' : '');
const MISTRAL_TOKENS_PER_MINUTE = 400000;
const MISTRAL_REQUESTS_PER_MINUTE = 50;
const MISTRAL_MIN_GAP_MS = 1100;
const MISTRAL_GEMINI_RESCUE_MODEL = 'gemini-3.1-flash-lite';
const MISTRAL_ALLOWED_GEMINI_KEY_HASHES = String(process.env.MISTRAL_ALLOWED_GEMINI_KEY_HASHES || '')
  .toLowerCase().split(/[\s,]+/).filter(hash => /^[0-9a-f]{64}$/.test(hash));

const isMistralModel = m => {
  const s = String(m || '').trim().toLowerCase();
  return s === 'mistral' || s === 'groq' || s === MISTRAL_MODEL.toLowerCase() || /^(mistral|ministral|open-mistral|magistral|codestral)[-\w.]*$/.test(s);
};
const geminiModelFor = m => isMistralModel(m) ? MISTRAL_GEMINI_RESCUE_MODEL : (m || MISTRAL_GEMINI_RESCUE_MODEL);
const CORRECTOR_MODEL_CHOICES = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'mistral'];
const selectCorrectorModel = (siteModel, savedModel, batchModel) => CORRECTOR_MODEL_CHOICES.includes(batchModel) ? batchModel : (CORRECTOR_MODEL_CHOICES.includes(savedModel) ? savedModel : (siteModel || MISTRAL_GEMINI_RESCUE_MODEL));
const mistralClient = createMistralProvider({
  axios, model: MISTRAL_MODEL, keys: process.env.MISTRAL_KEYS,
  maxWorkers: MISTRAL_CORRECTOR_WORKERS, maxOutputTokens: MISTRAL_MAX_COMPLETION_TOKENS,
  reasoningEffort: MISTRAL_REASONING_EFFORT, tpm: MISTRAL_TOKENS_PER_MINUTE, rpm: MISTRAL_REQUESTS_PER_MINUTE, minGapMs: MISTRAL_MIN_GAP_MS, maxPerKey: MISTRAL_CORRECTOR_WORKERS,
  httpAgent, httpsAgent,
  onDeadKey: suffix => { try { require('../telegram/tgnotify').notify.mistralKeyEvent(suffix); } catch {} }
});
const mistralAuthorized = keys => authorized(keys, MISTRAL_ALLOWED_GEMINI_KEY_HASHES);
const mistralAvailable = keys => mistralAuthorized(keys) && mistralClient.enabled();
const modelKeyCount = (keys, model) => isMistralModel(model) ? (mistralAuthorized(keys) ? mistralClient.alive() : 0) : aliveKeyCount(keys);
const modelChunk = model => isMistralModel(model) ? MISTRAL_CORRECTOR_CHUNK : CORRECTOR_CHUNK;
const modelWorkers = model => isMistralModel(model) ? MISTRAL_CORRECTOR_WORKERS : CORRECTOR_MAX_WORKERS;

function correctorRoundPlan(keys, model) {
  const wantsMistral = isMistralModel(model);
  const canMistral = mistralAvailable(keys);
  if (wantsMistral && !canMistral) console.log(`[Mistral unavailable] ${mistralAuthorized(keys) ? 'No live keys' : 'Unauthorized configuration'} -> ${MISTRAL_GEMINI_RESCUE_MODEL}`);
  const primary = wantsMistral ? (canMistral ? MISTRAL_MODEL : MISTRAL_GEMINI_RESCUE_MODEL) : geminiModelFor(model);
  const plan = [];
  const add = (m, phase, count) => {
    for (let round = 1; round <= count; round++) plan.push({ model: m, namesModel: m, phase, round });
  };
  add(primary, 'primary', isMistralModel(primary) ? MISTRAL_PROVIDER_ROUNDS : GEMINI_PROVIDER_ROUNDS);
  if (isMistralModel(primary)) {
    if (aliveKeyCount(keys) > 0) add(MISTRAL_GEMINI_RESCUE_MODEL, 'rescue', GEMINI_RESCUE_ROUNDS);
  } else if (canMistral) add(MISTRAL_MODEL, 'rescue', MISTRAL_RESCUE_ROUNDS);
  return plan;
}

const CORRECTOR_REV = String(process.env.CORRECTOR_REV || 'r2').trim();
const TRACKS_REV = String(process.env.TRACKS_REV || '').trim();
const TRACKS_TAG = (TRACKS_REV && TRACKS_REV !== '0') ? '_t' + TRACKS_REV : '';
const ELLIPSIS_AUTO = true;
const DROP_DRAWINGS = true;
// ===== إزاحة ASS (غيّر الرقم من هنا) =====
const ASS_MARGIN_V_PCT = 10;         // رفع الترجمة عن الحافة السفلية = PlayResY × هذي النسبة %. (القيمة هي المسافة من أسفل الشاشة لأسفل النص). 0 = ما ينلمس. جرّب بين 10 و20
const ASS_FALLBACK_PLAYRESY = 288;   // إذا الملف ما فيه PlayResY
const ASS_MAIN_MIN_SHARE = 0.5;      // أقل حصة من أسطر الحوار لازم تغطيها مجموعة الستايلات ذات الحجم الواحد حتى تنرفع الترجمة (0.5 = 50%). الحجم هنا يُقرأ فقط لتمييز ستايلات الحوار ولا يتغيّر
const TERM_CHARS = '.…!؟?،,؛:';
const HAS_ARABIC = /[\u0600-\u06FF]/;
const DASH_RE = /^[-–—]/;
const TAG_RE = /\{[^}]*\}|<[^>]*>/g;
const TAG_ONE = /\{[^}]*\}|<[^>]*>/;
const TAIL_TAGS = /(?:\{[^}]*\}|<[^>]*>|\s)*$/;
const DRAWING_RE = /\{[^}]*\\p0*[1-9][^}]*\}/;
const DASH_BEFORE_ELL_RE = /\s*[-–—]\s*(\.{3,}|…)$/;

function visibleLen(s) { return String(s).replace(/<[^>]*>|\{[^}]*\}/g, '').length; }
function needsCorrection(text) {
  const raw = String(text == null ? '' : text);
  if (DRAWING_RE.test(raw)) return false;
  return HAS_ARABIC.test(raw.replace(TAG_RE, ''));
}
function moveLeadingPunct(line) {
  let t = line.trim();
  let hasDash = false;
  if (/^[-–—]\s*/.test(t)) { hasDash = true; t = t.replace(/^[-–—]\s*/, ''); }
  const dm2 = t.match(/^(.*?)\s*[-–—]\s*(\.{3,}|…)$/);
  if (dm2) { hasDash = true; t = dm2[1] + dm2[2]; }
  if (/\s*[-–—]$/.test(t)) { hasDash = true; t = t.replace(/\s*[-–—]$/, ''); }
  const m = t.match(/^([.…!؟?،,؛:]+)\s*(.+)$/);
  if (m) {
    const lead = m[1], rest = m[2];
    if (HAS_ARABIC.test(rest) && !(lead === '…' || /^\.{3,}$/.test(lead))) {
      if (lead.includes(':')) {
        t = rest.replace(/[.…!؟?،,؛\s]+$/, '') + ':';
      } else {
        const core = rest.replace(/["'”“)\]»\s]+$/, '');
        if (core && !TERM_CHARS.includes(core[core.length - 1])) {
          t = rest + lead;
        } else {
          t = rest;
        }
      }
    }
  }
  return (hasDash ? '- ' : '') + t.trim();
}
function splitSpeakers(line) {
  if (!DASH_RE.test(line)) return [line];
  const parts = line.split(/\s+(?=[-–—]\s)/).map(p => p.trim()).filter(Boolean);
  return parts.length > 1 ? parts : [line];
}
function balancedBreak(line) {
  const words = line.split(' ');
  if (words.length < 3) return [line];
  let best = -1, bestDiff = Infinity;
  let acc = 0;
  const total = visibleLen(line);
  for (let i = 0; i < words.length - 1; i++) {
    acc += visibleLen(words[i]) + (i ? 1 : 0);
    const diff = Math.abs(acc - (total - acc - 1));
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  }
  if (best < 0) return [line];
  const a = words.slice(0, best + 1).join(' '), b = words.slice(best + 1).join(' ');
  return (visibleLen(a) >= 8 && visibleLen(b) >= 8) ? [a, b] : [line];
}
function skeleton(s) {
  return String(s || '')
    .replace(/<[^>]*>|\{[^}]*\}/g, '')
    .replace(/\\+[nN]/g, '')
    .replace(/[\u0640\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
function sameWords(orig, out) {
  const a = skeleton(orig), b = skeleton(out);
  if (a === b) return true;
  if (!a || !b) return false;
  if (Math.abs(a.length - b.length) > Math.max(3, a.length * 0.1)) return false;
  if (a.length > 600) return false;
  return levenshtein(a, b) <= Math.max(2, Math.floor(a.length * 0.06));
}
const LEAK_SCRIPTS = [
  ['hangul', /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-퟿]/],
  ['kana', /[぀-ヿㇰ-ㇿ]/],
  ['cjk', /[㐀-䶿一-鿿豈-﫿]/],
  ['cyrillic', /[Ѐ-ԯ]/],
  ['greek', /[Ͱ-Ͽ]/],
  ['hebrew', /[֐-׿]/],
  ['thai', /[฀-๿]/],
  ['latin', /[A-Za-zÀ-ɏ]/]
];
const LEAK_MASK_RE = /\{[^}]*\}|<[^>]*>|\\+[nN]/g;
const LEAK_TOKEN_RE = /[\p{L}\p{M}\p{N}]+/gu;
const leakScriptsOf = s => new Set(LEAK_SCRIPTS.filter(([, re]) => re.test(s)).map(c => c[0]));
function fixForeignLeak(orig, out) {
  const origVis = String(orig == null ? '' : orig).replace(LEAK_MASK_RE, ' ');
  const held = [];
  const masked = String(out == null ? '' : out).replace(LEAK_MASK_RE, m => { held.push(m); return ''; });
  const base = leakScriptsOf(origVis);
  const bad = LEAK_SCRIPTS.filter(([n, re]) => leakScriptsOf(masked).has(n) && !base.has(n));
  if (!bad.length) return { text: out, fixed: 0 };
  const isBad = tok => bad.some(([, re]) => re.test(tok));
  const oTokens = origVis.match(LEAK_TOKEN_RE) || [];
  const oSk = oTokens.map(skeleton);
  let fixed = 0, failed = false;
  const res = masked.replace(LEAK_TOKEN_RE, tok => {
    if (!isBad(tok)) return tok;
    const sk = skeleton(tok);
    let best = -1, bd = Infinity, bs = Infinity;
    oSk.forEach((o, i) => {
      if (!o) return;
      const d = levenshtein(sk, o);
      const score = d / Math.max(sk.length, o.length);
      if (score < bs) { bs = score; bd = d; best = i; }
    });
    if (best < 0 || bd > Math.floor(Math.max(sk.length, oSk[best].length) / 2)) { failed = true; return tok; }
    fixed++;
    return oTokens[best];
  });
  if (failed) return null;
  let k = 0;
  return { text: res.replace(//g, () => (k < held.length ? held[k++] : '')), fixed };
}
const LEAD_TAGS = /^(?:\{[^}]*\}|<[^>]*>|\s)*/;
const LINE_SPLIT = /\\+[nN]|\r?\n/;
function restoreTags(orig, out) {
  const vis = l => l.replace(TAG_RE, '').trim();
  const o = String(orig == null ? '' : orig).split(LINE_SPLIT).map(l => l.trim()).filter(l => l && vis(l));
  const n = String(out == null ? '' : out).split(LINE_SPLIT).map(l => l.trim()).filter(Boolean);
  if (o.length !== n.length) return null;
  const res = [];
  for (let i = 0; i < o.length; i++) {
    const lead = o[i].match(LEAD_TAGS)[0];
    const rest = o[i].slice(lead.length);
    const tail = rest.match(TAIL_TAGS)[0];
    const body = rest.slice(0, rest.length - tail.length);
    if (TAG_ONE.test(body)) return null;
    res.push(lead.trim() + n[i].replace(TAG_RE, '').trim() + tail.trim());
  }
  return res.join('\n');
}
function stripPunctPart(s) {
  return s
    .replace(/(^|\s)(يا)(?=["“«(\[]+\p{L})/gu, '$1$2 ')
    .replace(/["“”«»()\[\]]/g, '')
    .replace(/(?<!\d)[.,:]+|[.,:]+(?!\d)/g, ' ')
    .replace(/[!؟?،؛;]+/g, ' ');
}
function prepareForModel(rawText) {
  const out = [];
  for (const rawLine of String(rawText == null ? '' : rawText).split(LINE_SPLIT)) {
    let l = rawLine.trim();
    if (!l) continue;
    const tagPrefix = l.match(LEAD_TAGS)[0];
    l = l.slice(tagPrefix.length).trim();
    l = l.replace(TAG_RE, '').trim();
    if (!l) continue;
    let mark = '', colon = false;
    let dash0 = '';
    const dm = l.match(/^[-–—]\s*/);
    if (dm) { dash0 = '-'; l = l.slice(dm[0].length); }
    let lm;
    while ((lm = l.match(/^([!؟?:]+)\s*(?=\S)/))) {
      if (lm[1].includes(':')) colon = true;
      mark += lm[1].replace(/:/g, '');
      l = l.slice(lm[0].length);
    }
    const tm = l.match(/(?<!\d)([!؟?:]+)[\s."”)]*$/);
    if (tm) {
      if (tm[1].includes(':')) colon = true;
      mark = tm[1].replace(/:/g, '') + mark;
      l = l.slice(0, tm.index);
    }
    l = (dash0 ? '- ' : '') + l;
    l = l.split(/(\{[^}]*\}|<[^>]*>|\.{3,}|…)/)
      .map((part, i) => (i % 2 ? part : stripPunctPart(part)))
      .join('').replace(/[ \t]{2,}/g, ' ').trim();
    let dash = false;
    if (/^[-–—]\s*/.test(l)) { dash = true; l = l.replace(/^[-–—]\s*/, ''); }
    if (DASH_BEFORE_ELL_RE.test(l)) { dash = true; l = l.replace(DASH_BEFORE_ELL_RE, '$1'); }
    if (/\s*[-–—]$/.test(l)) { dash = true; l = l.replace(/\s*[-–—]$/, ''); }
    l = l.trim();
    if (!l) continue;
    out.push((dash ? '- ' : '') + l + (colon ? ':' : mark));
  }
  return out.join('\\N');
}
// ASS line/space controls and tatweel do not count as dialogue.
const hasCorrectionContent = text => /[\p{L}\p{N}]/u.test(text.replace(/\\[Nnh]|ـ/g, ''));
const prepareCorrectionContext = lines => lines.map(prepareForModel).filter(hasCorrectionContent);
const QUOTE_CH = /["“”]/g;
const quoteWords = s => (s.replace(QUOTE_CH, '').match(/[\p{L}\p{N}]+/gu) || []).length;
function quoteHint(rawText) {
  const t = String(rawText == null ? '' : rawText).replace(/\{[^}]*\}|<[^>]*>/g, '');
  const lines = t.split(LINE_SPLIT).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  if (lines.some(l => /^[-–—]/.test(l) || /[-–—]$/.test(l))) {
    const per = lines.map(l => {
      const s = l.replace(/^[-–—]\s*/, '');
      const st = /^["“”]/.test(s);
      const en = /["“”][.…!؟?،,؛\s]*$/.test(s);
      const n = (s.match(QUOTE_CH) || []).length;
      if (st && en) return n === 2 && quoteWords(s) > 2 ? 'whole' : null;
      if (st) return n === 1 ? 'open' : null;
      if (en) return n === 1 ? 'close' : null;
      return null;
    });
    return per.some(Boolean) ? per : null;
  }
  const total = (t.match(/["“”]/g) || []).length;
  if (!total) return null;
  let edge = 0, startFirst = false, endLast = false;
  lines.forEach((l, i) => {
    const st = /^["“”]/.test(l);
    const en = /["“”][.…!؟?،,؛\s]*$/.test(l);
    const onlyQuote = l.replace(/[.…!؟?،,؛\s]/g, '').length === 1;
    if (st) { edge++; if (i === 0) startFirst = true; }
    if (en && !(st && onlyQuote)) { edge++; if (i === lines.length - 1) endLast = true; }
  });
  if (edge !== total) return null;
  if (total % 2 === 0) return (total === 2 && quoteWords(t) <= 2) ? null : 'whole';
  if (total === 1) { if (startFirst) return 'open'; if (endLast) return 'close'; }
  return null;
}
function shapeOf(text) {
  const lines = String(text == null ? '' : text).split(LINE_SPLIT).map(l => l.trim()).filter(Boolean);
  const dashes = lines.filter(l => /^[-–—]/.test(l.replace(LEAD_TAGS, ''))).length;
  return lines.length + ':' + dashes;
}
function parenInfo(line) {
  const stack = [], strayClose = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '(') stack.push(i);
    else if (line[i] === ')') { if (stack.length) stack.pop(); else strayClose.push(i); }
  }
  return { strayOpen: stack, strayClose };
}
function appendClosing(line) {
  const m = line.match(/^(.*?)(\s*[.…!؟?،,؛"”»]*\s*)$/s);
  return m ? m[1] + ')' + m[2] : line + ')';
}
function wordEndAfter(line, p) {
  let i = p + 1;
  while (i < line.length && /\s/.test(line[i])) i++;
  while (i < line.length && !/[\s.…!؟?،,؛()"“”]/.test(line[i])) i++;
  return i;
}
function wordStartBefore(line, p) {
  let i = p;
  while (i > 0 && /\s/.test(line[i - 1])) i--;
  while (i > 0 && !/[\s("“”]/.test(line[i - 1])) i--;
  return i;
}
function fixLineParens(line) {
  if (!/[()]/.test(line)) return line;
  let info = parenInfo(line);
  if (!info.strayOpen.length && !info.strayClose.length) return line;
  const opens = (line.match(/\(/g) || []).length, closes = (line.match(/\)/g) || []).length;
  const pairs = opens - info.strayOpen.length;
  if (pairs === 0 && opens === closes && line.search(/[()]/) === line.indexOf(')') ) {
    return line.replace(/[()]/g, c => (c === '(' ? ')' : '('));
  }
  let out = line;
  let strays = info.strayOpen.slice();
  if (strays.length >= 2 && out.slice(0, strays[0]).replace(/[-–—\s"“”]/g, '') === '') {
    out = out.slice(0, strays[0]) + out.slice(strays[0] + 1);
    strays = strays.slice(1).map(p => p - 1);
  }
  for (const p of strays.slice().reverse()) {
    const end = wordEndAfter(out, p);
    if (end > p + 1) {
      // In "(name( word", keep the existing word separator outside the
      // second pair; tidyParens trims it if it stays just inside the opener.
      const gap = opens === 2 && closes === 0 && strays.length === 2 && p === strays[1] &&
        /^[\p{Script=Arabic}\p{M}]+$/u.test(out.slice(strays[0] + 1, p))
        ? /^[ \t]+(?=\p{Script=Arabic})/u.exec(out.slice(p + 1)) : null;
      if (gap) {
        out = out.slice(0, p) + gap[0] + '(' + out.slice(p + 1 + gap[0].length, end) + ')' + out.slice(end);
      } else out = out.slice(0, end) + ')' + out.slice(end);
    } else out = out.slice(0, p) + out.slice(p + 1);
  }
  info = parenInfo(out);
  for (const p of info.strayClose.slice().reverse()) {
    const st = wordStartBefore(out, p);
    if (st < p) out = out.slice(0, st) + '(' + out.slice(st);
    else out = out.slice(0, p) + out.slice(p + 1);
  }
  return out;
}
function repairParens(text) {
  if (!/[()]/.test(text)) return text;
  const held = [];
  const masked = text.replace(/\{[^}]*\}|<[^>]*>/g, m => { held.push(m); return '\uE000'; });
  if (!/[()]/.test(masked)) return text;
  let k = 0;
  return repairParensPlain(masked).replace(/\uE000/g, () => (k < held.length ? held[k++] : ''));
}
function repairParensPlain(text) {
  const lines = text.replace(
    /\(\(?([\p{Script=Arabic}\p{M}\uE000]+(?:[ \t]+[\p{Script=Arabic}\p{M}\uE000]+)?)\)([ \t\uE000]*\n[ \t\uE000]*[\p{Script=Arabic}\p{M}\uE000]+(?:[ \t]+[\p{Script=Arabic}\p{M}\uE000]+)?\))/gu,
    '($1$2'
  ).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*[-–—]?\s*)\)\s*/);
    if (m) {
      lines[i] = m[1] + lines[i].slice(m[0].length);
      if (i > 0 && parenInfo(lines[i - 1]).strayOpen.length > 0) lines[i - 1] = appendClosing(lines[i - 1]);
    }
  }
  if (lines.length === 1) return fixLineParens(lines[0]);
  const open = [];
  const paired = lines.map(() => new Set());
  for (const [i, line] of lines.entries()) {
    if (/^[\s\uE000]*[-–—]/.test(line)) open.length = 0;
    const { strayClose, strayOpen } = parenInfo(line);
    for (const pos of strayClose) {
      if (!open.length) break;
      const prev = open.pop();
      paired[prev.line].add(prev.pos);
      paired[i].add(pos);
    }
    for (const pos of strayOpen) open.push({ line: i, pos });
  }
  return lines.map((line, i) => {
    let out = '', start = 0;
    for (const pos of [...paired[i]].sort((a, b) => a - b)) {
      out += fixLineParens(line.slice(start, pos)) + line[pos];
      start = pos + 1;
    }
    return out + fixLineParens(line.slice(start));
  }).join('\n');
}
function fixSplitQuotes(text) {
  const lines = text.split('\n');
  if (lines.length !== 2) return text;
  const a = lines[0].trim(), b = lines[1].trim();
  if (DASH_RE.test(a) || DASH_RE.test(b)) return text;
  const cnt = s => (s.match(/["“”]/g) || []).length;
  if (cnt(a) !== 1 || cnt(b) !== 1) return text;
  if (!/["“”]$/.test(a) || !/^["“”]/.test(b)) return text;
  const aCore = a.replace(/\s*["“”]$/, '');
  if (!aCore || TERM_CHARS.includes(aCore[aCore.length - 1])) return text;
  const bCore = b.replace(/^["“”]\s*/, '');
  return '"' + aCore + '\n' + bCore + '"';
}
function polishArabicText(txt) {
  let t = String(txt == null ? '' : txt)
    .replace(/\\+[nN]/g, '\n')
    .replace(/["“”]\(([^()"“”\n]+)\)["“”]/g, '($1)')
    .replace(/\(["“”]([^()"“”\n]+)["“”]\)/g, '"$1"');
  const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
  const out = [];
  for (const l of lines) out.push(...splitSpeakers(moveLeadingPunct(l)));
  let res = repairParens(out.map(l => moveLeadingPunct(l)).join('\n')).split('\n').filter(Boolean);
  if (CORRECTOR_WRAP_AT > 0 && res.length === 1 && !DASH_RE.test(res[0]) && !TAG_ONE.test(res[0]) && visibleLen(res[0]) > CORRECTOR_WRAP_AT) {
    res = balancedBreak(res[0]);
  }
  return fixSplitQuotes(res.join('\n'));
}
function cleanCorrectorOutput(txt) {
  let t = String(txt == null ? '' : txt)
    .replace(/[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g, '');
  if (CORRECTOR_STRIP_BRACKETS) t = t.replace(/[\[\]]/g, '');
  t = t.replace(/[ \t]{2,}/g, ' ').trim();
  return polishArabicText(fixArabicTypos(t));
}
const TYPO_FIX_RAW = {"لى": "لي", "فى": "في", "الذى": "الذي", "التى": "التي", "لكى": "لكي", "معى": "معي", "بى": "بي", "نفسى": "نفسي", "رأيى": "رأيي", "رأسى": "رأسي", "انتى": "أنتِ", "حتي": "حتى", "باقى": "باقي", "ثوانى": "ثواني", "ماضى": "ماضي", "أصدقائى": "أصدقائي", "أبنائى": "أبنائي", "اخى": "أخي", "رئيسى": "رئيسي", "سيدى": "سيدي", "عزيزى": "عزيزي", "زوجتى": "زوجتي", "عائلتى": "عائلتي", "صديقى": "صديقي", "محامى": "محامي", "عالى": "عالي", "غالى": "غالي", "كرسى": "كرسي", "مبانى": "مباني", "اغانى": "أغاني", "ليالى": "ليالي", "حرامى": "حرامي", "عادى": "عادي", "قاضى": "قاضي", "فاضى": "فاضي", "اعطنى": "أعطني", "دعنى": "دعني", "ارنى": "أرني", "اخبرنى": "أخبرني", "صدقنى": "صدقني", "اسمعنى": "اسمعني", "سامحنى": "سامحني", "توقفى": "توقفي", "اذهبى": "اذهبي", "انظرى": "انظري", "ابتعدى": "ابتعدي", "اهربى": "اهربي", "مستشفي": "مستشفى", "فوضي": "فوضى", "اعمي": "أعمى", "سيدتى": "سيدتي", "امى": "أمي", "ابنتى": "ابنتي", "مقهي": "مقهى", "حوالى": "حوالي", "شخصى": "شخصي", "طبيعى": "طبيعي", "حقيقى": "حقيقي", "نهائى": "نهائي", "مبدئى": "مبدئي", "كافى": "كافي", "شكوي": "شكوى", "فتوي": "فتوى", "حلوي": "حلوى", "متي": "متى", "عسي": "عسى", "جدوي": "جدوى", "فحوي": "فحوى", "قصوي": "قصوى", "رؤي": "رؤى", "منتدي": "منتدى", "مسعي": "مسعى", "مغزي": "مغزى", "افعي": "أفعى", "مأوي": "مأوى", "مثوي": "مثوى", "مصطفي": "مصطفى", "مجتبي": "مجتبى", "مستلقي": "مستلقى", "مرتضي": "مرتضى", "اللة": "الله", "واللة": "والله", "لة": "له", "عنة": "عنه", "منة": "منه", "علية": "عليه", "إلية": "إليه", "فية": "فيه", "معة": "معه", "نفسة": "نفسه", "هذة": "هذه", "مفاجأه": "مفاجأة", "دقيقه": "دقيقة", "حقيقه": "حقيقة", "طريقه": "طريقة", "فجأه": "فجأة", "عائله": "عائلة", "غرفه": "غرفة", "مشكله": "مشكلة", "فكره": "فكرة", "سياره": "سيارة", "قوه": "قوة", "لحظه": "لحظة", "مهمه": "مهمة", "فرصه": "فرصة", "رساله": "رسالة", "نهايه": "نهاية", "بدايه": "بداية", "جريمه": "جريمة", "امرأه": "امرأة", "طاقه": "طاقة", "علاقه": "علاقة", "معركه": "معركة", "رحله": "رحلة", "شجره": "شجرة", "لعبه": "لعبة", "فتره": "فترة", "ورقه": "ورقة", "شرطه": "شرطة", "خطوه": "خطوة", "حفله": "حفلة", "مكالمه": "مكالمة", "مدرسه": "مدرسة", "رؤيه": "رؤية", "رصاصه": "رصاصة", "قنبله": "قنبلة", "اسلحه": "أسلحة", "فرقه": "فرقة", "حقيبه": "حقيبة", "بصمه": "بصمة", "قهوه": "قهوة", "طاوله": "طاولة", "مسأله": "مسألة", "اسئله": "أسئلة", "رائعه": "رائعة", "سرعه": "سرعة", "نافذه": "نافذة", "شاشه": "شاشة", "فائده": "فائدة", "عاصفه": "عاصفة", "سفينه": "سفينة", "طائره": "طائرة", "سياده": "سيادة", "جلاله": "جلالة", "عمده": "عمدة", "محطه": "محطة", "شركه": "شركة", "ابوة": "أبوه", "اسمة": "اسمه", "مياة": "مياه", "وجة": "وجه", "اتجاة": "اتجاه", "انتباة": "انتباه", "شبة": "شبه", "سهوله": "سهولة", "صعوبه": "صعوبة", "مجموعه": "مجموعة", "مساحه": "مساحة", "عاهره": "عاهرة", "عصابه": "عصابة", "خزنه": "خزنة", "بوابه": "بوابة", "قمامه": "قمامة", "ادله": "أدلة", "مباشره": "مباشرة", "كامله": "كاملة", "جديده": "جديدة", "كبيره": "كبيرة", "صغيره": "صغيرة", "محكمه": "محكمة", "حكومه": "حكومة", "عقوبه": "عقوبة", "معجزه": "معجزة", "خريطه": "خريطة", "ثلاجه": "ثلاجة", "قائمه": "قائمة", "قضيه": "قضية", "ضحيه": "ضحية", "رهينه": "رهينة", "عشيقه": "عشيقة", "خطيئه": "خطيئة", "مستحيله": "مستحيلة", "غريبه": "غريبة", "مجنونه": "مجنونة", "مؤخره": "مؤخرة", "مقدمه": "مقدمة", "نتيجه": "نتيجة", "اجهزه": "أجهزة", "اسطوره": "أسطورة", "ثقه": "ثقة", "صدفه": "صدفة", "معامله": "معاملة", "مواجهه": "مواجهة", "سيطره": "سيطرة", "بيئه": "بيئة", "هيئه": "هيئة", "مائده": "مائدة", "بطاقه": "بطاقة", "طبيعه": "طبيعة", "فضيحه": "فضيحة", "مصلحه": "مصلحة", "اسطوانه": "أسطوانة", "استماره": "استمارة", "شريحه": "شريحة", "مكافأه": "مكافأة", "جرأه": "جرأة", "بأكملة": "بأكمله", "تجاة": "تجاه", "افواة": "أفواه", "اشباة": "أشباه", "دوله": "دولة", "مدينه": "مدينة", "اشاره": "إشارة", "قياده": "قيادة", "شهاده": "شهادة", "عقيده": "عقيدة", "جائزه": "جائزة", "سياسه": "سياسة", "شئ": "شيء", "شئيا": "شيئا", "سئ": "سيء", "مسئول": "مسؤول", "دايما": "دائما", "بطئ": "بطيء", "قرائة": "قراءة", "برائة": "براءة", "الأن": "الآن", "شئون": "شؤون", "كئوس": "كؤوس", "يقراء": "يقرأ", "مليئ": "مليء", "سيئه": "سيئة", "ذالك": "ذلك", "هاذا": "هذا", "لاكن": "لكن", "مالذي": "ما الذي", "مابك": "ما بك", "كفائة": "كفاءة", "مايحدث": "ما يحدث", "مابه": "ما به", "مابها": "ما بها", "ياأمي": "يا أمي", "ياأبي": "يا أبي", "ياأخي": "يا أخي", "ارجوك": "أرجوك", "يارجل": "يا رجل", "ياإلهي": "يا إلهي", "يارفاق": "يا رفاق", "ياشباب": "يا شباب", "لاشئ": "لا شيء", "ياسيدي": "يا سيدي", "ياصديقي": "يا صديقي", "هاكذا": "هكذا", "لااحد": "لا أحد", "يافتاة": "يا فتاة", "بالتاكيد": "بالتأكيد", "لابأس": "لا بأس", "لايمكن": "لا يمكن", "لااعرف": "لا أعرف", "لااعلم": "لا أعلم", "ماالامر": "ما الأمر", "ماالخطب": "ما الخطب", "ايها": "أيها", "ايتها": "أيتها", "كلشئ": "كل شيء", "ايشئ": "أي شيء", "ياولدي": "يا ولدي", "يابني": "يا بني", "طاريء": "طارئ", "هاديء": "هادئ", "مفاجيء": "مفاجئ", "دافيء": "دافئ", "مباديء": "مبادئ", "لاداعي": "لا داعي", "لامشكلة": "لا مشكلة", "مالعمل": "ما العمل", "ماالمشكلة": "ما المشكلة", "خاطيء": "خاطئ", "مخطيء": "مخطئ", "قاريء": "قارئ", "رجائا": "رجاء", "مسائا": "مساء", "هاؤلاء": "هؤلاء", "اولائك": "أولئك", "بالظبط": "بالضبط", "انشاءالله": "إن شاء الله", "بماان": "بما أن", "كيفحالك": "كيف حالك", "بخيرشكرا": "بخير شكرا"};
const TYPO_ALL = new Map(Object.entries(TYPO_FIX_RAW));
const TYPO_SAFE = new Map([...TYPO_ALL].filter(([k]) => k.length >= 5 || k.startsWith('ال')));
const TYPO_PREFIX = new Set(['و', 'ف', 'ب', 'ل', 'ك']);
function fixTypoToken(tok) {
  if (TYPO_ALL.has(tok)) return TYPO_ALL.get(tok);
  let pre = '';
  let rest = tok;
  for (let n = 0; n < 3 && rest.length > 2; n++) {
    if (rest.startsWith('لل') && rest.length > 4) {
      const r = rest.slice(2);
      if (TYPO_SAFE.has(r)) return pre + 'لل' + TYPO_SAFE.get(r);
    }
    if (rest.startsWith('ال') && rest.length > 4) {
      const r = rest.slice(2);
      if (TYPO_SAFE.has(r)) return pre + 'ال' + TYPO_SAFE.get(r);
    }
    if (!TYPO_PREFIX.has(rest[0])) break;
    pre += rest[0];
    rest = rest.slice(1);
    if (TYPO_SAFE.has(rest)) return pre + TYPO_SAFE.get(rest);
  }
  return tok;
}
const spell = require('./arabic-spelling')(fixTypoToken);
function fixArabicTypos(txt) { return spell.fix(txt); }
const OLD_FILE_MIN_LINES = 20;
const OLD_FILE_MIN_RATIO = 0.03;
function isVisualOrderFile(cues) {
  let total = 0, lead = 0;
  for (const c of cues) {
    if (!needsCorrection(c.text)) continue;
    for (const raw of String(c.text).split(LINE_SPLIT)) {
      const l = raw.replace(TAG_RE, '').trim().replace(/^[-–—]\s*/, '');
      if (!HAS_ARABIC.test(l)) continue;
      total++;
      if (/^[.!؟?،,؛:]/.test(l) && !/^(\.{3,}|…)/.test(l)) lead++;
    }
  }
  return total >= OLD_FILE_MIN_LINES && lead / total >= OLD_FILE_MIN_RATIO;
}
const ELL_RE = /^([-–—]\s*)?(\.{3,}|…)?\s*([\s\S]*?)\s*(\.{3,}|…)?$/;
const FLIP_BIDI_RE = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
const VIEW_HIDDEN_RE = /[\u200B\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const SPACED_DOTS_RE = /\.(?:[ \t\u00A0]\.){2,}/g;
function flipEllipsisLine(line) {
  const lead = line.match(LEAD_TAGS)[0];
  const rest = line.slice(lead.length);
  const tail = rest.match(TAIL_TAGS)[0];
  const body = rest.slice(0, rest.length - tail.length).replace(SPACED_DOTS_RE, '...');
  const m = body.match(ELL_RE);
  if (!m || (!m[2] && !m[4])) return line;
  let dash = m[1] || '';
  let core = m[3];
  const td = core.match(/\s*[-–—]$/);
  if (td) { core = core.slice(0, td.index); if (!dash) dash = '- '; }
  return lead + dash + (m[4] || '') + core + (m[2] || '') + tail;
}
function flipEllipsisText(text) {
  if (!needsCorrection(text)) return text;
  return String(text)
    .replace(FLIP_BIDI_RE, '')
    .split(/(\\+[nN]|\r?\n)/)
    .map((p, i) => (i % 2 ? p : flipEllipsisLine(p)))
    .join('');
}
const ELL_MIN_LINES = 20;
const ELL_MIN_COUNT = 10;
const ELL_COUNT_DOMINANCE = 4;
const ELL_MIN_PAIRS = 3;
const ELL_PAIR_DOMINANCE = 3;
const ELL_START_RE = /^(\.{3,}|…)/;
const ELL_END_RE = /(\.{3,}|…)$/;
function ellView(raw) {
  return String(raw).replace(TAG_RE, '').replace(VIEW_HIDDEN_RE, '').replace(SPACED_DOTS_RE, '...').trim().replace(/^[-–—]\s*/, '');
}
function analyzeEllipsis(cues) {
  let total = 0, startN = 0, endN = 0, pairOk = 0, pairRev = 0, prev = null;
  for (const c of cues) {
    if (!needsCorrection(c.text)) { prev = null; continue; }
    const lines = String(c.text).split(LINE_SPLIT).map(ellView).filter(l => l && HAS_ARABIC.test(l));
    if (!lines.length) { prev = null; continue; }
    for (const l of lines) {
      total++;
      if (ELL_START_RE.test(l)) startN++;
      if (ELL_END_RE.test(l)) endN++;
    }
    const cur = { s: ELL_START_RE.test(lines[0]), e: ELL_END_RE.test(lines[lines.length - 1]) };
    if (prev) {
      if (prev.e && cur.s) pairOk++;
      if (prev.s && cur.e) pairRev++;
    }
    prev = cur;
  }
  const countRev = startN >= ELL_MIN_COUNT && startN >= ELL_COUNT_DOMINANCE * endN;
  const countOk = endN >= ELL_MIN_COUNT && endN >= ELL_COUNT_DOMINANCE * startN;
  const pairsRev = pairRev >= ELL_MIN_PAIRS && pairRev >= ELL_PAIR_DOMINANCE * pairOk;
  const pairsOk = pairOk >= ELL_MIN_PAIRS && pairOk >= ELL_PAIR_DOMINANCE * pairRev;
  const reversed = total >= ELL_MIN_LINES && (countRev || pairsRev) && !(countOk || pairsOk);
  return { total, startN, endN, pairOk, pairRev, reversed };
}
// One lease per Gemini request in this correction, including name requests
// and hedges. A losing hedge keeps its lease until the HTTP request settles.
function createCorrectionKeyPool(keys) {
  const leased = new Set(), waiters = new Set();
  function release(key) {
    leased.delete(key);
    for (const wake of waiters) wake();
  }
  async function lease(signal) {
    while (!signal?.aborted) {
      let next = Infinity, live = false;
      const ready = [], now = Date.now();
      for (const key of keys) {
        if (deadKeys.has(key)) continue;
        live = true;
        if (leased.has(key)) continue;
        const until = keyCooldowns.get(key) || 0;
        if (until <= now) ready.push(key);
        else next = Math.min(next, until);
      }
      if (!live) return null;
      if (ready.length) {
        const key = await acquireKey(ready, 0);
        if (!key || leased.has(key) || deadKeys.has(key) || (keyCooldowns.get(key) || 0) > Date.now()) continue;
        if (signal?.aborted) return null;
        leased.add(key);
        return key;
      }
      await new Promise(resolve => {
        let timer;
        const wake = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', wake);
          waiters.delete(wake);
          resolve();
        };
        waiters.add(wake);
        signal?.addEventListener('abort', wake, { once: true });
        if (Number.isFinite(next)) timer = setTimeout(wake, Math.max(0, next - Date.now()));
      });
    }
    return null;
  }
  return { lease, release };
}

async function correctChunkStrict(items, keysArray, modelName, ctx = null, hook = null) {
  const cleanModel = isMistralModel(modelName) ? MISTRAL_MODEL : normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  const generationConfig = { temperature: 0.1, responseMimeType: "application/json" };
  if (cleanModel === 'gemini-helium' || cleanModel === 'gemini-3.5-flash-lite' || cleanModel === 'gemini-3.1-flash-lite') {
    generationConfig.thinkingConfig = { thinkingLevel: 'MEDIUM' };
  }
  const ctxBlock = ctx && (ctx.before.length || ctx.after.length)
    ? `\nCONTEXT (READ-ONLY): Use these lines ONLY to understand if a sentence continues across entries.\ncontext_before: ${JSON.stringify(ctx.before)}\ncontext_after: ${JSON.stringify(ctx.after)}\n`
    : '';
  const prompt = `You will receive a JSON array of Arabic subtitle entries: {"id": <number>, "text": "<Arabic words>"}. Some entries also have "q" (a quotation hint, see rule 7).
Most punctuation of every entry was REMOVED on purpose. What was kept: the speaker dashes "-", the line-break markers \\N, any "...", and any "?", "!", "؟" or ":" that stands at the very end of a line.
Your job: write the punctuation of each entry from scratch, correctly, in logical Unicode order for modern right-to-left Arabic.

STRICT RULE: do NOT change, add, remove, reorder or replace any WORD. No synonyms, no grammar fixes, no gender changes. You may only ADD punctuation marks, quotation marks, parentheses. There is nothing to translate and nothing to guess about who is speaking.

Rules:
1. Return a JSON array: [{"id": <same number>, "text": "<the same words with punctuation>"}] with exactly one object per input id, in the same order. Never output "q".
2. Keep every \\N line break exactly where it is. NEVER merge lines, split lines or add lines.
3. Keep every dash "-" exactly at the start of its line. Never add a dash to a line that has none.
4. Sentence marks: end each sentence with . or ! or ؟ as the meaning requires, and use ، and ؛ where natural. Keep every existing "..." exactly where it is. Use the read-only context to see whether a sentence continues in the next entry or continues from the previous one: do NOT end an entry with a full stop if its sentence continues in the next entry. Any line that already ends with "؟", "!" or ":" keeps it EXACTLY; never remove it, never change it, never add another mark after it.
5. PERSON NAMES (names of people or characters, even when a prefix such as ل ب و ك ف is attached to the word): wrap the whole name in quotation marks ONLY, like "سالي". NEVER use parentheses () for people.
6. ENTITIES & PLACES (companies, brands, cities, countries, institutions, organizations, dishes): wrap them in parentheses ONLY, like (لندن) or (أبل). NEVER use quotation marks "" for them. If you are not sure that a word is a name, leave it with no mark.
7. "q" tells you how the original entry was quoted. "whole" = the whole entry is ONE quotation: put one opening quotation mark right before the first word of the first line and one closing quotation mark right after the last word of the last line, and add NO other quotation marks inside this entry. "open" = the quotation continues in the next entry: put only one opening quotation mark right before the first word, and no other quotation marks. "close" = the quotation began in an earlier entry: put only one closing quotation mark right after the last word, and no other quotation marks. An entry without "q" is not quoted as a whole.If "q" is an array, it has one value per line, in order: apply each value to its own line only; null means that line is not quoted.
8. NEVER output square brackets [ ].
9. ONLY output the JSON array. No explanations.

EXAMPLES:
Input: [{"id": 1, "text": "هل اخبرت مصطفى عن شركة ابل"}]
Output: [{"id": 1, "text": "هل أخبرت \\"مصطفى\\" عن شركة (أبل)؟"}]

${ctxBlock}
Content to punctuate:
${JSON.stringify(items)}`;
  if (isMistralModel(cleanModel)) {
    if (!mistralAuthorized(keysArray)) return { status: 'no_keys', map: new Map() };
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await mistralClient.request(prompt, { expectedOutputTokens: estimateTokens(JSON.stringify(items)) + 256, cancelled: () => !!hook?.cancelled, onAttempt: () => hook?.attempted?.add(cleanModel) });
      if (r.status === 'retry') { hook?.onMistralFail?.(); continue; }
      if (r.status !== 'ok') {
        if (r.status === 'api_exhausted') hook?.onMistralFail?.();
        const status = r.status === 'too_large' ? 'bad_format' : r.status === 'config_error' ? 'api_exhausted' : r.status;
        return { status, map: new Map() };
      }
      let map = parseIdTranslations(r.text);
      if (!map || map.size < items.length) {
        const found = lenientIdTexts(r.text);
        const lenient = found && parseIdTranslations(JSON.stringify([...found].map(([id, text]) => ({ id, text }))));
        if (lenient && (!map || lenient.size > map.size)) map = lenient;
      }
      if (!map) return { status: 'bad_format', map: new Map() };
      const allowed = new Set(items.map(i => i.id));
      let extra = 0;
      for (const id of map.keys()) if (!allowed.has(id)) extra++;
      if (extra > Math.max(3, Math.floor(items.length * 0.02))) return { status: 'bad_ids', map: new Map() };
      console.log(`[Success ✅] (Mistral) طلب ${items.length} سطر، رجع ${map.size} عبر ...${r.keySuffix}`);
      return { status: 'ok', map };
    }
    return { status: 'api_exhausted', map: new Map() };
  }
  const attempts = hook?.attemptLimit ?? GEMINI_CORRECTION_ATTEMPTS;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (hook && hook.cancelled) return { status: 'cancelled', map: new Map() };
    const activeKey = await hook.pool.lease(hook.signal);
    if (!activeKey) return { status: hook.cancelled ? 'cancelled' : 'no_keys', map: new Map() };
    const cleanKey = String(activeKey).trim();
    const url = `${DEFAULT_GEMINI_API_URL}/models/${cleanModel}:generateContent`;
    try {
      if (hook?.cancelled) return { status: 'cancelled', map: new Map() };
      hook?.attempted?.add(cleanModel);
      const r = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
        safetySettings: SAFETY_SETTINGS_OFF
      }, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey, 'x-goog-api-client': GEMINI_CLIENT_HEADER },
        timeout: 60000,
        httpAgent, httpsAgent,
        maxContentLength: MAX_AI_RESPONSE_BYTES
      });
      const parts = r.data?.candidates?.[0]?.content?.parts || [];
      const responseText = parts.map(p => p?.text || '').join('');
      const map = parseIdTranslations(responseText);
      if (map) {
        const allowedIds = new Set(items.map(i => i.id));
        let extraIds = 0;
        for (const id of map.keys()) if (!allowedIds.has(id)) extraIds++;
        if (extraIds > Math.max(3, Math.floor(items.length * 0.02))) {
          console.log(`[حارس الأرقام - مصحح] الرد فيه ${extraIds} رقم ما طلبته. أرفضه.`);
          return { status: 'bad_ids', map: new Map() };
        }
        if (items.length >= 40) console.log(`[Success ✅] (${shortModel(cleanModel)}) طلب ${items.length} سطر، رجع ${map.size} عبر ...${cleanKey.slice(-4)}`);
        return { status: 'ok', map };
      }
      return { status: 'bad_format', map: new Map() };
    } catch (e) {
      const status = e.response?.status || 0;
      if (isGeminiAuthFailure(e)) {
        deadKeys.add(activeKey);
        console.log(`[مفتاح ميت] ...${cleanKey.slice(-4)} (status:${status})`);
        continue;
      }
      const cd = cooldownForStatus(status);
      keyCooldowns.set(activeKey, Date.now() + cd);
      console.log(`[تبريد طارئ - مصحح] (${shortModel(cleanModel)}) ...${cleanKey.slice(-4)} -> ${Math.ceil(cd / 1000)}s (status:${status})`);
      try { require('../telegram/tgnotify').notify.apiError(status, shortModel(cleanModel)); } catch (e) {}
      if (hook && hook.onFail) hook.onFail();
    } finally {
      hook.pool.release(activeKey);
    }
    if (!hook.cancelled && attempt + 1 < attempts) await delay(2000 + (Math.random() * 2000));
  }
  return { status: 'api_exhausted', map: new Map() };
}
async function correctItemsWithRecovery(items, keysArray, modelName, ctx = null, hook = null) {
  const done = new Map();
  done.modelById = new Map();
  if (!items || items.length === 0) return done;
  let pending = items;
  for (let round = 0; round <= MAX_MISSING_RETRIES && pending.length > 0; round++) {
    if (hook && hook.cancelled) break;
    const result = await correctChunkStrict(pending, keysArray, modelName, ctx, hook);
    if (result.status === 'cancelled') break;
    if (result.status === 'api_exhausted' || result.status === 'no_keys') {
      console.log(`[تجاوز طارئ - مصحح] (${shortModel(modelName)}) مختنق. تأجيل (${pending.length}) سطر لجولة الإنقاذ.`);
      break;
    }
    if ((result.status === 'bad_ids' || result.status === 'bad_format' || (result.status === 'ok' && result.map.size === 0)) && pending.length > 1) {
      const mid = Math.ceil(pending.length / 2);
      console.log(`[عزل مسموم - مصحح] الموديل مختنق بـ (${pending.length}) سطر. أقسمها لنصفين وأعيد.`);
      const left = await correctItemsWithRecovery(pending.slice(0, mid), keysArray, modelName, ctx, hook);
      const right = await correctItemsWithRecovery(pending.slice(mid), keysArray, modelName, ctx, hook);
      for (const [id, text] of left) { done.set(id, text); done.modelById.set(id, left.modelById.get(id)); }
      for (const [id, text] of right) { done.set(id, text); done.modelById.set(id, right.modelById.get(id)); }
      pending = pending.filter(it => !done.has(it.id));
      break;
    }
    if (result.status === 'ok') {
      const wanted = new Set(pending.map(it => it.id));
      for (const [id, text] of result.map) {
        if (wanted.has(id) && text) { done.set(id, text); done.modelById.set(id, isMistralModel(modelName) ? MISTRAL_MODEL : normalizeGeminiModelId(modelName)); }
      }
    }
    const before = pending.length;
    pending = pending.filter(it => !done.has(it.id));
    if (pending.length > 0 && round < MAX_MISSING_RETRIES) {
      console.log(`[إعادة الناقص - مصحح 🔁] ناقص ${pending.length} من ${before}. أعيد طلبهم فقط...`);
    }
  }
  return done;
}
const fallbackModelOf = m => (String(m || 'gemini-3.1-flash-lite').trim() === CORRECTOR_FALLBACK_MODEL ? 'gemini-3.1-flash-lite' : CORRECTOR_FALLBACK_MODEL);
const notifyModel = ev => { try { require('../telegram/tgnotify').notify.modelEvent(ev); } catch (e) {  } };
function hedgedCorrectItems(items, keysArray, primaryModel, ctx, ntf = {}, attempted, pool) {
  const fbModel = fallbackModelOf(primaryModel);
  const ids = items.map(it => it.id);
  const isComplete = m => !!m && ids.every(id => m.get(id));
  const primary = new AbortController(), fallback = new AbortController();
  const priHook = { get cancelled() { return primary.signal.aborted; }, signal: primary.signal, fails: 0, onFail: null, attempted, pool };
  const fbHook = { get cancelled() { return fallback.signal.aborted; }, signal: fallback.signal, attempted, pool };
  return new Promise(resolve => {
    let priMap = null, fbMap = null, fbStarted = false, settled = false;
    const finish = (map, winner) => {
      if (settled) return;
      settled = true;
      if (winner === 'fb') {
        primary.abort();
        console.log(`\u200F[طلب احتياطي ✅] (${shortModel(fbModel)}) أنجز الدفعة (${items.length} سطر) قبل (${shortModel(primaryModel)}).`);
        notifyModel({ ...ntf, kind: 'fallback-won', model: shortModel(fbModel), other: shortModel(primaryModel) });
      } else if (winner === 'pri') {
        fallback.abort();
        if (fbStarted) console.log(`\u200F[طلب احتياطي] (${shortModel(primaryModel)}) فاز أولاً ⟵ ألغيت الاحتياطي.`);
      }
      resolve(map);
    };
    const check = () => {
      if (settled) return;
      if (isComplete(priMap)) return finish(priMap, 'pri');
      if (isComplete(fbMap)) return finish(fbMap, 'fb');
      if (priMap !== null && (!fbStarted || fbMap !== null)) {
        const merged = new Map(fbMap || []);
        merged.modelById = new Map(fbMap?.modelById || []);
        for (const [id, text] of priMap) if (text) { merged.set(id, text); merged.modelById.set(id, priMap.modelById?.get(id) || primaryModel); }
        finish(merged, 'merge');
      }
    };
    priHook.onFail = () => {
      if (++priHook.fails !== HEDGE_AFTER_FAILS || fbStarted || settled) return;
      fbStarted = true;
      console.log(`\u200F[طلب احتياطي 🏇] (${shortModel(primaryModel)}) اختنق ${HEDGE_AFTER_FAILS} مرات ⟵ شغّلت (${shortModel(fbModel)}) بالتوازي لهالدفعة (${items.length} سطر).`);
      notifyModel({ ...ntf, kind: 'choke', model: shortModel(primaryModel), other: shortModel(fbModel), fails: HEDGE_AFTER_FAILS });
      correctItemsWithRecovery(items, keysArray, fbModel, ctx, fbHook)
        .catch(() => new Map())
        .then(m => { fbMap = m; check(); });
    };
    correctItemsWithRecovery(items, keysArray, primaryModel, ctx, priHook)
      .catch(() => new Map())
      .then(m => { priMap = m; check(); });
  });
}
// A long phase uses the same Gemini request parser, cooldowns and alternate
// model. Corrections and follow-ups share slots; a line has one owner at a time.
async function runLongCorrection(items, keysArray, model, hedge, { context, accept, attempted, notifyCtx, pool }) {
  model = normalizeGeminiModelId(model || 'gemini-3.1-flash-lite');
  const live = keysArray.filter(k => !deadKeys.has(k));
  if (!items.length || !live.length) return;
  const firstLimit = Math.min(CORRECTOR_LAUNCH_GROUP, live.length);
  const secondLimit = Math.min(CORRECTOR_MAX_WORKERS - firstLimit, live.length - firstLimit);
  const running = [0, 0], limits = [firstLimit, secondLimit];
  const started = [false, false];
  let secondOpen = !secondLimit;
  async function request(batch) {
    let activeModel = model, failures = 0;
    const ctx = context(batch);
    for (let attempt = 0; attempt < GEMINI_CORRECTION_ATTEMPTS; attempt++) {
      const before = failures;
      const reply = await correctChunkStrict(batch, keysArray, activeModel, ctx, {
        attempted, pool, attemptLimit: 1, onFail: () => { failures++; }
      });
      if (reply.status !== 'api_exhausted') return { ...reply, model: activeModel };
      // The fast path used to race two models with identical IDs. On long
      // tracks transfer ownership after the same choke threshold, never race.
      if (hedge && activeModel === model && failures === HEDGE_AFTER_FAILS) {
        activeModel = fallbackModelOf(model);
        console.log(`[Corrector long] sequential fallback ${shortModel(model)} -> ${shortModel(activeModel)} | ${batch.length} lines`);
        notifyModel({ ...notifyCtx, kind: 'choke', model: shortModel(model), other: shortModel(activeModel), fails: HEDGE_AFTER_FAILS });
      }
      if (attempt + 1 < GEMINI_CORRECTION_ATTEMPTS && failures !== before) await delay(2000 + Math.random() * 2000);
    }
    return { status: 'api_exhausted' };
  }

  const primary = [];
  for (let i = 0; i < items.length; i += LONG_TRACK_CHUNK) primary.push(items.slice(i, i + LONG_TRACK_CHUNK));
  let primaryLeft = primary.length;
  const waiting = new Map(), queued = [], retries = new Map();
  let idleTimer, waveTimer;
  return new Promise(resolve => {
    const enqueue = (reason, count) => {
      const batch = [...waiting.values()].slice(0, count);
      if (!batch.length) return;
      for (const it of batch) waiting.delete(it.id);
      queued.push({ batch: batch.sort((a, b) => a.id - b.id), reason });
    };
    const flush = reason => {
      clearTimeout(idleTimer);
      idleTimer = undefined;
      while (waiting.size) enqueue(reason, LONG_TRACK_MISSING_CHUNK);
    };
    const defer = batch => {
      for (const it of batch) {
        const count = retries.get(it.id) || 0;
        if (count < MAX_MISSING_RETRIES) {
          retries.set(it.id, count + 1);
          waiting.set(it.id, it);
        }
      }
      if (!waiting.size) return;
      console.log(`[Corrector long] missing buffered: ${waiting.size} lines`);
      while (waiting.size >= LONG_TRACK_MISSING_CHUNK) enqueue('threshold', LONG_TRACK_MISSING_CHUNK);
      clearTimeout(idleTimer);
      idleTimer = undefined;
      if (!primaryLeft) flush('primary-finished');
      else if (waiting.size) idleTimer = setTimeout(() => { flush('idle-timeout'); pump(); }, LONG_TRACK_MISSING_WAIT_MS);
      pump();
    };
    async function run(batch) {
      const reply = await request(batch);
      if (reply.status === 'no_keys' || reply.status === 'api_exhausted') {
        console.log(`[Corrector long] defer to rescue: ${reply.status} | ${batch.length} lines`);
        return;
      }
      if ((reply.status === 'bad_ids' || reply.status === 'bad_format' ||
          (reply.status === 'ok' && !reply.map.size)) && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        console.log(`[Corrector long] split malformed reply | ${batch.length} lines`);
        await run(batch.slice(0, mid));
        await run(batch.slice(mid));
        return;
      }
      const pending = [];
      for (const it of batch) {
        const text = reply.map?.get(it.id);
        if (text) accept.line(it.id, text, reply.model);
        else pending.push(it);
      }
      accept.save();
      if (reply.model && reply.model !== model && !pending.length)
        notifyModel({ ...notifyCtx, kind: 'fallback-won', model: shortModel(reply.model), other: shortModel(model) });
      if (pending.length) defer(pending);
    }
    function pump() {
      if (!aliveKeyCount(keysArray)) {
        primaryLeft -= primary.length;
        primary.length = queued.length = 0;
        waiting.clear();
      }
      for (let wave = 0; wave < (secondOpen ? 2 : 1); wave++) {
        while (running[wave] < limits[wave] && (queued.length || primary.length)) {
          const isPrimary = !queued.length;
          const job = isPrimary ? { batch: primary.shift() } : queued.shift();
          const { batch } = job;
          if (!isPrimary) console.log(`[Corrector long] missing launch: ${job.reason} | ${batch.length} lines`);
          if (!started[wave]) {
            started[wave] = true;
            console.log(`[Corrector long] wave ${wave + 1}/${secondLimit ? 2 : 1} | up to ${limits[wave]} workers | ${LONG_TRACK_CHUNK} lines per base batch`);
          }
          running[wave]++;
          void run(batch).catch(e => {
            console.log(`[مصحح] خطأ بمهمة (${shortModel(model)}): ${e && e.message}`);
          }).finally(() => {
            running[wave]--;
            if (isPrimary && !--primaryLeft) flush('primary-finished');
            pump();
          });
        }
      }
      if (running[0] || running[1] || primary.length || queued.length || waiting.size) return;
      clearTimeout(waveTimer);
      clearTimeout(idleTimer);
      resolve();
    }
    if (secondLimit) waveTimer = setTimeout(() => {
      secondOpen = true;
      pump();
    }, LONG_TRACK_LAUNCH_DELAY_MS);
    pump();
  });
}
const NAMES_PARALLEL = true;
const secsOf = ms => (ms / 1000).toFixed(1);
const namesCountOf = book => { try { const m = /\] (\d+):/.exec(describeBook(book) || ''); return m ? Number(m[1]) : null; } catch (e) { return null; } };
const fileDurOf = cues => { try { const m = /(\d+):(\d{1,2}):(\d{1,2})/.exec(String(cues[cues.length - 1].end)); return m ? Number(m[1]) + ':' + m[2].padStart(2, '0') + ':' + m[3].padStart(2, '0') : ''; } catch (e) { return ''; } };
const startLineOf = (kind, extraKeys, cues, keysArray, modelName) => `\u200F[${kind}${extraKeys && extraKeys.trackNum ? ' ' + extraKeys.trackNum : ''}] ${cues.length} سطر${fileDurOf(cues) ? ' | مدة الملف ' + fileDurOf(cues) : ''} | دفعة ${modelChunk(modelName)} | مفاتيح ${modelKeyCount(keysArray, modelName)} | ${shortModel(modelName)}`;
const plainForBook = texts => texts
  .map(t => String(t).replace(TAG_RE, '').replace(/"([^"\n]*)"|\(([^()\n]*)\)/g, '$1$2').split(LINE_SPLIT).join(' ').replace(/\s+/g, ' ').trim())
  .filter(Boolean);
  
const araHydratedGeneration = new WeakMap();
async function correctAllCues(cues, keysArray, modelName, cacheKey, opts = {}) {
  const tStart = Date.now();
  keysArray = [...new Set(keysArray.map(key => String(key).trim()).filter(Boolean))];
  const originalCues = cues;
  const oldFile = isVisualOrderFile(cues);
  const ell = analyzeEllipsis(cues);
  const flipNow = oldFile || (ELLIPSIS_AUTO && ell.reversed);
  if (flipNow) {
    if (oldFile) console.log('\u200F[مصحح 🔃] ملف معكوس: أقلب مكان الثلاث نقاط (...)');
    cues = cues.map(c => ({ ...c, text: flipEllipsisText(c.text) }));
  }
  const namesModel = opts.namesModel || modelName;
  const cacheVersion = 'ARB2';
  const seriesTid = String(cacheKey).split('|')[0];
  const sourceUrl = String(cacheKey).slice(seriesTid.length + 1);
  const correctionKeys = String(cacheKey).includes('|') ? araMapKeys(seriesTid, sourceUrl, CORRECTOR_REV) :
    { line: cacheVersion + '_' + CORRECTOR_REV + '_' + cacheKey, names: cacheVersion + '_names_' + cacheKey };
  const { line: lineCacheKey, names: nameCacheKey } = correctionKeys;
  const ara = validAraId(seriesTid) ? { id: seriesTid, generation: opts.araGeneration || null } : null;
  if (ara?.generation) {
    if (!await db.prepareAraMaps(correctionKeys, ara.generation)) throw Error('Could not invalidate the old ARA source cache');
    if (araHydratedGeneration.get(getLineCache(lineCacheKey)) !== ara.generation) {
      dropLineCaches(key => key === lineCacheKey);
      araHydratedGeneration.set(getLineCache(lineCacheKey), ara.generation);
    }
  }
  const saveTrackMap = (ns, key, entries) => {
    const write = Promise.resolve(db.saveMap(ns, key, entries, ara)).catch(() => false);
    if (opts.araWrites) {
      opts.araWrites.add(write);
      void write.finally(() => opts.araWrites.delete(write));
    }
  };
  const seriesParts = seriesTid.split(':');
  const seriesKey = seriesParts.length >= 3 ? cacheVersion + '_snames_' + (/^tt\d+$/.test(seriesParts[0]) ? seriesParts[0] : seriesParts[0] + ':' + seriesParts[1]) : null;
  const seriesEp = seriesTid;
  const pinSid = seriesParts.length >= 3 ? (/^tt\d+$/.test(seriesParts[0]) ? seriesParts[0] : seriesParts[0] + ':' + seriesParts[1]) : null;
  const pinsPromise = opts.externalPins ? Promise.resolve({ ok: true, value: opts.externalPins }) : pinSid ? db.loadPins(pinSid).catch(() => null) : null;

  const cache = await loadLineCache(lineCacheKey);
  const namesStored = await db.loadMap('names', nameCacheKey);
  
  let book = null;
  let kinds = new Map();
  let namesLoadedFromCache = false;

  if (namesStored && namesStored.has(1)) {
    try {
      const parsedBookMap = JSON.parse(namesStored.get(1));
      const parsedKinds = JSON.parse(namesStored.get(2) || '[]');
      book = makeBook(new Map(parsedBookMap));
      kinds = new Map(parsedKinds);
      namesLoadedFromCache = true;
    } catch (e) {
      console.log(`[كاش الأسماء] فشل قراءة الكاش الدائم، سأعيد بناء القاموس من الصفر.`);
    }
  }

  const results = new Array(cues.length).fill(null);
  const toDo = [];
  const sentText = new Map();
  const localCues = new Set();
  const localWrites = [];
  let fromCache = 0;
  
  cues.forEach((c, i) => {
    if (DRAWING_RE.test(c.text)) { results[i] = c.text; return; }
    const prepared = prepareForModel(c.text);
    if (!hasCorrectionContent(prepared)) {
      const original = originalCues[i].text;
      results[i] = original;
      localCues.add(i);
      if (!cache.has(i) || cache.get(i) !== original) {
        cache.set(i, original);
        localWrites.push([i, original]);
      }
      return;
    }
    if (!needsCorrection(c.text)) { results[i] = c.text; return; }
    if (cache.has(i)) {
      const saved = cache.get(i);
      results[i] = typeof saved === 'string' && saved.includes('\n') && saved.includes('(') ? repairParens(saved) : saved;
      fromCache++;
      return;
    }
    sentText.set(i, prepared);
    const item = { id: i, text: prepared };
    const q = quoteHint(c.text);
    if (q) item.q = q;
    toDo.push(item);
  });
  
  if (localWrites.length) {
    saveTrackMap('line', lineCacheKey, localWrites);
    console.log(`[المصحح] استكمال محلي لأسطر الترقيم فقط: ${localWrites.length} | الأسطر: ${localWrites.map(([i]) => i + 1).join('، ')}`);
  }

  const long = toDo.length > LONG_TRACK_THRESHOLD &&
    /^gemini(?:-|$)/i.test(normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite'));
  const CHUNK = long ? LONG_TRACK_CHUNK : modelChunk(modelName);
  if (long) console.log(`[Corrector long] enabled | pending=${toDo.length} | base chunk=${LONG_TRACK_CHUNK}`);

  if (fromCache > 0) console.log(`\u200F[كاش الأسطر] ${fromCache} جاهز ⟵ أصحح الباقي (${toDo.length})`);
  
  // The caller owns this state for the whole track, including outer retries.
  // Standalone corrections still get an isolated pool.
  const pool = opts.correctionKeyWork
    ? (opts.correctionKeyWork.pool ??= createCorrectionKeyPool(keysArray))
    : createCorrectionKeyPool(keysArray);
  const namesDeps = {
    // Only ARA's parallel name requests share this lease pool. Let their
    // existing catch handlers record auth/cooldown before waking other workers.
    axios: {
      post(url, body, config) {
        const key = config.headers['x-goog-api-key'];
        return new Promise((resolve, reject) => {
          Promise.resolve().then(() => axios.post(url, body, config)).then(result => {
            pool.release(key);
            resolve(result);
          }, error => {
            reject(error);
            queueMicrotask(() => pool.release(key));
          });
        });
      }
    },
    delay, acquireKey: () => pool.lease(), deadKeys, keyCooldowns, cooldownForStatus, isGeminiAuthFailure,
    normalizeGeminiModelId, SAFETY_SETTINGS_OFF, DEFAULT_GEMINI_API_URL, GEMINI_CLIENT_HEADER,
    MAX_AI_RESPONSE_BYTES, httpAgent, httpsAgent,
    ...(isMistralModel(namesModel) ? {
      mistralText: (prompt, opts) => mistralAuthorized(keysArray) ? mistralClient.request(prompt, opts) : Promise.resolve({ status: 'no_keys' }),
      mistralNamesChunk: MISTRAL_NAMES_CHUNK, mistralClassifyBatch: MISTRAL_CLASSIFY_BATCH, mistralClassifyWorkers: MISTRAL_CLASSIFY_WORKERS
    } : {})
  };
  const namesWorkers = isMistralModel(namesModel) ? MISTRAL_NAMES_WORKERS : 3;
  const startBook = texts => buildNameBook(texts, keysArray, namesModel, namesDeps, [], Math.min(namesWorkers, Math.max(1, modelKeyCount(keysArray, namesModel))))
    .catch(e => { console.log(`[مصحح] تعذر بناء قاموس الأسماء: ${e && e.message}`); return null; });
    
  let bookPromise = null;
  if (!namesLoadedFromCache && NAMES_PARALLEL && toDo.length > 0) {
    const sourceTexts = cues.filter((c, i) => !localCues.has(i) && needsCorrection(c.text)).map(c => c.text);
    bookPromise = startBook(plainForBook(sourceTexts));
  }
  
  const attemptedModels = new Set();
  let lastModel = null;
  let rejected = 0, leakFixed = 0, leakRejected = 0;
  const dirty = [];
  const workerCount = Math.max(1, Math.min(modelKeyCount(keysArray, modelName), modelWorkers(modelName)));
  
  const applyLine = (id, text) => {
    const orig = cues[id].text;
    text = spell.restoreFinalYa(orig, text);
    let leakBad = false;
    const lk = fixForeignLeak(orig, text);
    if (lk == null) { leakBad = true; leakRejected++; } else if (lk.fixed) { text = lk.text; leakFixed++; }
    let src = text;
    if (leakBad || !sameWords(orig, text) || shapeOf(text) !== shapeOf(sentText.get(id) || orig)) {
      rejected++; src = orig;
    } else {
      const withTags = restoreTags(orig, text);
      if (withTags == null) { rejected++; src = orig; } else src = withTags;
    }
    const clean = fixMarks(cleanCorrectorOutput(src) || cleanCorrectorOutput(orig), quoteHint(orig));
    results[id] = clean;
    cache.set(id, clean);
    dirty.push([id, clean]);
  };
  
  const persistDirty = () => {
    if (dirty.length === 0) return;
    saveTrackMap('line', lineCacheKey, dirty.splice(0));
  };
  
  const runBatchWithModel = async (itemsToRun, activeModel, hedge = false) => {
    const chunks = [];
    const chunkSize = modelChunk(activeModel);
    for (let i = 0; i < itemsToRun.length; i += chunkSize) chunks.push(itemsToRun.slice(i, i + chunkSize));
    const mistral = isMistralModel(activeModel);
    const currentWorkers = Math.min(modelKeyCount(keysArray, activeModel), modelWorkers(activeModel), chunks.length);
    async function batchWorker() {
      while (chunks.length > 0 && modelKeyCount(keysArray, activeModel)) {
        const chunk = chunks.shift();
        try {
          const ctx0 = buildChunkContext(cues, chunk);
          const ctx = { before: prepareCorrectionContext(ctx0.before), after: prepareCorrectionContext(ctx0.after) };
          let mistralFailures = 0;
          const mistralHook = { attempted: attemptedModels, onMistralFail: () => {
            if (++mistralFailures === HEDGE_AFTER_FAILS) {
              console.log(`[Mistral choke] ${chunk.length} lines | ${mistralFailures} failed requests`);
              notifyModel({ ...opts.notifyCtx, kind: 'choke', model: 'Mistral', fails: mistralFailures });
            }
          } };
          const map = hedge && !isMistralModel(activeModel)
            ? await hedgedCorrectItems(chunk, keysArray, activeModel, ctx, opts.notifyCtx, attemptedModels, pool)
            : await correctItemsWithRecovery(chunk, keysArray, activeModel, ctx, mistral ? mistralHook : { attempted: attemptedModels, pool });
          for (const it of chunk) {
            const text = map.get(it.id);
            if (text && results[it.id] == null) {
              applyLine(it.id, text);
              lastModel = map.modelById?.get(it.id) || activeModel;
            }
          }
          persistDirty();
        } catch (e) {
          console.log(`[مصحح] خطأ بمهمة (${shortModel(activeModel)}): ${e && e.message}`);
        }
      }
    }
    if (!currentWorkers) return;
    if (mistral) {
      await Promise.all(Array.from({ length: currentWorkers }, () => batchWorker()));
      return;
    }
    const firstCount = Math.min(CORRECTOR_LAUNCH_GROUP, currentWorkers);
    const secondCount = currentWorkers - firstCount;
    const startWave = (count, wave) => {
      const workerSlots = Math.min(count, aliveKeyCount(keysArray), chunks.length);
      if (!workerSlots) return Promise.resolve();
      console.log(`[Corrector wave ${wave}/${secondCount ? 2 : 1}] (${shortModel(activeModel)}) ${workerSlots} workers | ${chunkSize} lines per batch`);
      return Promise.all(Array.from({ length: workerSlots }, () => batchWorker()));
    };
    if (!secondCount) {
      await startWave(firstCount, 1);
    } else {
      const firstWork = startWave(firstCount, 1);
      let timer;
      const scheduled = new Promise(resolve => { timer = setTimeout(resolve, CORRECTOR_LAUNCH_DELAY_MS); });
      try {
        await Promise.race([scheduled, firstWork.then(() => chunks.length ? scheduled : undefined)]);
        const secondWork = startWave(secondCount, 2);
        await Promise.all([firstWork, secondWork]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (chunks.length && aliveKeyCount(keysArray)) {
      const remainingWorkers = Math.min(aliveKeyCount(keysArray), modelWorkers(activeModel), chunks.length);
      await Promise.all(Array.from({ length: remainingWorkers }, () => batchWorker()));
    }
  };
  
  const runCorrection = (items, activeModel, hedge = false) => long
    ? runLongCorrection(items, keysArray, activeModel, hedge, {
      attempted: attemptedModels, notifyCtx: opts.notifyCtx, pool,
      context: batch => {
        const ctx = buildChunkContext(cues, batch);
        return { before: prepareCorrectionContext(ctx.before), after: prepareCorrectionContext(ctx.after) };
      },
      accept: {
        line(id, text, sentModel) {
          if (results[id] != null) return;
          applyLine(id, text);
          lastModel = sentModel || activeModel;
        },
        save: persistDirty
      }
    })
    : runBatchWithModel(items, activeModel, hedge);

  if (toDo.length > 0) {
    await runCorrection(toDo, modelName, true);
  }
  
  let unprocessed = toDo.filter(it => results[it.id] == null);
  if (!isMistralModel(modelName) && unprocessed.length > 0 && !keysArray.every(k => deadKeys.has(k))) {
    const primaryClean = String(modelName || 'gemini-3.1-flash-lite').trim();
    const fallbackModel = primaryClean === CORRECTOR_FALLBACK_MODEL ? 'gemini-3.1-flash-lite' : CORRECTOR_FALLBACK_MODEL;
    console.log(`\u200F[إنقاذ تلقائي 🚑] بقى ${unprocessed.length} سطر باختناق (${shortModel(primaryClean)}) ⟵ أنتظر ${FALLBACK_WAIT_MS / 1000} ث وأحوّل إلى (${shortModel(fallbackModel)})`);
    notifyModel({ ...opts.notifyCtx, kind: 'rescue', model: shortModel(primaryClean), other: shortModel(fallbackModel) });
    await delay(FALLBACK_WAIT_MS);
    await runCorrection(unprocessed, fallbackModel);
    unprocessed = toDo.filter(it => results[it.id] == null);
    if (unprocessed.length > 0 && attemptedModels.has(normalizeGeminiModelId(primaryClean)) && attemptedModels.has(fallbackModel)) notifyModel({ ...opts.notifyCtx, kind: 'both-failed', model: shortModel(primaryClean), other: shortModel(fallbackModel) });
  }
  
  const missing = unprocessed.length;
  if (leakFixed || leakRejected) console.log(`\u200F[حارس الأحرف الغريبة 🛡] أصلحت ${leakFixed} سطر (حرف غريب دخل من الموديل) | أرجعت ${leakRejected} سطر للأصلي`);
  const spellInfo = spell.flushLog();
  
  const finalTexts = cues.map((c, i) =>
    results[i] ?? (needsCorrection(c.text) ? cleanCorrectorOutput(c.text) : c.text)
  );
  
  const nameHints = cues.map((c, i) => !localCues.has(i) && needsCorrection(c.text) ? quoteHint(c.text) : false);
  const eligible = nameHints.map(h => h === null);
  let outTexts = finalTexts;
  
  let namesComplete = true;
  if (toDo.length > 0 || fromCache > 0) {
    const tNames = Date.now();
    let tBookWait = 0, tCls = 0;
    let dictInfo = '', dictFailed = false, memAdded = 0;
    if (!book) {
      book = bookPromise
        ? await bookPromise
        : await startBook(plainForBook(finalTexts.filter((_, i) => !localCues.has(i) && needsCorrection(cues[i].text))));
      tBookWait = Date.now() - tNames;
      if (book) {
        const n = namesCountOf(book);
        const st = book.stats;
        dictInfo = 'قاموس ' + (n != null ? n + ' اسم' : 'جاهز') + (st && st.total ? ' | ' + st.total + (st.total === 1 ? ' دفعة | ' : ' دفعات | ') + st.secs + ' ث' : '') + (tBookWait >= 1000 ? ' (انتظرته ' + secsOf(tBookWait) + ' ث)' : '');
      } else dictFailed = true;
    } else {
      const n = namesCountOf(book);
      dictInfo = 'قاموس من الكاش' + (n != null ? ' (' + n + ' اسم)' : '');
    }

    namesComplete = !!book && book.complete !== false;
    if (seriesKey) {
      try {
        const stored = await db.loadMap('names', seriesKey);
        const ser = stored && stored.has(1) ? JSON.parse(stored.get(1)) : {};
        if (!book && Object.keys(ser).length) { book = makeBook(new Map()); book.complete = false; }
        if (book) {
          const r = mergeSeriesNames(book, ser, seriesEp, book.complete !== false);
          if (r.changed) db.saveMap('names', seriesKey, [[1, JSON.stringify(r.ser)]]);
          memAdded = r.added.length;
        }
      } catch (e) { console.log(`[ذاكرة المسلسل] تعذر: ${e && e.message}`); }
    }
    console.log(`\u200F[الأسماء ${dictFailed ? '⚠' : '📖'}] ${dictFailed ? 'فشل بناء القاموس' : dictInfo}${memAdded ? ` | +${memAdded} من ذاكرة المسلسل` : ''}`);

    let pins = null;
    if (pinsPromise) {
      let timer;
      const read = await Promise.race([
        pinsPromise, new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })
      ]).finally(() => clearTimeout(timer));
      if (read?.ok) pins = read.value;
      else if (String(process.env.MONGODB_URI || '').trim()) namesComplete = false;
    }
    const blocked = new Set((Array.isArray(pins?.blocked) ? pins.blocked : []).map(bookKey));
    let tflags = null;
    if (TRANSLATOR_MODE) {
      cues.forEach((c, i) => { if (eligible[i]) finalTexts[i] = splitGluedPrefixes(c.text, finalTexts[i]); });
      tflags = cues.map((c, i) => (eligible[i] ? translatorFlags(c.text, finalTexts[i], book) : null));
      if (book) {
        try {
          let classificationComplete = true;
          const cands = collectNameCandidatesT(finalTexts, eligible, tflags, 300, book).filter(x => !kinds.has(nameKey(x.w)));
          if (cands.length) {
            const tC = Date.now();
            const nk = await classifyNames(cands, keysArray, namesModel, namesDeps);
            tCls = Date.now() - tC;
            for (const [k, v] of nk) kinds.set(k, v);
            classificationComplete = nk.complete !== false;
            namesComplete = namesComplete && classificationComplete;
          }
          if ((!namesLoadedFromCache || cands.length) && book.complete !== false && classificationComplete) {
            saveTrackMap('names', nameCacheKey, [
              [1, JSON.stringify(Array.from(book.map.entries()))],
              [2, JSON.stringify(Array.from(kinds.entries()))]
            ]);
          }
        } catch (e) { namesComplete = false; console.log(`[مصحح - حفظ الأسماء] تعذر تصنيف/حفظ الأسماء: ${e && e.message}`); }
      }
      // No dictionary: still honour the translator's own marks (an empty, incomplete book never unwraps or adds marks).
      if (!book) { book = makeBook(new Map()); book.complete = false; }
      book = applyPins(book, pins);
      outTexts = applyNameBook(propagateNamesT(finalTexts, eligible, kinds, book, tflags), eligible, book, tflags, cues, blocked);
    } else {
      if (!namesLoadedFromCache && book) {
        try {
          kinds = await classifyNames(collectNameCandidates(finalTexts, eligible, 300, book), keysArray, namesModel, namesDeps);
          namesComplete = namesComplete && kinds.complete !== false;
          const dataToSave = [
            [1, JSON.stringify(Array.from(book.map.entries()))],
            [2, JSON.stringify(Array.from(kinds.entries()))]
          ];
          if (book.complete !== false && kinds.complete !== false) saveTrackMap('names', nameCacheKey, dataToSave);
        } catch (e) { namesComplete = false; console.log(`[مصحح - حفظ الأسماء (القديم)] تعذر تصنيف/حفظ الأسماء: ${e && e.message}`); }
      }
      book = applyPins(book, pins);
      outTexts = applyNameBook(propagateNames(finalTexts, eligible, kinds, book), eligible, book);
    }
    
    outTexts = outTexts.map((t, i) => (eligible[i] ? keepSplitEntity(cues[i].text, wrapMaddaNames(cues[i].text, t), book) : t));
    outTexts = outTexts.map((t, i) => {
      const hint = nameHints[i], original = cues[i].text;
      if (hint === 'whole') return restoreWholeVoice(original, t, book);
      if (!Array.isArray(hint) || !hint.includes('whole') || hint.some(h => h && h !== 'whole')) return t;
      const sourceLines = original.split(LINE_SPLIT), lines = t.split('\n');
      if (sourceLines.length !== hint.length || lines.length !== hint.length ||
          !sourceLines.every(s => /^-\s/.test(s)) || !lines.every(s => /^-\s/.test(s))) return t;
      const words = s => (s.replace(TAG_RE, '').match(/[\p{L}\p{M}\p{N}]+/gu) || [])
        .map(bookKey).join('\u0000');
      return lines.map((line, n) => {
        if (hint[n] === 'whole') return restoreWholeVoice(sourceLines[n], line, book, true);
        if (words(sourceLines[n]) !== words(line)) return line;
        // The dash and existing hint establish separate speakers; keep the ordinary
        // line on the same historical name path without requesting a second classification.
        const source = sourceLines[n], prepared = splitGluedPrefixes(source, line);
        const flags = [translatorFlags(source, prepared, book)];
        const marked = propagateNamesT([prepared], [true], kinds, book, flags);
        const [named] = applyNameBook(marked, [true], book, flags, [{ text: source }], blocked);
        return isolateNamePrefixes(source, wrapMaddaNames(source, named), book, blocked);
      }).join('\n');
    });
    outTexts = outTexts.map((t, i) => eligible[i] || nameHints[i] === 'whole'
      ? isolateNamePrefixes(cues[i].text, t, book, blocked, nameHints[i] === 'whole') : t);
    outTexts = outTexts.map((t, i) => (eligible[i] ? restoreNestedVoice(cues[i].text, t, book, blocked) : t));
    outTexts = outTexts.map((t, i) => (eligible[i] ? regluePrefixMarks(cues[i].text, t) : t));

    const changed = [];
    outTexts.forEach((t, i) => {
      if (!localCues.has(i) && namesComplete && cache.has(i) && t !== cache.get(i)) {
        cache.set(i, t);
        changed.push([i, t]);
      }
    });
    if (changed.length) saveTrackMap('line', lineCacheKey, changed);
    outTexts = outTexts.map((t, i) => {
      if (localCues.has(i)) return results[i];
      return applyNameExclusions(cues[i].text, t, blocked);
    });
    if (Array.isArray(pins?.r) && pins.r.length) outTexts = outTexts.map((t, i) => (eligible[i] ? applyReplaceRules(t, pins.r) : t));
    
    if (Date.now() - tNames > 20000) console.log(`\u200F[مرحلة الأسماء ⏱ بطيئة] ${secsOf(Date.now() - tNames)} ثانية (انتظار القاموس ${secsOf(tBookWait)} + تصنيف ${secsOf(tCls)} + تطبيق وحفظ) | ${namesLoadedFromCache ? 'قاموس من الكاش' : 'قاموس جديد'}`);
  }
  
  console.log(`\u200F[المصحح الكلي 📊] نواقص=${missing} ⟵ رفض=${rejected} ⟵ مفاتيح=${workerCount} ⟵ ${shortModel(lastModel || modelName)} ⟵ الوقت=${Math.round((Date.now() - tStart) / 1000)} ثانية`);
  let failInfo = null;
  if (missing > 0) {
    const ids = unprocessed.map(it => it.id).sort((a, b) => a - b);
    const ranges = [];
    let s0 = ids[0], p0 = ids[0];
    for (const v of ids.slice(1)) {
      if (v - p0 <= 3) p0 = v;
      else { ranges.push([s0 + 1, p0 + 1]); s0 = v; p0 = v; }
    }
    ranges.push([s0 + 1, p0 + 1]);
    failInfo = {
      ranges,
      chunks: [...new Set(ids.map(i => Math.floor(i / CHUNK) + 1))],
      totalChunks: Math.max(1, Math.ceil(cues.length / CHUNK)),
      all: missing === toDo.length && fromCache === 0
    };
  }
  return { texts: outTexts, localCues, missing, rejected, failInfo, spellInfo, namesComplete, lastModel, attemptedModels: [...attemptedModels] };
}

const epInfoOf = id => {
  const p = String(id || '').split(':');
  return (p.length >= 3 && /^\d+$/.test(p[2])) ? { season: p[1], episode: p[2] } : null;
};
function loadArabicSub(url, subsourceKey, targetId, subdlKey) {
  if (/\/oscom\/file\//i.test(url)) return getRawArabicSubContent(url, subsourceKey, epInfoOf(targetId), subdlKey);
  return fetchAndExtractSub(url, subsourceKey, resolveEpInfoForUrl(url, epInfoOf(targetId)), '', false, subdlKey);
}
async function loadSavedOrFetch(url, subsourceKey, targetId, trackNum, sourceWork, subdlKey) {
  if (targetId && trackNum) {
    const saved = await db.loadDoc('rawsrt', targetId + '_track' + trackNum + TRACKS_TAG);
    if (saved && saved.text && (!await sourceWork?.pinContinuation ||
        require('../sources/pin-continuity').sameStoredSource(saved.source, await sourceWork.requested))) {
      // Legacy raw text may belong to an earlier occupant of this slot.
      if (sourceWork) sourceWork.actual = saved.source || null;
      console.log(`\u200F[مصحح] Track ${trackNum}: المصدر من التخزين الدائم`);
      return saved.text;
    }
  }
  return loadArabicSub(url, subsourceKey, targetId, subdlKey);
}
async function handleCorrectionSrt(subUrl, keysArray, modelName, userTmdbKey, targetId, kitsuId, extraKeys = {}) {
  let originalText = "";
  try { originalText = extraKeys.preloadedText || await loadSavedOrFetch(subUrl, extraKeys.subsourceKey, targetId, extraKeys.trackNum, extraKeys.araSourceWork, extraKeys.subdlKey); }
  catch (e) {
    console.log(`[مصحح Nuvio] فشل تحميل ملف الترجمة الأصلي: ${e?.response?.status === 429 ? 'HTTP 429' : `${e.message} <- ${subUrl}`}`);
    return { content: "1\n00:00:01,000 --> 00:00:08,000\n[نظام Nuvio AI] فشل تحميل ملف الترجمة العربية الأصلي.\n\n", missing: 0, total: 0, failed: true };
  }
  const cues = extractCuesUniversal(originalText, true);
  if (!cues.length) return { content: "1\n00:00:01,000 --> 00:00:08,000\n[نظام Nuvio AI] فشل استخراج النصوص.\n\n", missing: 0, total: 0, failed: true };
  let reading;
  const work = extraKeys.readingWork;
  try {
    reading = work?.source === originalText ? work.plan : await readingTiming.streamPlan(originalText, cues);
    if (work) { work.source = originalText; work.plan = reading; }
  } catch { /* Timing optimization must not interfere with correction. */ }
  console.log(startLineOf('SRT', extraKeys, cues, keysArray, modelName));
  const { texts: finalCorrections, localCues, missing, rejected, failInfo, spellInfo, namesComplete, lastModel, attemptedModels } = await correctAllCues(cues, keysArray, modelName, `${targetId}|${subUrl}`, { round: extraKeys.round, namesModel: extraKeys.namesModel, correctionKeyWork: extraKeys.correctionKeyWork, araGeneration: extraKeys.araGeneration, araWrites: extraKeys.araWrites, notifyCtx: { label: 'ARA-SRT', trackNum: extraKeys.trackNum, targetId } });
  let srtOutput = '';
  let counter = 1;
  const readingIds = reading ? [] : null;
  cues.forEach((c, idx) => {
    if (DRAWING_RE.test(c.text)) return;
    let text = String(finalCorrections[idx] || '').replace(/\\+[nN]/g, '\n');
    const local = localCues.has(idx);
    if (!text || (!local && text.replace(/<[^>]+>|\{[^}]+\}|-|"|”|“|'|\s/g, '').length === 0)) return;
    let sTime = c.start.replace('.', ','), eTime = c.end.replace('.', ',');
    if (sTime.length === 10) sTime = '0' + sTime;
    if (eTime.length === 10) eTime = '0' + eTime;
    if (sTime.split(',')[1].length === 2) sTime += '0';
    if (eTime.split(',')[1].length === 2) eTime += '0';
    if (local && c.srtTiming) [sTime, eTime] = c.srtTiming;
    srtOutput += `${counter}\n${sTime} --> ${eTime}\n${local ? text : text.trim()}\n\n`;
    if (readingIds) readingIds.push(reading.ids[idx]);
    counter++;
  });
  let optimized = { content: srtOutput };
  if (reading) {
    try {
      optimized = readingTiming.applyReading(srtOutput, reading.plan, readingIds);
      readingTiming.logReading(optimized.stats);
    } catch { /* Keep the normal rebuild if verification cannot complete. */ }
  }
  return { content: optimized.content, ...(optimized.readingTiming ? { readingTiming: optimized.readingTiming } : {}), missing, total: cues.length, failed: false, rejected, failInfo, spellInfo, namesComplete, lastModel, attemptedModels };
}
const voiceSourceSite = value => {
  const site = sourceId(String(value || '').trim().toLowerCase());
  return ({ 'opensubtitles.org': 'os_legacy', org: 'os_legacy', 'opensubtitles.com': 'oscom', com: 'oscom',
    os: 'opensubtitles', os_mirror: 'opensubtitles', subs: 'subsource' })[site] || site;
};

function voiceSourceUrl(source, item) {
  const site = voiceSourceSite(source?.site), id = String(source?.sourceId || '');
  if (!/^[a-z0-9_.-]{1,64}$/i.test(id)) return null;
  let parsed;
  try { parsed = subtitleUrl(item.url); } catch { return null; }
  const host = parsed.hostname, under = domain => host === domain || host.endsWith('.' + domain);
  const itemSite = voiceSourceSite(item.site);
  // Earlier saved TOP rows used the mixed SubDL identity. Match that legacy
  // identity only on the actual TOP host, with the existing ID/uploader checks.
  const legacyTop = host === 'subdl.strem.top' && ['subdl', TSUBDL].includes(site) &&
    ['subdl', TSUBDL].includes(itemSite);
  if (site !== itemSite && !legacyTop) return null;
  const official = (site === 'subdl' && under('subdl.com')) || (site === 'subsource' && under('subsource.net'));
  const providerMatches = official ||
    (site === TSUBDL && host === 'subdl.strem.top') ||
    (site === 'subdl' && ['subdl.strem.top', 'subdl-stremio.vercel.app'].includes(host)) ||
    (site === 'subsource' && host === 'subsource.strem.top') ||
    (site === 'os_legacy' && under('opensubtitles.org')) || (site === 'oscom' && under('opensubtitles.com')) ||
    (site === 'opensubtitles' && /^(?:dl|subs\d*)\.strem\.io$/.test(host)) ||
    (site === 'wyzie' && under('wyzie.io'));
  if (!providerMatches) return null;
  // Old official rows can lack playerSourceId. Use the complete numeric
  // archive ID from a known provider path, never only the first half of a ZIP ID.
  const archive = official && /(?:^|\/)(\d+(?:-\d+)?)(?=(?:\.(?:zip|srt|ass|ssa|gz))?\/?(?:download)?$)/i.exec(parsed.pathname)?.[1];
  if (archive && /^\d+(?:-\d+)?$/.test(id) && archive !== id) return null;
  if (String(item.id || archive || '') !== id) return null;
  if (source.uploader && item.uploader && String(source.uploader).trim().toLowerCase() !== String(item.uploader).trim().toLowerCase()) return null;
  return parsed.href;
}

async function readStoredVoiceBook(targetId, ara, jobKey, ext) {
  const generation = ara?.generation;
  const readRef = (ref, legacy = false) => db.loadAraVoiceBook(ref, targetId, generation, legacy).catch(() => null);
  const fromUrl = url => readRef(db.araVoiceBookRef(araMapKeys(targetId, url, CORRECTOR_REV).names), true);
  if (ara?.voiceBook) {
    const book = await readRef(ara.voiceBook);
    if (book) return book;
  }
  // Only a URL-keyed legacy result identifies its name map without guessing a track slot.
  const start = 'ARA-' + ext.toUpperCase() + '_' + targetId + '_', end = '_' + CORRECTOR_REV + TRACKS_TAG;
  if (jobKey?.startsWith(start) && jobKey.endsWith(end)) {
    const url = jobKey.slice(start.length, -end.length);
    if (/^https?:\/\//i.test(url)) {
      const book = await fromUrl(url);
      if (book) return book;
    }
  }
  if (!ara?.source?.site || !ara.source.sourceId) return null;
  const matches = items => new Set(items.map(item => voiceSourceUrl(ara.source, item)).filter(Boolean));
  const pins = await db.loadDoc('job', 'corr_pins_' + targetId + TRACKS_TAG).catch(() => null);
  const pinUrls = matches(['srt','ass'].flatMap(kind => Array.isArray(pins?.[kind]) ? pins[kind] : [])
    .filter(Boolean).map(item => ({ site: item._site || item._source, id: item.playerSourceId, url: item.url, uploader: item.uploader })));
  if (pinUrls.size > 1) return null;
  for (const url of pinUrls) {
    const book = await fromUrl(url);
    if (book) return book;
  }
  const list = await db.araVoiceSourceLists(targetId).catch(() => []);
  const historyUrls = matches(list.flatMap(item => {
    if (typeof item?.path !== 'string' || !/^\/stream-ara\.(?:srt|ass)\?/.test(item.path)) return [];
    const params = new URLSearchParams(item.path.slice(item.path.indexOf('?') + 1));
    if (params.get('id') !== targetId) return [];
    return [{ url: params.get('url') || '', site: item.source || item.player?.site,
      id: item.player?.sourceId, uploader: item.player?.uploader }];
  }));
  // Multiple different URLs with the same metadata are not evidence of the exact name map.
  if (historyUrls.size !== 1) return null;
  const url = historyUrls.values().next().value;
  return pinUrls.has(url) ? null : fromUrl(url);
}

// Keep the historical public API and read-only lookup in the corrector.
function renderStoredAra(content, ext, targetId, ara, jobKey, context = {}) {
  return applyStoredAraFixes(content, { ...context, format: ext, targetId, ara, jobKey },
    { db, validAraId, readStoredVoiceBook });
}

function addRlm(text) {
  return applySubtitleFixes(text, { stage: 'generated-ass-line', kind: 'ara', format: 'ass', mode: 'generation' });
}
function parseAssKeepingStructure(text) {
  const lines = String(text).split(/\r?\n/);
  const cues = [], slots = [];
  lines.forEach((line, i) => {
    const m = line.match(ASS_DLG_RE);
    if (!m) return;
    const f = m[1].split(',');
    cues.push({ start: f[1].trim(), end: f[2].trim(), text: m[2] });
    slots.push(i);
  });
  return { lines, cues, slots };
}
function applyAssOffset(lines) {
  const info = { changed: false };
  const fail = why => { info.reason = why; console.log('[إزاحة ASS] ما تغيّر شي: ' + why); return info; };
  let sect = '', playResY = 0, fmt = null;
  const styles = new Map();
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i].replace(/^\uFEFF/, '');
    const sm = L.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sm) { sect = sm[1].trim().toLowerCase(); continue; }
    if (sect === 'script info') {
      const pm = L.match(/^\s*PlayResY\s*:\s*([\d.]+)/i);
      if (pm && parseFloat(pm[1]) > 0) playResY = parseFloat(pm[1]);
    } else if (/^v4\+? styles$/.test(sect)) {
      const fm = L.match(/^\s*Format\s*:(.*)$/i);
      if (fm) { fmt = fm[1].split(',').map(s => s.trim().toLowerCase()); continue; }
      const st = L.match(/^(\s*Style\s*:\s*)(.*)$/i);
      if (st && fmt) {
        const vals = st[2].split(',');
        const nm = (vals[fmt.indexOf('name')] || '').trim();
        styles.set(nm, { i, prefix: st[1], vals });
      }
    }
  }
  if (!fmt) return fail('ما لقيت سطر Format تحت [V4+ Styles]');
  const iName = fmt.indexOf('name'), iSize = fmt.indexOf('fontsize');
  const iAlign = fmt.indexOf('alignment'), iMv = fmt.indexOf('marginv');
  if (iName < 0 || iSize < 0) return fail('سطر Format ما فيه Name أو Fontsize');
  if (iAlign < 0 || iMv < 0) return fail('سطر Format ما فيه Alignment أو MarginV');
  const counts = new Map();
  let total = 0;
  for (const line of lines) {
    const m = line.match(ASS_DLG_RE);
    if (!m) continue;
    const f = m[1].split(',');
    if (/fx/i.test(f[8] || '')) continue;
    if (DRAWING_RE.test(m[2])) continue;
    const nm = (f[3] || '').trim();
    counts.set(nm, (counts.get(nm) || 0) + 1);
    total++;
  }
  if (!total) return fail('ما في أسطر حوار (كلها fx أو رسم)');
  const findStyle = nm => {
    let sv = styles.get(nm);
    if (!sv) for (const [k2, v2] of styles) if (k2.toLowerCase() === nm.toLowerCase()) { sv = v2; break; }
    return sv || null;
  };
  const groups = new Map();
  for (const [nm, n] of counts) {
    const sv = findStyle(nm);
    const sz = sv ? parseFloat(sv.vals[iSize]) : NaN;
    if (!(sz > 0)) continue;
    const g = groups.get(sz) || { n: 0, top: null, topN: 0 };
    g.n += n;
    if (n > g.topN) { g.top = nm; g.topN = n; }
    groups.set(sz, g);
  }
  if (!groups.size) return fail('ما لقيت حجم ستايلات الحوار تحت [V4+ Styles]');
  let oldSize = 0, grp = null;
  for (const [sz, g] of groups) if (!grp || g.n > grp.n) { oldSize = sz; grp = g; }
  if (grp.n / total < ASS_MAIN_MIN_SHARE) return fail(`ما في مجموعة حجم واضحة (الأكبر: حجم ${oldSize} = ${grp.n} من ${total})`);
  const usedFallback = !(playResY > 0);
  if (usedFallback) playResY = ASS_FALLBACK_PLAYRESY;
  if (!(ASS_MARGIN_V_PCT > 0)) return fail('الإزاحة متوقفة (ASS_MARGIN_V_PCT = 0)');
  const to = Math.round(playResY * ASS_MARGIN_V_PCT / 100);
  if (!(to > 0)) return fail('الإزاحة الجديدة طلعت صفر');
  const lead = s => s.match(/^\s*/)[0];
  const moved = [];
  const done = new Set();
  for (const nm of counts.keys()) {
    const sv = findStyle(nm);
    if (!sv || done.has(sv.i)) continue;
    done.add(sv.i);
    if (parseFloat(sv.vals[iSize]) !== oldSize) continue;
    if (iAlign >= sv.vals.length || iMv >= sv.vals.length) continue;
    if (![1, 2, 3].includes(parseInt(sv.vals[iAlign], 10))) continue;
    const from = parseFloat(sv.vals[iMv]);
    if (from === to) continue;
    sv.vals[iMv] = lead(sv.vals[iMv]) + String(to);
    lines[sv.i] = sv.prefix + sv.vals.join(',');
    moved.push(nm);
  }
  if (!moved.length) return fail(`الإزاحة أصلاً ${to} أو الستايل مو سفلي (PlayResY=${playResY})`);
  return Object.assign(info, { changed: true, styles: moved, to, playResY, usedFallback, share: grp.n / total });
}
function rebuildAss(parsed, texts, localCues) {
  const out = parsed.lines.slice();
  try { applyAssOffset(out); } catch (e) { console.log('[إزاحة ASS] تعذر: ' + (e && e.message)); }
  const drop = new Set();
  parsed.slots.forEach((lineIdx, k) => {
    if (localCues.has(k)) return;
    if (DROP_DRAWINGS && DRAWING_RE.test(texts[k])) { drop.add(lineIdx); return; }
    const m = out[lineIdx].match(ASS_DLG_RE);
    out[lineIdx] = m[1] + addRlm(String(texts[k]).replace(/\r?\n/g, '\\N'));
  });
  return out.filter((_, i) => !drop.has(i)).join('\n');
}
async function handleCorrectionAss(subUrl, keysArray, modelName, userTmdbKey, targetId, kitsuId, extraKeys = {}) {
  let originalText = "";
  try { originalText = extraKeys.preloadedText || await loadArabicSub(subUrl, extraKeys.subsourceKey, targetId, extraKeys.subdlKey); }
  catch (e) {
    console.log(`[مصحح Nuvio ASS] فشل تحميل ملف الترجمة الأصلي: ${e?.response?.status === 429 ? 'HTTP 429' : e.message}`);
    return { content: ASS_DEFAULT_HEADER + `Dialogue: 0,0:00:01.00,0:00:08.00,Default,,0,0,0,,[نظام Nuvio AI] فشل تحميل الملف العربي.`, missing: 0, total: 0, failed: true };
  }
  const parsed = parseAssKeepingStructure(originalText);
  const isRealAss = parsed.cues.length > 0;
  const cues = isRealAss ? parsed.cues : extractCuesUniversal(originalText);
  if (!cues.length) return { content: ASS_DEFAULT_HEADER + `Dialogue: 0,0:00:01.00,0:00:08.00,Default,,0,0,0,,[نظام Nuvio AI] فشل الاستخراج.`, missing: 0, total: 0, failed: true };
  console.log(startLineOf('ASS', extraKeys, cues, keysArray, modelName) + (isRealAss ? '' : ' | المصدر SRT (حوّلته لـ ASS)'));
  const { texts, localCues, missing, rejected, failInfo, spellInfo, namesComplete, lastModel, attemptedModels } = await correctAllCues(cues, keysArray, modelName, `${targetId}|${subUrl}`, { round: extraKeys.round, namesModel: extraKeys.namesModel, correctionKeyWork: extraKeys.correctionKeyWork, araGeneration: extraKeys.araGeneration, araWrites: extraKeys.araWrites, notifyCtx: { label: 'ARA-ASS', trackNum: extraKeys.trackNum, targetId } });
  if (isRealAss) {
    return { content: rebuildAss(parsed, texts, localCues) + '\n', missing, total: cues.length, failed: false, rejected, failInfo, spellInfo, namesComplete, lastModel, attemptedModels };
  }
  const assLines = [];
  cues.forEach((c, idx) => {
    const text = texts[idx];
    const local = localCues.has(idx);
    if (!text || (!local && text.replace(/<[^>]+>|\{[^}]+\}|-|"|”|“|'|\s/g, '').length === 0)) return;
    assLines.push(`Dialogue: 0,${c.start},${c.end},Default,,0,0,0,,${local ? text : addRlm(text.trim().replace(/\r?\n/g, '\\N'))}`);
  });
  return { content: ASS_DEFAULT_HEADER + assLines.join('\n') + '\n', missing, total: cues.length, failed: false, rejected, failInfo, spellInfo, namesComplete, lastModel, attemptedModels };
}
module.exports = {
  readingTiming,
  fixStoredAssPunctuation, renderStoredAra,
  handleCorrectionSrt,
  handleCorrectionAss,
  CORRECTOR_REV,
  TRACKS_TAG,
  analyzeEllipsis,
  flipEllipsisText,
  isVisualOrderFile,
  correctAllCues,
  quoteHint,
  correctorRoundPlan,
  isMistralModel,
  geminiModelFor,
  MISTRAL_MODEL,
  mistralAvailable,
  CORRECTOR_MODEL_CHOICES,
  selectCorrectorModel
};
