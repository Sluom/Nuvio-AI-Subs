'use strict';
const axios = require('axios');
const crypto = require('crypto');
const db = require('../core/db');
const srcpins = require('../core/srcpins');
const { CORRECTOR_REV, TRACKS_TAG, isMistralModel, geminiModelFor } = require('../ai/corrector');
let notify = null;
try { notify = require('./notify'); } catch (e) { notify = null; }
let filler = null;
try { filler = require('../meta/filler'); } catch (e) { filler = null; }
let shared = null;
try { shared = require('../ai/ai').shared; } catch (e) { shared = null; }
const settings = require('../core/settings');
const search = require('./tgsearch');
const external = require('./tgexternal');
const getter = require('./tgget');
const pinner = require('./tgpin');
const namesFix = require('./tgnames');
const { finds, latinDigits, clamp, maskKey, onFindCallback, onSmartCallback, IMAGE_MIMES, onImage, serpKeyCmd, onSerpKeyCmd, actorCmd, onActor, parseFind, parseEpisode, onFind, isPlainSearchText, parseQuery, cinemetaSearch, mergeResults, nameSim, foldText, osaDistance, jaroWinkler, trigramSim, extractJson, rankItems } = search;
const { seriesInfoFromTarget, bookKey } = require('../ai/name-book');

const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TG_CHAT = String(process.env.TELEGRAM_CHAT_ID || '').trim();
const ENABLED = !!(TG_TOKEN && TG_CHAT);
const API = 'https://api.telegram.org/bot';
const PORT = process.env.PORT || 7000;

const simkl = require('./simkl').createSimkl({ chat: TG_CHAT, send: tg });

const NS = 'adj';
const POLL_SEC = 25;
const ERR_LOG_GAP_MS = 10 * 60 * 1000;
const RLM = '‏';
const LRI = '⁦';
const PDI = '⁩';
const rtl = t => RLM + t;
const latin = t => LRI + t + PDI;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const scrub = s => {
  let out = String(s == null ? '' : s);
  if (TG_TOKEN) out = out.split(TG_TOKEN).join('***');
  return out;
};

const keyOf = d => [d.label, d.targetId, 'track' + d.trackNum].join('_') + (d.tracksTag || '');
const hashOf = key => crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 8);

let pendingClear = null;
let last = null;
let lastErrLogAt = 0;

function withTimeout(p, ms) {
  let t;
  const timer = new Promise(resolve => { t = setTimeout(() => resolve(undefined), ms); });
  return Promise.race([Promise.resolve(p).catch(() => undefined), timer]).finally(() => clearTimeout(t));
}

function noteTrack(d) {
  try {
    if (!ENABLED || !d || !d.targetId) return;
    const key = keyOf(d);
    if (last && last.key === key) return;
    last = { key, label: d.label, targetId: d.targetId, trackNum: d.trackNum, ext: d.ext, tracksTag: d.tracksTag || '' };
    Promise.resolve(db.saveDoc(NS, 'last', { d: last, at: Date.now() })).catch(() => {});
  } catch (e) {}
}

async function tg(method, body, timeoutMs, retry) {
  try {
    const r = await axios.post(API + TG_TOKEN + '/' + method, body, { timeout: timeoutMs || 10000 });
    return r && r.data && r.data.result;
  } catch (e) {
    const st = e && e.response && e.response.status;
    const data = e && e.response && e.response.data;
    if (retry !== false && st === 429) {
      const ra = Number(data && data.parameters && data.parameters.retry_after) || 2;
      await sleep(Math.min(10, ra) * 1000);
      return tg(method, body, timeoutMs, false);
    }
    const err = new Error(scrub((data && data.description) || (e && e.message)));
    err.status = st;
    throw err;
  }
}

function logErr(what, e) {
  const now = Date.now();
  if (now - lastErrLogAt < ERR_LOG_GAP_MS) return;
  lastErrLogAt = now;
  console.log('[بوت التحكم] ' + what + (e && e.status ? ' (HTTP ' + e.status + ')' : '') + ': ' + scrub(e && e.message) + ' ⟵ عمل الإضافة لم يتأثر.');
}

const answerCb = (cq, text) => tg('answerCallbackQuery', { callback_query_id: cq.id, text }).catch(() => {});
function codeIn(text, needles) {
  const out = [];
  for (const n of needles) {
    const s = String(n || '');
    const i = s ? text.lastIndexOf(s) : -1;
    if (i >= 0) out.push({ type: 'code', offset: i, length: s.length });
  }
  return out.sort((a, b) => a.offset - b.offset);
}

const editMsg = (msg, text, markup, entities) => (msg && msg.chat && msg.message_id)
  ? tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text, reply_markup: markup, ...(entities && entities.length ? { entities } : {}), disable_web_page_preview: true }).catch(() => {})
  : Promise.resolve();

const LABELS = ['ARA-SRT', 'ARA-ASS'];
const MAX_TRACK = 4;
const LINE_VERSION = 'ARB2';
const STEP_TIMEOUT_MS = 8000;

const memDrops = [];
function onDrop(fn) { if (typeof fn === 'function') memDrops.push(fn); }

async function idsOf(targetId) {
  const ids = [String(targetId)];
  try {
    const ep = notify && notify.describeEpisode ? await withTimeout(notify.describeEpisode(targetId), 6000) : null;
    if (ep && ep.alt && ep.alt.id && !ids.includes(ep.alt.id)) ids.push(ep.alt.id);
  } catch (e) {}
  return ids;
}

const trackKey = (label, id, n) => [label, id, 'track' + n].join('_') + '_' + CORRECTOR_REV + TRACKS_TAG;
const lineKey = (id, url) => LINE_VERSION + '_' + CORRECTOR_REV + '_' + id + '|' + url;

async function clearEpisode(targetId) {
  const ids = await idsOf(targetId);
  const res = { ids, corrected: 0, failed: 0 };
  const jobs = [];
  for (const id of ids) {
    for (const label of LABELS) {
      for (let n = 1; n <= MAX_TRACK; n++) {
        const key = trackKey(label, id, n);
        for (const fn of memDrops) { try { fn(key); } catch (e) {} }
        jobs.push(withTimeout(db.deleteDoc('job', key), STEP_TIMEOUT_MS));
      }
    }
  }
  for (const deleted of await Promise.all(jobs)) {
    if (typeof deleted !== 'number' || deleted < 0) res.failed++;
    else res.corrected += deleted;
  }
  return res;
}

async function clearTrack(targetId, ext, track, withLines) {
  const label = ext === 'ass' ? 'ARA-ASS' : 'ARA-SRT';
  const key = trackKey(label, targetId, track);
  for (const fn of memDrops) { try { fn(key); } catch (e) {} }
  const res = { tracks: 0, lines: 0, failed: 0 };
  const d = await withTimeout(db.deleteDoc('job', key), STEP_TIMEOUT_MS);
  if (typeof d !== 'number' || d < 0) res.failed++; else res.tracks += d;
  if (withLines) {
    const doc = await withTimeout(db.loadDoc('job', 'corr_pins_' + targetId + TRACKS_TAG), STEP_TIMEOUT_MS);
    const it = doc && Array.isArray(doc[ext]) ? doc[ext][track - 1] : null;
    if (it && it.url) {
      const lk = lineKey(targetId, String(it.url));
      try { if (shared && shared.getLineCache) shared.getLineCache(lk).clear(); } catch (e) {}
      const m = await withTimeout(db.deleteMap('line', lk), STEP_TIMEOUT_MS);
      if (typeof m !== 'number' || m < 0) res.failed++; else res.lines += m;
    }
  }
  return res;
}

async function headOf(id) {
  const isMovie = /^tt\d+$/.test(id);
  let title = null, ep = null;
  if (notify) {
    const a = notify.titleOf ? withTimeout(notify.titleOf(id, isMovie ? 'movie' : 'series'), 6000) : Promise.resolve(null);
    const b = (!isMovie && notify.describeEpisode) ? withTimeout(notify.describeEpisode(id), 6000) : Promise.resolve(null);
    [title, ep] = await Promise.all([a, b]);
  }
  const lines = [];
  lines.push(rtl('🎬 ' + latin(title || id)));
  const rq = parseRequest(id);
  if (!isMovie) lines.push(rtl('📺 ' + ((ep && ep.text) || (rq && rq.episode != null
    ? 'الموسم ' + rq.season + ' الحلقة ' + rq.episode : id))));
  return lines;
}

async function loadLast() {
  if (last) return last;
  const doc = await withTimeout(db.loadDoc(NS, 'last'), 3000);
  if (doc && doc.d && doc.d.targetId) {
    const d = doc.d;
    last = { key: keyOf(d), label: d.label, targetId: d.targetId, trackNum: d.trackNum, ext: d.ext, tracksTag: d.tracksTag || '' };
  }
  return last;
}

async function showClearPrompt(chatId, targetId, messageId) {
  pendingClear = null;
  const head = targetId ? await headOf(targetId) : [];
  const token = crypto.randomBytes(12).toString('hex');
  const text = [
    rtl(messageId ? '🗑 مسح ترجمة الحلقة المحددة' : '🗑 مسح ترجمة آخر حلقة'),
    ...head,
    ...(targetId ? [
      rtl('راح أمسح كل الترجمات المصحّحة المحفوظة لهذي الحلقة (SRT وASS).'),
      rtl('ملفات التراكات الأصلية وترتيبها وذاكرة الأسطر تبقى.')
    ] : [rtl('ما في حلقة شغّلتها بعد حتى أمسحها.')]),
    rtl('حتى تختار حلقة ثانية، ابعث معرّفها هنا، مثال: ' + latin('tt1234567:2:5'))
  ].join('\n');
  const buttons = [];
  if (targetId) buttons.push({ text: '✅ نعم، امسح', callback_data: 'cy:' + token });
  buttons.push({ text: 'إلغاء', callback_data: 'cn:' + token });
  const prompt = { chat_id: chatId, text, reply_markup: { inline_keyboard: [buttons] }, disable_web_page_preview: true };
  // Arm only the buttons Telegram has acknowledged displaying.
  const result = messageId
    ? await tg('editMessageText', { ...prompt, message_id: messageId })
    : await tg('sendMessage', prompt);
  if (result && result.message_id) {
    pendingClear = { chatId, messageId: result.message_id, token, targetId, head };
  }
}

async function sendAskClear(chatId) {
  pendingClear = null;
  const d = await loadLast();
  await showClearPrompt(chatId, d && d.targetId);
}

async function onClearCallback(cq) {
  const msg = cq.message;
  const m = /^(cy|cn):([0-9a-f]{24})$/.exec(String(cq.data || ''));
  const prompt = pendingClear;
  if (!m || !prompt || prompt.token !== m[2] || prompt.chatId !== msg.chat.id || prompt.messageId !== msg.message_id) {
    await answerCb(cq, 'هذا التأكيد قديم، استخدم الأزرار الحالية أو ابعث /clear من جديد');
    return;
  }
  if (m[1] === 'cy' && !prompt.targetId) {
    await answerCb(cq, 'ابعث معرّف الحلقة أولاً');
    return;
  }
  pendingClear = null;
  if (m[1] === 'cn') {
    await answerCb(cq, 'تم الإلغاء');
    await editMsg(msg, rtl('تم الإلغاء، ما انمسح شي.'));
    return;
  }
  await answerCb(cq, 'جاري المسح...');
  const r = await clearEpisode(prompt.targetId);
  console.log('[بوت التحكم] مسح الترجمات المصحّحة للحلقة ' + r.ids.join(' + ') + ': ' + r.corrected + (r.failed ? ' | ' + r.failed + ' خطوة فشلت' : ''));
  const out = [rtl('🗑 تم حذف ' + r.corrected + ' من الترجمات المصحّحة'), ...prompt.head];
  if (r.failed) out.push(rtl('⚠️ ' + r.failed + ' خطوة حذف فشلت (قاعدة البيانات ما ردّت)، جرّب مرة ثانية.'));
  await editMsg(msg, out.join('\n'));
}

let pendingOrder = null;
const orderAsks = new Map();

let pendingPurge = null;
let purgeAsk = null;
const BAGHDAD_OFFSET_MS = 3 * 3600 * 1000;
const PURGE_KINDS = {
  t: { name: 'ترجمات الحساب الأساسي', what: 'كاش الأسطر ونتائج التراكات المترجمة', statKey: 'primary' },
  k: { name: 'تراكات الحساب الثاني', what: 'ملفات التراكات الخام', statKey: 'tracks' }
};

function parsePurgeDates(text) {
  const t = latinDigits(String(text || '')).trim();
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s*(?:الى|إلى|to|[-–—>→])?\s*(\d{4})-(\d{1,2})-(\d{1,2}))?$/i.exec(t);
  if (!m) return null;
  const mk = (y, mo, d) => {
    const x = new Date(Date.UTC(+y, +mo - 1, +d));
    return x.getUTCFullYear() === +y && x.getUTCMonth() === +mo - 1 && x.getUTCDate() === +d ? x : null;
  };
  const a = mk(m[1], m[2], m[3]);
  const b = m[4] ? mk(m[4], m[5], m[6]) : a;
  if (!a || !b) return null;
  const from = a.getTime() - BAGHDAD_OFFSET_MS;
  const to = b.getTime() + 24 * 3600 * 1000 - BAGHDAD_OFFSET_MS;
  if (!(from < to)) return null;
  const f = x => x.toISOString().slice(0, 10);
  return { from: new Date(from), to: new Date(to), fromStr: f(a), toStr: f(b) };
}

async function askPurge(chatId) {
  pendingPurge = null; purgeAsk = null;
  await tg('sendMessage', {
    chat_id: chatId,
    text: [rtl('🧹 مسح بيانات بتاريخ'), rtl('اختر شنو تمسح (الباقي كله ما ينمس ويبقى حسب مدته):')].join('\n'),
    reply_markup: { inline_keyboard: [
      [{ text: '🗑 مسح ترجمات (الحساب الأساسي)', callback_data: 'pg:t' }],
      [{ text: '🗑 مسح تراكات (الحساب الثاني)', callback_data: 'pg:k' }],
      [{ text: 'إلغاء', callback_data: 'pg:n' }]
    ] }
  }).catch(() => {});
}

async function onPurgeDates(chatId, r) {
  const k = PURGE_KINDS[pendingPurge.kind];
  const kind = pendingPurge.kind;
  pendingPurge = null;
  const cnt = await db.purgeRange(kind === 'k' ? 'tracks' : 'translations', r.from, r.to, true);
  if (!cnt) {
    await tg('sendMessage', { chat_id: chatId, text: rtl('⚠️ ما قدرت أوصل لقاعدة البيانات، جرّب مرة ثانية.') }).catch(() => {});
    return;
  }
  const total = cnt.docs + cnt.maps;
  const range = r.fromStr === r.toStr ? r.fromStr : r.fromStr + ' ⟵ ' + r.toStr;
  if (!total) {
    await tg('sendMessage', { chat_id: chatId, text: rtl('ما لقيت شي يخص ' + k.name + ' بهذا التاريخ:') + '\n' + latin(range) }).catch(() => {});
    return;
  }
  purgeAsk = { kind, from: r.from, to: r.to, at: Date.now() };
  const lines = [rtl('⚠️ تأكيد المسح'), rtl('🗂 ' + k.name + ' (' + k.what + ')'), rtl('📅 ') + latin(range)];
  if (kind === 't') { lines.push(rtl('🎞 نتائج تراكات: ' + cnt.docs)); lines.push(rtl('📄 كاش أسطر: ' + cnt.maps)); }
  else lines.push(rtl('🎞 تراكات خام: ' + cnt.docs));
  lines.push(rtl('المسح ما له رجعة. متأكد؟'));
  await tg('sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: [[{ text: '✅ نعم، امسح', callback_data: 'pg:y' }, { text: 'إلغاء', callback_data: 'pg:n' }]] }
  }).catch(() => {});
}

