'use strict';
const { alternate: alternateAiModel, raceTranslation } = require('./translation-engine').race;
const { scheduleTranslation } = require('./translation-engine').scheduler;
const { createKeyPool } = require('./gemini-work');
const { runNameGuard, prepareNameGuard } = require('./ai-name-guard');
const { openGuardProgress, sourceFingerprint } = require('./ai-name-guard').progress;
const { validateArabicTranslation, isSourceCredit, decodeSubtitleEntities } = require('./translation-engine').quality;
const { keyOf: aiTrackKey, displayTrackNumber } = require('../core/core-support').aiJobs;
const axios = require('axios');
const iconv = require('iconv-lite');
const AdmZip = require('adm-zip');
const zlib = require('zlib');
const dns = require('node:dns');
const net = require('node:net');
const zipUtils = require('adm-zip/util');
const {
  applyVocativeRules,
  stripSdhCue,
  extractRuleEvidenceForCue,
  analyzeSubtitlesGender,
  logGenderDebug
} = require('./genderRules');
const { getTmdbCast } = require('../meta/metadata').tmdb;
const { getAnilistCast } = require('../meta/metadata').anilist;
const db = require('../core/core').database;
let httpAgent, httpsAgent;
try { ({ httpAgent, httpsAgent } = require('../../../utils/httpAgents')); } catch (e) {}
const ASS_DEFAULT_HEADER = [
  '[Script Info]',
  'ScriptType: v4.00+',
  'Collisions: Normal',
  'PlayDepth: 0',
  'WrapStyle: 0',
  'ScaledBorderAndShadow: yes',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Default,Arial,26,&H00FFFFFF,&H000000FF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,2,2,2,10,10,20,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ''
].join('\n');
const DEFAULT_GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_CLIENT_HEADER = 'stremio-submaker/1.4.94';
const MAX_AI_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_MISSING_RETRIES = 3;
const MAX_RETRY_PASSES = 4;
// Temporary: rejected cues include full subtitle dialogue in server logs.
const AI_LOG_REJECTED_LINES = true;
const AI_NAME_GUARD_ENABLED = true;
const AI_NAME_GUARD_BATCH_SIZE = 80;
const AI_NAME_GUARD_CONCURRENCY = 4;
const AI_NAME_GUARD_MAX_ATTEMPTS = 2;
const AI_NAME_GUARD_BUDGET_MS = 45000;
const ENABLE_GENDER_ANALYSIS = true;
const GENDER_SOURCE_LANGS = new Set(['he', 'hi']);
const SRC_CACHE_VER = '|v2';
const TRANSLATION_WRAP_AT = 42;
const WRAP_MIN_PART = 8;
const DROP_DRAWINGS = true;
const DRAWING_RE = /\{[^}]*\\p0*[1-9][^}]*\}/;
const CONTEXT_LINES = 4;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function delayUnlessAborted(ms, signal) {
  if (!signal) return delay(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}
const secs = ms => `${(ms / 1000).toFixed(1)} ثانية`;
const keyCooldowns = new Map();
const deadKeys = new Set();
let currentKeyIndex = 0;
function normalizeGeminiModelId(m) {
  return String(m || '').trim().replace(/^models\//, '');
}
function isGemini3Model(m) {
  const id = normalizeGeminiModelId(m).toLowerCase();
  if (id.startsWith('gemini-3')) return true;
  if (id === 'gemini-flash-latest' || id === 'gemini-flash-lite-latest' || id === 'gemini-pro-latest') return true;
  return false;
}
function getFallbackOutputTokenLimit(model) {
  const n = normalizeGeminiModelId(model).toLowerCase();
  if (n.includes('2.0') || n.includes('-flash-001') || n.includes('-flash-lite-001')) return 8192;
  if (n.includes('2.5') || isGemini3Model(n)) return 65536;
  return 8192;
}
function isGeminiAuthFailure(e) {
  const s = e?.response?.status;
  if (s === 401 || s === 403) return true;
  if (s !== 400) return false;
  const msg = String(e?.response?.data?.error?.message || '').toLowerCase();
  return msg.includes('api key') && (msg.includes('invalid') || msg.includes('not valid') || msg.includes('permission'));
}
function isGeminiConfigError(e) {
  const s = e?.response?.status;
  if (s === 404) return true;
  if (s !== 400) return false;
  const msg = String(e?.response?.data?.error?.message || '').toLowerCase();
  return /thinking|thought|model|unsupported|not supported|not found/.test(msg);
}
function getDynamicChunkSize(modelName) {
  const limit = getFallbackOutputTokenLimit(modelName);
  const safetyMargin = Math.floor(limit * 0.05);
  const available = limit - safetyMargin;
  if (available >= 60000) return 150;
  if (available >= 30000) return 100;
  return 80;
}
function aliveKeyCount(keysArray) {
  return (keysArray || []).filter(k => !deadKeys.has(k)).length;
}
async function acquireKey(keysArray, maxWaitMs = Infinity, signal = undefined) {
  if (!keysArray || keysArray.length === 0) return null;
  while (!signal?.aborted) {
    const now = Date.now();
    for (let i = 0; i < keysArray.length; i++) {
      const key = keysArray[currentKeyIndex % keysArray.length];
      currentKeyIndex = (currentKeyIndex + 1) % keysArray.length;
      if (deadKeys.has(key)) continue;
      if ((keyCooldowns.get(key) || 0) <= now) return key;
    }
    let bestTime = Infinity;
    for (const k of keysArray) {
      if (!deadKeys.has(k)) bestTime = Math.min(bestTime, keyCooldowns.get(k) || 0);
    }
    if (bestTime === Infinity) return null;
    const wait = bestTime - now;
    if (wait > maxWaitMs) return null;
    if (wait > 0) {
      console.log(`[تبريد جماعي] كل المفاتيح الحية بالتبريد. انتظار ${Math.ceil(wait / 1000)}s...`);
      await delayUnlessAborted(wait + (Math.random() * 3000), signal);
    }
  }
  return null;
}
function noteApiError(status, model) {
  try { require('../telegram/tgnotify').notify.apiError(status, model); } catch (e) {}
}
function cooldownForStatus(status) {
  if (status === 503 || status === 500 || status === 502) return 3000 + Math.random() * 2000;
  if (status === 429) return 60000;
  if (status === 400) return 10000;
  if (status === 0) return 2000;
  return 60000;
}
function fixArabicEncoding(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer)) return buffer;
  if (buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b) return buffer;
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    try { return Buffer.from(iconv.decode(buffer, 'utf16-le'), 'utf-8'); } catch (e) {}
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    try { return Buffer.from(iconv.decode(buffer, 'utf16-be'), 'utf-8'); } catch (e) {}
  }
  const utf8Text = buffer.toString('utf-8');
  const badCount = (utf8Text.match(/\uFFFD/g) || []).length;
  if (badCount === 0) return buffer;
  const arCount = (utf8Text.match(/[\u0600-\u06FF]/g) || []).length;
  if (arCount > badCount * 3) return buffer;
  try {
    const decodedWin = iconv.decode(buffer, 'windows-1256');
    const winAr = (decodedWin.match(/[\u0600-\u06FF]/g) || []).length;
    if (winAr > arCount) return Buffer.from(decodedWin, 'utf-8');
  } catch (e) {}
  try {
    const decodedIso = iconv.decode(buffer, 'iso-8859-6');
    if (/[\u0600-\u06FF]/.test(decodedIso)) return Buffer.from(decodedIso, 'utf-8');
  } catch (e) {}
  return buffer;
}
function fixHebrewEncoding(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer)) return buffer;
  if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) return fixArabicEncoding(buffer);
  if (!buffer.toString('utf-8').includes('\uFFFD')) return buffer;
  try {
    const dec = iconv.decode(buffer, 'windows-1255');
    if (/[\u05D0-\u05EA]/.test(dec)) return Buffer.from(dec, 'utf-8');
  } catch (e) {}
  return buffer;
}
const BIDI_MARKS_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const TAG_PREFIX_RE = /^(?:<[^>]*>|\{[^}]*\}|\s)*/;
const TAG_SUFFIX_RE = /(?:<\/[^>]*>|\{[^}]*\}|\s)*$/;
const LINE_SPLIT_RE = /(\\N|\\n|\r?\n)/;
function splitCore(line) {
  const pre = line.match(TAG_PREFIX_RE)[0];
  const rest = line.slice(pre.length);
  const suf = rest.match(TAG_SUFFIX_RE)[0];
  return { pre, core: rest.slice(0, rest.length - suf.length), suf };
}
function fixVisualOrderCues(cues) {
  let leadMark = 0, trailMark = 0, dashLead = 0, dashTrail = 0;
  const parsed = cues.map(c => String(c.text == null ? '' : c.text).replace(BIDI_MARKS_RE, '').split(LINE_SPLIT_RE));
  for (const parts of parsed) {
    for (let i = 0; i < parts.length; i += 2) {
      const { core } = splitCore(parts[i]);
      if (!core) continue;
      if (/^(?:[?!]+|\.(?!\.))/.test(core)) leadMark++;
      if (/[?!]$/.test(core)) trailMark++;
      if (/^-/.test(core)) dashLead++;
      else if (/\s*-$/.test(core)) dashTrail++;
    }
  }
  const fixMarks = leadMark >= 3 && leadMark > trailMark;
  const fixDash = dashTrail >= 3 && dashTrail > dashLead * 2;
  if (fixMarks || fixDash) console.log(`[RTL] مصدر عبري بترتيب بصري: علامات متقدمة=${leadMark} متأخرة=${trailMark} | شرطات في النهاية=${dashTrail} في البداية=${dashLead} -> إصلاح العلامات=${fixMarks} الشرطات=${fixDash}`);
  return cues.map((c, k) => {
    const parts = parsed[k].slice();
    for (let i = 0; i < parts.length; i += 2) {
      const { pre, core, suf } = splitCore(parts[i]);
      let t = core;
      if (fixMarks) {
        const m = t.match(/^([?!]+|\.(?!\.)|,)\s*(.+)$/s);
        if (m) t = m[2] + [...m[1]].reverse().join('');
      }
      if (fixDash && !/^-/.test(t) && /\s*-+$/.test(t)) t = '- ' + t.replace(/\s*-+$/, '');
      parts[i] = pre + t + suf;
    }
    return { ...c, text: parts.join('') };
  });
}
function fixArabicPunctuation(text) {
  const parts = String(text == null ? '' : text).split(LINE_SPLIT_RE);
  const idx = [];
  for (let i = 0; i < parts.length; i += 2) idx.push(i);
  for (const i of idx) {
    const { pre, core, suf } = splitCore(parts[i]);
    const m = core.match(/^([?؟!]+)\s*(.+)$/s);
    if (m) parts[i] = pre + m[2] + [...m[1]].reverse().map(ch => ch === '?' ? '؟' : ch).join('') + suf;
  }
  if (idx.length >= 2) {
    const cores = idx.map(i => splitCore(parts[i]).core);
    if (cores.every(c => c && /\s*-$/.test(c) && !/^-/.test(c))) {
      for (const i of idx) {
        const { pre, core, suf } = splitCore(parts[i]);
        parts[i] = pre + '- ' + core.replace(/\s*-+$/, '') + suf;
      }
    }
  }
  return parts.join('');
}
function stripBrackets(text) {
  return String(text == null ? '' : text)
    .split(/(\r?\n)/)
    .map(l => /^\r?\n$/.test(l) ? l : l.replace(/[\[\]]/g, '').replace(/ {2,}/g, ' ').trim())
    .join('');
}
function srtTimeToAss(t) {
  const m = t.match(/(\d+):(\d{2}):(\d{2}),(\d{3})/);
  if (!m) return '0:00:00.00';
  const h = parseInt(m[1], 10);
  const cs = Math.floor(parseInt(m[4], 10) / 10).toString().padStart(2, '0');
  return `${h}:${m[2]}:${m[3]}.${cs}`;
}
function extractCuesUniversal(text, keepSrtTiming = false) {
  const assLines = text.split(/\r?\n/).filter(l => /^Dialogue:/i.test(l.trim()));
  if (assLines.length > 0) {
    const cues = [];
    for (const line of assLines) {
      const m = line.match(/^Dialogue:\s*[^,]*,([^,]*),([^,]*),[^,]*,([^,]*),(?:[^,]*,){4}(.*)$/i);
      if (m) cues.push({ start: m[1].trim(), end: m[2].trim(), actor: m[3].trim(), text: m[4] });
    }
    if (cues.length) return cues;
  }
  const blocks = text.replace(/\r/g, '').split(/\n\s*\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter(l => l.trim().length);
    if (lines.length < 2) continue;
    let idx = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
    const tm = (lines[idx] || '').match(/(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})/);
    if (!tm) continue;
    const text2 = lines.slice(idx + 1).join('\\N');
    if (text2.trim()) cues.push({
      start: srtTimeToAss(tm[1]), end: srtTimeToAss(tm[2]), actor: '', text: text2,
      ...(keepSrtTiming ? { srtTiming: [tm[1], tm[2]] } : {})
    });
  }
  return cues;
}
function normalizeLineBreakArtifacts(txt) {
  if (!txt) return txt;
  return String(txt)
    .replace(/\\"/g, '"')
    .replace(/\\\\n/gi, '\n')
    .replace(/\\\\N/g, '\n')
    .replace(/\\n/gi, '\n')
    .replace(/\\N/g, '\n')
    .replace(/\\r/g, '');
}
function wrapLongSubtitleLine(text) {
  const t = String(text == null ? '' : text);
  if (!(TRANSLATION_WRAP_AT > 0) || t.includes('\n')) return t;
  if (/^\s*(?:\{[^}]*\}|<[^>]*>)*\s*[-–—]/.test(t)) return t;
  if (/\{[^}]*\\(?:pos|move|an\d|org|i?clip|p\d)/i.test(t)) return t;
  const prot = new Uint8Array(t.length);
  t.replace(/"[^"“”]{1,40}"|“[^“”]{1,40}”|\([^()]{1,40}\)/g, (m, off) => {
    if ((m.match(/ /g) || []).length <= 3) for (let k = off; k < off + m.length; k++) prot[k] = 1;
    return m;
  });
  let inTag = '', vis = 0;
  const cands = [];
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inTag) { if (ch === inTag) inTag = ''; continue; }
    if (ch === '{') { inTag = '}'; continue; }
    if (ch === '<') { inTag = '>'; continue; }
    if (ch === ' ' && !prot[i]) cands.push({ idx: i, left: vis });
    vis++;
  }
  if (vis <= TRANSLATION_WRAP_AT) return t;
  let best = null, bestDiff = Infinity;
  for (const c of cands) {
    const right = vis - c.left - 1;
    if (c.left < WRAP_MIN_PART || right < WRAP_MIN_PART) continue;
    const diff = Math.abs(c.left - right);
    if (diff < bestDiff) { bestDiff = diff; best = c; }
  }
  if (!best) return t;
  let a = t.slice(0, best.idx).trimEnd();
  let b = t.slice(best.idx + 1).trimStart();
  for (const tg of ['i', 'b', 'u']) {
    const op = (a.match(new RegExp('<' + tg + '>', 'gi')) || []).length;
    const cl = (a.match(new RegExp('</' + tg + '>', 'gi')) || []).length;
    if (op > cl) { a += '</' + tg + '>'; b = '<' + tg + '>' + b; }
  }
  return a + '\n' + b;
}
function parseRobustJsonArray(raw, expectedLength) {
  if (!raw) return null;
  let clean = raw.trim();
  if (clean.startsWith('```json')) clean = clean.substring(7);
  else if (clean.startsWith('```')) clean = clean.substring(3);
  if (clean.endsWith('```')) clean = clean.substring(0, clean.length - 3);
  clean = clean.trim();
  try {
    const parsed = JSON.parse(clean);
    let arr = Array.isArray(parsed) ? parsed : (parsed.translations || parsed.data || Object.values(parsed));
    if (Array.isArray(arr) && arr.length === expectedLength) {
      return arr.map(x => {
        let txt = String(x || '').replace(/âTM./gi, '♪').replace(/â™ª/gi, '♪');
        return normalizeLineBreakArtifacts(txt).trim();
      });
    }
  } catch (e) {
    const stringMatches = [...clean.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)].map(m => m[1]);
    if (stringMatches.length === expectedLength) {
      return stringMatches.filter(s => s !== 'translations' && s !== 'data').map(s => normalizeLineBreakArtifacts(s).replace(/âTM./gi, '♪').trim());
    }
  }
  return null;
}
function parseIdTranslations(raw, stringsOnly = false, rawTexts = null) {
  if (!raw) return null;
  let clean = String(raw).trim();
  if (clean.startsWith('```json')) clean = clean.substring(7);
  else if (clean.startsWith('```')) clean = clean.substring(3);
  if (clean.endsWith('```')) clean = clean.substring(0, clean.length - 3);
  clean = clean.trim();
  const map = new Map();
  const fix = s => normalizeLineBreakArtifacts(
    String(s == null ? '' : s).replace(/âTM./gi, '♪').replace(/â™ª/gi, '♪')
  ).trim();
  try {
    const parsed = JSON.parse(clean);
    const arr = Array.isArray(parsed) ? parsed : (parsed.translations || parsed.data || Object.values(parsed));
    if (Array.isArray(arr)) {
      for (const o of arr) {
        if (o && typeof o === 'object' && o.id !== undefined && (!stringsOnly || typeof o.text === 'string')) {
          const id = Number(o.id);
          const t = fix(o.text);
          if (Number.isInteger(id) && t) {
            map.set(id, t);
            rawTexts?.set(id, o.text);
          }
        }
      }
    }
    if (map.size) return map;
  } catch (e) {}
  const re = /\{\s*"id"\s*:\s*(\d+)\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    let original;
    try { original = JSON.parse('"' + m[2] + '"'); } catch (e) { original = m[2]; }
    const t = fix(original);
    if (t) {
      const id = Number(m[1]);
      map.set(id, t);
      rawTexts?.set(id, original);
    }
  }
  return map.size ? map : null;
}
async function runConcurrentPool(tasks, limit = 5) {
  const results = new Array(tasks.length);
  let index = 0;
  async function worker() {
    while (index < tasks.length) {
      const current = index++;
      try { results[current] = await tasks[current](); }
      catch (err) {
        const msg = err && err.message ? err.message : 'Unknown error';
        console.log(`[Pool] مهمة ${current + 1}/${tasks.length} فشلت: ${msg}`);
        results[current] = null;
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}
function cleanForAnalysis(t) {
  return String(t || '')
    .replace(/\{[^}]*\}|<[^>]*>/g, '')
    .replace(/\\N|\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function buildChunkContext(cues, chunk) {
  if (!chunk || !chunk.length) return { before: [], after: [] };
  const first = chunk[0].id;
  const last = chunk[chunk.length - 1].id;
  const grab = (from, to) => {
    const out = [];
    for (let i = Math.max(0, from); i < Math.min(cues.length, to); i++) {
      const t = cleanForAnalysis(cues[i].text);
      if (t) out.push(t);
    }
    return out;
  };
  return {
    before: grab(first - CONTEXT_LINES, first),
    after: grab(last + 1, last + 1 + CONTEXT_LINES)
  };
}
const SAFETY_SETTINGS_OFF = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' }
];
async function callGeminiText({ prompt, keysArray, modelName, generationConfig, timeout = 120000, attempts = 4, deadline = Infinity, stopOn429 = false, quiet = false, signal, takeKey }) {
  const cleanModel = normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  for (let attempt = 0; attempt < attempts; attempt++) {
    const remaining = deadline - Date.now();
    if (signal?.aborted || remaining <= 2000) return { status: 'deadline', text: '' };
    const abort = quiet && Number.isFinite(remaining) ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), Math.max(0, remaining - 2000)) : null;
    const gate = signal && abort ? AbortSignal.any([signal, abort.signal]) : signal ?? abort?.signal;
    let activeKey, lease;
    try {
      if (takeKey) {
        lease = await takeKey(gate, remaining);
        activeKey = lease?.key;
      } else activeKey = await acquireKey(keysArray, remaining, gate);
    } finally { if (timer) clearTimeout(timer); }
    if (signal?.aborted || (quiet && deadline - Date.now() <= 2000)) {
      lease?.release();
      return { status: 'deadline', text: '' };
    }
    if (!activeKey) return { status: 'no_keys', text: '' };
    const cleanKey = String(activeKey).trim();
    const url = `${DEFAULT_GEMINI_API_URL}/models/${cleanModel}:generateContent`;
    try {
      const r = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
        safetySettings: SAFETY_SETTINGS_OFF
      }, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey, 'x-goog-api-client': GEMINI_CLIENT_HEADER },
        timeout: Math.min(timeout, Math.max(deadline - Date.now(), 2000)),
        httpAgent, httpsAgent,
        ...(signal && {signal}),
        maxContentLength: MAX_AI_RESPONSE_BYTES
      });
      const parts = r.data?.candidates?.[0]?.content?.parts || [];
      return {
        status: 'ok',
        text: parts.map(p => p?.text || '').join(''),
        finishReason: r.data?.candidates?.[0]?.finishReason || '',
        blockReason: r.data?.promptFeedback?.blockReason || ''
      };
    } catch (e) {
      if (signal?.aborted) return { status: 'deadline', text: '' };
      const status = e.response?.status || 0;
      if (isGeminiAuthFailure(e)) {
        deadKeys.add(activeKey);
        if (!quiet) console.log(`[مفتاح ميت] (status:${status})`);
        continue;
      }
      if (isGeminiConfigError(e)) {
        if (!quiet) console.log(`[إعداد موديل] ${cleanModel} (status:${status})`);
        return { status: 'config_error', text: '' };
      }
      const cd = cooldownForStatus(status);
      keyCooldowns.set(activeKey, Date.now() + cd);
      if (!quiet) console.log(`[تبريد طارئ] -> ${Math.ceil(cd / 1000)}s (status:${status})`);
      if (!quiet) noteApiError(status, cleanModel);
      if (status === 429 && stopOn429) return { status: 'rate_limited', text: '' };
    } finally {
      lease?.release();
    }
    if (attempt < attempts - 1) await delay(1000 + Math.random() * 1000);
  }
  return { status: 'api_exhausted', text: '' };
}
async function translateChunkStrict(items, keysArray, modelName, castPromptBlock = '', ctx = null, srcLang = '', hooks = {}) {
  const cleanModel = normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  const isGemini3 = isGemini3Model(cleanModel);
  const generationConfig = { temperature: 0.1, responseMimeType: "application/json" };
  if (isGemini3) { generationConfig.thinkingConfig = { thinkingLevel: 'minimal' }; }
  const srcName = srcLang === 'he' ? 'Hebrew' : srcLang === 'hi' ? 'Hindi' : '';
  const rule8b = srcName
    ? `8c. PUNCTUATION IN ARABIC ORDER: Hebrew subtitle files often store punctuation in visual order (a leading "?" or "." , a trailing dialogue dash "-"). Ignore where the source puts punctuation. In the Arabic output, a dialogue dash "-" always goes at the START of its line, and "؟" "!" "." always go at the END of the sentence.
8d. NO SQUARE BRACKETS: Never output the characters [ or ] anywhere (this overrides rule 4). Translate bracketed tags and on-screen text without the brackets.
8b. SOURCE-GRAMMAR GENDER (this takes priority over the hint mechanism above, which is not used for this track): the source language is ${srcName}, and it marks gender in verbs, adjectives and participles (Hebrew: הולך/הולכת, בוא/בואי, עייף/עייפה; Hindi: जा रहे हो/जा रही हो, थका/थकी). Read the gender of the speaker and of the person addressed from these forms and use the matching Arabic gendered verbs, adjectives and pronouns. Write the Arabic with NO diacritics at all (no fatha/kasra on endings: write أنت, بيتك, لك, عندك).`
    : '';
  const buildPrompt = (items, ctx) => {
    const ctxBlock = ctx && (ctx.before.length || ctx.after.length)
      ? `
15. CONTEXT (READ-ONLY): The lines below are NOT part of the content to translate. Use them ONLY to understand sentences that continue across entries, who is speaking, and references to people/places/objects.
   - NEVER translate, modify, or output any context line.
   - Do NOT apply any formatting rule (parentheses, quotation marks, brackets, narration quotes) to context lines.
context_before: ${JSON.stringify(ctx.before)}
context_after: ${JSON.stringify(ctx.after)}
`
      : '';
    return `You will receive a JSON array of subtitle entries. Each entry is an object: {"id": <number>, "text": "<subtitle text>"} and may also include "g": a hint code.
"g" = two letters: the first letter is the SPEAKER's gender, the second letter is the gender of the person being ADDRESSED. If the entry holds several speaker turns (lines starting with "-"), "g" has one two-letter code per turn, separated by "/", in the same order as the turns (for example "FM/MF"): apply each code only to its own turn. M = male, F = female, G = group or mixed, U = unknown, N = none. Never output "g".
Translate the "text" of every entry to Arabic while:
1. Returning a JSON array of objects in the exact same shape: [{"id": <same number>, "text": "<Arabic translation>"}].
   - Return exactly ONE object for EVERY input id, using the SAME id. Never merge entries, never split an entry, never skip an entry, never invent ids.
   - Keep each translation inside its own id, even if a sentence continues in the next entry.
2. If an entry contains multiple lines separated by a real line break, the translation must contain the exact same number of lines, in the same order, separated by a real line break only, within the JSON string value.
3. Preserving any formatting tags or special characters.
4. Any text wrapped entirely in square brackets [ ] represents on-screen text or action tags. Translate it accurately and strictly keep the square brackets in the Arabic output.
5. Wrap place names, city names, country names, food/dish names, brand names, and other foreign proper nouns (non-person) in Arabic parentheses: (الاسم).
6. Wrap person names (character names) in Arabic quotation marks: "الاسم" — quotation marks are reserved for person names only, never for places/food/brands.
7. When an entire entry is off-screen narration, a voice-over, a letter being read aloud, or a voice heard through a phone/radio/TV with no visible speaker on screen, wrap the WHOLE entry in ONE single pair of quotation marks (one at the start, one at the end). Do not add internal quotes for names if the whole entry is already quoted.
8. GENDER ENFORCEMENT & NEUTRALITY: Arabic requires gendered grammar (verbs, adjectives, pronouns, vocatives) for I/me/my/you/your and for anyone referred to. When an entry has "g", use it to pick the correct Arabic gender for the speaker (first letter) and the person addressed (second letter). Treat "g" as a strong hint, but if the text itself clearly contradicts it (explicit names, titles, "he said"/"she said"), trust the text. When "g" is missing or a letter is U or N, infer gender from the dialogue context in this chunk; if it is still impossible to determine, formulate the Arabic to be naturally GENDER-NEUTRAL (passive voice or verbal nouns) instead of guessing.${rule8b ? '\n' + rule8b : ''}
9. Pay close attention to split sentences (sentences that start in one entry and continue into the next, often indicated by "..."). Ensure the Arabic grammar and phrasing flow logically and seamlessly across these sequential entries, while still keeping each entry's translation under its own id.
10. Act as an expert cinematic subtitler. Translate idioms/slang naturally into Arabic rather than literally.
=== CINEMATIC CONSTITUTION (CRITICAL RULES) ===
11. RELIGIOUS EXCLAMATIONS: Translate words like 'Jesus', 'Christ', or 'Oh my God' contextually as exclamations (e.g., يا إلهي، بحق السماء) and NEVER literally as a person's name.
12. EPILOGUES & LONG TEXTS: Never ignore, skip, or summarize long blocks of on-screen text. Translate them completely and accurately.
13. FOREIGN LANGUAGES: If dialogue is in a third language or has a tag (e.g., [speaks Spanish]), translate BOTH the tag and the actual meaning entirely into Arabic (e.g., [يتحدث الإسبانية] يا صديقي). Leave NO English or foreign text behind.
14. PROFANITY: Translate swear words into standard cinematic Arabic equivalents without literal awkwardness.
${castPromptBlock ? '\n' + castPromptBlock + '\n' : ''}${ctxBlock}
Do NOT overthink. Do NOT overplan.
Do NOT include acknowledgements, explanations, notes or alternative translations.
Output ONLY A VALID JSON ARRAY OF OBJECTS {"id","text"}, nothing else.
Content to translate:
${JSON.stringify(items)}`;
  };
  const attempts = hooks.attemptLimit ?? 4;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (hooks.signal?.aborted) return { status: 'aborted', map: new Map() };
    const lease = hooks.takeKey ? await hooks.takeKey(hooks.signal) : null;
    const activeKey = hooks.takeKey ? lease?.key : await acquireKey(keysArray, hooks.signal ? 60000 : Infinity, hooks.signal);
    if (hooks.signal?.aborted) { lease?.release(); return { status: 'aborted', map: new Map() }; }
    if (!activeKey) return { status: 'no_keys', map: new Map() };
    const cleanKey = String(activeKey).trim();
    const url = `${DEFAULT_GEMINI_API_URL}/models/${cleanModel}:generateContent`;
    try {
      // Nothing may yield between this snapshot and dispatch. Only these IDs
      // may be accepted, even if a provider returns earlier rows too.
      const sent = hooks.accepted ? items.filter(it => !hooks.accepted(it.id)) : items;
      if (!sent.length) return { status: 'aborted', map: new Map() };
      const actualContext = hooks.context ? hooks.context(sent) : ctx;
      const prompt = buildPrompt(sent, actualContext);
      hooks.onAttempt?.(cleanModel);
      const r = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
        safetySettings: SAFETY_SETTINGS_OFF
      }, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey, 'x-goog-api-client': GEMINI_CLIENT_HEADER },
        timeout: 60000,
        ...(!hooks.accepted && hooks.signal ? { signal: hooks.signal } : {}),
        httpAgent, httpsAgent,
        maxContentLength: MAX_AI_RESPONSE_BYTES
      });
      const parts = r.data?.candidates?.[0]?.content?.parts || [];
      const responseText = parts.map(p => p?.text || '').join('');
      if (hooks.signal?.aborted) return { status: 'aborted', map: new Map() };
      const rawTexts = AI_LOG_REJECTED_LINES && hooks.onLanguageReject ? new Map() : null;
      const map = parseIdTranslations(responseText, true, rawTexts);
      if (map) {
        const allowedIds = new Set(sent.map(i => i.id));
        let extraIds = 0;
        for (const id of map.keys()) if (!allowedIds.has(id)) extraIds++;
        if (extraIds > Math.max(3, Math.floor(sent.length * 0.02))) {
          console.log(`[حارس الأرقام] الرد فيه ${extraIds} رقم ما طلبته (من ${sent.length}). أرفضه.`);
          hooks.onFailure?.();
          return { status: 'bad_ids', map: new Map() };
        }
        if (hooks.accepted) for (const id of map.keys()) if (!allowedIds.has(id)) map.delete(id);
        if (sent.length >= 80) console.log(`[Success] chunk ${sent.length} via ${cleanModel} (${map.size} رجعت)`);
        return { status: 'ok', map, ...(rawTexts ? { rawTexts } : {}) };
      }
      hooks.onFailure?.();
      return { status: 'bad_format', map: new Map() };
    } catch (e) {
      const late = hooks.signal?.aborted;
      if (late && !hooks.accepted) return { status: 'aborted', map: new Map() };
      const status = e.response?.status || 0;
      if (isGeminiAuthFailure(e)) {
        deadKeys.add(activeKey);
        if (late) return { status: 'aborted', map: new Map() };
        hooks.onFailure?.();
        console.log(`[مفتاح ميت] (status:${status}) ${cleanModel}`);
        continue;
      }
      const cd = cooldownForStatus(status);
      keyCooldowns.set(activeKey, Math.max(keyCooldowns.get(activeKey) || 0, Date.now() + cd));
      if (late) return { status: 'aborted', map: new Map() };
      hooks.onTransportFailure?.();
      hooks.onFailure?.();
      console.log(`[تبريد طارئ] ${cleanModel} -> ${Math.ceil(cd / 1000)}s (status:${status})`);
      noteApiError(status, cleanModel);
    } finally {
      lease?.release();
    }
    if (attempt + 1 < attempts) {
      const backoffDelay = 2000 + (Math.random() * 2000);
      await delayUnlessAborted(backoffDelay, hooks.signal);
    }
  }
  return { status: 'api_exhausted', map: new Map() };
}
function acceptedTranslations({ map, rawTexts }, pending, hooks, model) {
  const delta = new Map();
  const wanted = new Map(pending.map(it => [it.id, it.text]));
  for (const [id, text] of map) {
    if (!wanted.has(id) || hooks.accepted?.(id)) continue;
    const reason = validateArabicTranslation(hooks.originalForId?.(id) ?? wanted.get(id), text);
    if (reason) hooks.onLanguageReject?.(id, reason, rawTexts?.get(id) ?? text, model);
    else delta.set(id, text);
  }
  return delta;
}
async function translateItemsWithRecovery(items, keysArray, modelName, castPromptBlock = '', ctx = null, srcLang = '', hooks = {}) {
  const done = new Map();
  if (!items || items.length === 0) return done;
  let pending = items;
  for (let round = 0; round <= MAX_MISSING_RETRIES && pending.length > 0 && !hooks.signal?.aborted; round++) {
    pending = pending.filter(it => !hooks.accepted?.(it.id));
    if (!pending.length) break;
    const result = await translateChunkStrict(pending, keysArray, modelName, castPromptBlock, ctx, srcLang, hooks);
    if (result.status === 'aborted') break;
    if (result.status === 'api_exhausted' || result.status === 'no_keys') {
      console.log(`[تجاوز طارئ] السيرفرات مختنقة. تم تجاوز (${pending.length}) سطر للحفاظ على تزامن الفلم.`);
      break;
    }
    if ((result.status === 'bad_ids' || result.status === 'bad_format') && pending.length > (hooks.splitMin ?? 60)) {
      const mid = Math.ceil(pending.length / 2);
      console.log(`[حارس الأرقام] أقسم الدفعة (${pending.length}) لنصفين وأعيد.`);
      const left = await translateItemsWithRecovery(pending.slice(0, mid), keysArray, modelName, castPromptBlock, ctx, srcLang, hooks);
      const right = await translateItemsWithRecovery(pending.slice(mid), keysArray, modelName, castPromptBlock, ctx, srcLang, hooks);
      for (const [id, text] of left) done.set(id, text);
      for (const [id, text] of right) done.set(id, text);
      pending = pending.filter(it => !done.has(it.id));
      break;
    }
    if (result.status === 'ok') {
      let rejected = false;
      const delta = acceptedTranslations(result, pending, {
        ...hooks, onLanguageReject: (...args) => { rejected = true; hooks.onLanguageReject?.(...args); }
      }, modelName);
      if (rejected && !delta.size) hooks.onFailure?.();
      for (const [id, text] of delta) done.set(id, text);
      hooks.onProgress?.(delta);
    }
    const before = pending.length;
    pending = pending.filter(it => !done.has(it.id) && !hooks.accepted?.(it.id));
    if (pending.length > 0 && round < MAX_MISSING_RETRIES) {
      console.log(`[إعادة الناقص 🔁] ناقص ${pending.length} من ${before}. أعيد طلبهم فقط...`);
    }
  }
  if (pending.length > 0) {
    console.log(`[تجاوز سطر] ${pending.length} سطر بقوا بنصهم الأصلي للحفاظ على التزامن.`);
  }
  return done;
}
const subTextCache = new Map();
const SUB_CACHE_TTL = 30 * 60 * 1000;
const SUB_CACHE_MAX = 60;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 1024;

