'use strict';
const { alternate: alternateAiModel, raceTranslation } = require('./translation-engine').race;
const { scheduleTranslation } = require('./translation-engine').scheduler;
const { runNameGuard, prepareNameGuard } = require('./ai-name-guard');
const { openGuardProgress, sourceFingerprint } = require('./ai-name-guard').progress;
const { validateArabicTranslation } = require('./translation-engine').quality;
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
function shortErr(e) {
  const m = e?.response?.data?.error?.message || e?.message || '';
  return String(m).replace(/\s+/g, ' ').slice(0, 140);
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
async function callGeminiText({ prompt, keysArray, modelName, generationConfig, timeout = 120000, attempts = 4, deadline = Infinity, stopOn429 = false, quiet = false, signal }) {
  const cleanModel = normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  for (let attempt = 0; attempt < attempts; attempt++) {
    const remaining = deadline - Date.now();
    if (signal?.aborted || remaining <= 2000) return { status: 'deadline', text: '' };
    const abort = quiet && Number.isFinite(remaining) ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), Math.max(0, remaining - 2000)) : null;
    let activeKey;
    try { activeKey = await acquireKey(keysArray, remaining, signal && abort ? AbortSignal.any([signal,abort.signal]) : signal ?? abort?.signal); }
    finally { if (timer) clearTimeout(timer); }
    if (signal?.aborted || (quiet && deadline - Date.now() <= 2000)) return { status: 'deadline', text: '' };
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
        if (!quiet) console.log(`[مفتاح ميت] ...${cleanKey.slice(-4)} (status:${status}) ${shortErr(e)}`);
        continue;
      }
      if (isGeminiConfigError(e)) {
        if (!quiet) console.log(`[إعداد موديل] ${cleanModel} (status:${status}) ${shortErr(e)}`);
        return { status: 'config_error', text: '' };
      }
      const cd = cooldownForStatus(status);
      keyCooldowns.set(activeKey, Date.now() + cd);
      if (!quiet) console.log(`[تبريد طارئ] ...${cleanKey.slice(-4)} -> ${Math.ceil(cd / 1000)}s (status:${status}) ${shortErr(e)}`);
      if (!quiet) noteApiError(status, cleanModel);
      if (status === 429 && stopOn429) return { status: 'rate_limited', text: '' };
      if (attempt < attempts - 1) await delay(1000 + Math.random() * 1000);
    }
  }
  return { status: 'api_exhausted', text: '' };
}
async function translateChunkStrict(items, keysArray, modelName, castPromptBlock = '', ctx = null, srcLang = '', hooks = {}) {
  const cleanModel = normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  const isGemini3 = isGemini3Model(cleanModel);
  const generationConfig = { temperature: 0.1, responseMimeType: "application/json" };
  if (isGemini3) { generationConfig.thinkingConfig = { thinkingLevel: 'minimal' }; }
  const ctxBlock = ctx && (ctx.before.length || ctx.after.length)
    ? `
15. CONTEXT (READ-ONLY): The lines below are NOT part of the content to translate. Use them ONLY to understand sentences that continue across entries, who is speaking, and references to people/places/objects.
   - NEVER translate, modify, or output any context line.
   - Do NOT apply any formatting rule (parentheses, quotation marks, brackets, narration quotes) to context lines.
context_before: ${JSON.stringify(ctx.before)}
context_after: ${JSON.stringify(ctx.after)}
`
    : '';
  const srcName = srcLang === 'he' ? 'Hebrew' : srcLang === 'hi' ? 'Hindi' : '';
  const rule8b = srcName
    ? `8c. PUNCTUATION IN ARABIC ORDER: Hebrew subtitle files often store punctuation in visual order (a leading "?" or "." , a trailing dialogue dash "-"). Ignore where the source puts punctuation. In the Arabic output, a dialogue dash "-" always goes at the START of its line, and "؟" "!" "." always go at the END of the sentence.
8d. NO SQUARE BRACKETS: Never output the characters [ or ] anywhere (this overrides rule 4). Translate bracketed tags and on-screen text without the brackets.
8b. SOURCE-GRAMMAR GENDER (this takes priority over the hint mechanism above, which is not used for this track): the source language is ${srcName}, and it marks gender in verbs, adjectives and participles (Hebrew: הולך/הולכת, בוא/בואי, עייף/עייפה; Hindi: जा रहे हो/जा रही हो, थका/थकी). Read the gender of the speaker and of the person addressed from these forms and use the matching Arabic gendered verbs, adjectives and pronouns. Write the Arabic with NO diacritics at all (no fatha/kasra on endings: write أنت, بيتك, لك, عندك).`
    : '';
  const prompt = `You will receive a JSON array of subtitle entries. Each entry is an object: {"id": <number>, "text": "<subtitle text>"} and may also include "g": a hint code.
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
  const attempts = hooks.attemptLimit ?? 4;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (hooks.signal?.aborted) return { status: 'aborted', map: new Map() };
    const lease = hooks.takeKey ? await hooks.takeKey(hooks.signal) : null;
    const activeKey = hooks.takeKey ? lease?.key : await acquireKey(keysArray, hooks.signal ? 60000 : Infinity, hooks.signal);
    if (hooks.signal?.aborted) { lease?.release(); return { status: 'aborted', map: new Map() }; }
    if (!activeKey) return { status: 'no_keys', map: new Map() };
    const cleanKey = String(activeKey).trim();
    const url = `${DEFAULT_GEMINI_API_URL}/models/${cleanModel}:generateContent`;
    hooks.onAttempt?.(cleanModel);
    try {
      const r = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
        safetySettings: SAFETY_SETTINGS_OFF
      }, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey, 'x-goog-api-client': GEMINI_CLIENT_HEADER },
        timeout: 60000,
        ...(hooks.signal ? { signal: hooks.signal } : {}),
        httpAgent, httpsAgent,
        maxContentLength: MAX_AI_RESPONSE_BYTES
      });
      const parts = r.data?.candidates?.[0]?.content?.parts || [];
      const responseText = parts.map(p => p?.text || '').join('');
      const rawTexts = AI_LOG_REJECTED_LINES && hooks.onLanguageReject ? new Map() : null;
      const map = parseIdTranslations(responseText, true, rawTexts);
      if (map) {
        const allowedIds = new Set(items.map(i => i.id));
        let extraIds = 0;
        for (const id of map.keys()) if (!allowedIds.has(id)) extraIds++;
        if (extraIds > Math.max(3, Math.floor(items.length * 0.02))) {
          console.log(`[حارس الأرقام] الرد فيه ${extraIds} رقم ما طلبته (من ${items.length}). أرفضه.`);
          hooks.onFailure?.();
          return { status: 'bad_ids', map: new Map() };
        }
        if (items.length >= 80) console.log(`[Success] chunk ${items.length} via ...${cleanKey.slice(-4)} (${map.size} رجعت)`);
        return { status: 'ok', map, ...(rawTexts ? { rawTexts } : {}) };
      }
      hooks.onFailure?.();
      return { status: 'bad_format', map: new Map() };
    } catch (e) {
      if (hooks.signal?.aborted) return { status: 'aborted', map: new Map() };
      const status = e.response?.status || 0;
      if (isGeminiAuthFailure(e)) {
        deadKeys.add(activeKey);
        hooks.onFailure?.();
        console.log(`[مفتاح ميت] ...${cleanKey.slice(-4)} (status:${status}) ${shortErr(e)}`);
        continue;
      }
      hooks.onTransportFailure?.();
      const cd = cooldownForStatus(status);
      keyCooldowns.set(activeKey, Date.now() + cd);
      hooks.onFailure?.();
      console.log(`[تبريد طارئ] ...${cleanKey.slice(-4)} -> ${Math.ceil(cd / 1000)}s (status:${status}) ${shortErr(e)}`);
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
    if (!wanted.has(id)) continue;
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
    pending = pending.filter(it => !done.has(it.id));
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

// Only known diagnostic phrases can reach the log. Error pages can reflect
// request credentials, signed URLs, IP addresses, or challenge state.
const SUBDL_403_PHRASES = /\b(?:error\s+(?:1006|1007|1008|1009|1010|1012|1015|1020)|you (?:are|have been) (?:temporarily )?(?:blocked|rate limited)|your ip(?: address)? (?:is|has been) blocked|ip (?:address )?(?:blocked|banned|not allowed)|access (?:denied|forbidden)|request (?:blocked|denied|rejected)|too many requests|(?:download |request )?rate limit(?: exceeded| reached|ed)?|(?:download )?quota (?:exceeded|reached)|(?:download |signed )?(?:link|url|token|signature) (?:expired|is invalid|is missing)|(?:invalid|expired|missing) (?:download )?(?:link|token|signature)|missing (?:referrer|referer)|invalid (?:referrer|referer)|hotlink(?:ing)? (?:denied|protection|not allowed)|(?:region|country) (?:blocked|restricted|not allowed)|just a moment|attention required|enable javascript and cookies|checking your browser|security (?:check|challenge)|cloudflare|subdl|forbidden|unauthorized)\b|تم رفض الوصول|طلبات كثيرة جدًا/gi;

// Keep the names of diagnostic fields, never arbitrary keys or values. The
// server can reflect request data even in a field called "message".
const SUBDL_JSON_TEXT = /^(?:error(?:code|name|category|message|description|reason|detail|type)?|message|reason|detail|details|description|title|code|status(?:code|text)?|type|category|retryafter|retryable|cloudflareerror|success|ok)$/;
const SUBDL_JSON_NESTED = /^(?:data|response|result|payload|body|problem|errors|meta)$/;
const SUBDL_JSON_CODE = /^(?:[1-5]\d{2}|1\d{3})$/;

const SUBDL_PRIVATE_LABEL = /(?<![\p{L}\p{N}])(?:(?:x[ _-]*)?api[ _-]*keys?|(?:access|refresh|session|auth)[ _-]*(?:keys?|tokens?|id)|private[ _-]*keys?|consumer[ _-]*keys?|(?:access|secret)[ _-]*keys?|keys?|(?:users?|client|account)[ _-]*(?:name|id)|(?:set[ _-]*)?cookies?(?:[ _-]header)?|auth(?:entication)?[ _-]*keys?|(?:proxy[ _-]*)?authorization(?:[ _-]header)?|bearer|(?:[a-z]*tokens?)|(?:client[ _-]*)?secrets?|credentials?|passwords?|passphrases?|signatures?|e[ _-]*mail|request[ _-]*id|session|مفتاح الوصول|رمز الدخول|كلمة المرور)(?![\p{L}\p{N}])/giu;
const SUBDL_DIAGNOSTIC_ENUM = /^(?:(?:invalid|missing|required|expired|revoked|disabled|blocked|rejected|incorrect|malformed)[_-](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|cookie)|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|cookie)[_-](?:invalid|missing|required|expired|revoked|disabled|blocked|rejected|incorrect|malformed))$/i;
// Only a diagnostic predicate can survive after an ambiguous bare value.
// The boundary excludes a trailing identifier or another opaque payload.
const SUBDL_LABEL_PREDICATE = /\s+(?:(?:is|was|are|were)\s+(?:not\s+)?|(?:has|have)\s+been\s+)?(?:invalid|valid|required|missing|expired|revoked|disabled|blocked|rejected|incorrect|malformed|unsupported|not (?:provided|found|recognized|allowed|valid)|verification failed|validation failed|has expired|have expired|غير صالح|مفقود|مطلوب|منتهي)(?:\s+for (?:this|the) (?:request|download|endpoint))?\s*[.!?)\]]*\s*$/iu;
const SUBDL_JSON_EXTRA = /^(?:provider|service|source|server|origin|endpoint|method|path|route|url|link|downloadurl|signedurl|documentation(?:url)?|docs(?:url)?|help(?:url)?|support(?:url|code)?|timestamp|date|version|requestid|rayid|traceid|reference(?:id)?|instance|zone|retry|retryin|retryseconds|limit|remaining|reset|footer|action|owneractionrequired|whatyoushoulddo|success|authenticated|account|userid|username|email|address|ip|ipaddress|clientip|remoteip|key|apikey|accesskey|token|accesstoken|refreshtoken|authorization|cookie|cookies|setcookie|sessionid|password|secret|signature|metadata|request|headers|context|info)$/;

function subdlRedactDiagnosticLabels(text) {
  let parts='', cursor=0;
  const labels=[...text.matchAll(SUBDL_PRIVATE_LABEL)];
  for (const match of labels) {
    const start=match.index,end=start+match[0].length;
    if (start<cursor) continue;
    const tail=text.slice(end);
    parts+=text.slice(cursor,end);
    cursor=end;
    const next=labels.find(label=>label.index>=end);
    const between=next ? text.slice(end,next.index) : '';
    // These are plain references to a credential class, not a shown value.
    const predicate=tail.match(SUBDL_LABEL_PREDICATE);
    if (/^\s*[.!?)\]]*\s*$/.test(tail) || predicate?.index===0 ||
        next && /^\s+(?:and|or)\s+(?:(?:an?|the)\s+)?$/i.test(between)) continue;
    const assignment=tail.match(/^\s*["']?\s*[:=]\s*/);
    const after=assignment ? tail.slice(assignment[0].length) : tail.trimStart();
    const quoted=after.match(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/);
    if (quoted && (after.length===quoted[0].length || /^[\s.!?,;)\]]/.test(after.slice(quoted[0].length)))) {
      const rest=after.slice(quoted[0].length);
      // Withhold any unrecognized tail after the value (e.g. a second
      // unlabelled cookie). Preserve a verified status phrase if possible.
      parts+=(assignment ? ': ' : ' ')+'[redacted]';
      const predicate=rest.match(SUBDL_LABEL_PREDICATE);
      if (predicate) return parts+predicate[0];
      return parts;
    }
    // Bare or malformed credentials may contain spaces and punctuation.
    // Do not guess where an unquoted value ends.
    return parts+(assignment ? ': ' : ' ')+'[redacted]'+(assignment ? '' : predicate?.[0] ?? '');
  }
  return parts+text.slice(cursor);
}

function subdlSafeDiagnosticText(value, field, withhold) {
  if (value.length > 384) return withhold('oversize-text');
  let text=value.normalize('NFKC')
    .replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.|\/\/)[^\s"'<>]+/gi,'[redacted]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g,'[redacted]')
    .replace(/(?:[\da-f]{0,4}:){2,}[\da-f:.]*(?:%[\w.-]+)?/gi,'[redacted]');
  if (/[\p{Cf}\p{Cc}]/u.test(text.replace(/[\t\r\n]/g,''))) return withhold('unsafe-control');
  if (SUBDL_DIAGNOSTIC_ENUM.test(text.trim())) return text.trim();
  text=subdlRedactDiagnosticLabels(text.replace(/^(\s*(?:basic|digest))\s+.+$/is,'$1 [redacted]'));
  if (/[<>{}\\%/@=&+]/u.test(text) ||
      /(?:\d{1,3}\.){1,3}\d{1,3}|\b0[xX][\da-f]+\b|(?:::|\b[\da-f]{1,4}:[\da-f:]{1,})/i.test(text)) return withhold('unsafe-syntax');
  if (/\d{5,}|[\p{L}\p{N}_-]{28,}|(?![0-9])\p{Nd}/u.test(text)) return withhold('opaque-value');
  const clean=text.trim().replace(/\s+/g,' ');
  if (!clean || clean==='[redacted]') return clean;
  if (SUBDL_JSON_CODE.test(clean) && /code|status|error/.test(field)) return clean;
  if (!/\s/.test(clean) &&
      !/^(?:error|forbidden|unauthorized|denied|blocked|failed|failure|invalid|expired|origin|cloudflare|worker|dns|tls|ssl|config|legal|rewrite|snippet|unsupported|false|true)$/i.test(clean) &&
      !/^(?:[a-z]{2,12}[_-]){0,2}(?:access|denied|blocked|limit(?:ed)?|forbidden|invalid|timeout|restricted|disabled|failed|error|rejected|unavailable|expired)(?:[_-](?:denied|blocked|limit(?:ed)?|exceeded|disabled|error|timeout|failed|invalid|required|restricted))?$/i.test(clean)) return withhold('unrecognized-identifier');
  if (clean.split(/[\s,;()[\]{}'":!?]+/).some(word=>
    /[a-z]\d|\d[a-z]/i.test(word) || /^[a-z\d]{13,}$/i.test(word) && /[A-Z].*[A-Z]/.test(word) ||
    /[._-]/.test(word) && /\d/.test(word))) return withhold('opaque-value');
  return clean.length>220 ? clean.slice(0,219)+'…' : clean;
}

function subdlDiagnosticJson(raw, bodyState, onParsed) {
  if (bodyState!=='scanned') return {bodyJsonState:bodyState};
  let parsed;
  try { parsed=JSON.parse(raw); } catch { return {bodyJsonState:'invalid-json'}; }
  onParsed?.(parsed);
  let nodes=36, chars=1400, extraCount=16;
  const withheld=[];
  const show=(value, field, depth, path)=>{
    if (nodes--<=0 || depth>4) return '[truncated]';
    const withhold=reason=>{
      if (withheld.length<16) withheld.push({field:path,reason});
      return '[withheld]';
    };
    if (value===null || typeof value==='boolean') return value;
    if (typeof value==='number') {
      return Number.isInteger(value) && (SUBDL_JSON_CODE.test(String(value)) && /code|status|error/.test(field) ||
        field==='retryafter' && value>=0 && value<=86400) ? value : withhold('unrecognized-number');
    }
    if (typeof value==='string') {
      if (!SUBDL_JSON_TEXT.test(field)) return withhold('not-diagnostic-field');
      const safe=subdlSafeDiagnosticText(value,field,withhold);
      chars-=safe.length;
      return chars>=0 ? safe : '[truncated]';
    }
    if (Array.isArray(value)) {
      const items=value.slice(0,4).map((item,i)=>show(item,field==='errors'?'error':field,depth+1,path+'['+i+']'));
      if (value.length>4) items.push('[truncated]');
      return items;
    }
    const fields=Object.create(null), extras=Object.create(null);
    let hidden=0, shown=0;
    for (const key of Object.keys(value)) {
      const name=key.length<=36 ? key.toLowerCase().replace(/[ _-]/g,'') : '';
      if (!(SUBDL_JSON_TEXT.test(name) || SUBDL_JSON_NESTED.test(name))) {
        hidden++;
        // Only known field labels, never dynamic names or additional values.
        if (extraCount>0 && SUBDL_JSON_EXTRA.test(name)) {
          extras[key]=value[key]===null?'null':Array.isArray(value[key])?'array':typeof value[key];
          extraCount--;
        }
        continue;
      }
      if (nodes<=0 || shown>=12) { fields._truncated=true; break; }
      shown++;
      fields[key]=show(value[key],name,depth+1,path?path+'.'+key:key);
    }
    if (hidden) fields._otherFields=hidden;
    if (Object.keys(extras).length) fields._extraFields=extras;
    return fields;
  };
  const bodyJson=show(parsed,'message',0,'$');
  return {bodyJsonState:'parsed',bodyJson,...(withheld.length ? {bodyJsonWithheld:withheld} : {})};
}

const subdlTokenDenials = new WeakSet();
function subdl403Log(response, ua, requestError) {
  const headers=response.headers;
  const header=name=>{
    const value=headers?.get?.(name) ?? headers?.[name];
    return typeof value==='string' || typeof value==='number' ? String(value).trim() : '';
  };
  const safeHeaders={};
  const keep=(name,pattern)=>{
    const value=header(name);
    if (value) safeHeaders[name]=value.length<=100 && pattern.test(value) ? value : '[withheld]';
  };
  keep('server', /^(?:cloudflare(?:-nginx)?|nginx|openresty|Apache|SubDL|envoy|AmazonS3)$/i);
  keep('cf-ray', /^[0-9a-f]{16}(?:-[A-Z]{3})?$/i);
  keep('cf-mitigated', /^challenge$/i);
  keep('cf-cache-status', /^(?:HIT|MISS|DYNAMIC|BYPASS|EXPIRED|STALE|UPDATING|REVALIDATED|NONE)$/i);
  keep('cf-error-type', /^(?:[1-5]\d{2}|1\d{3}|access_denied|rate_limit|waf|dns|tls|ssl|config|legal|worker|rewrite|snippet|unsupported|challenge|origin|cloudflare)$/i);
  keep('cf-error-origin', /^(?:cloudflare|origin|edge|upstream|waf|gateway|workers?|dns|ssl|tls|access|cdn|network|ratelimit|rate[_-]limit|challenge|security|firewall|ruleset|proxy|cache)$/i);
  keep('cf-error-code', /^10(?:0[6-9]|1[025]|20)$/);
  keep('retry-after', /^(?:\d{1,10}|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT)$/);
  keep('ratelimit', /^(?:limit|remaining|reset|r|t)=\d{1,10}(?:\s*[,;]\s*(?:limit|remaining|reset|r|t)=\d{1,10})*$/i);
  for (const prefix of ['ratelimit-', 'x-ratelimit-', 'x-rate-limit-']) {
    for (const part of ['limit', 'remaining', 'reset']) keep(prefix+part, /^\d{1,12}$/);
  }
  const phrases=text=>[...new Set((text.match(SUBDL_403_PHRASES) || []).map(s=>s.toLowerCase()))];
  for (const key of ['x-block-reason', 'x-denied-reason', 'x-error-code']) {
    const value=header(key);
    if (value) safeHeaders[key]=phrases(value.slice(0,256)).join('; ').slice(0,160) || '[withheld]';
  }

  const type=header('content-type');
  const bodyType=type.match(/^(?:text\/(?:html|plain|xml)|application\/(?:json|problem\+json|xml))(?:[;\s]|$)/i)?.[0].replace(/[;\s]+$/,'').toLowerCase() ?? null;
  const encoding=header('content-encoding').toLowerCase() || 'identity';
  const decoders={gzip:zlib.gunzipSync,'x-gzip':zlib.gunzipSync,deflate:zlib.inflateSync,br:zlib.brotliDecompressSync};
  const decode=Object.hasOwn(decoders,encoding) ? decoders[encoding] : null;
  const bytes=typeof response.data==='string' ? Buffer.from(response.data) :
    Buffer.isBuffer(response.data) ? response.data :
    ArrayBuffer.isView(response.data) || response.data instanceof ArrayBuffer ? Buffer.from(
      response.data.buffer ?? response.data,response.data.byteOffset,response.data.byteLength) : null;
  const scanLimit=64*1024;
  let bodyState='empty', raw='';
  if (bytes?.length) {
    if (encoding!=='identity' && !decode) bodyState='unsupported-encoding';
    else if (decode && bytes.length>scanLimit) bodyState='compressed-body-too-large';
    else try {
      const buffer=decode ? decode(bytes,{maxOutputLength:128*1024}) : bytes;
      const declared=type.match(/\bcharset\s*=\s*["']?([\w-]+)/i)?.[1].toLowerCase();
      const charset=buffer[0]===0xff && buffer[1]===0xfe ? 'utf-16le' :
        buffer[0]===0xfe && buffer[1]===0xff ? 'utf-16be' :
        /^(?:utf-16(?:le|be)|windows-125[26]|iso-8859-1)$/.test(declared) ? declared : 'utf-8';
      raw=iconv.decode(buffer.subarray(0,scanLimit),charset);
      bodyState=buffer.length>scanLimit ? 'scan-truncated' : 'scanned';
    } catch (e) {
      bodyState=e?.code==='ERR_BUFFER_TOO_LARGE' ? 'decoded-body-too-large' : 'decode-failed';
    }
  } else if (response.data != null && !bytes) bodyState='unsupported-body';
  const isJson=/^application\/(?:json|[a-z0-9.+-]+\+json)(?:[;\s]|$)/i.test(type);
  const rescueGate={ keyConfigured:Boolean(process.env.SUBDL_V2_API_KEY?.trim()), status:'not_json' };
  const parsedJson=isJson ? subdlDiagnosticJson(raw,bodyState,body=>{
    // Evaluate the machine fields before text is redacted. Never search
    // messages, token values, or arbitrary fields for trigger strings.
    const fields=[['error',body?.error],['error.code',body?.error?.code],['code',body?.code]];
    const hit=fields.find(([,code])=>code==='download_token' || code==='download_token_required');
    if (hit) {
      [rescueGate.codeField,rescueGate.code]=hit;
      rescueGate.status=rescueGate.keyConfigured ? 'token_match' : 'key_missing';
    } else rescueGate.status='token_code_missing';
  }) : null;
  if (parsedJson && parsedJson.bodyJsonState!=='parsed') rescueGate.status=parsedJson.bodyJsonState;
  if (/^challenge$/i.test(safeHeaders['cf-mitigated'])) rescueGate.status='cloudflare_challenge';
  if (requestError && rescueGate.status==='token_match') subdlTokenDenials.add(requestError);
  const visible=raw.replace(/<!--[^]*?(?:-->|$)|<(script|style)\b[^>]*>[^]*?(?:<\/\1\s*>|$)/gi,' ')
    .replace(/<[^<>]{0,512}>|&(?:nbsp|#160|#32);/gi,' ').replace(/\s+/g,' ');
  const matches=phrases(visible), bodyExcerpt=matches.slice(0,12).join('; ').slice(0,480);
  const edge=/^cloudflare(?:-nginx)?$/i.test(safeHeaders.server) ||
    /^[0-9a-f]{16}(?:-[A-Z]{3})?$/i.test(safeHeaders['cf-ray']);
  const cfCode=/^10(?:0[6-9]|1[025]|20)$/.test(safeHeaders['cf-error-code']) ? safeHeaders['cf-error-code'] :
    (edge || matches.includes('cloudflare')) ? matches.find(s=>s.startsWith('error '))?.slice(6) : null;
  const challenge=/^challenge$/i.test(safeHeaders['cf-mitigated']) ||
    ((edge || matches.includes('cloudflare')) && /\/cdn-cgi\/challenge-platform\//i.test(raw));
  const source=challenge || cfCode ? 'cloudflare-indicated' :
    (/^subdl$/i.test(safeHeaders.server) || matches.includes('subdl')) ? 'subdl-indicated' :
    edge ? 'cloudflare-proxy-only' : 'undetermined';
  const reason=cfCode ? 'Cloudflare error '+cfCode : challenge ? 'Cloudflare challenge' :
    ['x-block-reason','x-denied-reason','x-error-code'].map(k=>safeHeaders[k]).find(s=>s && s!=='[withheld]') ||
    matches.find(s=>!['cloudflare','subdl','forbidden','access denied','unauthorized'].includes(s)) ||
    matches.find(s=>['forbidden','access denied','unauthorized'].includes(s)) || null;
  console.log('[SubDL 403] '+JSON.stringify({
    host:'dl.subdl.com',userAgent:ua===BROWSER_UA || ua==='Mozilla/5.0' ? ua : 'other',
    source,reason,headers:safeHeaders,bodyType,bodyEncoding:encoding==='identity'||decode ? encoding : 'other',
    bodyBytes:bytes?.length ?? null,bodyState,bodyExcerpt,...parsedJson,rescueGate
  }));
}

async function downloadSubtitleFile(rawUrl, headers, timeout = 15000, maxBytes = MAX_DOWNLOAD_BYTES, external = false, rescueSignal) {
  let url = subtitleUrl(rawUrl, undefined, external);
  let requestHeaders = { ...headers, 'Accept-Encoding': 'identity' };
  for (let hop = 0; hop <= 4; hop++) {
    let response;
    try {
      response = await axios.get(url.href, {
        headers: requestHeaders, timeout, responseType: 'arraybuffer', decompress: false,
        proxy: false, maxRedirects: 0, maxContentLength: maxBytes,
        httpAgent: subtitleHttpAgent, httpsAgent: subtitleHttpsAgent,
        ...(rescueSignal ? { signal: rescueSignal } : {}),
        validateStatus: status => status === 200 || [301, 302, 303, 307, 308].includes(status)
      });
    } catch (error) {
      if (!rescueSignal && url.hostname==='dl.subdl.com' && error?.response?.status===403) {
        try { subdl403Log(error.response,requestHeaders['User-Agent'],error); } catch { /* diagnostics must never change retries */ }
      }
      throw error;
    }
    if (response.status === 200) {
      const bytes = Buffer.from(response.data);
      if (bytes.length > maxBytes) throw new Error('ملف التنزيل أكبر من الحد');
      const encoding = String(response.headers?.['content-encoding'] || 'identity').trim().toLowerCase();
      const options = { maxOutputLength: external || rescueSignal ? maxBytes : Math.max(maxBytes, MAX_SUBTITLE_BYTES) };
      if (encoding === 'identity') return bytes;
      if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.gunzipSync(bytes, options);
      if (encoding === 'deflate') return zlib.inflateSync(bytes, options);
      if (encoding === 'br') return zlib.brotliDecompressSync(bytes, options);
      throw new Error('ترميز تنزيل غير مدعوم');
    }
    const next = subtitleUrl(response.headers?.location, url, external);
    if (rescueSignal && !['https://api.subdl.com', 'https://dl.subdl.com'].includes(next.origin)) {
      throw new Error('Unexpected SubDL V2 redirect');
    }
    if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Error('تحويل تنزيل غير آمن');
    if (next.origin !== url.origin) {
      requestHeaders = { 'User-Agent': headers['User-Agent'], Accept: '*/*', 'Accept-Encoding': 'identity' };
    }
    url = next;
  }
  throw new Error('عدد تحويلات التنزيل تجاوز الحد');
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
    if (e?.response?.status === 429) { entry.failed = true; entry.time = Date.now(); }
    else dlCache.delete(url);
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
async function rescueSubdlDownload(url, error, context, maxBytes=MAX_DOWNLOAD_BYTES) {
  if (!subdlTokenDenials.has(error)) return null;
  const key=process.env.SUBDL_V2_API_KEY?.trim();
  if (!key) return null;
  try {
    return await require('../sources/subdl-rescue').rescue(url,key,context,downloadSubtitleFile,bytes=>{
      if (bytes[0]!==0x50 || bytes[1]!==0x4b || bytes.length>maxBytes) return false;
      try {
        const entries=subtitleZipEntries(bytes);
        return entries.length>0 && boundedZipEntry(entries[0]).length>0;
      } catch { return false; }
    },maxBytes);
  } catch { return null; } // Always preserve the original failure.
}

function downloadSubtitleWithRescue(url, headers, timeout, maxBytes, external) {
  const original=downloadSubtitleFile(url,headers,timeout,maxBytes,external);
  if (external || !process.env.SUBDL_V2_API_KEY ||
      typeof url!=='string' || !/^https:\/\/dl\.subdl\.com\//i.test(url)) return original;
  return original.catch(async error=>{
    const bytes=await rescueSubdlDownload(url,error,null,maxBytes);
    if (bytes) return bytes;
    throw error;
  });
}

async function subtitlePayload(decodedUrl, subsourceKey, fresh = false, context) {
  const ssKey = String(subsourceKey || '').trim();
  const isOsOrg = /^https?:\/\/dl\.opensubtitles\.org\//i.test(decodedUrl);
  const isSubsource = /^https:\/\/api\.subsource\.net\//i.test(decodedUrl);
  const isSubdl = /^https?:\/\/dl\.subdl\.com\//i.test(decodedUrl);
  const agents = isOsOrg ? ['VLSub 0.10.3', 'TemporaryUserAgent'] : [BROWSER_UA, 'Mozilla/5.0'];
  const download = async () => {
    let res = null;
    let lastErr = null;
    for (let i = 0; i < agents.length; i++) {
      const ua = agents[i];
      const headers = isOsOrg
        ? { 'User-Agent': ua, 'X-User-Agent': ua, 'Accept': '*/*' }
        : { 'User-Agent': ua, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9' };
      if (isSubdl) headers['Referer'] = 'https://subdl.com/';
      if (isSubsource && ssKey) headers['X-API-Key'] = ssKey;
      try {
        res = await downloadSubtitleFile(decodedUrl, headers);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const st = e.response?.status || e.code || 'ERR';
        console.log(`[Download] ${st} (${ua.slice(0, 18)}) <- ${decodedUrl}`);
        if (!(e.response?.status === 403 && i < agents.length - 1)) break;
      }
    }
    if (!res && lastErr && isSubdl) res=await rescueSubdlDownload(decodedUrl,lastErr,context);
    if (!res) throw lastErr;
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
async function fetchAndExtractSub(subUrl, subsourceKey = '', epInfo = null, srcLang = '', fresh = false, targetId) {
  const decodedUrl = subtitleUrl(subUrl).href;
  const memKey = decodedUrl + '#' + (epInfo ? epInfo.episode : '');
  const hit = subTextCache.get(memKey);
  if (!fresh && hit && Date.now() - hit.time < SUB_CACHE_TTL) return hit.text;
  const payload = await subtitlePayload(decodedUrl, subsourceKey, fresh, targetId ? {targetId, language:srcLang} : undefined);
  const buffer = unpackSubtitle(payload, epInfo);
  const text = (srcLang === 'he' ? fixHebrewEncoding(buffer) : fixArabicEncoding(buffer)).toString('utf-8');
  subTextCache.set(memKey, { time: Date.now(), text });
  if (subTextCache.size > SUB_CACHE_MAX) subTextCache.delete(subTextCache.keys().next().value);
  return text;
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
  if (anyScript) return /\p{L}/u.test(t);
  // Script blocks include punctuation, digits and vowel marks. Test the
  // visible letters in those same blocks, not the raw Unicode range.
  const letters = t
    .replace(/\\h|&(?:amp|lt|gt|quot|apos|nbsp|ensp|emsp|thinsp|lrm|rlm|zwnj|zwj|hellip|ndash|mdash|lsquo|rsquo|ldquo|rdquo);/gi, '')
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, entity) => {
      const cp = /^x/i.test(entity) ? parseInt(entity.slice(1), 16) : Number(entity);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/[^\p{L}]|[ـー]/gu, '');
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
  const state = AI_NAME_GUARD_ENABLED && guardOptions ? await openGuardProgress(db, guardOptions.key || cacheKey, sourceFingerprint(cues)) : null;
  let fromCache = 0;
  cues.forEach((c, i) => {
    if (!translatable[i]) { results[i] = c.text; return; }
    // The existing SDH predicate is deterministic on the original. Re-run
    // this cheap test instead of storing a blank in the translation cache.
    if (stripSdhCue(c.text).removed) { results[i] = ''; removed.add(i); return; }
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
    toDo.push({ id: i, text: prepCueText(c.text) });
  });
  const resume = !!(guardOptions?.resume || state?.existed || ((fromCache || invalidCached.size) && toDo.length) || (fromCache && removed.size));
  if (fromCache > 0) console.log(`[كاش الأسطر] ${fromCache} سطر جاهز من قبل، أترجم الباقي (${toDo.length}) فقط.`);
  console.log(`[AI recovery] ${state?.rebuild ? 'rebuild' : resume ? 'resume' : 'new'} | missingBefore=${toDo.length} sdh=${removed.size} invalidCache=${invalidCached.size}`);
  const { enhancedCastPrompt, annotationSummary, regIndex, sdhRemovedIds } = await analyzeSubtitlesGender({
    cues,
    toDo,
    keysArray,
    modelName,
    cacheKey,
    castPromptBlock,
    resume,
    enableGender: ENABLE_GENDER_ANALYSIS && !GENDER_SOURCE_LANGS.has(srcLang),
    deps: {
      callGeminiText,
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
    try { preparation=prepareNameGuard(cues,guardOptions.cast,formatTranslated); }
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
  const primary = normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  // External-library translation opts into any-script mode and keeps its existing scheduler.
  const scheduled = !anyScript && /^gemini(?:-|$)/i.test(primary);
  const validator = { originalForId: id => originals[id], onLanguageReject: rejected };
  try {
  if (scheduled) {
    const withTracking = hooks => ({ ...hooks, ...validator, onAttempt: name => attemptedModels.add(name) });
    await scheduleTranslation(toDo, keysArray, primary, {
      deadKeys, keyCooldowns, acquireKey, delay, maxMissingRetries: MAX_MISSING_RETRIES,
      accepted: id => results[id] != null, accept,
      context: batch => buildChunkContext(cues, batch),
      event: ev => {
        if (!guardOptions?.notifyCtx) return;
        try { require('../telegram/tgnotify').notify.modelEvent({ ...guardOptions.notifyCtx, ...ev }); } catch (e) {}
      },
      recover: (batch, model, ctx, hooks) =>
        translateItemsWithRecovery(batch, keysArray, model, enhancedCastPrompt, ctx, srcLang, withTracking(hooks)),
      request: async (batch, model, ctx, hooks) => {
        const reply = await translateChunkStrict(batch, keysArray, model, enhancedCastPrompt, ctx, srcLang, withTracking(hooks));
        if (reply.status === 'ok') reply.map = acceptedTranslations(reply, batch, validator, model);
        return reply;
      }
    });
  } else {
    const CHUNK = getDynamicChunkSize(modelName);
    let pendingChunks = [];
    for (let i = 0; i < toDo.length; i += CHUNK) pendingChunks.push(toDo.slice(i, i + CHUNK));
    const work = async (chunks, active, hedge, workers) => {
      const tasks = chunks.map(chunk => async () => {
        const ctx = buildChunkContext(cues, chunk);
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
      normalizeLineBreakArtifacts(results[i]) !== normalizeLineBreakArtifacts(c.text));
    const base = texts.slice();
    let restored = 0, referenceOnly = 0;
    const targets = eligible.map((e,id) => {
      if (!e) return false;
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
        cues, texts, cast: guardOptions.cast, preparation,
        eligible, targets, removedIds: removed, untranslatedIds,
        onCheckpoint: entries => state.checkpoint(entries,base),
        primary, backup,
        batchSize: AI_NAME_GUARD_BATCH_SIZE, concurrency: AI_NAME_GUARD_CONCURRENCY,
        maxAttempts: AI_NAME_GUARD_MAX_ATTEMPTS, budgetMs: AI_NAME_GUARD_BUDGET_MS,
        verify: canVerify ? ({model,deadline,signal,prompt}) => callGeminiText({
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
  try { originalText = extraKeys.preloadedText || await fetchAndExtractSub(subUrl, extraKeys.subsourceKey, epInfoOf(targetId), extraKeys.srcLang, false, targetId); }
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
    cast, key: aiTrackKey('srt',targetId,subUrl,extraKeys.srcLang), resume: extraKeys.resumeAi || extraKeys.round > 1,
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
  try { originalText = extraKeys.preloadedText || await fetchAndExtractSub(subUrl, extraKeys.subsourceKey, epInfoOf(targetId), extraKeys.srcLang, false, targetId); }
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
    cast, key: aiTrackKey('ass',targetId,subUrl,extraKeys.srcLang), resume: extraKeys.resumeAi || extraKeys.round > 1,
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
    translateAllCues, resolveCastPromptBlock, subtitleUrl, downloadSubtitleFile:downloadSubtitleWithRescue, unpackSubtitle, subtitleZipEntries, boundedZipEntry, zipEpisodeOf,
    axios, delay, acquireKey, deadKeys, keyCooldowns, cooldownForStatus, isGeminiAuthFailure,
    normalizeGeminiModelId, SAFETY_SETTINGS_OFF, DEFAULT_GEMINI_API_URL, GEMINI_CLIENT_HEADER,
    MAX_AI_RESPONSE_BYTES, httpAgent, httpsAgent, parseIdTranslations, buildChunkContext,
    needsTranslation, getLineCache, loadLineCache, dropLineCaches, aliveKeyCount, MAX_MISSING_RETRIES, fetchAndExtractSub, subtitleEntryNames, subtitleArchiveMember,
    hasSubtitleText, extractCuesUniversal, normalizeLineBreakArtifacts, ASS_DEFAULT_HEADER
  }
};
