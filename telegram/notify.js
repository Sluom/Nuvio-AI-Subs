const axios = require('axios');

const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TG_CHAT = String(process.env.TELEGRAM_CHAT_ID || '').trim();
const ENABLED = !!(TG_TOKEN && TG_CHAT);

const SEND_GAP_MS = 1200;
const MAX_QUEUE = 30;
const SAME_TEXT_GAP_MS = 60 * 1000;
const ERR_LOG_GAP_MS = 10 * 60 * 1000;
const CINEMETA_TTL_MS = 6 * 3600 * 1000;
const CINEMETA_MAX = 100;
const RLM = '‏';
const KIND = { 'ARA-ASS': 'ASS', 'ARA-SRT': 'SRT' };
const AI_KIND = { SRT: 'SRT', ASS: 'ASS' };

const queue = [];
const recentTexts = new Map();
const metaCache = new Map();
const nameCache = new Map();
let pumping = false;
let lastSentAt = 0;
let lastErrLogAt = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function scrub(s) {
  let out = String(s == null ? '' : s);
  if (TG_TOKEN) out = out.split(TG_TOKEN).join('***');
  return out;
}

async function sendOne(text, markup, entities, silent) {
  try {
    const body = String(text).slice(0, 3500);
    const ents = Array.isArray(entities) ? entities.filter(e => e && e.offset >= 0 && e.length > 0 && e.offset + e.length <= body.length) : [];
    await axios.post(
      'https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage',
      { chat_id: TG_CHAT, text: body, disable_web_page_preview: true, ...(silent ? { disable_notification: true } : {}), ...(markup ? { reply_markup: markup } : {}), ...(ents.length ? { entities: ents } : {}) },
      { timeout: 8000 }
    );
  } catch (e) {
    const now = Date.now();
    if (now - lastErrLogAt < ERR_LOG_GAP_MS) return;
    lastErrLogAt = now;
    const status = e && e.response && e.response.status;
    const desc = e && e.response && e.response.data && e.response.data.description;
    let hint = '';
    if (status === 401) hint = ' | الرمز غير صحيح';
    else if (status === 400 || status === 403) hint = ' | تأكد أنك ضغطت Start عند بوتك وأن رقم المحادثة صحيح';
    console.log('[إشعار] تعذر إرسال رسالة تيليغرام' + (status ? ' (HTTP ' + status + ')' : '') + ': ' + scrub(desc || (e && e.message)) + hint + ' ⟵ عمل الإضافة لم يتأثر.');
  }
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const wait = SEND_GAP_MS - (Date.now() - lastSentAt);
      if (wait > 0) await sleep(wait);
      const item = queue.shift();
      lastSentAt = Date.now();
      await sendOne(typeof item === 'string' ? item : item.text, typeof item === 'string' ? null : item.markup, typeof item === 'string' ? null : item.entities, typeof item === 'string' ? false : !!item.silent);
    }
  } finally {
    pumping = false;
  }
}

function enqueue(text, markup, entities, silent) {
  if (!ENABLED) return;
  try {
    const now = Date.now();
    const last = recentTexts.get(text);
    if (last && now - last < SAME_TEXT_GAP_MS) return;
    recentTexts.set(text, now);
    if (recentTexts.size > 200) {
      for (const [k, t] of recentTexts) if (now - t > SAME_TEXT_GAP_MS) recentTexts.delete(k);
      if (recentTexts.size > 200) recentTexts.clear();
    }
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push(markup || (entities && entities.length) || silent ? { text, markup, entities, silent: !!silent } : text);
    pump().catch(() => {});
  } catch (e) {}
}

async function getSeasonSizes(imdbId) {
  const hit = metaCache.get(imdbId);
  if (hit && Date.now() - hit.at < CINEMETA_TTL_MS) return hit.sizes;
  let sizes = null;
  try {
    const res = await axios.get('https://v3-cinemeta.strem.io/meta/series/' + imdbId + '.json', { timeout: 4000 });
    const videos = (res.data && res.data.meta && Array.isArray(res.data.meta.videos)) ? res.data.meta.videos : [];
    rememberName('series:' + imdbId, res.data && res.data.meta && res.data.meta.name);
    const m = new Map();
    for (const v of videos) {
      const s = parseInt(v.season, 10);
      if (!isNaN(s) && s > 0) m.set(s, (m.get(s) || 0) + 1);
    }
    if (m.size) sizes = m;
  } catch (e) {
    sizes = null;
  }
  if (sizes) {
    if (metaCache.size >= CINEMETA_MAX) {
      const oldest = metaCache.keys().next().value;
      if (oldest) metaCache.delete(oldest);
    }
    metaCache.set(imdbId, { sizes, at: Date.now() });
  }
  return sizes;
}

function rememberName(key, name) {
  const n = String(name || '').trim();
  if (!n) return;
  if (nameCache.size >= CINEMETA_MAX) {
    const oldest = nameCache.keys().next().value;
    if (oldest) nameCache.delete(oldest);
  }
  nameCache.set(key, { name: n, at: Date.now() });
}