// Provider-owned domains may use regional download hosts. Shared hosting uses exact names only.
const subtitleDomains = ['opensubtitles.org', 'opensubtitles.com', 'subdl.com', 'subsource.net', 'wyzie.io'];
const subtitleHosts = new Set([
  'opensubtitles-v3.strem.io', 'dl.strem.io', 'subs.strem.io',
  'subsource.strem.top', 'subdl.strem.top', 'subdl-stremio.vercel.app',
  'stremiosubs.fusiontv.co', '4b139a4b7f94-wizdom-stremio-v2.baby-beamup.club',
  ...String(process.env.SUBTITLE_DOWNLOAD_HOSTS || '').toLowerCase().split(/[\s,]+/).filter(Boolean)
]);

function subtitleUrl(raw, base, external = false) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('عنوان ترجمة غير صالح');
  // Some older clients escaped the entire URL in addition to query-string encoding.
  if (!base && /^https?%3a%2f%2f/i.test(raw)) raw = decodeURIComponent(raw);
  const url = new URL(raw, base);
  const host = url.hostname;
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      net.isIP(host) || host.startsWith('[') ||
      !(external && url.protocol === 'https:' || subtitleHosts.has(host) || /^subs\d+\.strem\.io$/.test(host) || subtitleDomains.some(domain => host === domain || host.endsWith('.' + domain)))) {
    throw new Error('وجهة تنزيل الترجمة غير مسموحة');
  }
  return url;
}