async function onPurgeCallback(cq) {
  const m = /^pg:([tkywn])$/.exec(String(cq.data || ''));
  if (!m) { await answerCb(cq, 'خيار غير صالح'); return; }
  const op = m[1];
  if (op === 'w') { await answerCb(cq); await askPurge(cq.message.chat.id); return; }
  if (op === 'n') {
    pendingPurge = null; purgeAsk = null;
    await answerCb(cq, 'تم الإلغاء');
    await editMsg(cq.message, rtl('تم الإلغاء، ما انمسح شي.'));
    return;
  }
  if (op === 't' || op === 'k') {
    pendingPurge = { kind: op, at: Date.now() };
    purgeAsk = null;
    await answerCb(cq);
    await editMsg(cq.message, [rtl('🧹 ' + PURGE_KINDS[op].name), rtl('ابعث التاريخين (من ⟵ إلى) بهذا الشكل:'), latin('2026-10-01 2026-10-20'), rtl('أو تاريخ واحد لو تريد يوم واحد. التاريخ هو تاريخ آخر حفظ، بتوقيت بغداد.')].join('\n'), { inline_keyboard: [[{ text: 'إلغاء', callback_data: 'pg:n' }]] });
    return;
  }
  const a = purgeAsk;
  if (!a || Date.now() - a.at > PENDING_TTL_MS) { purgeAsk = null; await answerCb(cq, 'انتهت صلاحية الطلب، ابعث /purge من جديد'); return; }
  purgeAsk = null;
  await answerCb(cq, 'جاري المسح...');
  const k = PURGE_KINDS[a.kind];
  const before = await db.stats().catch(() => null);
  const r = await db.purgeRange(a.kind === 'k' ? 'tracks' : 'translations', a.from, a.to, false);
  if (!r) { await editMsg(cq.message, rtl('⚠️ فشل المسح (قاعدة البيانات ما ردّت)، جرّب مرة ثانية.')); return; }
  const after = await db.stats().catch(() => null);
  console.log('[بوت التحكم] مسح بالتاريخ (' + k.name + '): ' + r.docs + ' وثيقة، ' + r.maps + ' خريطة');
  const out = [rtl('🧹 تم المسح: ' + k.name)];
  if (a.kind === 't') { out.push(rtl('🎞 نتائج تراكات انمسحت: ' + r.docs)); out.push(rtl('📄 كاش أسطر انمسح: ' + r.maps)); }
  else out.push(rtl('🎞 تراكات خام انمسحت: ' + r.docs));
  const b = before && before[k.statKey], f = after && after[k.statKey];
  if (b && f) out.push(rtl('💾 الحجم: ' + Math.round(b.usedMB) + ' ⟵ ' + Math.round(f.usedMB) + ' ميغا (قد لا ينزل فوراً بحسب Atlas)'));
  await editMsg(cq.message, out.join('\n'));
}

async function clearOrder(targetId) {
  const ids = await idsOf(targetId);
  const res = { ids, pins: 0, tracks: 0, raws: 0, lists: 0, failed: 0 };
  const jobs = [];
  for (const id of ids) {
    const pinKey = 'corr_pins_' + id + TRACKS_TAG;
    for (const fn of memDrops) { try { fn(pinKey); } catch (e) {} }
    jobs.push(withTimeout(db.deleteDoc('job', pinKey), STEP_TIMEOUT_MS).then(r => ({ kind: 'pins', r })));
    for (const label of LABELS) {
      for (let n = 1; n <= MAX_TRACK; n++) {
        const key = trackKey(label, id, n);
        for (const fn of memDrops) { try { fn(key); } catch (e) {} }
        jobs.push(withTimeout(db.deleteDoc('job', key), STEP_TIMEOUT_MS).then(r => ({ kind: 'tracks', r })));
      }
    }
    for (const prefix of ['', 'ass_']) {
      for (let n = 1; n <= MAX_TRACK; n++) {
        const rawKey = prefix + id + '_track' + n + TRACKS_TAG;
        jobs.push(withTimeout(db.deleteDoc('rawsrt', rawKey), STEP_TIMEOUT_MS).then(r => ({ kind: 'raws', r })));
      }
    }
  }
  jobs.push(withTimeout(db.deleteLists(ids), STEP_TIMEOUT_MS).then(r => ({ kind: 'lists', r })));
  const done = await Promise.all(jobs);
  for (const x of done) {
    if (typeof x.r !== 'number' || x.r < 0) res.failed++;
    else if (x.r > 0) res[x.kind] += x.r;
  }
  return res;
}

async function askOrder(chatId) {
  pendingOrder = { at: Date.now() };
  const orderText = rtl('🧹 مسح ترتيب التراكات') + '\n' + rtl('ابعث الـ tt ورقم الموسم والحلقة، مثال: ' + latin('tt1234567:2:5')) + '\n' + rtl('(للفلم ابعث الـ tt بس)');
  await tg('sendMessage', {
    chat_id: chatId,
    text: orderText,
    entities: codeIn(orderText, ['tt1234567:2:5']),
    reply_markup: { inline_keyboard: [[{ text: 'إلغاء', callback_data: 'od:n:0' }]] }
  }).catch(() => {});
}

async function onOrderTarget(chatId, rq) {
  pendingOrder = null;
  const h = hashOf(rq.targetId + ':' + Date.now());
  orderAsks.set(h, { targetId: rq.targetId, at: Date.now() });
  if (orderAsks.size > 20) orderAsks.delete(orderAsks.keys().next().value);
  await tg('sendMessage', {
    chat_id: chatId,
    text: rtl('تأكيد مسح ترتيب التراكات لهذي الحلقة:') + '\n' + latin(rq.targetId) + '\n' + rtl('(تنمسح التراكات المثبتة + نتائجها + الملفات الأصلية المحفوظة + القائمة المحفوظة؛ كاش الأسطر يبقى)'),
    reply_markup: { inline_keyboard: [[{ text: '🧹 امسح الترتيب', callback_data: 'od:y:' + h }, { text: 'إلغاء', callback_data: 'od:n:' + h }]] }
  }).catch(() => {});
}

async function onOrderCallback(cq) {
  const m = /^od:([yn]):([0-9a-f]{8}|0)$/.exec(String(cq.data || ''));
  if (!m) { await answerCb(cq, 'خيار غير صالح'); return; }
  if (m[1] === 'n') {
    pendingOrder = null; orderAsks.delete(m[2]);
    await answerCb(cq, 'تم الإلغاء');
    await editMsg(cq.message, rtl('تم الإلغاء، ما انمسح شي.'));
    return;
  }
  const a = orderAsks.get(m[2]);
  if (!a || Date.now() - a.at > PENDING_TTL_MS) { orderAsks.delete(m[2]); await answerCb(cq, 'انتهت صلاحية الطلب، ابعث /order من جديد'); return; }
  orderAsks.delete(m[2]);
  await answerCb(cq, 'جاري المسح...');
  const r = await clearOrder(a.targetId);
  console.log('[بوت التحكم] مسح ترتيب التراكات ' + r.ids.join(' + ') + ': ' + r.pins + ' ترتيب، ' + r.tracks + ' تراك، ' + r.raws + ' ملف أصلي، ' + r.lists + ' قائمة' + (r.failed ? ' | ' + r.failed + ' خطوة فشلت' : ''));
  const out = [rtl('🧹 تم مسح ترتيب التراكات'), latin(a.targetId),
    rtl('📌 ترتيب انمسح: ' + r.pins),
    rtl('🎞 تراكات انمسحت: ' + r.tracks),
    rtl('📦 ملفات أصلية انمسحت: ' + r.raws),
    rtl('🗂 قوائم محفوظة انمسحت: ' + r.lists)];
  if (r.failed) out.push(rtl('⚠️ ' + r.failed + ' خطوة ما انمسحت (قاعدة البيانات ما ردّت)، جرّب مرة ثانية.'));
  else if (!r.pins && !r.tracks && !r.raws && !r.lists) out.push(rtl('ما كان في ترتيب محفوظ لهذي الحلقة.'));
  else out.push(rtl('أول مرة تشغّل الحلقة من Nuvio ينبني الترتيب من جديد.'));
  await editMsg(cq.message, out.join('\n'));
}

async function onRetryCallback(cq) {
  const m = /^rt:([mz]):([sa]):(\d+):(tt\d+(?::\d+:\d+)?)$/.exec(String(cq.data || ''));
  if (!m) { await answerCb(cq, 'زر غير صالح'); return; }
  const mode = m[1];
  const ext = m[2] === 'a' ? 'ass' : 'srt';
  const track = +m[3];
  const targetId = m[4];
  if (!ctx) await loadCtx();
  if (!ctx) { await answerCb(cq, 'افتح حلقة من Nuvio مرة وحدة أول'); return; }
  await answerCb(cq, 'جاري إعادة التجهيز...');
  const msg = cq.message;
  const edit = suffix => editMsg(msg, String((msg && msg.text) || '') + '\n' + suffix);
  const cleared = await clearTrack(targetId, ext, track, mode === 'z');
  const type = /^tt\d+$/.test(targetId) ? 'movie' : 'series';
  const tracks = await fetchTracks(type, targetId).catch(() => null);
  const t = tracks && tracks.find(x => x.ext === ext && x.track === track);
  if (!t) { await edit(rtl('⚠️ انمسح التراك، بس ما لقيت ' + ext.toUpperCase() + ' ' + track + ' بالقائمة. شغّله من Nuvio.')); return; }
  const started = await startPath(t.path, true);
  console.log('[إعادة تجهيز] ' + targetId + ' ' + ext.toUpperCase() + ' ' + track + (mode === 'z' ? ' (من الصفر)' : ' (الناقص فقط)') + (started === null ? ': تعذر البدء' : started ? ': بدأ' : ': جاهز') + (cleared.failed ? ' | خطوة مسح فشلت' : ''));
  if (started === null) { await edit(rtl('⚠️ تعذر بدء التجهيز، جرّب مرة ثانية.')); return; }
  await edit(rtl(started ? '🔁 بدأت إعادة التجهيز (' + (mode === 'z' ? 'من الصفر' : 'الناقص فقط') + ') ⏳ يوصلك إشعار لما يخلص.' : '✅ التراك جاهز، شغّله من Nuvio.'));
}

const LIST_TIMEOUT_MS = 120000;
const START_TIMEOUT_MS = 20000;
const MAX_REQS = 100;
const CTX_NS = 'tgctx';
const CTX_RESAVE_MS = 12 * 60 * 60 * 1000;

let ctx = null;
let ctxSavedRaw = '';
let ctxSavedAt = 0;
const reqs = new Map();

function saveCtx() {
  try {
    if (!ctx) return;
    if (ctx.rawConfig === ctxSavedRaw && Date.now() - ctxSavedAt < CTX_RESAVE_MS) return;
    ctxSavedRaw = ctx.rawConfig;
    ctxSavedAt = Date.now();
    Promise.resolve(db.saveDoc(CTX_NS, 'ctx', ctx)).catch(() => {});
  } catch (e) {}
}

async function loadCtx() {
  if (ctx) return ctx;
  try {
    const d = await db.loadDoc(CTX_NS, 'ctx');
    if (!ctx && d && d.rawConfig) {
      ctx = { rawConfig: String(d.rawConfig), host: d.host || '', proto: d.proto || 'https' };
      ctxSavedRaw = ctx.rawConfig;
      ctxSavedAt = Date.now();
      console.log('[طلب يدوي] تم استرجاع الإعدادات من قاعدة البيانات');
    }
  } catch (e) {}
  return ctx;
}

function noteContext(req) {
  try {
    if (req && req.headers && req.headers['x-nuvio-nonote']) return;
    const raw = req && req.params && req.params.config;
    if (!raw) return;
    ctx = {
      rawConfig: String(raw),
      host: (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '',
      proto: (req.headers && req.headers['x-forwarded-proto']) || 'https'
    };
    saveCtx();
  } catch (e) {}
}

function parseRequest(text) {
  const m = /^(tt\d{5,10})(?:\s*[:\s]\s*(\d{1,3})\s*[:\s]\s*(\d{1,4}))?$/i.exec(String(text || '').trim());
  if (!m) return null;
  const imdb = m[1].toLowerCase();
  return m[2] ? { imdb, season: +m[2], episode: +m[3], targetId: imdb + ':' + +m[2] + ':' + +m[3] } : { imdb, targetId: imdb };
}

async function fetchTracks(type, targetId, rawOverride, batch, mode) {
  const rawCfg = rawOverride || ctx.rawConfig;
  const path = (rawCfg ? '/' + encodeURIComponent(rawCfg) : '')
    + '/subtitles/' + type + '/' + encodeURIComponent(targetId).replace(/%3A/gi, ':') + '.json?bgq=1' + (batch ? '&batch=1' : '')
    + (mode === 'best' ? '&best=1' : mode === 'manual' ? '&manual=1' : '');
  const hdrs = { 'x-forwarded-host': ctx.host || ('127.0.0.1:' + PORT), 'x-forwarded-proto': ctx.proto };
  if (rawOverride) hdrs['x-nuvio-nonote'] = '1';
  const r = await axios.get('http://127.0.0.1:' + PORT + path, {
    headers: hdrs,
    timeout: batch || mode === 'manual' ? 240000 : LIST_TIMEOUT_MS, validateStatus: () => true
  });
  let data = r.data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = null; } }
  const subs = (r.status === 200 && data && Array.isArray(data.subtitles)) ? data.subtitles : null;
  if (!subs) return null;
  const out = [];
  if (Array.isArray(data.missingPins)) out.missingPins = data.missingPins.filter(kind => kind === 'srt' || kind === 'ass');
  for (const s of subs) {
    try {
      const u = new URL(s.url);
      const pm = /\/stream-ara\.(srt|ass)$/i.exec(u.pathname);
      if (!pm) continue;
      const site = (/^trans-(.+)-ara-(?:srt|ass)-\d+$/.exec(String(s.id || '')) || [])[1] || '';
      const ext = pm[1].toLowerCase();
      const track = Number(u.searchParams.get('track'));
      const targetId = u.searchParams.get('id');
      const id = parseRequest(targetId);
      out.push({ ext, track, site, pinned: s.pinned === true, path: u.pathname + u.search,
        source: String(s.source || '').toLowerCase(), name: String(s.rel || '').slice(0, mode === 'best' ? 1000 : 200),
        url: u.searchParams.get('url'), targetId: id?.targetId,
        epInfo: id && id.episode != null ? { season: id.season, episode: id.episode } : null });
    } catch (e) {}
  }
  out.sort((a, b) => (a.ext === b.ext ? a.track - b.track : a.ext === 'srt' ? -1 : 1));
  return out;
}

