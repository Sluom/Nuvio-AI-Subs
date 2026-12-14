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

module.exports = { visibleCount, compute, planReading, planReadingAsync, streamPlan, applyReading, restoreReadingTiming, logReading };