async function titleOf(id, type) {
  try {
    const m = /^(tt\d+)/.exec(String(id || ''));
    if (!m) return null;
    const kind = type === 'movie' ? 'movie' : 'series';
    const key = kind + ':' + m[1];
    const hit = nameCache.get(key);
    if (hit && Date.now() - hit.at < CINEMETA_TTL_MS) return hit.name;
    const res = await axios.get('https://v3-cinemeta.strem.io/meta/' + kind + '/' + m[1] + '.json', { timeout: 2500 });
    const name = res && res.data && res.data.meta && res.data.meta.name;
    rememberName(key, name);
    return name ? String(name).trim() : null;
  } catch (e) {
    return null;
  }
}

async function describeEpisode(targetId) {
  const id = String(targetId || '');
  let m = /^(tt\d+):(\d+):(\d+)$/.exec(id);
  if (m) {
    const imdb = m[1];
    const s = parseInt(m[2], 10);
    const e = parseInt(m[3], 10);
    const base = 'الموسم ' + s + ' الحلقة ' + e;
    const sizes = await getSeasonSizes(imdb);
    if (!sizes) return { text: base, alt: null };
    if (s > 1) {
      let before = 0;
      for (const [k, n] of sizes) if (k < s) before += n;
      if (before > 0) {
        const abs = before + e;
        return { text: base + ' (= ' + abs + ')', alt: { id: imdb + ':1:' + abs, text: 'الحلقة ' + abs } };
      }
    } else if (s === 1) {
      const n1 = sizes.get(1) || 0;
      if (n1 && e > n1) {
        let cum = 0;
        for (const k of [...sizes.keys()].sort((a, b) => a - b)) {
          const n = sizes.get(k);
          if (e <= cum + n) {
            const se = e - cum;
            return { text: 'الحلقة ' + e + ' (= الموسم ' + k + ' الحلقة ' + se + ')', alt: { id: imdb + ':' + k + ':' + se, text: 'الموسم ' + k + ' الحلقة ' + se } };
          }
          cum += n;
        }
      }
    }
    return { text: base, alt: null };
  }
  m = /^kitsu:(\d+):(\d+)$/.exec(id);
  if (m) return { text: 'الحلقة ' + m[2] + ' (kitsu ' + m[1] + ')', alt: null };
  if (/^tt\d+$/.test(id)) return { text: 'فيلم ' + id, alt: null };
  return { text: id || '؟', alt: null };
}

function siteOfUrl(url) {
  const u = String(url || '');
  let host = '';
  let path = '';
  try {
    const p = new URL(u);
    host = p.hostname.toLowerCase();
    path = p.pathname;
  } catch (e) {
    host = u.toLowerCase().slice(0, 30);
  }
  const site = host.includes('subsource') ? 'subsource'
    : host.includes('subdl') ? 'subdl'
    : host.includes('opensubtitles') ? 'opensubtitles'
    : host.includes('wyzie') ? 'wyzie'
    : (host || 'مصدر');
  let pack = '';
  const segs = path.split('/').filter(Boolean);
  if (segs.length) {
    let last = segs[segs.length - 1].toLowerCase();
    if (last === 'download' && segs.length > 1) last = segs[segs.length - 2];
    last = last.replace(/\.(zip|srt|ass|ssa|gz|rar|7z)$/i, '');
    pack = last.slice(0, 24);
  }
  return site + (pack ? ' ' + pack : '');
}

const LRI = '⁦';
const PDI = '⁩';
const rtl = t => RLM + t;
const latin = t => LRI + t + PDI;

function codeEntities(lines, wanted) {
  const out = [];
  for (const w of wanted) {
    const needle = String(w.needle || '');
    if (needle.length < 2) continue;
    let base = 0;
    for (const ln of lines) {
      if (ln.includes(w.mark)) {
        const i = ln.lastIndexOf(needle);
        if (i >= 0) out.push({ type: 'code', offset: base + i, length: needle.length });
        break;
      }
      base += ln.length + 1;
    }
  }
  return out.sort((a, b) => a.offset - b.offset);
}

function copyIdOf(idStr, ep) {
  const id = String(idStr || '');
  const m = /^(tt\d+):(\d+):(\d+)$/.exec(id);
  if (!m) return id;
  if (m[2] === '1' && ep && ep.alt && /^tt\d+:\d+:\d+$/.test(String(ep.alt.id || '')) && parseInt(String(ep.alt.id).split(':')[1], 10) > 1) return ep.alt.id;
  return id;
}

function arSeconds(n) {
  const x = Math.max(0, Math.round(Number(n) || 0));
  const secWord = k => (k === 1 ? 'ثانية واحدة' : k === 2 ? 'ثانيتان' : k <= 10 ? k + ' ثوانٍ' : k + ' ثانية');
  const minWord = k => (k === 1 ? 'دقيقة' : k === 2 ? 'دقيقتان' : k <= 10 ? k + ' دقائق' : k + ' دقيقة');
  if (x === 0) return 'أقل من ثانية';
  if (x < 60) return secWord(x);
  const m = Math.floor(x / 60);
  const sec = x % 60;
  return minWord(m) + (sec ? ' و' + secWord(sec) : '');
}