async function startPath(path, nopf) {
  try {
    const res = await axios.get('http://127.0.0.1:' + PORT + path + (nopf ? '&nopf=1' : ''), {
      headers: { 'x-forwarded-host': (ctx && ctx.host) || ('127.0.0.1:' + PORT), 'x-forwarded-proto': (ctx && ctx.proto) || 'https' },
      timeout: START_TIMEOUT_MS, validateStatus: () => true, responseType: 'text'
    });
    return /قيد التنفيذ/.test(String(res.data || ''));
  } catch (e) {
    return null;
  }
}

async function onRequest(chatId, rq, count) {
  const send = (text, codes) => tg('sendMessage', { chat_id: chatId, text, ...(codes && codes.length ? { entities: codeIn(text, codes) } : {}), disable_web_page_preview: true });
  try {
    const isEp = !!rq.season;
    if (count && !isEp) {
      await send(rtl('الدفعة للمسلسلات فقط، اكتب الموسم والحلقة مثل:') + '\n' + latin(rq.imdb + ':1:5'), [rq.imdb + ':1:5']);
      return;
    }
    const title = notify && notify.titleOf ? await notify.titleOf(rq.targetId, isEp ? 'series' : 'movie') : null;
    const type = isEp ? 'series' : 'movie';
    if (!title && !isEp && notify && notify.titleOf) {
      const sTitle = await notify.titleOf(rq.imdb, 'series');
      if (sTitle) {
        await send([rtl('🎬 ' + latin(sTitle) + ' ' + latin('(' + rq.imdb + ')')), rtl('هذا مسلسل، اكتب الموسم والحلقة مثل:'), latin(rq.imdb + ':1:5')].join('\n'), [rq.imdb + ':1:5']);
        return;
      }
    }
    if (!title) {
      await send(rtl('❌ ما لقيت عمل بهذا الرقم ') + latin(rq.imdb) + '\n' + rtl('تأكد من الرقم وجرّب مرة ثانية.'));
      return;
    }
    if (!ctx) await loadCtx();
    if (!ctx) {
      await send([rtl('🎬 ' + latin(title) + ' ' + latin('(' + rq.imdb + ')')),
        rtl('الرقم صحيح، بس ما عندي إعداداتك بالذاكرة (السيرفر تو اشتغل).'),
        rtl('افتح أي حلقة من Nuvio مرة وحدة وبعدها ارجع ابعث الرقم.')].join('\n'));
      return;
    }
    let allMode = '';
    if (count === 'ALL') {
      const plan = await allBatchPlan(rq);
      if (plan.error) { await send(rtl(plan.error)); return; }
      count = plan.count;
      allMode = plan.mode;
    }
    const wait = await send(rtl('🔎 جاري جلب التراكات لـ ' + latin(title) + '... (جودة التجهيز بالخلفية، قد ياخذ حتى دقيقة)'));
    const tracks = await fetchTracks(type, rq.targetId, undefined, !!count, count ? undefined : 'manual');
    const head = [rtl('🎬 ' + latin(title) + ' ' + latin('(' + rq.imdb + ')'))];
    if (isEp) {
      let ep = null;
      try { ep = notify && notify.describeEpisode ? await notify.describeEpisode(rq.targetId) : null; } catch (e) { ep = null; }
      head.push(rtl('📺 ' + ((ep && ep.text) || ('الموسم ' + rq.season + ' الحلقة ' + rq.episode))));
    }
    const mid = wait && wait.message_id;
    const finish = (text, markup) => mid
      ? tg('editMessageText', { chat_id: chatId, message_id: mid, text, reply_markup: markup, disable_web_page_preview: true })
      : tg('sendMessage', { chat_id: chatId, text, reply_markup: markup, disable_web_page_preview: true });
    if (!tracks) { await finish(head.concat(rtl('⚠️ تعذر جلب قائمة التراكات، جرّب بعد شوي.')).join('\n')); return; }
    if (tracks.missingPins?.length) head.push(rtl('⚠️ ما ظهر المصدر المثبّت لـ ' + latin(tracks.missingPins.join(' / ').toUpperCase()) + ' بعد المحاولات.'));
    if (!tracks.length) { await finish(head.concat(rtl('ما لقيت تراكات عربية لهذا العمل.')).join('\n')); return; }
    const h = crypto.createHash('sha1').update(rq.targetId + ':' + Date.now()).digest('hex').slice(0, 8);
    reqs.set(h, { targetId: rq.targetId, head, tracks, allMode, count: count || 0, model: '', gapMin: 0, lineIdx: -1 });
    while (reqs.size > MAX_REQS) reqs.delete(reqs.keys().next().value);
    const rows = trackRows(h, reqs.get(h));
    if (count) { reqs.get(h).lineIdx = head.length; head.push(rtl(batchLineText(count, 0, allMode))); }
    await finish(head.concat(rtl(count ? BATCH_PICK_TEXT : 'اختر التراك اللي تريد تجهزه:')).join('\n'), { inline_keyboard: rows });
  } catch (e) {
    try { await send(rtl('⚠️ صار خطأ أثناء الطلب، جرّب مرة ثانية.')); } catch (e2) {}
  }
}

const BATCH_MODELS = [
  { code: 'd', model: '', label: 'الافتراضي' },
  { code: '1', model: 'gemini-3.1-flash-lite', label: '3.1 لايت' },
  { code: '5', model: 'gemini-3.5-flash-lite', label: '3.5 لايت' },
  { code: 'm', model: 'mistral', label: 'Mistral' }
];

function trackRows(h, r) {
  const rows = [];
  for (const ext of ['srt', 'ass']) {
    const row = r.tracks.map((t, i) => ({ t, i })).filter(x => x.t.ext === ext).map(x => ({
      text: ext.toUpperCase() + ' ' + x.t.track + (x.t.site ? ' · ' + x.t.site : '') + (x.t.pinned ? ' 📌' : ''),
      callback_data: 'go:' + h + ':' + x.i
    }));
    for (let k = 0; k < row.length; k += 2) rows.push(row.slice(k, k + 2));
  }
  if (r.count) {
    const models = BATCH_MODELS.map(m => ({ text: ((r.model || '') === m.model ? '✅ ' : '') + '🧠 ' + m.label, callback_data: 'bm:' + h + ':' + m.code }));
    rows.push(models.slice(0, 2), models.slice(2));
  }
  if (r.count) rows.push(GAP_CHOICES_MIN.map(min => ({ text: (gapMinOf(r.count, r.gapMin) === min ? '✅ ' : '') + '⏱ ' + min + ' دقائق', callback_data: 'bg:' + h + ':' + min })));
  return rows;
}

async function onModelCallback(cq) {
  const m = /^bm:([0-9a-f]{8}):([d15m])$/.exec(String(cq.data || ''));
  const r = m && reqs.get(m[1]);
  const opt = m && BATCH_MODELS.find(x => x.code === m[2]);
  if (!r || !opt || !r.count) { await answerCb(cq, 'انتهت صلاحية هذي القائمة، ابعث الرقم من جديد'); return; }
  r.model = opt.model;
  await answerCb(cq, 'الموديل: ' + opt.label);
  await editMsg(cq.message, String((cq.message && cq.message.text) || ''), { inline_keyboard: trackRows(m[1], r) });
}

async function onGapCallback(cq) {
  const m = /^bg:([0-9a-f]{8}):(5|10)$/.exec(String(cq.data || ''));
  const r = m && reqs.get(m[1]);
  if (!r || !r.count) { await answerCb(cq, 'انتهت صلاحية هذي القائمة، ابعث الرقم من جديد'); return; }
  r.gapMin = +m[2];
  await answerCb(cq, 'الفاصل: ' + r.gapMin + ' دقائق');
  if (r.lineIdx >= 0 && r.head[r.lineIdx] !== undefined) r.head[r.lineIdx] = rtl(batchLineText(r.count, r.gapMin, r.allMode));
  await editMsg(cq.message, r.head.concat(rtl(BATCH_PICK_TEXT)).join('\n'), { inline_keyboard: trackRows(m[1], r) });
}

function configWithModel(raw, model) {
  try {
    let d;
    try { d = JSON.parse(decodeURIComponent(raw)); } catch (e) { d = JSON.parse(raw); }
    if (!d || typeof d !== 'object') return null;
    d.batchCorrectorModel = model;
    return JSON.stringify(d);
  } catch (e) { return null; }
}

function swapPathConfig(path, newRaw) {
  try {
    if (!ctx || !ctx.rawConfig || path[0] !== '/') return null;
    const i = path.indexOf('/', 1);
    if (i < 0 || decodeURIComponent(path.slice(1, i)) !== ctx.rawConfig) return null;
    return '/' + encodeURIComponent(newRaw) + path.slice(i);
  } catch (e) { return null; }
}

async function onGoCallback(cq) {
  const m = /^go:([0-9a-f]{8}):(\d+)$/.exec(String(cq.data || ''));
  const r = m && reqs.get(m[1]);
  const t = r && r.tracks[+m[2]];
  if (!t) { await answerCb(cq, 'انتهت صلاحية هذي القائمة، ابعث الرقم من جديد'); return; }
  if (!ctx) await loadCtx();
  if (!ctx) { await answerCb(cq, 'افتح حلقة من Nuvio مرة وحدة أول'); return; }
  const label = t.ext.toUpperCase() + ' تراك ' + t.track;
  if (r.count) {
    await answerCb(cq, 'بدأت الدفعة');
    reqs.delete(m[1]);
    const opt = BATCH_MODELS.find(x => x.model === (r.model || ''));
    const head = r.model ? r.head.concat(rtl('🧠 الموديل: ' + latin(opt ? opt.label : r.model))) : r.head;
    await startBatch({ chat: cq.message && cq.message.chat, messageId: cq.message && cq.message.message_id, targetId: r.targetId, head, track: t, count: r.count, allMode: r.allMode, model: r.model || '', gapMs: r.gapMin ? r.gapMin * 60000 : 0 });
    return;
  }
  const started = await startPath(t.path, true);
  if (started === null) {
    await answerCb(cq, 'تعذر بدء التجهيز، جرّب مرة ثانية');
    return;
  }
  console.log('[طلب يدوي] ' + r.targetId + ' ' + label + (started ? ': بدأ التجهيز' : ': جاهز أصلاً'));
  await answerCb(cq, started ? 'بدأ التجهيز ⏳' : 'هذا التراك جاهز أصلاً ✅');
  const status = started
    ? rtl('⏳ بدأ تجهيز ' + label + ' — يوصلك إشعار لما يخلص.')
    : rtl('✅ ' + label + ' جاهز أصلاً، شغّله من Nuvio.');
  await editMsg(cq.message, r.head.concat(status, rtl('تقدر تضغط تراك ثاني.')).join('\n'), cq.message && cq.message.reply_markup);
}

const COUNTS = [4, 6, 8, 10, 'ALL'];
const ABSOLUTE_BATCH_LIMIT = 50;
const GAP_SMALL_MS = 5 * 60 * 1000;
const GAP_BIG_MS = 10 * 60 * 1000;
function batchGapMs(count) { return (count || 0) <= 4 ? GAP_SMALL_MS : GAP_BIG_MS; }
const GAP_CHOICES_MIN = [5, 10];
const gapMinOf = (count, chosen) => chosen || (batchGapMs(count) / 60000);
function batchLineText(count, chosen, allMode) {
  const boundary = allMode === 'absolute' ? 'بالترقيم المطلق' : 'تتوقف بنهاية الموسم';
  return '📦 دفعة: ' + count + ' حلقات (حلقة كل ' + gapMinOf(count, chosen) + ' دقائق، ' + boundary + ')';
}
const BATCH_PICK_TEXT = 'اختر التراك لبدء الدفعة (الموديل والفاصل من الأزرار تحت):';
const READY_GAP_MS = 3000;
const BATCH_LIST_RETRIES = 2;
const BATCH_LIST_RETRY_MS = 60 * 1000;
const BATCH_SKIP_GAP_MS = 15 * 1000;
const BATCH_MAX_SKIPS = 3;
const BATCH_NOTES_MAX = 12;
const PENDING_TTL_MS = 10 * 60 * 1000;
const META_TTL_MS = 6 * 3600 * 1000;

let pendingCount = null;
let activeBatch = null;
const metaCache = new Map();

function takeCount() {
  const p = pendingCount;
  pendingCount = null;
  return p && Date.now() - p.at < PENDING_TTL_MS ? p.n : 0;
}

async function askCount(chatId) {
  await tg('sendMessage', {
    chat_id: chatId,
    text: rtl('📦 تجهيز دفعة حلقات') + '\n' + rtl('اختر عدد الحلقات (تحسب الحلقة اللي تبدأ منها):'),
    reply_markup: { inline_keyboard: [COUNTS.map(n => ({ text: String(n), callback_data: 'bn:' + n })), [{ text: 'إلغاء', callback_data: 'bn:0' }]] }
  });
}

async function onCountCallback(cq) {
  const value = String(cq.data || '').slice(3);
  const n = COUNTS.find(option => String(option) === value);
  if (value === '0') { pendingCount = null; await answerCb(cq, 'تم الإلغاء'); await editMsg(cq.message, rtl('تم إلغاء الدفعة.')); return; }
  if (!n) { await answerCb(cq, 'خيار غير صالح'); return; }
  pendingCount = { n, at: Date.now() };
  const label = n === 'ALL' ? 'ALL — إلى نهاية الموسم، أو حتى 50 حلقة بالترقيم المطلق' : n + ' حلقات';
  await answerCb(cq, 'تمام: ' + label);
  const batchAsk = [rtl('📦 دفعة: ' + label), rtl('الآن ابعث رقم العمل مع الموسم والحلقة اللي تبدأ منها، مثل:'), latin('tt0409591:1:5')].join('\n');
  await editMsg(cq.message, batchAsk, undefined, codeIn(batchAsk, ['tt0409591:1:5']));
}

const NAMES_AR_RE = /^[ء-ٰٟ-ۓ]+(?: [ء-ٰٟ-ۓ]+){0,2}$/;
const NAMES_MAX_PINS = 300;
const NAMES_AUTO_SHOW = 15;
const NAMES_SERIES_PREFIX = 'ARB2_snames_';
let namesCur = null;
let pendingNames = null;

const namesSidOf = tok => {
  const t = String(tok || '').trim();
  if (/^tt\d+$/i.test(t)) return t.toLowerCase();
  if (/^kitsu:\d+$/i.test(t)) return t.toLowerCase();
  return null;
};