const reservedV4 = new net.BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) reservedV4.addSubnet(network, bits, 'ipv4');

const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const reservedV6 = new net.BlockList();
for (const [network, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reservedV6.addSubnet(network, bits, 'ipv6');
}

function lookupSubtitleHost(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (err, records) => {
    if (err) return callback(err);
    const valid = records.length && records.every(({ address, family }) => (
      family === 4 ? !reservedV4.check(address, 'ipv4') :
      family === 6 && globalV6.check(address, 'ipv6') && !reservedV6.check(address, 'ipv6')
    ));
    if (!valid) return callback(new Error('عنوان شبكة غير مسموح لتنزيل الترجمة'));
    if (options.all) return callback(null, records);
    callback(null, records[0].address, records[0].family);
  });
}

// The DNS check is the lookup used by the socket for each new connection.
const subtitleHttpAgent = new (require('node:http').Agent)({ lookup: lookupSubtitleHost });
const subtitleHttpsAgent = new (require('node:https').Agent)({ lookup: lookupSubtitleHost });

const subdlResponseInfo = new WeakMap();
const safeContentType = value => /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(value) ? value.slice(0, 100) : undefined;
const responseTypeOf = headers => safeContentType(String(headers?.['content-type'] || '').split(';')[0].trim());
async function downloadSubtitleFile(rawUrl, headers, timeout = 15000, maxBytes = MAX_DOWNLOAD_BYTES, external = false, trace, strictSubdl = false) {
  let url = subtitleUrl(rawUrl, undefined, external);
  let requestHeaders = { ...headers, 'Accept-Encoding': 'identity' };
  for (let hop = 0; hop <= 4; hop++) {
    let response;
    try { response = await axios.get(url.href, {
      headers: requestHeaders, timeout, responseType: 'arraybuffer', decompress: false,
      proxy: false, maxRedirects: 0, maxContentLength: maxBytes,
      httpAgent: subtitleHttpAgent, httpsAgent: subtitleHttpsAgent,
      validateStatus: status => status === 200 || [301, 302, 303, 307, 308].includes(status)
    }); } catch (error) {
      trace?.(transportEvent(hop, error.response, subdlDownloadFailure(error)));
      throw error;
    }
    if (strictSubdl && response.status !== 200 && ![301, 302, 303, 307, 308].includes(response.status)) {
      trace?.(transportEvent(hop, response, 'http_error'));
      throw Object.assign(new Error('Unexpected download status'), { response });
    }
    trace?.(transportEvent(hop, response, response.status === 200 ? 'response' : 'redirect'));
    if (response.status === 200) {
      const bytes = Buffer.from(response.data);
      const declaredLength = response.headers?.['content-length'];
      if (strictSubdl && /^\d+$/.test(String(declaredLength)) && Number(declaredLength) !== bytes.length) {
        throw Object.assign(new Error('Incomplete download payload'), {
          subdlFailure: 'content_length_mismatch', subdlBytes: bytes.length, subdlContentType: responseTypeOf(response.headers)
        });
      }
      if (bytes.length > maxBytes) throw new Error('ملف التنزيل أكبر من الحد');
      const encoding = String(response.headers?.['content-encoding'] || 'identity').trim().toLowerCase();
      const options = { maxOutputLength: external ? maxBytes : Math.max(maxBytes, MAX_SUBTITLE_BYTES) };
      let body;
      if (encoding === 'identity') body = bytes;
      else if (encoding === 'gzip' || encoding === 'x-gzip') body = zlib.gunzipSync(bytes, options);
      else if (encoding === 'deflate') body = zlib.inflateSync(bytes, options);
      else if (encoding === 'br') body = zlib.brotliDecompressSync(bytes, options);
      else throw new Error('ترميز تنزيل غير مدعوم');
      if (/^https?:\/\/(?:[a-z0-9-]+\.)?subdl\.com\/|^https?:\/\/(?:subdl\.strem\.top|subdl-stremio\.vercel\.app)\//i.test(rawUrl))
        subdlResponseInfo.set(body, { contentType: responseTypeOf(response.headers), responseBytes: bytes.length });
      return body;
    }
    if (strictSubdl && !response.headers?.location)
      throw Object.assign(new Error('Missing download redirect target'), { subdlFailure: 'redirect_missing_location' });
    let next;
    try { next = subtitleUrl(response.headers?.location, url, external); }
    catch (error) {
      if (strictSubdl) error.subdlFailure = 'redirect_disallowed_target';
      throw error;
    }
    if (url.protocol === 'https:' && next.protocol !== 'https:') {
      const error = new Error('تحويل تنزيل غير آمن');
      if (strictSubdl) error.subdlFailure = 'redirect_insecure_target';
      throw error;
    }
    if (next.origin !== url.origin) {
      requestHeaders = { 'User-Agent': headers['User-Agent'], Accept: '*/*', 'Accept-Encoding': 'identity' };
    }
    url = next;
  }
  throw new Error('عدد تحويلات التنزيل تجاوز الحد');
}

function transportEvent(hop, response, reason) {
  const bytes = Buffer.isBuffer(response?.data) ? response.data.length : undefined;
  const status = response?.status;
  return { hop, reason, ...(Number.isInteger(status) ? { status } : {}),
    ...(bytes != null ? { bytes } : {}), contentType: responseTypeOf(response?.headers) };
}

function boundedZipEntry(entry) {
  const { size, method, flags, crc } = entry.header;
  if (size > MAX_SUBTITLE_BYTES || (flags & 1) || (method !== 0 && method !== 8)) {
    throw new Error('ملف الترجمة المضغوط غير مدعوم أو أكبر من الحد');
  }
  const data = entry.getCompressedData();
  const result = method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: MAX_SUBTITLE_BYTES });
  if (result.length !== size || zipUtils.crc32(result) !== crc) throw new Error('بيانات ZIP غير سليمة');
  return result;
}