function spellDetail(spell) {
  if (!Array.isArray(spell) || !spell.length) return [];
  const MAX = 15;
  const items = spell.slice(0, MAX).map(([k, n]) => String(k).replace(' → ', ' ← ') + (n > 1 ? ' ×' + n : ''));
  const rest = spell.length - MAX;
  return [
    '📝 الإملاء: ' + spell.length + ' تحويل مختلف',
    items.join(' | ') + (rest > 0 ? ' | +' + rest + ' أخرى (الباقي في لوغ ريندر)' : '')
  ];
}

const modelWon = new Map();
const MODEL_WON_TTL_MS = 6 * 3600 * 1000;
function shortModelName(m) {
  const s = String(m || '').replace(/^models\//, '').trim();
  if (/^(groq|mistral|ministral|open-mistral|magistral|codestral)[-\w.]*$/i.test(s)) return 'Mistral';
  try { if (require('../ai/corrector').isMistralModel(s)) return 'Mistral'; } catch {}
  let r = s.match(/^gemini-(\d+(?:\.\d+)?)-flash-lite/i);
  if (r) return r[1] + ' لايت';
  r = s.match(/^gemini-(\d+(?:\.\d+)?)-flash/i);
  if (r) return r[1] + ' فلاش';
  return s;
}
function providerFailureText(models) {
  const names = [...new Set((models || []).filter(Boolean).map(shortModelName))].map(latin);
  if (!names.length) return '';
  return names.length === 1 ? '❌ الموديل ' + names[0] + ' فشل' : names.length === 2 ? '❌ الموديلان ' + names.join(' و') + ' فشلا' : '❌ الموديلات ' + names.join(' و') + ' فشلت';
}
function modelWonKey(ev) { return [ev && ev.label, ev && ev.targetId, ev && ev.trackNum].join('|'); }
function rememberModelWon(ev, name) {
  try {
    const n = String(name || '').trim();
    if (!n) return;
    const now = Date.now();
    if (modelWon.size >= 100) for (const [k, v] of modelWon) if (now - v.at > MODEL_WON_TTL_MS) modelWon.delete(k);
    if (modelWon.size >= 100) modelWon.clear();
    modelWon.set(modelWonKey(ev), { name: n, at: now });
  } catch (e) {}
}
function takeModelWon(ev) {
  const key = modelWonKey(ev);
  const hit = modelWon.get(key);
  modelWon.delete(key);
  if (ev && ev.actualModel) return ev.model ? shortModelName(ev.model) : '';
  if (hit && Date.now() - hit.at < MODEL_WON_TTL_MS) return hit.name;
  return ev && ev.model ? shortModelName(ev.model) : '';
}

async function pinStatus(ev, slot) {
  const pins = require('../core/srcpins');
  await pins.forSeries(ev.targetId);
  const kind = slot === 'a' ? 'ass' : 'srt';
  const item = { url: ev.url };
  let doc = null;
  if (typeof ev.loadDoc === 'function') {
    try {
      const tag = require('../ai/corrector').TRACKS_TAG || '';
      doc = await ev.loadDoc('corr_pins_' + ev.targetId + tag);
      const it = doc && Array.isArray(doc[kind]) ? doc[kind][Number(ev.trackNum) - 1] : null;
      const pack = pins.packOf(ev.url);
      if (it?.url && (it.url === ev.url || (pack && pins.packOf(it.url) === pack
          && new URL(it.url).hostname === new URL(ev.url).hostname))) {
        item.name = it.name;
        item._site = it._site || it._source;
        item._retry = !!it._pinRetry;
      }
    } catch (e) { doc = null; }
  }
  const st = pins.statusFor(ev.targetId, kind, ev.trackNum, item);
  if (st.state === 'on' && item._retry) st.retry = true;
  if (st.state === 'missing' && st.pin && doc && Array.isArray(doc[kind])) {
    const idx = doc[kind].findIndex(x => x && x.url && pins.matches({ ...st.pin, strictPack: true }, { url: x.url, name: x.name, _site: x._site || x._source }));
    if (idx >= 0) return { state: 'moved', pin: st.pin, at: idx + 1 };
  }
  return st;
}

async function report(ev) {
  const isAi = !!AI_KIND[ev.label];
  if (!isAi) statTrack(ev);
  const doneBy = takeModelWon(ev) || (isAi && ev.model ? shortModelName(ev.model) : null);
  let ep;
  try { ep = await describeEpisode(ev.targetId); } catch (e) { ep = null; }
  if (!ep) ep = { text: String(ev.targetId || ''), alt: null };

  const idStr = String(ev.targetId || '');
  const isMovie = /^tt\d+$/.test(idStr);
  let title = null;
  try { title = await titleOf(ev.targetId, isMovie ? 'movie' : 'series'); } catch (e) { title = null; }
  const ttMatch = /^(tt\d+)/.exec(idStr);
  const workId = ttMatch ? ttMatch[1] : idStr;

  const kindName = KIND[ev.label] || ev.label;
  const head = (isAi ? 'ترجمة AI ' : '') + kindName + ' تراك ' + ev.trackNum;
  const why = ev.isPrefetch ? 'تجهيز تلقائي للحلقة التالية' : 'بضغطة منك';
  const src = siteOfUrl(ev.url);
  const secs = Math.max(0, Math.round((ev.ms || 0) / 1000));
  let line = '';
  let warn = false;
  let badge = '✅';
  let title1 = '';
  let detail = [];
  let retryKinds = null;

  const tgHead = isAi ? 'ترجمة ' + latin('AI ' + kindName) + (/^\d+$/.test(String(ev.trackNum)) ? ' تراك ' + ev.trackNum : '') : 'تراك ' + ev.trackNum + ' ' + latin(kindName);

  const pinSlot = ev.label === 'ARA-ASS' ? 'a' : ev.label === 'ARA-SRT' ? 's' : '';
  let pinSt = { state: 'off', pin: null };
  if (ev.kind === 'done' && pinSlot && !isMovie && ev.targetId && /^\d+$/.test(String(ev.trackNum))) {
    try { pinSt = await pinStatus(ev, pinSlot); } catch (e) { pinSt = { state: 'none', pin: null }; }
  }

  let loud = ev.kind === 'done' || ev.kind === 'failed';
  if (ev.kind === 'done') {
    line = head + ' | ' + ep.text + ' | ' + src + ' | ' + secs + ' ثانية | ' + (ev.total || 0) + ' سطر'
      + (ev.rejected > 0 ? ' | ' + ev.rejected + ' مرفوض' : '')
      + (ev.healed ? ' | ملف بديل (الأصلي فشل)' : '')
      + ' | ' + why;
    title1 = 'اكتمل: ' + tgHead;
    detail = ['work', 'ep', 'src',
      '📄 الأسطر: ' + (ev.total || 0) + (ev.rejected > 0 ? ' — مرفوض: ' + ev.rejected : ''),
      '⏱ الوقت: ' + arSeconds(secs) + (doneBy ? ' | بواسطة ' + latin(doneBy) : ''), ...spellDetail(ev.spell)];
    if (ev.healed) detail.push('🔁 ملف بديل (الأصلي فشل)');
    detail.push('🔔 ' + why);
    if (pinSt.state === 'moved' && pinSt.pin) {
      warn = true; badge = '⚠️';
      const si = detail.indexOf('src');
      detail.splice(si + 1, 0, '📌 المثبّت (' + latin(pinSt.pin.site + ' ' + (pinSt.pin.pack || pinSt.pin.name)) + ') وقع بتراك ' + pinSt.at + ' بدل تراك ' + pinSt.pin.track + ' لقلة الترجمات المختلفة بالحلقة');
    } else if (pinSt.state === 'missing' && pinSt.pin) {
      warn = true; badge = '⚠️';
      const si = detail.indexOf('src');
      detail.splice(si + 1, 0, '📌 المثبّت (' + latin(pinSt.pin.site + ' ' + (pinSt.pin.pack || pinSt.pin.name)) + ') غير موجود بهالحلقة ⟵ استعملت ترتيب الخانات العادي');
    }
  } else if (ev.kind === 'partial') {
    warn = true; badge = '⚠️';
    line = head + ' | ' + ep.text + ' | ' + src + ' | اكتمل جزئيا: ناقص ' + ev.missing + ' من ' + ev.total + ' سطر بعد ' + (ev.rounds || '?') + ' جولات | ' + why;
    const namesPending = ev.namesComplete === false;
    if (namesPending) line += ' | معالجة الأسماء غير مكتملة';
    const fi = ev.failInfo;
    const allFailed = !!(fi && fi.all);
    loud = allFailed;
    title1 = (allFailed ? 'فشل كلي: ' : 'اكتمل جزئياً: ') + tgHead;
    detail = ['src', 'work', 'ep', '📄 ناقص ' + ev.missing + ' من ' + ev.total + ' سطر بعد ' + (ev.rounds || '?') + ' جولات', ...(doneBy ? ['🧠 بواسطة ' + latin(doneBy)] : []), ...spellDetail(ev.spell)];
    if (namesPending) detail.push('📖 معالجة الأسماء غير مكتملة');
    if (fi && Array.isArray(fi.ranges) && fi.ranges.length) {
      detail.push('🧩 الأسطر الناقصة: ' + fi.ranges.slice(0, 6).map(r => latin(r[0] === r[1] ? String(r[0]) : r[0] + '–' + r[1])).join('، ') + (fi.ranges.length > 6 ? ' ...' : ''));
      if (fi.totalChunks > 1 && Array.isArray(fi.chunks)) detail.push('🔹 القطع: ' + fi.chunks.slice(0, 8).join(' و') + ' من ' + fi.totalChunks);
    }
    detail.push('🔔 ' + why);
    retryKinds = ['m'];
  } else if (ev.kind === 'failed') {
    warn = true; badge = '❌';
    line = 'فشل ' + head + ' | ' + ep.text + ' | ' + src + ' | الملف الأصلي لم يُحمَّل أو لم يُستخرج'
      + (ev.healTried ? ' (وجرّبت بديلا فلم أنجح)' : '')
      + ' | ستُعاد المحاولة عند الضغطة القادمة | ' + why;
    title1 = 'فشل: ' + tgHead;
    detail = ['src', 'work', 'ep',
      '💬 الملف الأصلي لم يُحمَّل أو لم يُستخرج' + (ev.healTried ? ' (وجرّبت بديلاً فلم أنجح)' : ''),
      '🔁 ستُعاد المحاولة عند الضغطة القادمة', '🔔 ' + why];
    retryKinds = ['m'];
  } else {
    warn = true; badge = '⚠️';
    const msg = scrub(ev.error).slice(0, 150);
    line = 'خطأ غير متوقع في ' + head + ' | ' + ep.text + ' | ' + msg + ' | ' + why;
    title1 = 'خطأ غير متوقع: ' + tgHead;
    detail = ['src', 'work', 'ep', '💬 ' + msg, '🔔 ' + why];
    retryKinds = ['m'];
  }

  let dupText = '';
  if (ev.kind === 'done' && ep.alt && typeof ev.loadDoc === 'function' && ev.cacheKey && ev.cacheKey.includes('_' + ev.targetId + '_track')) {
    try {
      const altKey = ev.cacheKey.replace('_' + ev.targetId + '_track', '_' + ep.alt.id + '_track');
      const other = await ev.loadDoc(altKey);
      if (other && other.content) {
        warn = true; badge = '⚠️';
        dupText = 'نفس الحلقة محفوظة أيضا باسم (' + ep.alt.text + ') لنفس التراك ⟵ صُحّحت مرتين بسبب اختلاف الاسم.';
      }
    } catch (e) {}
  }

  const epLog = title ? (isMovie ? 'فيلم ' + title : title + ' ' + ep.text) : ep.text;
  console.log('[ملخص التراك] ' + (warn ? '⚠️ ' : '✅ ') + line.replace(ep.text, epLog) + (dupText ? '\n⚠️ ' + dupText : ''));

  const shownId = ev.kind === 'done' ? workId : copyIdOf(idStr, ep);
  const workLine = '🎬 ' + latin((title ? title + ' (' + shownId + ')' : shownId));
  const epLine = isMovie ? null : '📺 ' + ep.text;
  const lines = [rtl(badge + ' ' + title1)];
  for (const d of detail) {
    if (d === 'src') {
      lines.push(rtl('📦 المصدر: ' + latin(src) + (pinSt.state === 'on' ? ' 📌' : '')));
    } else if (d === 'work') {
      lines.push(rtl(workLine));
    } else if (d === 'ep') {
      if (epLine) lines.push(rtl(epLine));
    } else {
      lines.push(rtl(d));
    }
  }
  if (dupText) {
    lines.push('');
    lines.push(rtl('⚠️ نفس الحلقة محفوظة باسمين'));
    lines.push(rtl('📺 ' + ep.text));
    lines.push(rtl('💬 صُحّحت مرتين بسبب اختلاف الاسم'));
  }
  let markup = null;
  const slot = ev.label === 'ARA-ASS' ? 'a' : ev.label === 'ARA-SRT' ? 's' : '';
  if (retryKinds && slot && ev.targetId && ev.trackNum && /^\d+$/.test(String(ev.trackNum))) {
    const cb = k => 'rt:' + k + ':' + slot + ':' + ev.trackNum + ':' + ev.targetId;
    const row = retryKinds.map(k => ({ text: ev.kind === 'partial' ? '🔁 أكمل الناقص فقط' : '🔁 أعد المحاولة', callback_data: cb(k) }));
    if (row.every(b => Buffer.byteLength(b.callback_data) <= 64)) markup = { inline_keyboard: [row] };
  }
  if (ev.kind === 'done' && slot && ev.targetId && /^\d+$/.test(String(ev.trackNum))) {
    const dl = 'dl:' + slot + ':' + ev.trackNum + ':' + ev.targetId;
    if (Buffer.byteLength(dl) <= 64) {
      const rows = [[{ text: '📥 تحميل ' + kindName + ' تراك ' + ev.trackNum, callback_data: dl }]];
      if (pinSt.state === 'none' || pinSt.state === 'on') {
        const button = require('./tgpin').noticeButton(slot, ev.trackNum, ev.targetId, pinSt.pin, pinSt.retry);
        if (Buffer.byteLength(button.callback_data) <= 64) rows.push([button]);
      }
      markup = { inline_keyboard: rows };
    }
  }
  let ents = [];
  if (ev.kind === 'done') {
    const sp = src.indexOf(' ');
    ents = codeEntities(lines, [{ mark: '🎬', needle: workId }, { mark: '📦', needle: sp >= 0 ? src.slice(sp + 1) : '' }]);
  } else {
    ents = codeEntities(lines, [{ mark: '🎬', needle: shownId }]);
  }
  enqueue(lines.join('\n'), markup, ents, !loud);
}

const modelSeen = new Map();
const MODEL_EVENT_GAP_MS = 5 * 60 * 1000;
async function modelReport(ev) {
  if (!ENABLED) return;
  const kind = String(ev && ev.kind || '');
  statModel(kind, ev && ev.model);
  if (kind === 'choke' || kind === 'fallback-won' || kind === 'provider-won') return;
  const key = [kind, ev.label, ev.targetId, ev.trackNum, ...(Array.isArray(ev.models) ? ev.models.slice().sort() : [])].join('|');
  const now = Date.now();
  const last = modelSeen.get(key);
  if (last && now - last < MODEL_EVENT_GAP_MS) return;
  modelSeen.set(key, now);
  if (modelSeen.size > 200) modelSeen.clear();

  let ep = null;
  try { ep = await describeEpisode(ev.targetId); } catch (e) { ep = null; }
  const idStr = String(ev.targetId || '');
  const isMovie = /^tt\d+$/.test(idStr);
  let title = null;
  try { title = await titleOf(ev.targetId, isMovie ? 'movie' : 'series'); } catch (e) { title = null; }
  const ttMatch = /^(tt\d+)/.exec(idStr);
  const workId = ttMatch ? ttMatch[1] : idStr;
  const m1 = ev.model ? latin(String(ev.model)) : '؟';
  const m2 = ev.other ? latin(String(ev.other)) : '؟';
  const trk = (KIND[ev.label] || ev.label || '') ? 'تراك ' + (ev.trackNum || '؟') + ' ' + latin(KIND[ev.label] || ev.label) : '';

  const out = [];
  if (kind === 'mistral-unavailable') {
    out.push('Mistral غير متاح لهذا الإعداد. المصحح يستخدم ' + latin(shortModelName(ev.other)) + '.');
  } else if (kind === 'provider-failed') {
    const msg = providerFailureText(Array.isArray(ev.models) ? ev.models : [ev.model, ev.other]);
    if (!msg) return;
    out.push(msg);
  } else if (kind === 'provider-rescue') {
    out.push('🚑 إنقاذ تلقائي');
    out.push('🧠 حوّلت الباقي من الموديل ' + latin(shortModelName(ev.model)) + ' إلى ' + latin(shortModelName(ev.other)));
  } else if (kind === 'both-failed') {
    out.push('❌ الموديلان ' + m1 + ' و' + m2 + ' فشلا');
  } else if (kind === 'rescue') {
    out.push('🚑 إنقاذ تلقائي');
    out.push('🧠 حوّلت الباقي من الموديل ' + m1 + ' إلى ' + m2);
  } else {
    return;
  }
  const shownId = copyIdOf(idStr, ep);
  out.push('🎬 ' + latin(title ? title + ' (' + shownId + ')' : shownId));
  if (!isMovie && ep) out.push('📺 ' + ep.text + (trk ? ' — ' + trk : ''));
  else if (trk) out.push('📺 ' + trk);
  if (kind === 'both-failed' || kind === 'provider-failed') out.push('🔁 ستُعاد المحاولة لاحقاً');
  const outLines = out.map(rtl);
  enqueue(outLines.join('\n'), null, codeEntities(outLines, [{ mark: '🎬', needle: shownId }]), kind !== 'both-failed' && kind !== 'provider-failed');
}

function mistralKeyEvent(suffix) {
  if (!/^[A-Za-z0-9_-]{1,4}$/.test(String(suffix))) return;
  enqueue('Mistral: API key ...' + suffix + ' rejected (HTTP 401).', null, null, false);
}

function modelEvent(ev) {
  try {
    const k = ev && ev.kind;
    if (k === 'fallback-won' || k === 'provider-won') rememberModelWon(ev, ev.model);
    else if (k === 'rescue') rememberModelWon(ev, ev.other);
    modelReport(ev || {}).catch(() => {});
  } catch (e) {}
}

const STATS_TZ_MS = 3 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const STATS_SAVE_DELAY_MS = 3000;
const SUMMARY_FIRST_CHECK_MS = 90 * 1000;
const SUMMARY_FIRE_DELAY_MS = 5000;
const STATS_MAX_EPS = 500;

const getDb = () => { try { return require('../core/db'); } catch (e) { return null; } };
const baghdadDay = (t = Date.now()) => new Date(t + STATS_TZ_MS).toISOString().slice(0, 10);
const emptyStats = day => ({ day, tracks: { ASS: 0, SRT: 0 }, eps: [], lines: 0, partial: 0, failed: 0, error: 0, src: {}, choke: 0, chokeBy: {}, fbwon: 0, rescue: 0, bothFailed: 0 });

let statsPromise = null;
let statsPromiseDay = '';
let statsDirty = null;
let statsTimer = null;

function statsFor(day) {
  if (statsPromise && statsPromiseDay === day) return statsPromise;
  statsPromiseDay = day;
  statsPromise = (async () => {
    let data = null;
    try { const db = getDb(); data = db ? await db.loadDoc('dailystats', day) : null; } catch (e) { data = null; }
    const base = emptyStats(day);
    if (data && typeof data === 'object') {
      Object.assign(base, data, { tracks: Object.assign(base.tracks, data.tracks || {}), src: Object.assign({}, data.src || {}), chokeBy: Object.assign({}, data.chokeBy || {}), eps: Array.isArray(data.eps) ? data.eps : [] });
    }
    return base;
  })();
  return statsPromise;
}

function flushStats() {
  statsTimer = null;
  const s = statsDirty;
  statsDirty = null;
  if (!s) return;
  try {
    const db = getDb();
    if (db) Promise.resolve(db.saveDoc('dailystats', s.day, s)).catch(() => {});
  } catch (e) {}
}

function statBump(fn) {
  if (!ENABLED) return;
  try {
    statsFor(baghdadDay()).then(s => {
      fn(s);
      if (statsDirty && statsDirty !== s) flushStats();
      statsDirty = s;
      if (!statsTimer) {
        statsTimer = setTimeout(flushStats, STATS_SAVE_DELAY_MS);
        if (statsTimer.unref) statsTimer.unref();
      }
    }).catch(() => {});
  } catch (e) {}
}

function statTrack(ev) {
  try {
    const kind = String(ev && ev.kind || '');
    statBump(s => {
      if (kind === 'done') {
        const k = ev.label === 'ARA-ASS' ? 'ASS' : 'SRT';
        s.tracks[k] = (s.tracks[k] || 0) + 1;
        s.lines += Number(ev.total) || 0;
        const id = String(ev.targetId || '');
        if (id && !s.eps.includes(id) && s.eps.length < STATS_MAX_EPS) s.eps.push(id);
        const name = siteOfUrl(ev.url).split(' ')[0] || 'مصدر';
        s.src[name] = (s.src[name] || 0) + 1;
      } else if (kind === 'partial') s.partial++;
      else if (kind === 'failed') s.failed++;
      else s.error++;
    });
  } catch (e) {}
}

function statModel(kind, model) {
  const field = { choke: 'choke', 'fallback-won': 'fbwon', rescue: 'rescue', 'both-failed': 'bothFailed', 'provider-rescue': 'rescue', 'provider-failed': 'bothFailed' }[kind];
  if (field) statBump(s => {
    s[field] = (s[field] || 0) + 1;
    if (kind === 'choke' && model) {
      const m = String(model).slice(0, 40);
      if (!s.chokeBy || typeof s.chokeBy !== 'object') s.chokeBy = {};
      s.chokeBy[m] = (s.chokeBy[m] || 0) + 1;
    }
  });
}

function summaryText(s) {
  const done = (s.tracks.ASS || 0) + (s.tracks.SRT || 0);
  const [, mm, dd] = String(s.day).split('-');
  const lines = [rtl('📊 ملخص يوم ' + latin(dd + '/' + mm))];
  lines.push(rtl('🎞 الحلقات: ' + s.eps.length + ' | التراكات المكتملة: ' + done + ' (' + latin('ASS ' + (s.tracks.ASS || 0) + ' · SRT ' + (s.tracks.SRT || 0)) + ')'));
  lines.push(rtl('📄 الأسطر: ' + (s.lines || 0)));
  lines.push(rtl('⚠️ جزئي: ' + s.partial + ' | ❌ فشل: ' + s.failed + ' | 💥 خطأ: ' + s.error));
  if (s.choke || s.bothFailed) {
    const by = Object.entries(s.chokeBy || {}).sort((a, b) => b[1] - a[1]).map(([m, c]) => latin(m) + ': ' + c).join(' · ');
    lines.push(rtl('🧠 اختناق الموديل: ' + s.choke + (by ? ' (' + by + ')' : '') + (s.bothFailed ? ' | فشل الموديلين: ' + s.bothFailed : '')));
  }
  const top = Object.entries(s.src || {}).sort((a, b) => b[1] - a[1]).slice(0, 4);
  if (top.length) lines.push(rtl('🏆 أكثر المصادر: ' + top.map(([n, c]) => latin(n) + ' (' + c + ')').join(' · ')));
  return lines.join('\n');
}

let lastSummaryDay = '';

async function sendDailySummary(day) {
  if (!ENABLED || !day || lastSummaryDay >= day) return;
  const db = getDb();
  let sent = null;
  try { sent = db ? await db.loadDoc('dailystats', '_sent') : null; } catch (e) { sent = null; }
  if (sent && sent.day && String(sent.day) >= day) { lastSummaryDay = String(sent.day); return; }
  let s = null;
  if (statsPromise && statsPromiseDay === day) s = await statsPromise;
  else {
    try { s = db ? await db.loadDoc('dailystats', day) : null; } catch (e) { s = null; }
  }
  lastSummaryDay = day;
  try { if (db) await db.saveDoc('dailystats', '_sent', { day }); } catch (e) {}
  if (!s || typeof s !== 'object') return;
  s = Object.assign(emptyStats(day), s, { tracks: Object.assign({ ASS: 0, SRT: 0 }, s.tracks || {}), src: s.src || {}, eps: Array.isArray(s.eps) ? s.eps : [] });
  const total = (s.tracks.ASS || 0) + (s.tracks.SRT || 0) + s.partial + s.failed + s.error + (s.choke || 0);
  if (!total) return;
  enqueue(summaryText(s), null, null, true);
}

function msToNextBaghdadMidnight() {
  const local = Date.now() + STATS_TZ_MS;
  return (Math.floor(local / DAY_MS) + 1) * DAY_MS - local;
}

function startDailySummary() {
  if (!ENABLED) return;
  const arm = () => {
    const t = setTimeout(() => {
      sendDailySummary(baghdadDay(Date.now() - 3600 * 1000)).catch(() => {}).finally(arm);
    }, msToNextBaghdadMidnight() + SUMMARY_FIRE_DELAY_MS);
    if (t.unref) t.unref();
  };
  const first = setTimeout(() => { sendDailySummary(baghdadDay(Date.now() - DAY_MS)).catch(() => {}); }, SUMMARY_FIRST_CHECK_MS);
  if (first.unref) first.unref();
  arm();
}

const SITE_ROWS = [['subdl', 'subdl'], ['subsource', 'subs'], ['opensubtitles', 'os'], ['oscom', 'com'], ['os_legacy', 'org'], ['wyzie', 'wyzie']];
function sourcesText({ title, imdbId, season, episode, fetched, kept, isPrefetch, abs }) {
  const has = season != null && episode != null && season !== '' && episode !== '';
  const id = imdbId + (has ? ':' + season + ':' + episode : '');
  const main = (title ? title + ' - ' : '') + id + (abs ? ' > 1:' + abs : '');
  const extras = [];
  if (isPrefetch) extras.push('bg');
  const tail = extras.length ? '| ' + extras.join(' | ') : '';
  const head = tail ? (main.length + tail.length > 46 ? main + '\n' + tail : main + ' ' + tail) : main;
  const cell = ([k, label]) => label + ' ' + (fetched[k] || 0) + '=' + (kept[k] || 0);
  const line = arr => arr.map(cell).join(' · ');
  return LRI + head + '\n' + line(SITE_ROWS.slice(0, 3)) + '\n' + line(SITE_ROWS.slice(3)) + PDI;
}
async function sourcesReport(info) {
  if (!ENABLED) return;
  let title = null;
  try { title = await titleOf(info.imdbId, info.type); } catch (e) {}
  let shown = info;
  try {
    const s = parseInt(info.season, 10);
    const e = parseInt(info.episode, 10);
    if (!info.abs && s === 1 && e > 1 && /^tt\d+$/.test(String(info.imdbId || ''))) {
      const d = await describeEpisode(info.imdbId + ':1:' + e);
      const m = d && d.alt && /^tt\d+:(\d+):(\d+)$/.exec(d.alt.id);
      if (m && parseInt(m[1], 10) > 1) shown = { ...info, season: parseInt(m[1], 10), episode: parseInt(m[2], 10), abs: e };
    }
  } catch (e) {}
  const txt = sourcesText({ ...shown, title });
  const has = shown.season != null && shown.episode != null && shown.season !== '' && shown.episode !== '';
  const idShown = String(shown.imdbId || '') + (has ? ':' + shown.season + ':' + shown.episode : '');
  const at = idShown ? txt.lastIndexOf(idShown) : -1;
  enqueue(txt, null, at >= 0 ? [{ type: 'code', offset: at, length: idShown.length }] : [], true);
}
function sourcesEvent(info) {
  try { sourcesReport(info).catch(() => {}); } catch (e) {}
}

function trackEvent(ev) {
  try {
    report(ev).catch(() => {});
  } catch (e) {}
}

if (ENABLED) {
  console.log('[إشعار] تيليغرام مفعّل ⟵ يصلك ملخص كل تراك يُصحَّح وتنبيهات المشاكل.');
  const t = setTimeout(() => enqueue(rtl('🟢 ' + latin('Nuvio AI') + ' اشتغل') + '\n' + rtl('🔔 إشعارات التصحيح مفعّلة'), null, null, true), 8000);
  if (t && t.unref) t.unref();
  startDailySummary();
} else {
  console.log('[إشعار] تيليغرام غير مفعّل (أحد المتغيرين غير موجود) ⟵ أكتفي بسطر الملخص في اللوغ.');
}

module.exports = { trackEvent, modelEvent, mistralKeyEvent, sourcesEvent, enabled: ENABLED, describeEpisode, siteOfUrl, titleOf, arSeconds, _t: { codeEntities, copyIdOf, sourcesText, sendDailySummary, summaryText, baghdadDay, msToNextBaghdadMidnight } };