async function loadNamePins(sid) {
  const r = await withTimeout(db.loadPins(sid), 4000).catch(() => null);
  const v = r && r.ok && r.value && typeof r.value === 'object' ? r.value : {};
  const clean = a => (Array.isArray(a) ? a.filter(x => typeof x === 'string' && x) : []);
  const rules = Array.isArray(v.r) ? v.r.filter(x => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string' && x[0] && x[1]).map(x => [x[0], x[1]]) : [];
  return { p: clean(v.p), c: clean(v.c), blocked: clean(v.blocked), r: rules, ok: !!(r && r.ok) };
}

async function listAutoNames(sid, pinned) {
  const out = { p: [], c: [] };
  try {
    const stored = await withTimeout(db.loadMap('names', NAMES_SERIES_PREFIX + sid), 4000);
    const raw = stored && stored.has(1) ? JSON.parse(stored.get(1)) : null;
    if (!raw || typeof raw !== 'object') return out;
    const rows = [];
    for (const [k, rec] of Object.entries(raw)) {
      if (k === '~' || !rec || typeof rec !== 'object' || pinned.has(k)) continue;
      const codes = Object.values(rec).filter(n => Number.isInteger(n));
      if (codes.length < 2) continue;
      const persons = codes.filter(n => n & 1).length;
      rows.push({ k, n: codes.length, kind: persons * 2 >= codes.length ? 'p' : 'c' });
    }
    rows.sort((a, b) => b.n - a.n);
    for (const r of rows) if (out[r.kind].length < NAMES_AUTO_SHOW) out[r.kind].push(r.k);
  } catch (e) {}
  return out;
}

const namesKeyboard = sid => ({ inline_keyboard: [
  [{ text: '➕ اسم شخص', callback_data: 'nm:p:' + sid }, { text: '➕ مكان / منظمة', callback_data: 'nm:c:' + sid }],
  [{ text: '🗑 شيل التنصيص والأقواس', callback_data: 'nm:d:' + sid }, { text: '↩ رجّع كلمة للتلقائي', callback_data: 'nm:a:' + sid }],
  [{ text: '↩️ تراجع عن آخر تطبيق', callback_data: 'nf:undo:' + sid }],
  [{ text: '🔄 غيّر المسلسل', callback_data: 'nm:s:' + sid }]
] });

function namesPreview(words) {
  const shown = [];
  let size = 0;
  for (const w of words) {
    if (size + w.length > 400) break;
    shown.push(w);
    size += w.length + 3;
  }
  return shown.join(' · ') + (shown.length < words.length ? ' … (+' + (words.length - shown.length) + ')' : '');
}
async function namesViewText(sid, head) {
  const pins = await loadNamePins(sid);
  let title = null;
  try { title = notify && notify.titleOf ? await withTimeout(notify.titleOf(sid, 'series'), 6000) : null; } catch (e) { title = null; }
  const lines = [];
  if (head && head.length) lines.push(...head, '');
  lines.push(rtl('📖 أسماء المسلسل'));
  lines.push(rtl(title ? latin(title) + ' ' + latin('(' + sid + ')') : latin(sid)));
  lines.push('');
  lines.push(rtl('🔒 المثبّتة (تنطبق من الحلقة الجاية):'));
  lines.push(rtl('👤 الأسماء: ' + (pins.p.length ? namesPreview(pins.p) : '—')));
  lines.push(rtl('📍 الأماكن والمنظمات: ' + (pins.c.length ? namesPreview(pins.c) : '—')));
  if (pins.blocked.length) lines.push(rtl('🚫 بدون تنصيص أو أقواس: ' + namesPreview(pins.blocked)));
  if (pins.r.length) lines.push(rtl('🔁 تبديلات: ' + namesPreview(pins.r.map(x => x[0] + ' ⟵ ' + x[1]))));
  const auto = await listAutoNames(sid, new Set([...pins.p, ...pins.c, ...pins.blocked, 'بين'].map(bookKey)));
  if (auto.p.length || auto.c.length) {
    lines.push('');
    lines.push(rtl('🤖 المكتشفة تلقائياً من الحلقات:'));
    if (auto.p.length) lines.push(rtl('👤 ' + namesPreview(auto.p)));
    if (auto.c.length) lines.push(rtl('📍 ' + namesPreview(auto.c)));
  }
  lines.push('');
  lines.push(rtl('اختَر الإجراء وابعث الكلمة (ينطبق على التراكات اللي تنصحّح بعدها).'));
  lines.push(rtl('اكتب أمرك باللهجة أو بالفصحى حتى يطبق على المخزّن والحلقات الجاية. مثال:\n• امسح التنصيص من الرابع (أو شيل، احذف، أزل)\n• نصّص تشوجي، أو ضع تشوجي بين تنصيص\n• خلي تقويس لكلمة كونوها، أو استبدل تنصيص كلمة كونوها بتقويسها\n• غيّر قرية الورق لكونوها، أو استبدل قرية الورق بكونوها\nزر التراجع يرجّع آخر أمر نصّي لهذا المسلسل.'));
  return { text: lines.join('\n'), pins };
}

async function sendNamesView(chatId, sid, head) {
  namesCur = { sid, at: Date.now() };
  const v = await namesViewText(sid, head);
  await tg('sendMessage', { chat_id: chatId, text: v.text, reply_markup: namesKeyboard(sid), disable_web_page_preview: true }).catch(() => {});
}

async function onNamesCmd(chatId, arg) {
  pendingNames = null;
  let sid = null;
  const tok = String(arg || '').trim().split(/\s+/)[0];
  if (tok) {
    sid = namesSidOf(tok);
    if (!sid) {
      const namesEx1 = rtl('اكتب الأمر مع معرّف المسلسل، مثال:') + '\n' + latin('/names tt0409591');
      await tg('sendMessage', { chat_id: chatId, text: namesEx1, entities: codeIn(namesEx1, ['/names tt0409591']) }).catch(() => {});
      return;
    }
  } else {
    const d = await loadLast();
    const info = d && seriesInfoFromTarget(d.targetId);
    if (!info) {
      const namesEx2 = rtl(d ? 'آخر عمل اشتغلت عليه فلم، والأسماء المثبّتة للمسلسلات فقط.' : 'ما في مسلسل شغّلته بعد.') + '\n' + rtl('ابعث معرّف المسلسل مع الأمر، مثال:') + '\n' + latin('/names tt0409591');
      await tg('sendMessage', { chat_id: chatId, text: namesEx2, entities: codeIn(namesEx2, ['/names tt0409591']) }).catch(() => {});
      return;
    }
    sid = info.seriesId;
  }
  await sendNamesView(chatId, sid);
}

async function namesAsk(cq, mode) {
  if (mode === 's') {
    pendingNames = { mode, at: Date.now() };
    const namesAsk1 = [rtl('🔄 ابعث معرّف المسلسل:'), latin('tt0409591'), rtl('أو لمسلسلات kitsu:'), latin('kitsu:123')].join('\n');
    await editMsg(cq.message, namesAsk1, { inline_keyboard: [[{ text: 'إلغاء', callback_data: 'nm:n' }]] }, codeIn(namesAsk1, ['tt0409591', 'kitsu:123']));
    return;
  }
  if (!namesCur) { await answerCb(cq, 'ابعث /names من جديد'); return; }
  pendingNames = { mode, sid: namesCur.sid, at: Date.now() };
  const what = {
    p: '👤 ابعث اسم الشخص', c: '📍 ابعث اسم المكان أو المنظمة',
    d: '🗑 اكتب الكلمة اللي تريدها بدون تنصيص أو أقواس، حتى لو مو موجودة بالقائمة.',
    a: '↩ اكتب الكلمة حتى تلغي تثبيتها أو منعها وترجع للتعامل التلقائي.'
  }[mode];
  await editMsg(cq.message, [rtl(what), rtl('(ممكن أكثر من واحد، كل اسم بسطر)'), rtl('عربي فقط، لحد 3 كلمات للاسم الواحد.')].join('\n'), { inline_keyboard: [[{ text: 'إلغاء', callback_data: 'nm:n' }]] });
}

async function onNamesCallback(cq) {
  const data = String(cq.data || '');
  const m = /^nm:([pcdasnb])(?::(tt\d+|kitsu:\d+))?$/i.exec(data);
  const oldDelete = /^nm:x:[pc]:\d+$/.test(data);
  if (!m && !oldDelete) { await answerCb(cq, 'خيار غير صالح'); return; }
  const op = oldDelete ? 'a' : m[1];
  if (m && m[2]) namesCur = { sid: namesSidOf(m[2]), at: Date.now() };
  await answerCb(cq);
  if (op === 'n') { pendingNames = null; await editMsg(cq.message, rtl('تم الإلغاء.')); return; }
  if (op !== 'b') { await namesAsk(cq, op); return; }
  pendingNames = null;
  if (!namesCur) { await editMsg(cq.message, rtl('ابعث /names من جديد.')); return; }
  const v = await namesViewText(namesCur.sid);
  await editMsg(cq.message, v.text, namesKeyboard(namesCur.sid));
}

async function onNamesText(chatId, text) {
  const pn = pendingNames;
  if (!pn) return false;
  if (pn.mode === 's') {
    const sid = namesSidOf(String(text).trim().split(/\s+/)[0]);
    pendingNames = null;
    if (!sid) return false;
    await sendNamesView(chatId, sid);
    return true;
  }
  if (!/[ء-ي]/.test(String(text))) { pendingNames = null; return false; }
  const kind = pn.mode;
  const pins = await loadNamePins(pn.sid);
  if (!pins.ok) {
    await tg('sendMessage', { chat_id: chatId, text: rtl('⚠️ ما قدرت أقرأ الأسماء المثبّتة (قاعدة البيانات ما ردّت)، جرّب مرة ثانية.') }).catch(() => {});
    return true;
  }
  const changed = [], bad = [];
  const groups = ['p', 'c', 'blocked'];
  const target = kind === 'd' ? 'blocked' : kind;
  for (const raw of latinDigits(String(text)).split(/\r?\n/)) {
    const w = raw.replace(/["'“”«»()\[\]]/g, '').replace(/[ً-ٰٟـ]/g, '').replace(/\s+/g, ' ').trim();
    if (!w) continue;
    if (!NAMES_AR_RE.test(w) || bookKey(w).replace(/ /g, '').length < (kind === 'd' || kind === 'a' ? 1 : 2)) { bad.push(raw.trim()); continue; }
    const key = bookKey(w);
    let updated = false;
    for (const g of groups) {
      if (g === target) continue;
      const kept = pins[g].filter(x => bookKey(x) !== key);
      if (kept.length < pins[g].length) { pins[g] = kept; updated = true; }
    }
    if (kind !== 'a' && !pins[target].some(x => bookKey(x) === key)) {
      pins[target].push(w);
      updated = true;
    }
    if (updated) changed.push(w);
  }
  if (pins.p.length + pins.c.length > NAMES_MAX_PINS || pins.blocked.length > NAMES_MAX_PINS) {
    await tg('sendMessage', { chat_id: chatId, text: rtl('وصلت الحد الأعلى لهالقائمة (' + NAMES_MAX_PINS + ').') }).catch(() => {});
    return true;
  }
  const head = [];
  if (changed.length) {
    const ok = await db.savePins(pn.sid, { p: pins.p, c: pins.c, blocked: pins.blocked, r: pins.r });
    if (!ok) {
      await tg('sendMessage', { chat_id: chatId, text: rtl('تعذّر حفظ التعديل، جرّب مرة ثانية.') }).catch(() => {});
      return true;
    }
    const note = kind === 'd' ? 'راح ينشال تنصيص وتقويس' : kind === 'a' ? 'رجع للتعامل التلقائي' : 'تثبّت للحلقات القادمة';
    head.push(rtl('✅ ' + note + ' — ' + namesPreview(changed)));
  } else if (!bad.length) {
    head.push(rtl('هذي الكلمات على الإعداد المطلوب أصلاً.'));
  }
  if (bad.length) head.push(rtl('تجاهلت (عربي فقط، لحد 3 كلمات): ' + namesPreview(bad)));
  pendingNames = null;
  await sendNamesView(chatId, pn.sid, head);
  return true;
}

async function getMeta(imdb) {
  const hit = metaCache.get(imdb);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit.v;
  try {
    const res = await axios.get('https://v3-cinemeta.strem.io/meta/series/' + imdb + '.json', { timeout: 5000 });
    const videos = (res.data && res.data.meta && Array.isArray(res.data.meta.videos)) ? res.data.meta.videos : [];
    const all = new Map();
    const aired = new Map();
    const now = Date.now();
    for (const v of videos) {
      const s = parseInt(v.season, 10);
      const e = parseInt(v.episode != null ? v.episode : v.number, 10);
      if (!(s > 0) || !(e > 0)) continue;
      if (e > (all.get(s) || 0)) all.set(s, e);
      const t = v.released ? Date.parse(v.released) : NaN;
      if ((isNaN(t) || t <= now) && e > (aired.get(s) || 0)) aired.set(s, e);
    }
    const v = all.size ? { all, aired, title: res.data.meta.name } : null;
    if (v) metaCache.set(imdb, { v, at: Date.now() });
    return v;
  } catch (e) {
    return null;
  }
}

async function allBatchPlan({ imdb, season, episode }) {
  const meta = await getMeta(imdb);
  if (!meta?.all.has(season)) return { error: '⚠️ تعذّر تحديد نهاية الموسم. جرّب مرة ثانية أو اختر دفعة بعدد محدد.' };
  let end = meta.aired.get(season) || 0;
  const absolute = season === 1 && episode > meta.all.get(1);
  if (absolute) {
    end = 0;
    for (const s of [...meta.all.keys()].sort((a, b) => a - b)) {
      const aired = meta.aired.get(s) || 0;
      end += aired;
      if (aired < meta.all.get(s)) break;
    }
  }
  if (episode < 1 || episode > end) return { error: '⚠️ حلقة البداية خارج نطاق الحلقات المتوفرة.' };
  const remaining = end - episode + 1;
  return absolute ? { count: Math.min(remaining, ABSOLUTE_BATCH_LIMIT), mode: 'absolute' }
    : { count: remaining, mode: 'season' };
}

async function leftInSeason(targetId) {
  const m = /^(tt\d+):(\d+):(\d+)$/.exec(String(targetId));
  if (!m) return Infinity;
  const meta = await getMeta(m[1]);
  if (!meta) return Infinity;
  let season = +m[2];
  let ep = +m[3];
  const size = s => meta.all.get(s) || 0;
  if (season === 1 && ep > size(1) && meta.all.size > 1) {
    let cum = 0;
    let found = false;
    for (const k of [...meta.all.keys()].sort((a, b) => a - b)) {
      if (ep <= cum + size(k)) { season = k; ep = ep - cum; found = true; break; }
      cum += size(k);
    }
    if (!found) return Infinity;
  }
  if (!meta.all.has(season) || ep > size(season)) return Infinity;
  return Math.max(0, (meta.aired.get(season) || 0) - ep);
}

const arCount = (n, one, two, few, many) => (n === 1 ? one : n === 2 ? two : n >= 3 && n <= 10 ? n + ' ' + few : n + ' ' + many);

async function nextOf(cur, left) {
  if (!(left >= 1)) return { end: 'انتهت حلقات الموسم المتوفرة' };
  const m = /^(tt\d+):(\d+):(\d+)$/.exec(String(cur));
  const season = +m[2];
  const ep = +m[3];
  let id = m[1] + ':' + season + ':' + (ep + 1);
  let consumed = 1;
  let skipped = 0;
  let from = '';
  let to = '';
  if (filler && filler.skipFillerAhead) {
    try {
      const sk = await filler.skipFillerAhead(cur, null, null, true);
      if (sk && sk.allFiller) return { end: 'باقي الموسم حشو، توقفت حتى ما أحرق مفاتيح' };
      const sm = sk && sk.targetId ? /^(tt\d+):(\d+):(\d+)$/.exec(sk.targetId) : null;
      if (sm) {
        const delta = +sm[3] - ep;
        if (+sm[2] !== season || delta > left) return { end: 'باقي الموسم حشو، توقفت حتى ما أحرق مفاتيح' };
        id = sk.targetId;
        consumed = delta;
        skipped = sk.skipped || (delta - 1);
        from = sk.from || '';
        to = sk.to || '';
      }
    } catch (e) {}
  }
  return { id, consumed, skipped, from, to };
}

function sleepFor(b, ms) {
  return new Promise(resolve => {
    b.wake = resolve;
    b.timer = setTimeout(resolve, Math.max(0, ms));
  }).finally(() => { b.wake = null; b.timer = null; });
}

async function epText(id) {
  try {
    const ep = notify && notify.describeEpisode ? await notify.describeEpisode(id) : null;
    if (ep && ep.text) return ep.text;
  } catch (e) {}
  return id;
}

function renderBatch(b) {
  const out = [rtl('📦 دفعة تجهيز: ' + b.count + ' حلقات'), ...b.head.slice(0, 1), rtl('📄 التراك: ' + latin(b.ext.toUpperCase() + ' ' + b.track))];
  let budget = 3800 - out.join('\n').length;
  let first = b.lines.length;
  while (first > 0 && budget >= b.lines[first - 1].length + 2) {
    budget -= b.lines[--first].length + 2;
  }
  if (first > 0) out.push('…');
  for (const line of b.lines.slice(first)) out.push(rtl(line));
  if (b.final) out.push(rtl(b.final));
  else if (b.nextAt) out.push(rtl('⏳ التالية بعد ' + Math.max(1, Math.round((b.nextAt - Date.now()) / 60000)) + ' دقيقة تقريباً (/stop للإيقاف)'));
  return out.join('\n');
}

function batchNotice(b, lines) {
  if (!b.chat) return Promise.resolve();
  return tg('sendMessage', { chat_id: b.chat.id, text: lines.map(rtl).join('\n'), disable_web_page_preview: true }).catch(() => {});
}

function pushBatch(b) {
  if (!b.chat) return Promise.resolve();
  return editMsg({ chat: b.chat, message_id: b.messageId }, renderBatch(b));
}

function pickBatchTrack(tracks, ext, want, pin) {
  const same = (tracks || []).filter(x => x.ext === ext && x.track >= 1).sort((a, b) => a.track - b.track);
  if (!same.length) return null;
  if (pin) {
    const match = same.find(x => x.pinned && srcpins.matches(pin, { url: x.url, _site: x.source, name: x.name }));
    if (match) return { t: match, exact: true, pinned: true };
  }
  const exact = same.find(x => x.track === want);
  if (exact) return { t: exact, exact: true };
  const lower = same.filter(x => x.track < want);
  return { t: lower.length ? lower[lower.length - 1] : same[0], exact: false };
}

async function runBatch(b) {
  let cur = b.targetId;
  let left = b.allMode ? b.count - 1 : await leftInSeason(cur);
  let started = 0;
  let skipRun = 0;
  const notes = [];
  try {
    while (started < b.count && !b.stopped) {
      let path = b.firstPath;
      let fb = '';
      if (started > 0) {
        const nx = await nextOf(cur, left);
        if (nx.end) { b.final = '🏁 ' + (b.allMode === 'absolute' ? 'انتهت الحلقات المتاحة للتجهيز ضمن نطاق الدفعة' : nx.end) + ' (جهزت ' + started + ' من ' + b.count + ')'; break; }
        await sleepFor(b, b.nextAt - Date.now());
        if (b.stopped) break;
        const EXT = b.ext.toUpperCase();
        const epNo = nx.id.split(':').slice(1).join(':');
        let pick = null;
        let listOk = false;
        for (let a = 0; a <= BATCH_LIST_RETRIES && !b.stopped; a++) {
          if (a > 0) { await sleepFor(b, BATCH_LIST_RETRY_MS); if (b.stopped) break; }
          const tracks = await fetchTracks('series', nx.id, b.rawOverride, true).catch(() => null);
          if (tracks) listOk = true;
          pick = pickBatchTrack(tracks, b.ext, b.track, b.pin);
          if (pick) break;
        }
        if (b.stopped) break;
        left -= nx.consumed;
        cur = nx.id;
        if (!pick) {
          skipRun++;
          const why = listOk ? 'ما لقيت أي ' + EXT : 'تعذر جلب القائمة';
          const skipMsg = '⏭ ' + epNo + ': تخطيتها (' + why + ')';
          b.lines.push(skipMsg);
          notes.push(skipMsg);
          if (nx.skipped > 0) b.lines.push('⏭ تجاوزت ' + arCount(nx.skipped, 'حلقة حشو', 'حلقتين حشو', 'حلقات حشو', 'حلقة حشو'));
          console.log('[دفعة] ' + nx.id + ': تخطيتها (' + why + ')');
          if (skipRun >= BATCH_MAX_SKIPS) { b.final = '⏹ توقفت: تخطيت ' + skipRun + ' حلقات ورا بعض (' + why + ') (جهزت ' + started + ' من ' + b.count + ')'; break; }
          b.nextAt = Date.now() + BATCH_SKIP_GAP_MS;
          await pushBatch(b);
          continue;
        }
        skipRun = 0;
        path = pick.t.path;
        if (pick.pinned && pick.t.track !== b.track) {
          fb = ' ⟵ ' + EXT + ' ' + pick.t.track + ' 📌';
        } else if (!pick.exact) {
          fb = ' ⟵ ' + EXT + ' ' + pick.t.track + ' بدل ' + b.track;
          notes.push('🔁 ' + epNo + ': صححت ' + EXT + ' ' + pick.t.track + ' بدل ' + EXT + ' ' + b.track + ' (ما لقيت ' + EXT + ' ' + b.track + ')');
          console.log('[دفعة] ' + nx.id + ': ما لقيت ' + EXT + ' ' + b.track + ' ⟵ صححت ' + EXT + ' ' + pick.t.track);
        }
        if (nx.skipped > 0) {
          const skippedText = arCount(nx.skipped, 'حلقة حشو', 'حلقتين حشو', 'حلقات حشو', 'حلقة حشو');
          b.lines.push('⏭ تجاوزت ' + skippedText);
          const nxText = await epText(nx.id);
          batchNotice(b, ['⏭ تجاوز حلقات الحشو', ...b.head.slice(0, 1), 'تجاوزت ' + skippedText + (nx.skipped > 1 && nx.from && nx.to ? ' (من ' + nx.from + ' إلى ' + (/^\d+$/.test(nx.to) ? +nx.to - 1 : nx.to) + ')' : ''), '➡️ التالية: ' + nxText]);
        }
      }
      const res = await startPath(path, true);
      const txt = await epText(cur);
      if (res === null) { b.final = '⏹ توقفت: تعذر بدء ' + txt + ' (جهزت ' + started + ' من ' + b.count + ')'; break; }
      started++;
      b.lines.push((res ? '⏳ ' : '✅ جاهزة أصلاً: ') + started + '. ' + txt + fb);
      console.log('[دفعة] ' + started + '/' + b.count + ' ' + cur + (res ? ': بدأ التجهيز' : ': جاهزة أصلاً'));
      b.nextAt = Date.now() + (res ? (b.gapMs || batchGapMs(b.count)) : READY_GAP_MS);
      if (started >= b.count) break;
      await pushBatch(b);
    }
    if (!b.final && !b.stopped) b.final = '🏁 انتهت الدفعة: جهزت ' + started + ' من ' + b.count;
  } catch (e) {
    b.final = '⏹ توقفت بسبب خطأ (جهزت ' + started + ' من ' + b.count + ')';
    console.log('[دفعة] خطأ: ' + (e && e.message));
  }
  if (b.stopped) b.final = '⏹ تم الإيقاف (جهزت ' + started + ' من ' + b.count + ')، واللي بدأت تكمل بالخلفية.';
  b.nextAt = 0;
  if (activeBatch === b) activeBatch = null;
  await pushBatch(b);
  const shown = notes.slice(0, BATCH_NOTES_MAX);
  if (notes.length > shown.length) shown.push('… و' + (notes.length - shown.length) + ' ملاحظات ثانية');
  await batchNotice(b, ['📦 انتهت الدفعة', ...b.head.slice(0, 1), b.final.replace(/^[^ ]+ /, ''), ...(shown.length ? ['', ...shown] : [])]);
}

async function startBatch({ chat, messageId, targetId, head, track, count, allMode, model, gapMs }) {
  if (activeBatch) {
    if (chat) await tg('sendMessage', { chat_id: chat.id, text: rtl('في دفعة شغالة حالياً، اكتب /stop لإيقافها قبل ما تبدأ ثانية.') }).catch(() => {});
    return;
  }
  const pin = track.pinned ? { site: track.source, pack: srcpins.packOf(track.url), name: track.name, strictPack: true } : null;
  let rawOverride = '';
  let firstPath = track.path;
  if (model) {
    const fail = async why => { if (chat) await tg('sendMessage', { chat_id: chat.id, text: rtl('⚠️ ' + why + ' ما بدأت الدفعة، جرّب مرة ثانية.') }).catch(() => {}); };
    rawOverride = ctx && ctx.rawConfig ? configWithModel(ctx.rawConfig, model) : null;
    if (!rawOverride) { await fail('تعذر تبديل الموديل بإعدادك.'); return; }
    firstPath = swapPathConfig(track.path, rawOverride);
    if (!firstPath) {
      const tr = await fetchTracks(/^tt\d+$/.test(targetId) ? 'movie' : 'series', targetId, rawOverride, true).catch(() => null);
      const t2 = pin ? pickBatchTrack(tr, track.ext, track.track, pin)?.t
        : tr?.find(x => x.ext === track.ext && x.track === track.track);
      firstPath = t2?.path || '';
    }
    if (!firstPath) { await fail('تعذر تجهيز مسار التراك بالموديل المختار.'); return; }
  }
  const b = { chat, messageId, targetId, head, ext: track.ext, track: track.track, pin, firstPath, count, allMode, gapMs: gapMs || 0, model: model || '', rawOverride, lines: [], final: '', nextAt: 0, stopped: false, timer: null, wake: null };
  activeBatch = b;
  console.log('[دفعة] بدأت: ' + targetId + ' ' + b.ext.toUpperCase() + ' ' + b.track + ' × ' + count + ' | فاصل ' + ((gapMs || batchGapMs(count)) / 60000) + ' د' + (model ? ' | موديل ' + model : ''));
  runBatch(b).catch(() => { if (activeBatch === b) activeBatch = null; });
}

async function stopBatch(chatId) {
  if (!activeBatch) { await tg('sendMessage', { chat_id: chatId, text: rtl('ما في دفعة شغالة.') }).catch(() => {}); return; }
  activeBatch.stopped = true;
  if (activeBatch.timer) clearTimeout(activeBatch.timer);
  if (activeBatch.wake) activeBatch.wake();
  await tg('sendMessage', { chat_id: chatId, text: rtl('⏹ جاري إيقاف الدفعة...') }).catch(() => {});
}

const DB_LIMIT_MB = Number(process.env.MONGO_LIMIT_MB) || 512;
const DB_WARN_RATIO = 0.8;
const DB_CHECK_MS = 24 * 60 * 60 * 1000;
const DB_FIRST_CHECK_MS = 90 * 1000;
const DB_WARN_GAP_MS = 20 * 60 * 60 * 1000;

async function checkDbSize() {
  try {
    const s = await db.stats();
    if (!s) return;
    const rows = [['💾 الأساسية', s.primary], ['🗂 قاعدة التراكات', s.tracks]].filter(r => r[1]);
    if (!rows.some(r => r[1].usedMB / DB_LIMIT_MB >= DB_WARN_RATIO)) return;
    const prev = await withTimeout(db.loadDoc('dbwatch', 'last'), 5000);
    if (prev && prev.at && Date.now() - prev.at < DB_WARN_GAP_MS) return;
    const lines = [rtl('⚠️ قاعدة MongoDB قاربت تمتلئ')];
    for (const [name, v] of rows) {
      lines.push(rtl(name + ': ' + Math.round(v.usedMB) + ' من ' + DB_LIMIT_MB + ' ميغا (' + Math.round(v.usedMB / DB_LIMIT_MB * 100) + '%)'));
    }
    await tg('sendMessage', { chat_id: TG_CHAT, text: lines.join('\n'), reply_markup: { inline_keyboard: [[{ text: '🧹 نظّف بتاريخ', callback_data: 'pg:w' }]] } });
    await db.saveDoc('dbwatch', 'last', { at: Date.now() });
  } catch (e) {}
}

function startDbWatch() {
  setTimeout(() => {
    checkDbSize();
    setInterval(checkDbSize, DB_CHECK_MS);
  }, DB_FIRST_CHECK_MS);
}

async function onEpisodeReply(chatId, er) {
  const p = search.getPendingEp();
  if (!p) return;
  const meta = await getMeta(p.imdb);
  if (meta && meta.all.size && !meta.all.has(er.season)) {
    const ss = [...meta.all.keys()].sort((a, b) => a - b);
    await tg('sendMessage', { chat_id: chatId, text: [rtl('الموسم ' + er.season + ' مو موجود لهذا المسلسل.'), rtl('المواسم المتوفرة: ' + latin(ss.join(', '))), rtl('ابعث الموسم والحلقة من جديد.')].join('\n') }).catch(() => {});
    return;
  }
  search.setPendingEp(null);
  await onRequest(chatId, { imdb: p.imdb, season: er.season, episode: er.episode, targetId: p.imdb + ':' + er.season + ':' + er.episode }, takeCount());
}

const isClearCmd = t => /^\/clear(@\w+)?$/i.test(t) || /^(امسح|مسح) (آخر|اخر) حلقة$/.test(t);
const isBatchCmd = t => /^\/batch(@\w+)?$/i.test(t) || t === 'دفعة';
const isOrderCmd = t => /^\/order(@\w+)?$/i.test(t) || t === 'مسح الترتيب' || t === 'امسح الترتيب';
const isPurgeCmd = t => /^\/purge(@\w+)?$/i.test(t);
const isStopCmd = t => /^\/stop(@\w+)?$/i.test(t) || t === 'ايقاف' || t === 'إيقاف';
const isStartCmd = t => /^\/start(@\w+)?$/i.test(t);

const SLOT_CHOICES = settings.ASS_SLOT_CHOICES;
const SRT_CHOICES = settings.SRT_SLOT_CHOICES;
const SLOT_FIX = { subs: 'subsource', wyz: 'wyzie', wiz: 'wyzie', legacy: 'org', os_legacy: 'org', oscom: 'com', mirror: 'os', opensubtitles: 'os', '*': 'any' };
const SLOT_LABEL = { subsource: 'subsrc' };
const slotLabel = n => SLOT_LABEL[n] || n;
const MODEL_PRESETS = [
  { id: 'gemini-3.5-flash-lite', label: '3.5 lite' },
  { id: 'gemini-3.5-flash', label: '3.5 flash' },
  { id: 'gemini-3.1-flash-lite', label: '3.1 lite' },
  { id: '', label: 'موديل الإضافة' }
];
const CORRECTOR_PRESETS = [
  { id: 'gemini-3.1-flash-lite', label: '3.1 لايت' },
  { id: 'gemini-3.5-flash-lite', label: '3.5 لايت' },
  { id: 'gemini-3.6-flash', label: '3.6 فلاش' },
  { id: 'mistral', label: 'Mistral' }
];
function currentCorrectorModel() {
  const saved = String(settings.get('corrector_model') || '').trim();
  if (saved) return saved;
  try {
    const raw = ctx && ctx.rawConfig;
    let d;
    try { d = JSON.parse(raw); } catch { d = JSON.parse(decodeURIComponent(raw)); }
    return isMistralModel(d.model) ? 'mistral' : String(d.model || 'gemini-3.1-flash-lite');
  } catch { return 'gemini-3.1-flash-lite'; }
}
const SRC_NAME = { tg: 'من تلغرام', env: 'من ريندر', def: 'افتراضي' };
const isSettingsCmd = t => /^\/(settings|setting)(@\w+)?$/i.test(t) || t === 'الاعدادات' || t === 'الإعدادات' || t === 'اعدادات';
const slotsCmd = t => { const m = /^\/slots(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(t); return m ? String(m[1] || '').trim() : null; };
const srtSlotsCmd = t => { const m = /^\/srtslots(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(t); return m ? String(m[1] || '').trim() : null; };

function currentSlots(key = 'ass_slots') {
  const toks = String(settings.get(key) || '').split(/[\s,;|]+/).filter(Boolean).slice(0, 4).map(t => {
    const l = t.toLowerCase();
    return SLOT_FIX[l] || l;
  });
  while (toks.length < 4) toks.push('any');
  return toks;
}

function settingsText() {
  const slots = String(settings.get('ass_slots') || '').trim() ? currentSlots() : [];
  const srtS = String(settings.get('srt_slots') || '').trim() ? currentSlots('srt_slots') : [];
  const onOff = v => (v ? 'شغّال ✅' : 'مطفأ ⛔');
  const model = String(settings.get('search_model') || '').trim();
  const L = [];
  L.push(rtl('⚙️ الإعدادات'));
  L.push(rtl('🎞 ترتيب ASS (' + SRC_NAME[settings.source('ass_slots')] + '): ') + (slots.length ? latin(slots.join(', ')) : rtl('الترتيب الافتراضي')));
  L.push(rtl('📄 ترتيب SRT (' + SRC_NAME[settings.source('srt_slots')] + '): ') + (srtS.length ? latin(srtS.join(', ')) : rtl('الترتيب الافتراضي')));
  L.push(rtl('🔎 موديل البحث (' + SRC_NAME[settings.source('search_model')] + '): ') + (model ? latin(model) : rtl('موديل الإضافة')));
  const cm = currentCorrectorModel();
  const cp = CORRECTOR_PRESETS.find(m => m.id === cm);
  L.push(rtl('🧠 موديل المصحح الأساسي: ') + latin(cp ? cp.label : cm));
  const serp = String(settings.get('serpapi_key') || '').trim();
  L.push(rtl('🖼 Lens للبحث بالصورة (' + SRC_NAME[settings.source('serpapi_key')] + '): ') + (serp ? latin(maskKey(serp)) + rtl(' ✅') : rtl('غير مفعّل ⛔ (ابعث ') + latin('/serpkey KEY') + rtl(')')));
  L.push(rtl('🤖 عرض AI دائماً (' + SRC_NAME[settings.source('show_ai_always')] + '): ' + onOff(settings.get('show_ai_always'))));
  L.push('');
  L.push(rtl('الترتيب يشمل الحلقات الجديدة فقط، والمثبتة تحتاج /clear.'));
  L.push(rtl('أو اكتب مثلاً: ') + latin('/slots subdl,subsource,wyzie,any'));
  L.push(rtl('وللـ SRT: ') + latin('/srtslots subdl,subsource,os,com'));
  L.push(rtl('المواقع: ') + latin(SRT_CHOICES.join(', ')));
  return L.join('\n');
}
function settingsKeyboard() {
  const slots = currentSlots();
  const srtSlots = currentSlots('srt_slots');
  const model = String(settings.get('search_model') || '').trim();
  const tgl = (label, v, op) => ({ text: label + ': ' + (v ? 'شغّال' : 'مطفأ'), callback_data: 'st:' + op });
  const rows = [];
  rows.push(slots.map((n, i) => ({ text: (i + 1) + ': ' + slotLabel(n), callback_data: 'st:s:' + i })));
  rows.push([{ text: '↩️ ترتيب ASS الافتراضي', callback_data: 'st:sd' }]);
  rows.push(srtSlots.map((n, i) => ({ text: 'SRT ' + (i + 1) + ': ' + slotLabel(n), callback_data: 'st:r:' + i })));
  rows.push([{ text: '↩️ ترتيب SRT الافتراضي', callback_data: 'st:rd' }]);
  const mp = MODEL_PRESETS.map((m, i) => ({ text: (m.id === model ? '✅ ' : '') + m.label, callback_data: 'st:m:' + i }));
  rows.push(mp.slice(0, 2), mp.slice(2));
  rows.push([{ text: '🧠 موديل المصحح الأساسي', callback_data: 'st:cmh' }]);
  const cm = currentCorrectorModel();
  const cp = CORRECTOR_PRESETS.map((m, i) => ({ text: (m.id === cm ? '✅ ' : '') + m.label, callback_data: 'st:cm:' + i }));
  rows.push(cp.slice(0, 2), cp.slice(2));
  rows.push([tgl('🤖 AI دائماً', settings.get('show_ai_always'), 'a')]);
  return { inline_keyboard: rows };
}

async function sendSettings(chatId) {
  await tg('sendMessage', { chat_id: chatId, text: settingsText(), reply_markup: settingsKeyboard(), disable_web_page_preview: true });
}

async function onSettingsCallback(cq) {
  const parts = String(cq.data || '').split(':');
  const op = parts[1];
  const arg = parts[2];
  let r = null;
  let note = 'تم ✅';
  if (op === 's') {
    const i = clamp(parseInt(arg, 10) || 0, 0, 3);
    const cur = currentSlots().map(x => (SLOT_CHOICES.includes(x) ? x : 'any'));
    cur[i] = SLOT_CHOICES[(SLOT_CHOICES.indexOf(cur[i]) + 1) % SLOT_CHOICES.length];
    r = await settings.set('ass_slots', cur.join(','));
  } else if (op === 'r') {
    const i = clamp(parseInt(arg, 10) || 0, 0, 3);
    const cur = currentSlots('srt_slots').map(x => (SRT_CHOICES.includes(x) ? x : 'any'));
    cur[i] = SRT_CHOICES[(SRT_CHOICES.indexOf(cur[i]) + 1) % SRT_CHOICES.length];
    r = await settings.set('srt_slots', cur.join(','));
  } else if (op === 'rd') {
    r = await settings.clear('srt_slots');
  } else if (op === 'sd') {
    r = await settings.clear('ass_slots');
  } else if (op === 'm') {
    const m = MODEL_PRESETS[clamp(parseInt(arg, 10) || 0, 0, MODEL_PRESETS.length - 1)];
    r = await settings.set('search_model', m.id);
  } else if (op === 'cmh') {
    await answerCb(cq, 'اختر موديل المصحح الأساسي من الأزرار تحته.');
    return;
  } else if (op === 'cm') {
    if (!/^[0-3]$/.test(String(arg))) { await answerCb(cq); return; }
    r = await settings.set('corrector_model', CORRECTOR_PRESETS[Number(arg)].id);
  } else if (op === 'a') {
    r = await settings.set('show_ai_always', !settings.get('show_ai_always'));
  } else {
    await answerCb(cq);
    return;
  }
  if (r && r.ok && r.saved === false) note = '⚠️ اشتغل لكن ما انحفظ بالقاعدة (يرجع للقديم بعد إعادة التشغيل)';
  await editMsg(cq.message, settingsText(), settingsKeyboard());
  await answerCb(cq, note);
}

async function onSlotsCmd(chatId, arg, key = 'ass_slots') {
  const choices = key === 'srt_slots' ? SRT_CHOICES : SLOT_CHOICES;
  if (!arg) { await sendSettings(chatId); return; }
  if (/^(default|reset|افتراضي)$/i.test(arg)) {
    await settings.clear(key);
  } else {
    const r = await settings.set(key, arg);
    if (!r.ok) {
      await tg('sendMessage', { chat_id: chatId, text: rtl('⚠️ أسماء غير معروفة: ') + latin((r.bad || []).join(', ') || arg) + '\n' + rtl('المسموح: ') + latin(choices.join(', ')) });
      return;
    }
  }
  await sendSettings(chatId);
}

const BEST_TTL_MS = 30 * 60 * 1000;
let bestSession = null;

async function askBest(chatId) {
  if (['running', 'saving', 'scanning'].includes(activeBest(bestSession?.token)?.stage)) {
    await tg('sendMessage', { chat_id: chatId, text: rtl('⏳ فحص /best شغّال هسّه، راح تظهر النتيجة بنفس رسالته.') });
    return;
  }
  bestSession = { token: crypto.randomBytes(8).toString('hex'), chatId, at: Date.now(), stage: 'input' };
  await tg('sendMessage', { chat_id: chatId, text: [
    rtl('🔎 اكتب اسم العمل أو معرّف IMDb.'),
    rtl('للمسلسل أفحص أول حلقة تلقائياً. لحلقة ثانية اكتب مثل: ') + latin('tt0988824 1 8')
  ].join('\n') });
}

function activeBest(token) {
  return bestSession && bestSession.token === token && Date.now() - bestSession.at < BEST_TTL_MS ? bestSession : null;
}

async function showBestTracks(session, rq, titleHint, typeHint) {
  session.stage = 'loading';
  try {
    const send = text => tg('sendMessage', { chat_id: session.chatId, text: rtl(text) });
    if (!ctx) await loadCtx();
    if (!activeBest(session.token)) return;
    if (!ctx) {
      await send('ما عندي إعدادات Nuvio بالذاكرة. افتح أي حلقة من Nuvio مرة وحدة، ثم أعد /best.');
      session.stage = 'input';
      return;
    }
    const type = rq.episode != null ? 'series' : typeHint;
    let title = titleHint;
    let mediaType = type;
    if (!title && notify?.titleOf) {
      if (type) title = await withTimeout(notify.titleOf(rq.targetId, type), 8000);
      else {
        const [series, movie] = await Promise.all(['series', 'movie'].map(kind => withTimeout(notify.titleOf(rq.imdb, kind), 8000)));
        title = series || movie;
        mediaType = series ? 'series' : (movie ? 'movie' : null);
      }
    }
    if (!activeBest(session.token)) return;
    if (!title && !mediaType) {
      await send('ما قدرت أتأكد من نوع العمل. ابعث اسم العمل أو اكتب رقم الموسم والحلقة إذا كان مسلسلاً.');
      session.stage = 'input';
      return;
    }
    if (mediaType === 'series' && rq.episode == null) rq = { ...rq, season: 1, episode: 1, targetId: rq.imdb + ':1:1' };
    const waiting = await send('⏳ جاري جلب تراكات ' + (title || rq.imdb) + ' حسب إعداداتك…');
    if (!activeBest(session.token)) return;
    const msg = { chat: { id: session.chatId }, message_id: waiting.message_id };
    const rawConfig = ctx.rawConfig;
    const listed = await fetchTracks(mediaType, rq.targetId, rawConfig, false, 'best');
    const tracks = listed?.filter(t => Number.isInteger(t.track) && t.track >= 1 && t.track <= MAX_TRACK);
    if (!activeBest(session.token)) return;
    if (!tracks?.length) {
      await editMsg(msg, rtl(tracks ? 'ما لقيت تراكات عربية متاحة لهذي الحلقة.' : 'تعذّر جلب قائمة التراكات.'));
      session.stage = 'input';
      return;
    }
    let config = {};
    try { config = JSON.parse(rawConfig); }
    catch (e) { try { config = JSON.parse(decodeURIComponent(rawConfig)); } catch (err) {} }
    const head = [rtl('🎬 ' + latin((title || rq.imdb) + ' (' + rq.imdb + ')'))];
    if (mediaType === 'series') head.push(rtl('📺 الموسم ' + rq.season + ' الحلقة ' + rq.episode));
    const targetParts = (tracks[0].targetId || rq.targetId).split(':');
    const epInfo = targetParts.length > 2 ? { season: +targetParts[1], episode: +targetParts[2] } : null;
    Object.assign(session, { msg, head, title: title || '', type: mediaType, imdb: rq.imdb, targetId: tracks[0].targetId || rq.targetId,
      tracks, requested: { season: rq.season, episode: rq.episode },
      coverageKeys: { subdlKey: config?.subdlKey, subsourceKey: config?.subsourceKey },
      config: { subsourceKey: config?.subsourceKey, tmdbKey: config?.tmdbKey, epInfo }, stage: 'ready', at: Date.now() });
    const rows = [];
    for (const ext of ['srt', 'ass']) {
      const labels = tracks.filter(t => t.ext === ext).map(t => ({ text: ext.toUpperCase() + ' ' + t.track + ' · ' + t.site, callback_data: 'bi:' + session.token }));
      for (let i = 0; i < labels.length; i += 2) rows.push(labels.slice(i, i + 2));
    }
    rows.push([{ text: '🔍 ابحث عن الأفضل', callback_data: 'br:' + session.token }]);
    await editMsg(msg, head.concat(rtl('التراكات المتاحة حسب إعداداتك. اضغط «ابحث عن الأفضل» للمقارنة.')).join('\n'), { inline_keyboard: rows });
  } catch (e) {
    session.stage = 'input';
    logErr('تعذر جلب تراكات /best', e);
    if (activeBest(session.token)) await tg('sendMessage', { chat_id: session.chatId, text: rtl('⚠️ تعذّر جلب تراكات /best. جرّب مرة ثانية.') }).catch(() => {});
  }
}

async function onBestTitle(cq, token, item) {
  const session = activeBest(token);
  if (!session || session.stage !== 'input') return answerCb(cq, 'القائمة قديمة، ابعث /best من جديد');
  session.stage = 'loading';
  await answerCb(cq, 'جاري جلب قائمة التراكات…');
  void showBestTracks(session, { imdb: item.id, targetId: item.id }, item.name, item.type);
}

async function bestShowResults(session) {
  const pages = [{ lines: [...session.head, ''], rows: [] }];
  let page = pages[0];
  const append = (lines, rows = []) => {
    if (page.lines.join('\n').length + lines.join('\n').length > 3650) {
      page = { lines: [...session.head, ''], rows: [] };
      pages.push(page);
    }
    page.lines.push(...lines);
    page.rows.push(...rows);
  };
  for (const group of session.results) {
    const ext = group.ext.toUpperCase();
    if (!group.entries.length) { append([rtl(ext + ' · ما متوفر'), '']); continue; }
    const winner = group.entries.find(r => r.track.track === group.winner && !r.duplicateOf);
    if (winner) {
      append([rtl((session.type === 'movie' ? 'أفضل ترجمة للفيلم: ' : 'أفضل ترجمة للحلقة بين التراكات المفحوصة: ') + ext + ' ' + winner.track.track + (winner.reason ? ' · ' + winner.reason : ''))]);
      if (session.type === 'series') {
        const distant = winner.remote;
        const status = distant?.verdict === 'changed' && !distant.dub ? 'لا أوصي بتثبيت المصدر حالياً؛ ظهر اختلاف بالمعنى' :
          distant?.verdict === 'kept' && winner.reference && !winner.dub && !distant.dub ? 'أرشّح تثبيت نفس الحزمة؛ حافظت على المعنى بالعينة' : 'التثبيت غير محسوم';
        append([rtl(status + (winner.farEpisode ? ' · الحلقة المفحوصة ' + winner.farEpisode : ' · ما تحقق دليل من حلقة ثانية'))]);
      }
    } else {
      append([rtl(ext + (group.compared === 1 ? ' · تراك فريد واحد متاح' : ' · ما انحسم ترشيح الحلقة'))]);
      if (session.type === 'series') append([rtl('التثبيت غير محسوم')]);
    }
    for (const [index, result] of group.entries.entries()) {
      const lines = index === 0 ? [rtl(ext + ' — نتائج الفحص')] : [];
      const rows = [];
      const { track, score, reason, reference, duplicateOf, failed } = result;
      const rating = failed ? 'تعذّر فحصه' : score != null ? score + '/100' : group.compared === 1 ? 'المتاح' : 'بدون درجة';
      lines.push(rtl(track.ext.toUpperCase() + ' ' + track.track + ' · ' + latin(track.site) + ' · ' + latin(rating) + (result.pinned ? ' 📌' : '')));
      if (score != null && !duplicateOf) lines.push(rtl(reference ? 'المعنى مفحوص مقابل مرجع ' + latin(reference) + (result.dub ? ' · ترجمة دبلجة، الدليل أضعف' : '') : 'دون تقييم دقة المعنى'));
      if (duplicateOf) lines.push(rtl('مطابق لمحتوى تراك ' + duplicateOf));
      if (track.name) lines.push(rtl('اسم الرفع: ') + latin(track.name));
      const pack = srcpins.packOf(track.url);
      if (pack) lines.push(rtl('معرّف الملف أو البكج: ') + latin(pack));
      if (result.farEpisode && !duplicateOf) lines.push(rtl('المشهد البعيد · حلقة '+result.farEpisode+' · '+(result.remote?.verdict === 'kept' ? 'حافظ على المعنى' : result.remote?.verdict === 'changed' ? 'تغيّر المعنى' : 'غير واضح')));
      if (!duplicateOf && (result.witnesses?.length || result.remote)) {
        rows.push([{text:'🔍 اعرض الشاهد · '+ext+' '+track.track, callback_data:'bw:'+session.token+':'+result.id}]);
      }
      if (reason && !duplicateOf) lines.push(rtl(reason.slice(0, 100)));
      if (!failed && !result.pin && session.type === 'series') lines.push(rtl('هوية المصدر غير كافية للتثبيت.'));
      if (result.pin && !result.pinned && !session.confirm) {
        rows.push([{ text: '📌 ثبّت ' + ext + ' ' + track.track, callback_data: 'bp:' + session.token + ':' + result.id }]);
      }
      append([...lines, ''], rows);
    }
  }
  session.pages = pages.length;
  session.page = Math.min(session.page || 0, pages.length - 1);
  const { lines, rows } = pages[session.page];
  if (pages.length > 1 && !session.confirm) {
    const nav = [];
    const button = (text, index) => ({ text, callback_data: 'bv:' + session.token + ':' + index });
    if (session.page > 0) nav.push(button('السابق', session.page - 1));
    if (session.page + 1 < pages.length) nav.push(button('التالي', session.page + 1));
    rows.push(nav);
    lines.push(rtl('صفحة ' + (session.page + 1) + ' من ' + pages.length));
  }
  if (!session.confirm && session.type === 'series' && coverageChoices(session).length) {
    rows.push([{ text: '🔎 افحص المواسم', callback_data: 'bsm:' + session.token }]);
  }
  if (session.type === 'movie') lines.push(rtl('التثبيت للمسلسلات. تگدر تختار التراك المرشّح للفيلم من المشغّل.'));
  if (session.confirm) {
    const { id, current, token } = session.confirm;
    lines.push(rtl('⚠️ راح تستبدل التثبيت السابق ' + latin(current.site + ' · ' + (current.pack || current.name)) +
      ' بالتراك ' + latin(id.toUpperCase()) + '.'));
    rows.push([{ text: 'استبدل التثبيت', callback_data: 'bc:' + session.token + ':' + token }, { text: 'إلغاء', callback_data: 'bnx:' + session.token + ':' + token }]);
  }
  await editMsg(session.msg, lines.join('\n').trimEnd(), { inline_keyboard: rows });
}

const coverageLabels = {
  pack: '📦 نفس الحزمة', owner: '👤 نفس الرافع، حزمة ثانية',
  similar: '🟡 اسم إصدار مشابه، الهوية غير مؤكدة', none: '⚪ ما ظهر تطابق', unknown: '❔ تعذّر التحقق'
};

function coverageChoices(session) {
  return session.results.flatMap(g => g.entries.filter(r => !r.failed && r.track.url && r.track.source));
}

async function chooseCoverage(session) {
  session.stage = 'coverageMenu';
  const rows = coverageChoices(session).map(r => [{
    text: r.track.ext.toUpperCase() + ' ' + r.track.track + ' · ' + r.track.site + (r.score != null ? ' · ' + r.score + '/100' : ''),
    callback_data: 'bsr:' + session.token + ':' + r.id
  }]);
  rows.push([{ text: '↩️ رجوع للنتائج', callback_data: 'bsb:' + session.token }]);
  await editMsg(session.msg, session.head.slice(0, 1).concat(rtl('أي تراك تريد أفحص توفّره بأول حلقة من كل موسم؟')).join('\n'), { inline_keyboard: rows });
}

async function showCoverage(session, page = 0) {
  const { result, seasons } = session.report;
  const label = result.track.ext.toUpperCase() + ' ' + result.track.track;
  const lines = [session.head[0], rtl('📄 ' + latin(label + ' · ' + result.track.site)), rtl('اسم الرفع: ') + latin(result.track.name || '—'), ''];
  const buttons = [];
  if (seasons) {
    const size = 30;
    const pages = Math.ceil(seasons.length / size);
    if (page < 0 || page >= pages) page = 0;
    for (const r of seasons.slice(page * size, (page + 1) * size)) lines.push(rtl('الموسم ' + r.season + ' · الحلقة 1 — ' + coverageLabels[r.status]));
    const confirmed = seasons.filter(r => r.status === 'owner' || r.status === 'pack').length;
    lines.push('', rtl('تأكّد التطابق بأول حلقة من ' + confirmed + ' من ' + seasons.length + ' مواسم.'));
    const nav = [];
    if (page > 0) nav.push({ text: 'السابق', callback_data: 'bsv:' + session.token + ':' + (page - 1) });
    if (page + 1 < pages) nav.push({ text: 'التالي', callback_data: 'bsv:' + session.token + ':' + (page + 1) });
    if (nav.length) buttons.push(nav);
  } else lines.push(rtl('تعذّر جلب قائمة المواسم. تگدر تعيد الفحص.'));
  if (result.pin && !result.pinned) buttons.push([{ text: '📌 ثبّت حزمة ' + label + ' المختارة', callback_data: 'bsp:' + session.token + ':' + result.id }]);
  buttons.push([{ text: '🔎 افحص تراك ثاني', callback_data: 'bsm:' + session.token }], [{ text: '↩️ رجوع للنتائج', callback_data: 'bsb:' + session.token }]);
  await editMsg(session.msg, lines.join('\n'), { inline_keyboard: buttons });
}

async function runCoverage(session, result) {
  const active = () => {
    if (activeBest(session.token) !== session || session.stage !== 'scanning') return false;
    session.at = Date.now();
    return true;
  };
  let seasons;
  try {
    await editMsg(session.msg, session.head.slice(0, 1).concat(rtl('⏳ أفحص أول حلقة من كل موسم…')).join('\n'), { inline_keyboard: [] });
    seasons = await search.scanBestSeasons(session, result, active);
  } catch { seasons = null; }
  if (!active()) return;
  session.report = { result, seasons };
  session.stage = 'coverageResult';
  session.at = Date.now();
  await showCoverage(session);
}

async function runBest(session) {
  const progress = text => editMsg(session.msg, session.head.concat(rtl(text)).join('\n'), { inline_keyboard: [] });
  try {
    await withTimeout(progress('⏳ أنزّل ملفات الترجمة الأصلية للفحص…'), 1200);
    session.results = await search.evaluateBestTracks(session, progress);
    if (!activeBest(session.token)) return;
    for (const group of session.results) {
      for (const result of group.entries) {
        const { url, source, name, track } = result.track;
        result.id = group.ext + '-' + track;
        if (result.failed || session.type !== 'series') continue;
        const pack = srcpins.packOf(url);
        if (source && (pack || name)) result.pin = { kind: group.ext, track: 1, site: source, pack, name: name.slice(0, 200), title: session.title };
      }
    }
    session.stage = 'done';
    session.at = Date.now();
    await bestShowResults(session);
  } catch (e) {
    session.stage = 'done';
    logErr('تعذر فحص /best', e);
    await progress('⚠️ تعذّر إكمال المقارنة. ابعث /best حتى تعيد المحاولة.');
  } finally {
    delete session.config;
  }
}

async function bestPin(cq, session, id, expectedPin) {
  const group = session.results.find(group => id?.startsWith(group.ext + '-'));
  const selected = group?.entries.find(result => result.id === id);
  if (!selected?.pin || selected.pinned) return answerCb(cq, 'هذا الخيار غير متاح');
  session.stage = 'saving';
  try {
    const r = await srcpins.add(session.imdb, selected.pin, { expectedPin, moveToFirst: true });
    if (r.ok) {
      session.confirm = null;
      for (const result of group.entries) result.pinned = result === selected;
      await answerCb(cq, '📌 تم تثبيت المصدر للحلقات الجاية');
    } else if (r.reason === 'changed' && r.current) {
      if (srcpins.matches({ ...r.current, strictPack: true }, { url: selected.track.url, _site: selected.pin.site, name: selected.pin.name })) {
        session.confirm = null;
        for (const result of group.entries) result.pinned = result === selected;
        await answerCb(cq, '📌 المصدر مثبّت بالفعل');
      } else {
        session.confirm = { id, current: { ...r.current }, expectedPin: JSON.stringify(r.current), token: crypto.randomBytes(6).toString('hex') };
        await answerCb(cq, 'تأكد من التثبيت السابق قبل استبداله');
      }
    } else {
      session.confirm = null;
      await answerCb(cq, r.reason === 'changed' ? 'التثبيت السابق اتغيّر. اضغط تثبيت من جديد.' : 'تعذّر التثبيت، جرّب مرة ثانية');
    }
    await bestShowResults(session);
  } finally {
    session.stage = 'done';
  }
}

async function onBestCallback(cq) {
  const [op, token, arg] = String(cq.data || '').split(':');
  const session = activeBest(token);
  if (!session || session.chatId !== cq.message.chat.id || session.msg?.message_id !== cq.message.message_id) {
    return answerCb(cq, 'القائمة قديمة، ابعث /best من جديد');
  }
  if (op === 'bi' && session.stage === 'ready') return answerCb(cq, 'اضغط «ابحث عن الأفضل» حتى أقارن كل التراكات');
  if (op === 'br' && session.stage === 'ready') {
    session.stage = 'running';
    session.at = Date.now();
    session.bestDeadline = Date.now() + 86500;
    void runBest(session);
    await answerCb(cq, 'بدأ الفحص');
    return;
  }
  if (session.stage === 'running') return answerCb(cq, '⏳ الفحص شغّال');
  if (op === 'bsm' && !session.confirm && session.type === 'series' && ['done', 'coverageResult'].includes(session.stage)) {
    await answerCb(cq);
    return chooseCoverage(session);
  }
  if (op === 'bsb' && ['coverageMenu', 'coverageResult'].includes(session.stage)) {
    session.stage = 'done';
    await answerCb(cq);
    return bestShowResults(session);
  }
  if (op === 'bsr' && session.stage === 'coverageMenu') {
    const result = coverageChoices(session).find(r => r.id === arg);
    if (!result) return answerCb(cq, 'هذا الخيار غير متاح');
    session.stage = 'scanning';
    session.at = Date.now();
    await answerCb(cq, 'بدأ فحص المواسم');
    void runCoverage(session, result).catch(e => logErr('فحص المواسم', e));
    return;
  }
  if (op === 'bsv' && session.stage === 'coverageResult' && /^\d+$/.test(arg)) {
    await answerCb(cq);
    return showCoverage(session, Number(arg));
  }
  if (op === 'bsp' && session.stage === 'coverageResult' && session.report.result.id === arg) return bestPin(cq, session, arg, null);
  if (session.stage !== 'done') return answerCb(cq, 'الخيار غير متاح حالياً');
  if (op === 'bw' && !session.confirm) {
    const r = session.results.flatMap(g => g.entries).find(e => e.id === arg);
    if (!r) return answerCb(cq, 'الخيار غير متاح');
    await answerCb(cq);
    const describe = w => (w.verdict === 'changed' ? 'تغيّر المعنى' : 'حافظ على المعنى') + ' · ' + w.language + '\n' + w.text;
    const parts = (r.witnesses || []).map(w => 'الحلقة المطلوبة · ' + describe(w));
    if (r.remote) parts.push('حلقة ' + r.farEpisode + ' · ' + describe(r.remote));
    return editMsg(session.msg, ['شاهد المقارنة · ' + r.id, ...parts].join('\n\n'), {inline_keyboard:[[{text:'رجوع للنتائج',callback_data:'bv:'+session.token+':'+session.page}]]});
  }
  if (op === 'bv' && !session.confirm && /^\d{1,2}$/.test(arg) && Number(arg) < session.pages) {
    session.page = Number(arg);
    await answerCb(cq);
    return bestShowResults(session);
  }
  if (op === 'bp' && !session.confirm) return bestPin(cq, session, arg, null);
  if ((op === 'bc' || op === 'bnx') && session.confirm?.token === arg) {
    if (op === 'bc') return bestPin(cq, session, session.confirm.id, session.confirm.expectedPin);
    session.confirm = null;
    await answerCb(cq, 'أُلغي الاستبدال');
    return bestShowResults(session);
  }
  return answerCb(cq, 'الزر قديم، استخدم الأزرار الحالية');
}

let searchBusy = false;
let lastSearch = Promise.resolve();

function startSearch(fn) {
  if (searchBusy) return false;
  searchBusy = true;
  lastSearch = Promise.resolve().then(fn).catch(e => logErr('خطأ بالبحث', e)).finally(() => { searchBusy = false; });
  return true;
}

const SEARCH_BUSY_TEXT = '⏳ في بحث شغال هسة، انتظر ينتهي وبعدها ابعث الجديد.';

async function handleUpdate(u) {
  try {
    const cq = u && u.callback_query;
    const msg = cq ? cq.message : (u && u.message);
    const chatId = msg && msg.chat && msg.chat.id;
    if (chatId == null || String(chatId) !== TG_CHAT) return;
    const data = String((cq && cq.data) || '');
    const externalError = e => tg('sendMessage', { chat_id: chatId, text: /^[؀-ۿ]/.test(e.message) ? e.message : 'تعذرت معالجة الترجمة. جرّب مرة ثانية.' }).catch(() => {});
    if (cq && data.startsWith('ex:')) {
      external.callback(cq).catch(externalError);
      return;
    }
    if (cq && data === 'sk:link') { await answerCb(cq); return simkl.command(true); }
    if (cq && data.startsWith('sk:lookup:')) {
      const m = /^sk:lookup:(movies|tv|anime):(\d+)((?::\d+:\d+)?)$/.exec(data);
      if (!m) return answerCb(cq, 'خيار غير صالح');
      await answerCb(cq, 'جاري التحقق من معرّف العمل');
      const imdb = await simkl.lookup(m[2], m[1]).catch(() => null);
      const target = imdb && parseRequest(imdb + m[3]);
      if (target) return onRequest(chatId, target, 0);
      return tg('sendMessage', { chat_id: chatId, text: 'تعذّر جلب معرّف IMDb لهذا العمل من Simkl. تگدر تبحث باسمه باستخدام /find.' });
    }
    if (cq && data.startsWith('sk:get:')) {
      const target = parseRequest(data.slice(7));
      if (!target) return answerCb(cq, 'معرّف الحلقة غير صالح');
      await answerCb(cq, 'جاري جلب الترجمات');
      return onRequest(chatId, target, 0);
    }
    if (cq && /^(?:br|bi|bp|bc|bnx|bw|bv|bsm|bsr|bsb|bsv|bsp):/.test(data)) return await onBestCallback(cq);
    if (cq && /^go:/.test(data)) return await onGoCallback(cq);
    if (cq && /^pk:/.test(data)) return await getter.pack.callback(cq);
    if (cq && /^gt:/.test(data)) return await getter.onGetCallback(cq);
    if (cq && /^dl:/.test(data)) return await getter.onDlCallback(cq);
    if (cq && /^p[nud]:/.test(data)) return await pinner.onPinCallback(cq);
    if (cq && /^fd:/.test(data)) return await onFindCallback(cq);
    if (cq && /^fs:/.test(data)) {
      if (!startSearch(() => onSmartCallback(cq))) await answerCb(cq, SEARCH_BUSY_TEXT);
      return;
    }
    if (cq && /^st:/.test(data)) return await onSettingsCallback(cq);
    if (cq && /^bn:/.test(data)) return await onCountCallback(cq);
    if (cq && /^bm:/.test(data)) return await onModelCallback(cq);
    if (cq && /^bg:/.test(data)) return await onGapCallback(cq);
    if (cq && /^od:/.test(data)) return await onOrderCallback(cq);
    if (cq && /^pg:/.test(data)) return await onPurgeCallback(cq);
    if (cq && /^nm:/.test(data)) return await onNamesCallback(cq);
    if (cq && /^nf:/.test(data)) return await namesFix.onCallback(cq);
    if (cq && /^rt:/.test(data)) return await onRetryCallback(cq);
    if (cq && /^c[yn]:/.test(data)) return await onClearCallback(cq);
    if (cq) return await answerCb(cq, 'خيار غير صالح');
    const text = String((u.message && u.message.text) || '').trim();
    try { if (await external.handle(chatId, msg)) return; }
    catch (e) { await externalError(e); return; }
    if (text.startsWith('/')) getter.pack.cancelInput(chatId);
    else if (text && await getter.pack.input(chatId, text)) return;
    if (/^\/best(?:@\w+)?$/i.test(text)) return await askBest(chatId);
    if (bestSession?.stage === 'input' && text.startsWith('/')) bestSession = null;
    if (/^\/simkl(?:@\w+)?$/i.test(text)) return simkl.command();
    const mm = u.message;
    const isImg = !!(mm && ((Array.isArray(mm.photo) && mm.photo.length) || (mm.document && IMAGE_MIMES.test(String(mm.document.mime_type || '')))));
    if (isImg) {
      if (!startSearch(() => onImage(chatId, mm))) await tg('sendMessage', { chat_id: chatId, text: rtl(SEARCH_BUSY_TEXT) }).catch(() => {});
      return;
    }
    const gc = getter.getCmd(text);
    if (gc !== null) { await getter.onGetCmd(chatId, gc); return; }
    if (pinner.pinCmd(text)) { await pinner.onPinCmd(chatId); return; }
    const skc = serpKeyCmd(text);
    if (skc !== null) { await onSerpKeyCmd(chatId, skc, mm && mm.message_id); return; }
    const acc = actorCmd(text);
    if (acc !== null) {
      if (!startSearch(() => onActor(chatId, acc))) await tg('sendMessage', { chat_id: chatId, text: rtl(SEARCH_BUSY_TEXT) }).catch(() => {});
      return;
    }
    if (pendingPurge && Date.now() - pendingPurge.at < PENDING_TTL_MS) {
      const pr = parsePurgeDates(text);
      if (pr) { await onPurgeDates(chatId, pr); return; }
    }
    const nmc = /^\/names(?:@\w+)?(?:\s+(.*))?$/i.exec(text);
    if (nmc) { await onNamesCmd(chatId, nmc[1] || ''); return; }
    const rq = parseRequest(text);
    const best = bestSession && activeBest(bestSession.token);
    if (best?.stage === 'input' && best.chatId === chatId && text && !text.startsWith('/')) {
      if (rq) {
        best.stage = 'loading';
        void showBestTracks(best, rq);
      } else if (!startSearch(() => onFind(chatId, text, { best: best.token }))) {
        await tg('sendMessage', { chat_id: chatId, text: rtl(SEARCH_BUSY_TEXT) });
      }
      return;
    }
    if (rq && pendingClear && pendingClear.chatId === chatId) {
      try {
        await showClearPrompt(chatId, rq.targetId, pendingClear.messageId);
      } catch (e) {
        logErr('تعذر تحديث تأكيد المسح', e);
        await tg('sendMessage', { chat_id: chatId, text: rtl('تعذر تحديث رسالة التأكيد. ابعث /clear من جديد.') }).catch(() => {});
      }
      return;
    }
    if (pendingNames && Date.now() - pendingNames.at < PENDING_TTL_MS && !/^\//.test(text)) { if (await onNamesText(chatId, text)) return; }
    if (!rq && !/^\//.test(text) && await namesFix.onText(chatId, text)) return;
    const fq = rq ? null : parseFind(text);
    const er = (!rq && !fq && search.getPendingEp() && Date.now() - search.getPendingEp().at < PENDING_TTL_MS) ? parseEpisode(text) : null;
    const po = pendingOrder && Date.now() - pendingOrder.at < PENDING_TTL_MS;
    if (rq && po) await onOrderTarget(chatId, rq);
    else if (rq) { search.setPendingEp(null); await onRequest(chatId, rq, takeCount()); }
    else if (fq) { if (!startSearch(() => onFind(chatId, fq.q))) await tg('sendMessage', { chat_id: chatId, text: rtl(SEARCH_BUSY_TEXT) }).catch(() => {}); }
    else if (er) await onEpisodeReply(chatId, er);
    else if (slotsCmd(text) !== null) await onSlotsCmd(chatId, slotsCmd(text));
    else if (srtSlotsCmd(text) !== null) await onSlotsCmd(chatId, srtSlotsCmd(text), 'srt_slots');
    else if (isSettingsCmd(text)) await sendSettings(chatId);
    else if (isBatchCmd(text)) await askCount(chatId);
    else if (isOrderCmd(text)) await askOrder(chatId);
    else if (isPurgeCmd(text)) await askPurge(chatId);
    else if (isStopCmd(text)) await stopBatch(chatId);
    else if (isClearCmd(text)) await sendAskClear(chatId);
    else if (isStartCmd(text)) await tg('sendMessage', { chat_id: chatId, text: [rtl('أهلاً 👋 الأوامر المتاحة:'), rtl('/find ابحث عن فلم أو مسلسل'), rtl('/best قارن التراكات ورشّح الأفضل'), rtl('/simkl ربط متابعة الحلقات والأفلام'), rtl('🖼 ابعث صورة (بوستر أو لقطة) أعرف شنو العمل'), rtl('/actor أعمال ممثل'), rtl('/external أضف ملف ترجمة أو رابط خارجي'), rtl('/get حمّل ترجمات حلقة أو بكج مسلسل'), rtl('/pin التثبيتات الحالية (مصدر ثابت لكل مسلسل)'), rtl('/serpkey مفتاح SerpApi (Lens)'), rtl('/settings الإعدادات'), rtl('/clear امسح ترجمة حلقة'), rtl('/batch جهّز دفعة حلقات'), rtl('/order امسح ترتيب تراكات حلقة'), rtl('/stop أوقف الدفعة الشغالة')].join('\n') });
    else if (isPlainSearchText(text)) { if (!startSearch(() => onFind(chatId, text))) await tg('sendMessage', { chat_id: chatId, text: rtl(SEARCH_BUSY_TEXT) }).catch(() => {}); }
  } catch (e) {
    logErr('خطأ بمعالجة أمر', e);
  }
}

let running = false;
let stopped = false;

async function loop() {
  let offset = 0, fails = 0, drained = false;
  tg('setMyCommands', { commands: [
    { command: 'batch', description: 'جهّز دفعة حلقات (4/6/8/10/ALL)' },
    { command: 'names', description: 'ثبّت أسماء وأماكن مسلسل للتنصيص' },
    { command: 'order', description: 'امسح ترتيب تراكات حلقة' },
    { command: 'clear', description: 'امسح ترجمة حلقة' },
    { command: 'best', description: 'قارن تراكات الترجمة ورشّح الأفضل' },
    { command: 'settings', description: 'الإعدادات (ترتيب ASS وSRT، موديل البحث)' },
    { command: 'get', description: 'حمّل ترجمات حلقة أو بكج مسلسل' },
    { command: 'external', description: 'إضافة وإدارة الترجمات الخارجية' },
    { command: 'purge', description: 'امسح ترجمات (الأساسي) أو تراكات (الثاني) بتاريخ' },
    { command: 'stop', description: 'أوقف الدفعة الشغالة' },
    { command: 'find', description: 'ابحث عن فلم أو مسلسل بالاسم' },
    { command: 'actor', description: 'أعمال ممثل بالاسم' },
    { command: 'pin', description: 'التثبيتات الحالية (ألغِ تثبيت مصدر)' },
    { command: 'simkl', description: 'ربط متابعة الحلقات والأفلام' }
  ] }).catch(() => {});
  while (!stopped) {
    try {
      if (!drained) {
        const first = await tg('getUpdates', { offset: -1, limit: 1, timeout: 0 }, 10000, false);
        if (Array.isArray(first) && first.length) offset = first[first.length - 1].update_id + 1;
        drained = true;
        fails = 0;
        continue;
      }
      const ups = await tg('getUpdates', { offset, timeout: POLL_SEC, allowed_updates: ['message', 'callback_query'] }, (POLL_SEC + 10) * 1000, false);
      fails = 0;
      if (Array.isArray(ups)) {
        for (const u of ups) {
          offset = Math.max(offset, u.update_id + 1);
          await handleUpdate(u);
        }
      }
    } catch (e) {
      fails++;
      if (e && e.status === 409) logErr('تعارض: نسخة ثانية أو webhook يسأل نفس البوت', e);
      else if (e && e.status === 401) logErr('الرمز غير صحيح', e);
      else logErr('تعذر الاستماع', e);
      await sleep(e && e.status === 409 ? 5000 : e && e.status === 401 ? 60000 : Math.min(30000, 1000 * Math.pow(2, Math.min(fails, 5))));
    }
  }
  running = false;
}

function start() {
  if (!ENABLED || running) return;
  running = true;
  stopped = false;
  console.log('[بوت التحكم] تيليغرام يسمع أوامرك ⟵ ابعث /find أو /clear.');
  startDbWatch();
  simkl.start();
  loop().catch(() => { running = false; });
}

function stop() { stopped = true; simkl.stop(); }

search.init({ tg, withTimeout, logErr, answerCb, scrub, loadCtx, getCtx: () => ctx, getMeta, onRequest, takeCount, onBestTitle });
external.init({ tg, answerCb, getMeta, titleOf: (id,type) => notify?.titleOf(id,type), sendDoc: getter.sendDoc, tgDownload: search.tgDownload });
getter.init({ getMeta, cinemetaSearch, tg, withTimeout, logErr, answerCb, scrub, loadCtx, getCtx: () => ctx, parseRequest, loadLast, idsOf });
pinner.init({ tg, withTimeout, logErr, answerCb });
namesFix.init({ tg, withTimeout, logErr, answerCb, editMsg, rtl, latin, getNamesCur: () => namesCur, loadNamePins, sendNamesView, getMeta, trackKey, dropMem: key => { for (const fn of memDrops) { try { fn(key); } catch (e) {} } }, searchGemini: search.searchGemini, extractJson: search.extractJson, titleOf: sid => (notify && notify.titleOf ? notify.titleOf(sid, 'series') : null), LABELS, MAX_TRACK });
loadCtx().catch(() => {});

module.exports = {
  start, stop, noteTrack, noteContext, onDrop, enabled: ENABLED,
  _t: { sendSettings, onSettingsCallback, onSlotsCmd, settingsText, settingsKeyboard, currentSlots, handleUpdate, keyOf, hashOf, parseRequest, fetchTracks, startPath, leftInSeason, nextOf, getMeta, clearEpisode, clearTrack, clearOrder, configWithModel, swapPathConfig, trackRows, askOrder, onOrderTarget, orderAsks, getPendingOrder: () => pendingOrder, checkDbSize, reqs, finds, parseFind, parseQuery, parseEpisode, isPlainSearchText, cinemetaSearch, mergeResults, nameSim, foldText, osaDistance, jaroWinkler, trigramSim, extractJson, rankItems, onFind, getPendingEp: () => search.getPendingEp(), idle: () => lastSearch, isSearchBusy: () => searchBusy, getCtx: () => ctx, isBatchActive: () => !!activeBatch }
};