function zipEpisodeOf(name) {
  const base = String(name).split(/[\\/]/).pop().replace(/\.(srt|ass|ssa)$/i, '').trim();
  if (!base) return null;
  let m = base.match(/\bs\d{1,2}[ ._-]*e0*(\d{1,4})(?:v\d+)?\b|\b\d{1,2}x0*(\d{1,4})(?:v\d+)?\b/i);
  if (m) return Number(m[1] || m[2]);
  m = base.match(/(?:^|[ ._\-\[\(])(?:ep|episode|e)[ ._-]*0*(\d{1,4})(?:v\d+)?(?=[ ._\-\]\)]|$)/i);
  if (m) return Number(m[1]);
  m = base.match(/^0*(\d{1,4})(?:v\d+)?$/i);
  if (m) return Number(m[1]);
  const clean = base
    .replace(/\[[0-9a-f]{8}\]/gi, ' ')
    .replace(/\[\s*\d{1,4}\s*[-~]\s*\d{1,4}\s*\]/g, ' ')
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
    .replace(/(?:480|576|720|1080|2160)[pi]|[xh]\.?26[45]|10\s*bit|8\s*bit|yuv\d+p\d+|(?:\b|_)(?:19|20)\d{2}(?:\b|_)/gi, ' ');
  m = clean.match(/[ ._]+-[ ._]*0*(\d{1,4})(?:v\d+)?(?=[ ._\-\[\(]|$)/i);
  if (m) return Number(m[1]);
  m = clean.match(/\[0*(\d{1,4})(?:v\d+)?\]/);
  if (m) return Number(m[1]);
  return null;
}
function zipNameHasEpisode(name, episode) {
  const base = String(name).split(/[\\/]/).pop();
  const sxe = zipEpisodeOf(base);
  if (sxe != null) return sxe === Number(episode);
  const clean = base.replace(/(?:480|576|720|1080|2160)[pi]|[xh]\.?26[45]|\b(?:19|20)\d{2}\b/gi, ' ');
  return new RegExp(`(?<![0-9])0*${Number(episode)}(?![0-9])`).test(clean);
}
const epInfoOf = id => {
  const p = String(id || '').split(':');
  return (p.length >= 3 && /^\d+$/.test(p[2])) ? { season: p[1], episode: p[2] } : null;
};
const dlCache = new Map();
const DL_OK_TTL = 10 * 60 * 1000;
const DL_FAIL_TTL = 30 * 1000;
function downloadShared(url, run) {
  const hit = dlCache.get(url);
  if (hit && Date.now() - hit.time < (hit.failed ? DL_FAIL_TTL : DL_OK_TTL)) return hit.promise;
  const entry = { time: Date.now(), failed: false };
  entry.promise = run().then(r => { entry.time = Date.now(); return r; }, e => {
    if (e?.response?.status === 429) {
      entry.failed = true;
      entry.time = Date.now();
    } else dlCache.delete(url);
    throw e;
  });
  dlCache.set(url, entry);
  if (dlCache.size > 30) dlCache.delete(dlCache.keys().next().value);
  return entry.promise;
}
function subtitleZipEntries(buffer) {
  const zip = new AdmZip(buffer, { decoder: {
    ...zipUtils.decoder,
    decode(data) {
      if (data.length > 1024) throw new Error('اسم ملف ZIP أطول من الحد');
      const name = data.toString('utf8');
      if (name.split('/').length > 32) throw new Error('تداخل مجلدات ZIP أكبر من الحد');
      return name;
    }
  } });
  if (zip.getEntryCount() > MAX_ARCHIVE_ENTRIES) throw new Error('عدد ملفات ZIP أكبر من الحد');
  return zip.getEntries().filter(e => !e.isDirectory && /\.(srt|ass|ssa)$/i.test(e.entryName));
}
function unpackSubtitle(buffer, epInfo) {
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) buffer = zlib.gunzipSync(buffer, { maxOutputLength: MAX_SUBTITLE_BYTES });
  if (buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
    const cands = subtitleZipEntries(buffer);
    if (cands.length === 0) {
      throw new Error('ملف الـ ZIP لا يحتوي على أي ملف ترجمة صالح (srt/ass/ssa)');
    }
    let entry = cands[0];
    if (epInfo && epInfo.episode != null) {
      if (cands.length > 1) {
        entry = cands.find(e => zipNameHasEpisode(e.entryName, epInfo.episode));
        if (!entry) throw new Error(`الـ ZIP فيه ${cands.length} ملف ولا يوجد ملف للحلقة ${epInfo.episode}`);
      } else if (entry && zipEpisodeOf(entry.entryName) != null && !zipNameHasEpisode(entry.entryName, epInfo.episode)) {
        throw new Error(`ملف الـ ZIP (${entry.entryName}) ليس للحلقة ${epInfo.episode}`);
      }
    }
    buffer = boundedZipEntry(entry);
  }
  return buffer;
}
async function subtitlePayload(decodedUrl, subsourceKey, fresh = false, detailed = false) {
  const ssKey = String(subsourceKey || '').trim();
  const isOsOrg = /^https?:\/\/dl\.opensubtitles\.org\//i.test(decodedUrl);
  const isSubsource = /^https:\/\/api\.subsource\.net\//i.test(decodedUrl);
  const isSubdl = /^https?:\/\/dl\.subdl\.com\//i.test(decodedUrl);
  const agents = isOsOrg ? ['VLSub 0.10.3', 'TemporaryUserAgent'] : [BROWSER_UA, 'Mozilla/5.0'];
  const download = async () => {
    let res = null;
    let lastErr = null;
    const attempts = [];
    for (let i = 0; i < agents.length; i++) {
      const ua = agents[i];
      const headers = isOsOrg
        ? { 'User-Agent': ua, 'X-User-Agent': ua, 'Accept': '*/*' }
        : { 'User-Agent': ua, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9' };
      if (isSubdl) headers['Referer'] = 'https://subdl.com/';
      if (isSubsource && ssKey) headers['X-API-Key'] = ssKey;
      try {
        res = await downloadSubtitleFile(decodedUrl, headers, undefined, undefined, false,
          detailed ? event => attempts.push({ attempt: i + 1, ...event }) : undefined, detailed);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (detailed && !e.response?.status) {
          const reason = subdlDownloadFailure(e);
          const last = attempts.at(-1);
          if (last?.attempt === i + 1 && ['response', 'redirect'].includes(last.reason)) last.reason = reason;
          else if (last?.attempt !== i + 1) attempts.push({ attempt: i + 1, hop: 0, reason });
        }
        const st = e.response?.status || e.code || 'ERR';
        if (!detailed) console.log(st === 429 ? `[Download] 429 (${ua.slice(0, 18)})` : `[Download] ${st} (${ua.slice(0, 18)}) <- ${decodedUrl}`);
        if (!(e.response?.status === 403 && i < agents.length - 1)) break;
      }
    }
    if (!res) {
      if (detailed && lastErr) lastErr.subdlAttempts = attempts;
      throw lastErr;
    }
    if (detailed) subdlResponseInfo.set(res, { ...subdlResponseInfo.get(res), attempts });
    // An HTTP 200 error page must not occupy the success cache.
    if (detailed) {
      const failure = subdlPayloadFailure(res);
      if (failure) {
        if (attempts.length) attempts.at(-1).reason = failure;
        throw Object.assign(new Error('Invalid SubDL response'), { subdlFailure: failure, subdlBytes: res.length,
          subdlContentType: subdlResponseInfo.get(res)?.contentType, subdlAttempts: attempts });
      }
    }
    if (isSubdl && (!res.length || /^\s*(?:<!doctype\s+html|<html\b|\{\s*"(?:error|status|message)")/i.test(res.subarray(0, 512).toString('utf8')))) {
      throw new Error('Invalid SubDL response');
    }
    return res;
  };
  return fresh ? download() : downloadShared(decodedUrl, download);
}
async function subtitleEntryNames(url, key) {
  const bytes = await subtitlePayload(subtitleUrl(url).href, key);
  return bytes[0] === 0x50 && bytes[1] === 0x4b ? subtitleZipEntries(bytes).map(e => e.entryName) : [];
}
async function subtitleArchiveMember(url, key, name) {
  const bytes = await subtitlePayload(subtitleUrl(url).href, key);
  const entries = subtitleZipEntries(bytes).filter(entry => entry.entryName === name);
  if (entries.length !== 1) return null;
  return fixArabicEncoding(boundedZipEntry(entries[0])).toString('utf8');
}
async function fetchAndExtractSub(subUrl, subsourceKey = '', epInfo = null, srcLang = '', fresh = false, extractionOptions) {
  if (extractionOptions?.subdlArabic) return fetchAndExtractSubDetailed(subUrl, subsourceKey, epInfo, srcLang, fresh,
    extractionOptions.format, extractionOptions.acceptText);
  const decodedUrl = subtitleUrl(subUrl).href;
  const memKey = decodedUrl + '#' + (epInfo ? epInfo.episode : '');
  const hit = subTextCache.get(memKey);
  if (!fresh && hit && Date.now() - hit.time < SUB_CACHE_TTL) return hit.text;
  const decode = payload => {
    const buffer = unpackSubtitle(payload, epInfo);
    return (srcLang === 'he' ? fixHebrewEncoding(buffer) : fixArabicEncoding(buffer)).toString('utf-8');
  };
  const payload = await subtitlePayload(decodedUrl, subsourceKey, fresh);
  const text = decode(payload);
  if (decodedUrl.startsWith('https://dl.subdl.com/') && !text.trim()) throw new Error('Empty SubDL subtitle');
  subTextCache.set(memKey, { time: Date.now(), text });
  if (subTextCache.size > SUB_CACHE_MAX) subTextCache.delete(subTextCache.keys().next().value);
  return text;
}
// Bounded metadata for a caller that has already identified this item as SubDL.
function subdlPayloadFailure(bytes) {
  if (!bytes.length) return 'empty_body';
  // Whitespace/BOM-only bodies are transport failures, not evidence against a
  // specific release. Check the whole sample only if it is short enough.
  if (bytes.length <= 8192 && !fixArabicEncoding(bytes).toString('utf8').replace(/^\uFEFF/, '').trim())
    return 'empty_body';
  const start = bytes.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(start)) return 'html_body';
  if (/^<\?xml\b|^<(?:Error|AccessDenied)(?:\s|>)/i.test(start)) return 'xml_body';
  if (/^(?:\{\s*["}]|\[\s*(?:[{"\]0-9-]|true\b|false\b|null\b))/u.test(start)) return 'json_body';
  return null;
}
function subdlDownloadFailure(error) {
  if (error?.subdlFailure) return error.subdlFailure;
  const status = error?.response?.status;
  if (status) return 'http_error';
  if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') return 'timeout';
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(error?.code)) return 'dns_error';
  if (error?.code === 'ECONNRESET') return 'connection_reset';
  if (error?.code === 'ECONNREFUSED') return 'connection_refused';
  if (/^(?:ERR_(?:TLS|SSL)_|CERT_|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED)/.test(error?.code || '')) return 'tls_error';
  const msg = String(error?.message || '');
  if (/ترميز تنزيل غير مدعوم/.test(msg)) return 'unsupported_content_encoding';
  if (['Z_DATA_ERROR','Z_BUF_ERROR'].includes(error?.code)) return 'invalid_content_encoding';
  if (/تحويل|redirect/i.test(msg)) return 'redirect_error';
  if (/الحد|maxContentLength|ERR_BUFFER_TOO_LARGE/i.test(msg + ' ' + (error?.code || ''))) return 'too_large';
  return 'download_error';
}
function subdlExtractionFailure(error, payload) {
  if (error?.subdlReason) return error.subdlReason;
  const msg = String(error?.message || '');
  if (/لا يحتوي على أي ملف ترجمة/.test(msg)) return 'no_subtitle_member';
  if (/ولا يوجد ملف للحلقة|ليس للحلقة/.test(msg)) return 'episode_member_missing';
  if (/أكبر من الحد|أطول من الحد|تداخل مجلدات|ERR_BUFFER_TOO_LARGE/i.test(msg + ' ' + (error?.code || ''))) return 'archive_limit';
  if (payload?.[0] === 0x50 && payload?.[1] === 0x4b) return 'invalid_zip';
  if (payload?.[0] === 0x1f && payload?.[1] === 0x8b) return 'invalid_gzip';
  return 'decode_error';
}
const safeArchiveMember = value => {
  const name = String(value || '').split(/[\\/]/).pop();
  // Report only a filename, never a URL/query/token-shaped suffix.
  return name.length <= 160 && /^[\p{L}\p{N} ._()\[\]+,&-]+\.(?:srt|ass|ssa)$/iu.test(name) && !/[A-Za-z0-9_-]{36,}/.test(name)
    ? name : undefined;
};
function unpackSubdlDetailed(payload, epInfo, expectedFormat, extraction, inspect) {
  let bytes = payload;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = zlib.gunzipSync(bytes, { maxOutputLength: MAX_SUBTITLE_BYTES });
    extraction.innerFormat = bytes[0] === 0x50 && bytes[1] === 0x4b ? 'zip' : 'plain';
  }
  if (bytes.subarray(0, 6).equals(Buffer.from('377abcaf271c','hex')) ||
      bytes.subarray(0, 6).equals(Buffer.from('526172211a07','hex'))) {
    throw Object.assign(new Error('Unsupported subtitle archive'), { subdlReason: 'unsupported_archive' });
  }
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return bytes;
  const all = subtitleZipEntries(bytes);
  extraction.members = all.slice(0, 8).map(x => safeArchiveMember(x.entryName)).filter(Boolean);
  extraction.memberCount = all.length;
  if (!all.length) throw Object.assign(new Error('No subtitle members'), { subdlReason: 'no_subtitle_member' });
  extraction.memberChecks = [];
  const check = (entry, status, reason) => extraction.memberChecks.push({ member: safeArchiveMember(entry.entryName), status, reason });
  const explicit = name => /(?:^|[\W_])(?:s(\d{1,2})[ ._-]*e(\d{1,4})|(\d{1,2})x(\d{1,4}))(?:v\d+)?(?=[\W_]|$)/i.exec(String(name));
  const normalizeEpisodeDigits = x => x.replace(/[\u0660-\u0669\u06f0-\u06f9\u0966-\u096f]/g, digit =>
    String(digit.charCodeAt(0) - (digit >= '\u0966' ? 0x0966 : digit >= '\u06F0' ? 0x06f0 : 0x0660)));
  const matches = new Map(all.map(entry => {
    const parts = normalizeEpisodeDigits(String(entry.entryName)).split(/[\\/]/u);
    const base = parts.pop();
    const folderPair = [...parts].reverse().map(explicit).find(Boolean);
    const basePair = explicit(base);
    const paired = basePair || folderPair;
    const seasonFolder = [...parts].reverse().map(x => /^(?:s|season[ ._-]*)0*(\d{1,2})$/i.exec(x)).find(Boolean);
    const season = paired ? Number(paired[1] || paired[3]) : seasonFolder ? Number(seasonFolder[1]) : null;
    const episode = paired ? Number(paired[2] || paired[4]) : zipEpisodeOf(base);
    const baseEpisode = basePair ? episode : zipEpisodeOf(base);
    const conflicts = (seasonFolder && paired && Number(seasonFolder[1]) !== season) ||
      (folderPair && (Number(folderPair[1] || folderPair[3]) !== season || baseEpisode != null &&
         Number(folderPair[2] || folderPair[4]) !== baseEpisode));
    const multiEpisode = /(?:^|[\W_])s\d{1,2}[ ._-]*e\d{1,4}[ ._-]*(?:e\d{1,4}|[-~]\s*e?\d{1,3}(?=[ ._]|$))/i.test(base);
    return [entry, { season, episode, conflicts, multiEpisode }];
  }));
  let eligible = all;
  if (epInfo?.episode != null) {
    const requestedSeason = epInfo.season != null && /^\d+$/.test(String(epInfo.season)) ? Number(epInfo.season) : null;
    eligible = all.filter(entry => {
      const { season, episode, conflicts, multiEpisode } = matches.get(entry);
      if (conflicts || multiEpisode) {
        check(entry, 'excluded', conflicts ? 'conflicting_episode_identity' : 'multi_episode_member');
        return false;
      }
      if ((requestedSeason != null && season != null && season !== requestedSeason) ||
          (episode != null && episode !== Number(epInfo.episode))) {
        check(entry, 'excluded', 'episode_member_mismatch');
        return false;
      }
      if (episode != null || all.length === 1) return true;
      check(entry, 'excluded', 'episode_member_unidentified');
      return false;
    });
    if (requestedSeason != null && eligible.some(x => matches.get(x).season === requestedSeason && matches.get(x).episode != null)) {
      eligible = eligible.filter(entry => {
        if (matches.get(entry).season === requestedSeason && matches.get(entry).episode != null) return true;
        check(entry, 'excluded', 'weaker_episode_identity');
        return false;
      });
    }
  }
  if (!eligible.length) throw Object.assign(new Error('No matching episode member'), { subdlReason: 'episode_member_missing' });
  const preferred = expectedFormat ? eligible.filter(x => expectedFormat === 'ass' ? /\.(?:ass|ssa)$/i.test(x.entryName) : /\.srt$/i.test(x.entryName)) : [];
  const entries = preferred.length ? [...preferred, ...eligible.filter(x => !preferred.includes(x))] : eligible;
  let last, fallback, budget = MAX_SUBTITLE_BYTES;
  for (const [index, entry] of entries.entries()) {
    extraction.member = safeArchiveMember(entry.entryName);
    if (entry.header.size > budget) { check(entry, 'invalid', 'archive_limit'); last ||= Object.assign(new Error('Member limit'), { subdlReason: 'archive_limit' }); continue; }
    budget -= entry.header.size;
    try {
      const result = boundedZipEntry(entry);
      if (result.toString('utf8').trim()) {
        const verdict = inspect ? inspect(result) : { accepted: true };
        if (verdict?.accepted) {
          check(entry, 'selected');
          for (const unused of entries.slice(index + 1)) check(unused, 'excluded', 'earlier_member_selected');
          return result;
        }
        check(entry, 'rejected', /^[a-z][a-z0-9_]{0,63}$/.test(verdict?.reason || '') ?
          verdict.reason : 'subtitle_verification_failed');
        fallback ||= { result, member: extraction.member };
        continue;
      }
      check(entry, 'invalid', 'empty_member');
      last = Object.assign(new Error('Empty member'), { subdlReason: 'empty_member' });
    } catch (error) {
      const { flags, method, size } = entry.header;
      const reason = flags & 1 ? 'encrypted_member' : ![0, 8].includes(method) ? 'unsupported_member_compression' :
        size > MAX_SUBTITLE_BYTES ? 'archive_limit' : 'zip_member_extract_failed';
      check(entry, 'invalid', reason);
      last = Object.assign(error, { subdlReason: reason });
    }
  }
  if (fallback) {
    extraction.member = fallback.member;
    return fallback.result;
  }
  throw last;
}
async function fetchAndExtractSubDetailed(subUrl, subsourceKey = '', epInfo = null, srcLang = '', fresh = false, expectedFormat = '', acceptText) {
  let decodedUrl;
  try { decodedUrl = subtitleUrl(subUrl).href; }
  catch { return { text: null, download: { kind: 'invalid', reason: 'invalid_url' }, extraction: { kind: 'not_started' } }; }
  const memKey = JSON.stringify(['subdl-arabic', decodedUrl, epInfo?.season, epInfo?.episode, expectedFormat]);
  const hit = subTextCache.get(memKey);
  if (!fresh && hit && Date.now() - hit.time < SUB_CACHE_TTL) {
    const reason = subdlPayloadFailure(Buffer.from(hit.text.slice(0, 512)));
    if (!reason && hit.text.trim()) return {
      text: hit.text, download: { ...hit.download, cached: true }, extraction: hit.extraction
    };
  }
  const rawHit = dlCache.get(decodedUrl);
  const cached = Boolean(!fresh && rawHit && Date.now() - rawHit.time < (rawHit.failed ? DL_FAIL_TTL : DL_OK_TTL));
  let payload;
  try { payload = await subtitlePayload(decodedUrl, subsourceKey, fresh, true); }
  catch (error) {
    const status = error?.response?.status;
    const reason = subdlDownloadFailure(error);
    return { text: null, download: { kind: reason === 'too_large' ? 'invalid' : 'failed', reason, cached,
      ...(Number.isInteger(status) ? { status } : {}),
      ...(Number.isInteger(error?.subdlBytes) ? { bytes: error.subdlBytes } : {}),
      contentType: responseTypeOf(error?.response?.headers) || error?.subdlContentType, attempts: error?.subdlAttempts || [] },
      extraction: { kind: 'not_started' } };
  }
  const bad = subdlPayloadFailure(payload);
  if (bad) return { text: null, download: { kind: 'failed', reason: bad, cached, bytes: payload.length,
    ...subdlResponseInfo.get(payload) }, extraction: { kind: 'not_started' } };
  const download = { kind: 'ok', status: 200, bytes: payload.length, cached, ...subdlResponseInfo.get(payload) };
  const format = payload[0] === 0x50 && payload[1] === 0x4b ? 'zip' : payload[0] === 0x1f && payload[1] === 0x8b ? 'gzip' : 'plain';
  const extraction = { format };
  try {
    const decode = bytes => (srcLang === 'he' ? fixHebrewEncoding(bytes) : fixArabicEncoding(bytes)).toString('utf-8');
    let selectedText;
    const bytes = unpackSubdlDetailed(payload, epInfo, expectedFormat, extraction, acceptText ? raw => {
      const text = decode(raw);
      const verdict = acceptText(text);
      const normalized = verdict && typeof verdict === 'object' ? verdict : { accepted: Boolean(verdict) };
      if (normalized.accepted) selectedText = text;
      return normalized;
    } : null);
    const text = selectedText ?? decode(bytes);
    const reason = !text.trim() ? 'empty_text' : subdlPayloadFailure(Buffer.from(text.slice(0, 512)));
    if (reason) return { text: null, download, extraction: { ...extraction, kind: 'invalid', reason } };
    extraction.kind = 'ok';
    subTextCache.set(memKey, { time: Date.now(), text, download, extraction });
    if (subTextCache.size > SUB_CACHE_MAX) subTextCache.delete(subTextCache.keys().next().value);
    return { text, download, extraction };
  } catch (e) {
    return { text: null, download, extraction: { ...extraction, kind: 'invalid', reason: subdlExtractionFailure(e, payload) } };
  }
}
function prepCueText(t) {
  if (/[A-Z]/.test(t) && t === t.toUpperCase() && !t.includes('[')) return `[${t}]`;
  return t;
}
const lineCaches = new Map();
const MAX_LINE_CACHES = 40;
const hydratedMaps = new WeakSet();
function getLineCache(key) {
  if (!lineCaches.has(key)) {
    lineCaches.set(key, new Map());
    if (lineCaches.size > MAX_LINE_CACHES) lineCaches.delete(lineCaches.keys().next().value);
  }
  return lineCaches.get(key);
}
// Used by the Arabic corrector's episode clear; normal AI never calls it.
function dropLineCaches(matches) {
  const dropped = [];
  for (const [key, cache] of lineCaches) if (matches(key)) {
    cache.clear();
    lineCaches.delete(key);
    dropped.push(key);
  }
  return dropped;
}
async function loadLineCache(key) {
  const cache = getLineCache(key);
  if (!hydratedMaps.has(cache)) {
    hydratedMaps.add(cache);
    const stored = await db.loadMap('line', key);
    let restored = 0;
    for (const [id, text] of stored) {
      if (!cache.has(id)) { cache.set(id, text); restored++; }
    }
    if (restored > 0) console.log(`[MongoDB] استرجعت ${restored} سطر من كاش الأسطر الدائم.`);
  }
  return cache;
}
function needsTranslation(text, anyScript = false) {
  const raw = String(text || '');
  if (DRAWING_RE.test(raw)) return false;
  const t = raw.replace(/<[^>]*>|\{[^}]*\}|\\N|\\n/g, '');
  const visible = decodeSubtitleEntities(t.replace(/\\h/g,''));
  if (anyScript) return /\p{L}/u.test(visible);
  // Script blocks include punctuation, digits and vowel marks. Test the
  // visible letters in those same blocks, not the raw Unicode range.
  const letters = visible.replace(/[^\p{L}]|[ـー]/gu, '');
  return /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0590-\u06FF\u0900-\u097F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/.test(letters);
}
async function translateAllCues(cues, keysArray, modelName, concurrency, cacheKey, castPromptBlock = '', srcLang = '', anyScript = false, managed = false, guardOptions = null) {
  const attemptedModels = new Set();
  let lastModel = null;
  const other = managed && alternateAiModel(normalizeGeminiModelId(modelName));
  const tStart = Date.now();
  if (GENDER_SOURCE_LANGS.has(srcLang)) cacheKey += '|' + srcLang + SRC_CACHE_VER;
  const cache = await loadLineCache(cacheKey);
  const results = new Array(cues.length).fill(null);
  const originals = cues.map(c => c.text);
  const toDo = [], removed = new Set(), invalidCached = new Set(), freshIds = new Set(), languageRejected = new Set();
  const rejected = (id, reason, translated, model) => {
    languageRejected.add(id);
    if (!AI_LOG_REJECTED_LINES) return;
    const cue = cues[id];
    const { targetId = null, format = null, trackNum = null, sourceTexts } = guardOptions?.diagnostic || {};
    const episodeInfo = epInfoOf(targetId);
    console.log('[AI rejected line] ' + JSON.stringify({
      targetId,
      season: String(targetId || '').startsWith('kitsu:') ? null : episodeInfo?.season ?? null,
      episode: episodeInfo?.episode ?? null,
      format, track: displayTrackNumber(format, trackNum, true), trackInternal: trackNum,
      line: id + 1, cueId: id,
      start: cue?.srtTiming?.[0] ?? cue?.start, end: cue?.srtTiming?.[1] ?? cue?.end,
      original: sourceTexts?.[id] ?? originals[id], translated, reason,
      model: normalizeGeminiModelId(model || 'gemini-3.1-flash-lite')
    }));
  };
  const translatable = cues.map(c => needsTranslation(c.text, anyScript));
  const sourceCreditIds = new Set();
  const state = AI_NAME_GUARD_ENABLED && guardOptions ? await openGuardProgress(db, guardOptions.key || cacheKey, sourceFingerprint(cues)) : null;
  let fromCache = 0;
  cues.forEach((c, i) => {
    if (!translatable[i]) { results[i] = c.text; return; }
    // The existing SDH predicate is deterministic on the original. Re-run
    // this cheap test instead of storing a blank in the translation cache.
    if (stripSdhCue(c.text).removed) { results[i] = ''; removed.add(i); return; }
    const credit = isSourceCredit(c.text);
    if (credit) sourceCreditIds.add(i);
    if (cache.has(i)) {
      const prior = cache.get(i);
      if (!validateArabicTranslation(c.text, prior)) {
        results[i] = prior;
        fromCache++;
        return;
      }
      invalidCached.add(i);
      cache.delete(i);
    }
    if (credit) {
      // Keep credits as delivered by the source, outside the AI work queue.
      // Previously accepted cache rows above retain their existing priority.
      results[i] = c.text;
      translatable[i] = false;
      return;
    }
    toDo.push({ id: i, text: prepCueText(c.text) });
  });
  const resume = !!(guardOptions?.resume || state?.existed || ((fromCache || invalidCached.size) && toDo.length) || (fromCache && removed.size));
  if (fromCache > 0) console.log(`[كاش الأسطر] ${fromCache} سطر جاهز من قبل، أترجم الباقي (${toDo.length}) فقط.`);
  console.log(`[AI recovery] ${state?.rebuild ? 'rebuild' : resume ? 'resume' : 'new'} | missingBefore=${toDo.length} sdh=${removed.size} invalidCache=${invalidCached.size}`);
  const primary = normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  // Keep the external-library any-script entry outside this AI scheduler.
  const scheduled = !anyScript && /^gemini(?:-|$)/i.test(primary);
  let takeKey;
  const modelEvent = ev => {
    if (!guardOptions?.notifyCtx) return;
    try { require('../telegram/tgnotify').notify.modelEvent({ ...guardOptions.notifyCtx, ...ev }); } catch {}
  };
  if (scheduled) {
    const work = guardOptions?.keyWork || {};
    keysArray = [...new Set(keysArray.map(key => String(key).trim()).filter(Boolean))];
    takeKey = work.takeKey ??= createKeyPool(keysArray, { acquireKey, deadKeys, keyCooldowns });
  }
  const withWorkKey = args => callGeminiText({ ...args, takeKey });
  // Keep indices and the display cues intact, but do not send credits even
  // indirectly as neighbouring context, registry evidence or guard context.
  const workCues = sourceCreditIds.size ? cues.map((c,id) => sourceCreditIds.has(id) ? { ...c, text: '' } : c) : cues;
  const { enhancedCastPrompt, annotationSummary, regIndex, sdhRemovedIds } = await analyzeSubtitlesGender({
    cues: workCues,
    toDo,
    keysArray,
    modelName,
    cacheKey,
    castPromptBlock,
    resume,
    enableGender: ENABLE_GENDER_ANALYSIS && !GENDER_SOURCE_LANGS.has(srcLang),
    deps: {
      callGeminiText: withWorkKey,
      runConcurrentPool,
      aliveKeyCount,
      normalizeGeminiModelId,
      isGemini3Model,
      needsTranslation,
      db,
      secs
    }
  });
  for (const id of sdhRemovedIds || []) { results[id] = ''; removed.add(id); }
  // Keep SDH out of model context and the guard, but preserve the cue indices.
  for (const id of removed) cues[id].text = '';
  const formatTranslated = text => {
    let t = normalizeLineBreakArtifacts(text);
    if (GENDER_SOURCE_LANGS.has(srcLang)) t = stripBrackets(fixArabicPunctuation(t));
    return wrapLongSubtitleLine(t);
  };
  let preparation=null;
  if (state && toDo.length) {
    try { preparation=prepareNameGuard(workCues,guardOptions.cast,formatTranslated); }
    catch { /* optional preparation must not interrupt translation */ }
  }
  const lineWrites = [];
  const tTrans = Date.now();
  const accept = (map, model) => {
    const fresh = [];
    for (const [id, text] of map) {
      if (results[id] != null) continue;
      results[id] = text;
      freshIds.add(id);
      cache.set(id, text);
      fresh.push([id, text]);
    }
    if (fresh.length) {
      lastModel = model;
      if (scheduled || other) console.log(`[AI batch] ${lastModel} | ${fresh.length} lines`);
      lineWrites.push(Promise.resolve().then(() => db.saveMap('line', cacheKey, fresh)).catch(() => false));
      preparation?.enqueue(fresh);
    }
  };
  const validator = { originalForId: id => originals[id], onLanguageReject: rejected };
  try {
  if (scheduled) {
    const accepted = id => results[id] != null;
    const context = batch => buildChunkContext(workCues, batch);
    const guarded = { ...validator, accepted };
    const withTracking = hooks => ({ ...hooks, ...guarded, context, onAttempt: name => attemptedModels.add(name) });
    await scheduleTranslation(toDo, keysArray, primary, {
      deadKeys, takeKey, delay, maxMissingRetries: MAX_MISSING_RETRIES,
      accepted, accept, context, event: modelEvent,
      recover: (batch, model, ctx, hooks) =>
        translateItemsWithRecovery(batch, keysArray, model, enhancedCastPrompt, ctx, srcLang, withTracking(hooks)),
      request: async (batch, model, ctx, hooks) => {
        const reply = await translateChunkStrict(batch, keysArray, model, enhancedCastPrompt, ctx, srcLang, withTracking(hooks));
        if (reply.status === 'ok') reply.map = acceptedTranslations(reply, batch, guarded, model);
        return reply;
      }
    });
  } else {
    const CHUNK = getDynamicChunkSize(modelName);
    let pendingChunks = [];
    for (let i = 0; i < toDo.length; i += CHUNK) pendingChunks.push(toDo.slice(i, i + CHUNK));
    const work = async (chunks, active, hedge, workers) => {
      const tasks = chunks.map(chunk => async () => {
        const ctx = buildChunkContext(workCues, chunk);
        const recover = (items, model, hooks) => translateItemsWithRecovery(items, keysArray, model, enhancedCastPrompt, ctx, srcLang,
          { ...hooks, ...validator, onAttempt: name => attemptedModels.add(name) });
        const map = hedge ? await raceTranslation(chunk, active, recover,
          (primary, backup) => console.log(`[AI hedge] ${primary} -> ${backup} | ${chunk.length} lines`))
          : await recover(chunk, active, {});
        accept(map, map.lastModel || active);
      });
      await runConcurrentPool(tasks, workers);
      return chunks.map(ch => ch.filter(it => results[it.id] == null)).filter(ch => ch.length > 0);
    };
    for (let pass = 0; pass <= MAX_RETRY_PASSES && pendingChunks.length > 0; pass++) {
      if (pass > 0) {
        const left = pendingChunks.reduce((n, ch) => n + ch.length, 0);
        if (keysArray.every(k => deadKeys.has(k))) {
          console.log('[توقف] كل المفاتيح ميتة، ما فايدة من إعادة المحاولة.');
          break;
        }
        console.log(`[جولة إعادة ${pass}/${MAX_RETRY_PASSES} 🔁] باقي ${left} سطر انتجاوزوا بسبب الخنق. راحة ثم أعيدهم...`);
        await delay(5000 + Math.random() * 3000);
      }
      pendingChunks = await work(pendingChunks, normalizeGeminiModelId(modelName), !!other && pass === 0,
        pass === 0 ? concurrency : Math.min(2, concurrency));
      if (pass === 0 && other && pendingChunks.length && aliveKeyCount(keysArray)) {
        const missingItems = pendingChunks.flat();
        const dynamicSize = getDynamicChunkSize(other);
        const rescue = [];
        for (let i = 0; i < missingItems.length; i += dynamicSize) rescue.push(missingItems.slice(i, i + dynamicSize));
        console.log(`[AI rescue] ${other} | ${missingItems.length} lines | 10s`);
        await delay(10000);
        pendingChunks = await work(rescue, other, false, concurrency);
      }
    }
  }
  } finally { preparation?.close(); }
  logGenderDebug({ cues, toDo, results, regIndex });
  const untranslatedIds = new Set(results.flatMap((r,i) => r == null ? [i] : []));
  const missing = untranslatedIds.size;
  if (missing > 0) {
    console.log(`[تنبيه] ${missing} سطر بقوا بنصهم الأصلي بعد كل المحاولات (محفوظ الباقي بالكاش).`);
  }
  console.log(`[ملخص] أسطر=${cues.length} | للترجمة=${toDo.length} | ناقص=${missing} | تحليل الضمائر: ${annotationSummary} | زمن الترجمة=${secs(Date.now() - tTrans)} | الكلي=${secs(Date.now() - tStart)}`);
  console.log(`[AI recovery] missingAfter=${missing} sdh=${removed.size} rejectedLanguage=${languageRejected.size} invalidCache=${invalidCached.size} fresh=${freshIds.size}`);
  // The guard checkpoint can only outlive this process safely if its
  // underlying successful line writes have completed first.
  await Promise.all(lineWrites);
  let texts = cues.map((c, i) => {
    if (removed.has(i)) return '';
    return results[i] != null && translatable[i] ? formatTranslated(results[i]) :
      normalizeLineBreakArtifacts(results[i] ?? c.text);
  });
  if (state) {
    const primary = normalizeGeminiModelId(modelName);
    const backup = alternateAiModel(primary);
    const canVerify = !!backup && aliveKeyCount(keysArray) > 0;
    const eligible = cues.map((c,i) => results[i] != null && !removed.has(i) && translatable[i] &&
      !sourceCreditIds.has(i) && normalizeLineBreakArtifacts(results[i]) !== normalizeLineBreakArtifacts(c.text));
    const base = texts.slice();
    let restored = 0, referenceOnly = 0;
    const targets = eligible.map((e,id) => {
      if (!e) {
        // Reuse any existing formatted checkpoint for a cached credit, but
        // do not put that credit back into local or remote name verification.
        if (translatable[id] && results[id] != null && sourceCreditIds.has(id)) {
          const prior = state.read(id,base[id]);
          if (prior) { texts[id] = prior.text; restored++; }
        }
        return false;
      }
      // A raw line cache hit is not evidence that this cue reached the guard.
      const prior = state.read(id,base[id]);
      if (!prior) return true;
      texts[id] = prior.text;
      restored++;
      if (prior.status === 'pending') return true;
      referenceOnly++;
      return false;
    });
    const targetsCount = targets.filter(Boolean).length;
    const eligibleCount = referenceOnly + targetsCount;
    console.log(`[AI Name Guard] recovery | newTargets=${targetsCount} referenceOnly=${referenceOnly} restored=${restored}` +
      (targetsCount ? '' :
        ` | skipped: no pending guard work | total=${cues.length} eligible=${eligibleCount} scanned=0 removed=${removed.size} untranslated=${missing}`));
    if (targetsCount) try {
      ({ texts } = await runNameGuard({
        cues: workCues, texts, cast: guardOptions.cast, preparation,
        eligible, targets, removedIds: removed, untranslatedIds,
        onCheckpoint: entries => state.checkpoint(entries,base),
        primary, backup,
        batchSize: AI_NAME_GUARD_BATCH_SIZE, concurrency: AI_NAME_GUARD_CONCURRENCY,
        maxAttempts: AI_NAME_GUARD_MAX_ATTEMPTS, budgetMs: AI_NAME_GUARD_BUDGET_MS,
        verify: canVerify ? ({model,deadline,signal,prompt}) => withWorkKey({
          modelName:model, deadline, signal, prompt, keysArray, attempts:1, timeout:20000, stopOn429:true, quiet:true,
          generationConfig:{temperature:0, responseMimeType:'application/json', maxOutputTokens:8192,
            thinkingConfig:{thinkingLevel:'minimal'}}
        }) : null
      }));
    } catch {
      console.log('[AI Name Guard] skipped | preserving the translated result');
    }
  }
  return {
    texts,
    missing,
    lastModel, attemptedModels: [...attemptedModels],
    translatable: toDo.length + fromCache,
    removedIds: removed
  };
}
function parseExternalIds(targetId) {
  const s = String(targetId || '').trim();
  const out = { imdbId: null, tvdbId: null };
  const tt = s.match(/tt\d+/i);
  if (tt) out.imdbId = tt[0].toLowerCase();
  const tv = s.match(/^(?:tvdb|thetvdb)[:_-]?(\d+)/i);
  if (tv) out.tvdbId = tv[1];
  return out;
}
const ASS_DLG_RE = /^(Dialogue:\s*[^,]*,[^,]*,[^,]*,(?:[^,]*,){6})(.*)$/i;
function parseAssKeepingStructure(text) {
  const lines = String(text).split(/\r?\n/);
  const cues = [], slots = [];
  lines.forEach((line, i) => {
    const m = line.match(ASS_DLG_RE);
    if (!m) return;
    const f = m[1].split(',');
    cues.push({ start: f[1].trim(), end: f[2].trim(), actor: (f[4] || '').trim(), text: m[2] });
    slots.push(i);
  });
  return { lines, cues, slots };
}
function rebuildAss(parsed, texts, removedIds = null) {
  const out = parsed.lines.slice();
  const drop = new Set();
  parsed.slots.forEach((lineIdx, k) => {
    if (removedIds?.has(k) || (DROP_DRAWINGS && DRAWING_RE.test(texts[k]))) { drop.add(lineIdx); return; }
    const m = out[lineIdx].match(ASS_DLG_RE);
    out[lineIdx] = m[1] + String(texts[k]).replace(/\r?\n/g, '\\N');
  });
  return out.filter((_, i) => !drop.has(i)).join('\n');
}
async function resolveCastPromptBlock(targetId, kitsuId, userTmdbKey, onCast = null) {
  let castPromptBlock = '';
  const { imdbId, tvdbId } = parseExternalIds(targetId);
  if (kitsuId) {
    console.log(`[AniList] جاري جلب بيانات الشخصيات للأنمي (Kitsu ID: ${kitsuId})...`);
    const aniRes = await getAnilistCast({ kitsuId });
    if (aniRes.ok && aniRes.cast && aniRes.cast.length > 0) {
      const title = aniRes.title || kitsuId;
      console.log(`[AniList] نجح: تم العثور على ${aniRes.cast.length} شخصية لعمل (${title}).`);
      castPromptBlock = aniRes.promptBlock;
      onCast?.(aniRes.cast);
    } else {
      const reason = aniRes.reason || 'غير معروف';
      console.log(`[AniList] فشل/لا يوجد شخصيات للعمل ${kitsuId} | السبب: ${reason}`);
    }
  } else if (targetId) {
    if (imdbId || tvdbId) {
      const imLog = imdbId || '-';
      const tvLog = tvdbId || '-';
      const idLabel = imdbId || tvdbId;
      console.log(`[AniList] جاري التحقق إن كان العمل أنمي (IMDb: ${imLog} | TVDB: ${tvLog})...`);
      const aniRes = await getAnilistCast({ imdbId, tvdbId });
      if (aniRes.ok && aniRes.cast && aniRes.cast.length > 0) {
        const title = aniRes.title || idLabel;
        console.log(`[AniList] نجح: تم العثور على ${aniRes.cast.length} شخصية لعمل (${title}).`);
        castPromptBlock = aniRes.promptBlock;
        onCast?.(aniRes.cast);
      } else {
        const reason = aniRes.reason || 'غير معروف';
        console.log(`[AniList] لا يوجد شخصيات للعمل ${idLabel} | السبب: ${reason}`);
      }
    }
    if (!castPromptBlock) {
      console.log(`[TMDB] جاري جلب بيانات الشخصيات للعمل: ${targetId}...`);
      const tmdbRes = await getTmdbCast(targetId, userTmdbKey);
      if (tmdbRes.ok && tmdbRes.cast && tmdbRes.cast.length > 0) {
        const title = tmdbRes.title || targetId;
        console.log(`[TMDB] نجح: تم العثور على ${tmdbRes.cast.length} شخصية لعمل (${title}).`);
        castPromptBlock = tmdbRes.promptBlock;
        onCast?.(tmdbRes.cast);
      } else {
        const reason = tmdbRes.reason || 'غير معروف';
        console.log(`[TMDB] فشل/لا يوجد شخصيات للعمل ${targetId} | السبب: ${reason}`);
      }
    }
  } else {
    console.log('[شخصيات] لم يتم تمرير targetId أو kitsuId، سيتم تجاوز جلب الشخصيات.');
  }
  return castPromptBlock;
}
function hasSubtitleText(cues) {
  return cues.some(c => !DRAWING_RE.test(c.text) &&
    c.text.replace(/\{[^}]*\}|<[^>]+>|\\[Nnh]/g, '').trim());
}
async function handleTranslationSrtDetailed(subUrl, keysArray, modelName, userTmdbKey, targetId, kitsuId, extraKeys = {}) {
  let cast = [];
  const castPromptBlock = await resolveCastPromptBlock(targetId, kitsuId, userTmdbKey, names => { cast=names; });
  let originalText = '';
  try { originalText = extraKeys.preloadedText || await fetchAndExtractSub(subUrl, extraKeys.subsourceKey, epInfoOf(targetId), extraKeys.srcLang); }
  catch (e) {
    console.log(`[Nuvio] فشل تحميل ملف الترجمة الأصلي: ${e.message}`);
    return { content: '1\n00:00:01,000 --> 00:00:08,000\n[نظام Nuvio AI] فشل تحميل ملف الترجمة الأصلي.\n\n', missing: 0, total: 0, failed: true };
  }
  let cues = extractCuesUniversal(originalText, AI_LOG_REJECTED_LINES);
  const sourceTexts = AI_LOG_REJECTED_LINES && extraKeys.srcLang === 'he' ? cues.map(c => c.text) : null;
  if (extraKeys.srcLang === 'he') cues = fixVisualOrderCues(cues);
  if (!hasSubtitleText(cues)) {
    console.log('[Nuvio] فشل استخراج الأسطر من الملف الأصلي.');
    return { content: '1\n00:00:01,000 --> 00:00:08,000\n[نظام Nuvio AI] فشل استخراج النصوص.\n\n', missing: 0, total: 0, failed: true };
  }
  console.log(`[Nuvio] ${cues.length} cues | Model=${normalizeGeminiModelId(modelName)} | مفاتيح=${keysArray.length} (حية ${aliveKeyCount(keysArray)})`);
  const { texts: finalTranslations, missing, translatable, lastModel, attemptedModels, removedIds } = await translateAllCues(cues, keysArray, modelName, 12, `${targetId}|${subUrl}`, castPromptBlock, extraKeys.srcLang, false, extraKeys.managedAi, {
    cast, keyWork: extraKeys.aiKeyWork, key: aiTrackKey('srt',targetId,subUrl,extraKeys.srcLang), resume: extraKeys.resumeAi || extraKeys.round > 1,
    notifyCtx: targetId ? { label: 'SRT', trackNum: extraKeys.trackNum, targetId } : null,
    diagnostic: { targetId, format: 'SRT', trackNum: extraKeys.trackNum, sourceTexts }
  });
  let srtOutput = '';
  let counter = 1;
  cues.forEach((c, idx) => {
    if (DRAWING_RE.test(c.text)) return;
    const text = finalTranslations[idx];
    if (!text) return;
    if (text.replace(/<[^>]+>|\{[^}]+\}|-|"|”|“|'|\s/g, '').length === 0) return;
    let sTime = c.start.replace('.', ','), eTime = c.end.replace('.', ',');
    if (sTime.length === 10) sTime = '0' + sTime;
    if (eTime.length === 10) eTime = '0' + eTime;
    if (sTime.split(',')[1].length === 2) sTime += '0';
    if (eTime.split(',')[1].length === 2) eTime += '0';
    srtOutput += `${counter}\n${sTime} --> ${eTime}\n${text.trim()}\n\n`;
    counter++;
  });
  // An SDH-only source has no events left, but must still be served as
  // a completed result after restart. Do not add a synthetic subtitle cue.
  if (!srtOutput && !missing && removedIds.size) srtOutput = '\n';
  return { content: srtOutput, missing, translatable, lastModel, attemptedModels, total: cues.length, failed: false };
}
async function handleTranslationAssDetailed(subUrl, keysArray, modelName, userTmdbKey, targetId, kitsuId, extraKeys = {}) {
  let cast = [];
  const castPromptBlock = await resolveCastPromptBlock(targetId, kitsuId, userTmdbKey, names => { cast=names; });
  let originalText = '';
  try { originalText = extraKeys.preloadedText || await fetchAndExtractSub(subUrl, extraKeys.subsourceKey, epInfoOf(targetId), extraKeys.srcLang); }
  catch (e) {
    console.log(`[Nuvio] فشل تحميل ملف الترجمة الأصلي (ASS): ${e.message}`);
    return { content: ASS_DEFAULT_HEADER + 'Dialogue: 0,0:00:01.00,0:00:08.00,Default,,0,0,0,,[نظام Nuvio AI] فشل تحميل الملف.', missing: 0, total: 0, failed: true };
  }
  const parsed = parseAssKeepingStructure(originalText);
  const isRealAss = parsed.cues.length > 0;
  let cues = isRealAss ? parsed.cues : extractCuesUniversal(originalText, AI_LOG_REJECTED_LINES);
  const sourceTexts = AI_LOG_REJECTED_LINES && extraKeys.srcLang === 'he' ? cues.map(c => c.text) : null;
  if (extraKeys.srcLang === 'he') cues = fixVisualOrderCues(cues);
  if (!hasSubtitleText(cues)) {
    console.log('[Nuvio] فشل استخراج الأسطر من الملف الأصلي (ASS).');
    return { content: ASS_DEFAULT_HEADER + 'Dialogue: 0,0:00:01.00,0:00:08.00,Default,,0,0,0,,[نظام Nuvio AI] فشل الاستخراج.', missing: 0, total: 0, failed: true };
  }
  console.log(`[Nuvio-ASS] ${cues.length} cues | Model=${normalizeGeminiModelId(modelName)} | مفاتيح=${keysArray.length} (حية ${aliveKeyCount(keysArray)}) | ملف ASS أصلي=${isRealAss}`);
  const { texts: finalTranslations, missing, translatable, lastModel, attemptedModels, removedIds } = await translateAllCues(cues, keysArray, modelName, 8, `${targetId}|${subUrl}`, castPromptBlock, extraKeys.srcLang, false, extraKeys.managedAi, {
    cast, keyWork: extraKeys.aiKeyWork, key: aiTrackKey('ass',targetId,subUrl,extraKeys.srcLang), resume: extraKeys.resumeAi || extraKeys.round > 1,
    notifyCtx: targetId ? { label: 'ASS', trackNum: extraKeys.trackNum, targetId } : null,
    diagnostic: { targetId, format: 'ASS', trackNum: extraKeys.trackNum, sourceTexts }
  });
  if (isRealAss) {
    const texts = cues.map((c, i) => {
      const t = finalTranslations[i];
      return (!needsTranslation(c.text) || t === normalizeLineBreakArtifacts(c.text)) ? c.text : t;
    });
    return { content: rebuildAss(parsed, texts, removedIds) + '\n', missing, translatable, lastModel, attemptedModels, total: cues.length, failed: false };
  }
  const assLines = [];
  cues.forEach((c, idx) => {
    const text = finalTranslations[idx];
    if (!text) return;
    if (text.replace(/<[^>]+>|\{[^}]+\}|-|"|”|“|'|\s/g, '').length === 0) return;
    assLines.push(`Dialogue: 0,${c.start},${c.end},Default,,0,0,0,,${text.trim().replace(/\n/g, '\\N')}`);
  });
  return { content: ASS_DEFAULT_HEADER + assLines.join('\n') + '\n', missing, translatable, lastModel, attemptedModels, total: cues.length, failed: false };
}
async function handleTranslationSrt(subUrl, keysArray, modelName) {
  return (await handleTranslationSrtDetailed(subUrl, keysArray, modelName)).content;
}
async function handleTranslationAss(subUrl, keysArray, modelName) {
  return (await handleTranslationAssDetailed(subUrl, keysArray, modelName)).content;
}
module.exports = {
  handleTranslationSrt,
  handleTranslationAss,
  handleTranslationSrtDetailed,
  handleTranslationAssDetailed,
  normalizeLineBreakArtifacts,
  parseRobustJsonArray,
  parseIdTranslations,
  translateItemsWithRecovery,
  shared: {
    translateAllCues, resolveCastPromptBlock, subtitleUrl, downloadSubtitleFile, unpackSubtitle, subtitleZipEntries, boundedZipEntry, zipEpisodeOf,
    axios, delay, acquireKey, deadKeys, keyCooldowns, cooldownForStatus, isGeminiAuthFailure,
    normalizeGeminiModelId, SAFETY_SETTINGS_OFF, DEFAULT_GEMINI_API_URL, GEMINI_CLIENT_HEADER,
    MAX_AI_RESPONSE_BYTES, httpAgent, httpsAgent, parseIdTranslations, buildChunkContext,
    needsTranslation, getLineCache, loadLineCache, dropLineCaches, aliveKeyCount, MAX_MISSING_RETRIES, fetchAndExtractSub, fetchAndExtractSubDetailed, subtitleEntryNames, subtitleArchiveMember,
    hasSubtitleText, extractCuesUniversal, normalizeLineBreakArtifacts, ASS_DEFAULT_HEADER
  }
};
