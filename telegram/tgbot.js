'use strict';
const axios = require('axios');
const crypto = require('crypto');
const db = require('../core/core').database;
const { createBatchState, snapshot, reportSnapshot, pathRef, pathFor, HEARTBEAT_MS } = require('./batch-state');
const srcpins = require('../core/core').sourcePins;
const aiJobs = require('../core/ai-jobs');
const { displayTrackNumber } = aiJobs;
const menuTrackNumber = t => t.ai && t.ext === 'ass'
  ? displayTrackNumber(t.ext, t.track, true) : t.displayNumber || t.track;
const aiPins = require('../core/core').aiSourcePins;
const { supported: aiModelSupported, selectAiModel } = require('../ai/translation-race');
let aiClear = async () => ({ failed: 1 });
const registerAiClear = fn => { aiClear = fn; };
let lastAi = null;
function noteAiTrack(d) {
  if (!ENABLED || !d?.targetId || lastAi?.key === d.key) return;
  lastAi = { ...d, ai: true };
  void db.saveDoc('adj', 'last-ai', { d: lastAi });
}
async function lastAiOf() {
  if (!lastAi) lastAi = (await db.loadDoc('adj', 'last-ai'))?.d || null;
  return lastAi;
}
const { CORRECTOR_REV, TRACKS_TAG, isMistralModel, geminiModelFor, selectCorrectorModel } = require('../ai/corrector');
let notify = null;
try { notify = require('./tgnotify').notify; } catch (e) { notify = null; }
let filler = null;
try { filler = require('../meta/metadata').filler; } catch (e) { filler = null; }
let shared = null;
try { shared = require('../ai/ai').shared; } catch (e) { shared = null; }
const settings = require('../core/core').settings;
const search = require('./tgsearch');
const external = require('./tglibrary').external;
const getter = require('./tglibrary').downloads;
const pinner = require('./tgnotify').pins;
const { btnStyle, withStyle, trackStyle } = require('./tgnotify');
const namesFix = require('./tglibrary').names;
const { finds, latinDigits, clamp, maskKey, onFindCallback, onSmartCallback, IMAGE_MIMES, onImage, serpKeyCmd, onSerpKeyCmd, actorCmd, onActor, parseFind, parseEpisode, onFind, isPlainSearchText, parseQuery, cinemetaSearch, mergeResults, nameSim, foldText, osaDistance, jaroWinkler, trigramSim, extractJson, rankItems } = search;
const { seriesInfoFromTarget, bookKey } = require('../ai/name-book');

const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TG_CHAT = String(process.env.TELEGRAM_CHAT_ID || '').trim();
const ENABLED = !!(TG_TOKEN && TG_CHAT);
const batchState = createBatchState(db, TG_CHAT);
const API = 'https://api.telegram.org/bot';
const PORT = process.env.PORT || 7000;

const simkl = require('./tgnotify').simkl.createSimkl({ chat: TG_CHAT, send: tg });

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
  const post = b => axios.post(API + TG_TOKEN + '/' + method, b, { timeout: timeoutMs || 10000 });
  if (body && body.reply_markup && !btnStyle.isOn()) body = { ...body, reply_markup: btnStyle.strip(body.reply_markup) };
  try {
    const r = await post(body);
    return r && r.data && r.data.result;
  } catch (e) {
    const st = e && e.response && e.response.status;
    const data = e && e.response && e.response.data;
    if (st === 400 && body && btnStyle.isOn() && btnStyle.has(body.reply_markup)) {
      let plain = null;
      try { plain = await post({ ...body, reply_markup: btnStyle.strip(body.reply_markup) }); } catch (e2) { plain = null; }
      if (plain) { btnStyle.disable(); return plain.data && plain.data.result; }
    }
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
const { validId: validAraId } = require('../core/ara-clear');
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

let araClear = async ids => ({ ids, corrected: 0, lines: 0, names: 0, memory: 0, failed: 1 });
const registerAraClear = fn => { araClear = fn; };
async function clearEpisode(targetId) {
  const ids = new Set([targetId]);
  if (validAraId(targetId) && targetId.includes(':')) {
    const safe = fn => withTimeout(Promise.resolve().then(fn), STEP_TIMEOUT_MS);
    const [alt, lists] = await Promise.all([
      safe(() => require('../core/core').prefetch.alternateEpisodeListId(targetId)),
      safe(() => db.savedListsForEpisodes([targetId]))
    ]);
    if (alt) ids.add(alt);
    // A saved list records the exact ID the add-on mapped to. Only use an
    // unambiguous mapping for this episode, not a title-wide match.
    const fromLists = new Set();
    for (const row of lists || []) {
      const other = row.ep === targetId ? row.fin : row.fin === targetId ? row.ep : null;
      if (!other || !validAraId(other) || !other.includes(':') || other === targetId) continue;
      if (targetId.startsWith('kitsu:') !== other.startsWith('kitsu:') ||
          targetId.split(':')[0] === other.split(':')[0]) fromLists.add(other);
    }
    if (fromLists.size === 1) {
      const [other] = fromLists;
      if (!alt || other.startsWith('kitsu:') || targetId.startsWith('kitsu:') || alt === other) ids.add(other);
    }
  }
  return araClear([...ids]);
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

async function showClearPrompt(chatId, targetId, messageId, ai = false, onlyKey = null, desc = null) {
  const aiAss = ai && onlyKey && desc?.ext === 'ass'
    ? ' — ASS ' + displayTrackNumber(desc.ext, desc.trackNum, true) : '';
  pendingClear = null;
  const head = targetId ? await headOf(targetId) : [];
  const token = crypto.randomBytes(12).toString('hex');
  const text = [
    rtl(messageId ? '🗑 مسح ترجمة الحلقة المحددة' : '🗑 مسح ترجمة آخر حلقة'),
    ...head,
    ...(targetId ? [
      rtl(ai ? (onlyKey ? 'راح أمسح نتيجة تراك AI الأخير فقط' + aiAss + '.' : 'راح أمسح نتائج AI المحفوظة لهذي الحلقة (SRT وASS).') : 'راح أمسح تصحيح كل تراكات هذي الحلقة (SRT وASS) وكاش الأسطر وقواميس أسماء التراكات.'),
      rtl(ai ? 'ملفات التراكات الأصلية وترتيبها وذاكرة الأسطر تبقى.' :
        'بالطلب الجاي يبدأ التصحيح من الصفر. الملفات الأصلية والترتيب والتثبيتات وذاكرة أسماء المسلسل تبقى.')
    ] : [rtl('ما في حلقة شغّلتها بعد حتى أمسحها.')]),
    ...(ai ? [] : [rtl('لمسح نتائج AI: /clear ai أو /clear ai مع معرّف الحلقة.')]),
    rtl('حتى تختار حلقة ثانية، ابعث معرّفها هنا، مثال: ' + latin('tt1234567:2:5'))
  ].join('\n');
  const buttons = [];
  if (targetId) buttons.push({ text: '✅ نعم، امسح' + aiAss, callback_data: 'cy:' + token });
  buttons.push({ text: 'إلغاء', callback_data: 'cn:' + token });
  const prompt = { chat_id: chatId, text, reply_markup: { inline_keyboard: [buttons] }, disable_web_page_preview: true };
  // Arm only the buttons Telegram has acknowledged displaying.
  const result = messageId
    ? await tg('editMessageText', { ...prompt, message_id: messageId })
    : await tg('sendMessage', prompt);
  if (result && result.message_id) {
    pendingClear = { chatId, messageId: result.message_id, token, targetId, head, ai, onlyKey };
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
  if (prompt.ai) {
    const ids = await idsOf(prompt.targetId);
    const alt = await require('../core/core').prefetch.alternateEpisodeListId(prompt.targetId).catch(() => null);
    if (alt && !ids.includes(alt)) ids.push(alt);
    const r = await aiClear(ids, prompt.onlyKey);
    const summary = r.busy ? '⏳ الترجمة لا تزال تعمل. أعد المسح بعد انتهائها.' :
      '🗑 حُذفت ' + (r.deleted || 0) + ' نتيجة AI.' + (r.failed ? ' تعذّر بعض المسح؛ جرّب مرة ثانية.' : '');
    await editMsg(msg, [rtl(summary), ...prompt.head].join('\n'));
    return;
  }
  const r = await clearEpisode(prompt.targetId);
  if (r.busy) {
    console.log('[ARA clear] busy | ' + r.ids.join(' + '));
    await editMsg(msg, [rtl('⏳ التصحيح بعدها شغّال. أعد المسح بعد ما يخلص؛ ما انمسح شي.'), ...prompt.head].join('\n'));
    return;
  }
  console.log('[ARA clear] ' + (r.failed ? 'incomplete' : 'done') + ' | ' + r.ids.join(' + ') +
    ' | jobs=' + r.corrected + ' maps=' + r.lines + ' names=' + r.names + ' memory=' + r.memory + ' failed=' + r.failed);
  const out = [
    rtl(r.failed ? '⚠️ المسح لم يكتمل؛ جرّب مرة ثانية.' : '🗑 التصحيح السابق لن يُستعاد عند الطلب القادم.'),
    ...prompt.head,
    rtl('نتائج التراكات المحذوفة: ' + r.corrected),
    rtl('خرائط الأسطر المحذوفة من قاعدة البيانات: ' + r.lines + ' | من الذاكرة: ' + r.memory),
    rtl('قواميس التراكات المحذوفة: ' + r.names),
    rtl('عمليات الحذف الفاشلة: ' + r.failed)
  ];
  if (!r.failed) out.push(rtl('السجلات القديمة بلا معرّف تُمنع من الاستعادة وتُزال عند الوصول إليها أو انتهاء مدتها.'));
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

async function retryEpisode(targetId, ext, track, mode, rawOverride, beforeStart, batch) {
  const cleared = await clearTrack(targetId, ext, track, mode === 'z');
  const type = /^tt\d+$/.test(targetId) ? 'movie' : 'series';
  const tracks = await fetchTracks(type, targetId, rawOverride).catch(() => null);
  const t = tracks && tracks.find(x => x.ext === ext && x.track === track);
  if (!t) return { state: 'notfound', cleared };
  if (beforeStart) await beforeStart(t);
  const started = await startPath(t.path, true, batch);
  console.log('[إعادة تجهيز] ' + targetId + ' ' + ext.toUpperCase() + ' ' + track + (mode === 'z' ? ' (من الصفر)' : ' (الناقص فقط)') + (started === null ? ': تعذر البدء' : started ? ': بدأ' : ': جاهز') + (cleared.failed ? ' | خطوة مسح فشلت' : ''));
  return { state: started === null ? 'failed' : started ? 'started' : 'ready', cleared, selected: t };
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
  const r = await retryEpisode(targetId, ext, track, mode);
  if (r.state === 'notfound') { await edit(rtl('⚠️ انمسح التراك، بس ما لقيت ' + ext.toUpperCase() + ' ' + track + ' بالقائمة. شغّله من Nuvio.')); return; }
  if (r.state === 'failed') { await edit(rtl('⚠️ تعذر بدء التجهيز، جرّب مرة ثانية.')); return; }
  await edit(rtl(r.state === 'started' ? '🔁 بدأت إعادة التجهيز (' + (mode === 'z' ? 'من الصفر' : 'الناقص فقط') + ') ⏳ يوصلك إشعار لما يخلص.' : '✅ التراك جاهز، شغّله من Nuvio.'));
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

async function fetchTracks(type, targetId, rawOverride, batch, mode, refresh = false) {
  const rawCfg = rawOverride || ctx.rawConfig;
  const path = (rawCfg ? '/' + encodeURIComponent(rawCfg) : '')
    + '/subtitles/' + type + '/' + encodeURIComponent(targetId).replace(/%3A/gi, ':') + '.json?bgq=1' + (batch ? '&batch=1' : '')
    + (mode === 'best' ? '&best=1' : mode === 'manual' ? '&manual=1' : '') + (refresh ? '&refresh=1' : '');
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
      const pm = /\/stream-(ara|ai)\.(srt|ass)$/i.exec(u.pathname);
      if (!pm) continue;
      const ai = pm[1] === 'ai';
      if (ai && (!(mode === 'manual' || batch) || !settings.get('show_ai_always'))) continue;
      const site = s.site || (/^trans-(.+)-ara-(?:srt|ass)-\d+$/.exec(String(s.id || '')) || [])[1] || '';
      const ext = pm[2].toLowerCase();
      const track = Number(u.searchParams.get('track'));
      const targetId = u.searchParams.get('id');
      const id = parseRequest(targetId);
      out.push({ ext, track, site, ai, sourceLang: ai ? s.sourceLang || 'ai' : '', displayNumber: ai && ext === 'srt' ? (s.displayNumber || track) : displayTrackNumber(ext, track, ai), pinned: s.pinned === true, ready: s.ready === true, path: u.pathname + u.search,
        ...(mode === 'best' ? { sdhMeta: s.sdhMeta === true, uploader: s.uploader } : {}),
        source: String(s.source || '').toLowerCase(), name: String(s.rel || '').slice(0, mode === 'best' ? 1000 : 200),
        url: u.searchParams.get('url'), targetId: id?.targetId,
        epInfo: id && id.episode != null ? { season: id.season, episode: id.episode } : null });
    } catch (e) {}
  }
  out.sort((a, b) => (a.ext === b.ext ? (Number(!!a.sourceLang) - Number(!!b.sourceLang) || a.track - b.track) : a.ext === 'srt' ? -1 : 1));
  return out;
}

async function startPath(path, nopf, batch) {
  try {
    const aiPath = aiJobs.fromPath(path);
    const resume = aiPath && nopf && !path.includes('&airetry=1') && settings.get('show_ai_always');
    const res = await axios.get('http://127.0.0.1:' + PORT + path + (nopf ? '&nopf=1' : '') + (resume ? '&airetry=1' : ''), {
      headers: { 'x-forwarded-host': (ctx && ctx.host) || ('127.0.0.1:' + PORT), 'x-forwarded-proto': (ctx && ctx.proto) || 'https', ...(batch?.owner ? { 'x-nuvio-nonote': '1', 'x-nuvio-batch-lease': batch.owner } : {}) },
      timeout: START_TIMEOUT_MS, validateStatus: () => true, responseType: 'text'
    });
    if (batch?.owner && res.headers?.['x-nuvio-batch-paused'] === '1') {
      const e = new Error('batch dispatch no longer owned');
      e.batchLease = true;
      throw e;
    }
    if (aiPath) {
      const fname = String(res.headers?.['content-disposition'] || '');
      if (res.status !== 200 || !/Trans-(?:Track|Wait|Partial)/i.test(fname)) return null;
      return /Trans-(?:Wait|Partial)/i.test(fname);
    }
    return /قيد التنفيذ/.test(String(res.data || ''));
  } catch (e) {
    if (e.batchLease) throw e;
    return null;
  }
}

const rerequesting = new Set();

async function onRequest(chatId, rq, count, refresh = false) {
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
    let remainingIds;
    if (count === 'ALL' || count === 'END') {
      const plan = count === 'END' ? seriesPlan(rq, await getMeta(rq.imdb)) : await allBatchPlan(rq);
      remainingIds = plan.ids;
      if (plan.error) { await send(rtl(plan.error)); return; }
      count = plan.count;
      allMode = plan.mode;
    }
    const wait = await send(rtl('🔎 جاري جلب التراكات لـ ' + latin(title) + '... (جودة التجهيز بالخلفية، قد ياخذ حتى دقيقة)'));
    const tracks = await fetchTracks(type, rq.targetId, undefined, !!count, count ? undefined : 'manual', refresh);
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
    if (!tracks.length) { await finish(head.concat(rtl(count ? 'ما لقيت تراكات عربية لهذا العمل.' : 'ما لقيت تراكات لهذا العمل.')).join('\n')); return; }
    const h = crypto.createHash('sha1').update(rq.targetId + ':' + Date.now()).digest('hex').slice(0, 8);
    reqs.set(h, { targetId: rq.targetId, title, head, tracks, remainingIds, allMode, count: count || 0, model: '', gapMin: 0, lineIdx: -1 });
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
  const indexed = r.tracks.map((t, i) => ({ t, i }));
  // Group corrected ARA before AI while preserving each button's original index.
  for (const [ai, ext] of [[false, 'srt'], [false, 'ass'], [true, 'srt'], [true, 'ass']]) {
    const row = indexed.filter(x => x.t.ext === ext && Boolean(x.t.sourceLang) === ai).map(x => ({
      text: ext.toUpperCase() + ' ' + menuTrackNumber(x.t) + (x.t.site ? ' · ' + x.t.site : '') + (x.t.sourceLang ? ' ' + x.t.sourceLang : '') + (x.t.pinned ? ' 📌' : '') + (x.t.ready ? ' ✅' : ''),
      style: trackStyle(ext, !!x.t.sourceLang), callback_data: 'go:' + h + ':' + x.i
    }));
    for (let k = 0; k < row.length; k += 2) rows.push(row.slice(k, k + 2));
  }
  if (!r.count && /^tt\d+(?::\d+:\d+)?$/.test(r.targetId)) rows.push([{ text: '🔁 إعادة الطلب', callback_data: 'rr:' + h }]);
  if (r.count) {
    const models = BATCH_MODELS.map(m => ({ text: ((r.model || '') === m.model ? '✅ ' : '') + '🧠 ' + m.label, callback_data: 'bm:' + h + ':' + m.code }));
    rows.push(models.slice(0, 2), models.slice(2));
  }
  if (r.count) rows.push(GAP_CHOICES_MIN.map(min => ({ text: (gapMinOf(r.count, r.gapMin) === min ? '✅ ' : '') + '⏱ ' + min + ' دقائق', callback_data: 'bg:' + h + ':' + min })));
  return rows;
}

const orderKeyOf = id => 'corr_pins_' + id + TRACKS_TAG;

async function dropListAndOrder(targetId) {
  const ids = await idsOf(targetId);
  const alt = await withTimeout(require('../core/core').prefetch.alternateEpisodeListId(targetId), STEP_TIMEOUT_MS);
  if (alt && !ids.includes(alt)) ids.push(alt);
  const res = { ids, pins: 0, lists: 0, failed: 0 };
  for (const id of ids) {
    const key = orderKeyOf(id);
    for (const fn of memDrops) { try { fn(key); } catch (e) {} }
    const n = await withTimeout(db.deleteDoc('job', key), STEP_TIMEOUT_MS);
    if (typeof n !== 'number' || n < 0) res.failed++; else res.pins += n;
  }
  const l = await withTimeout(db.deleteLists(ids), STEP_TIMEOUT_MS);
  if (typeof l !== 'number' || l < 0) res.failed++; else res.lists = l;
  return res;
}

async function onRerequestCallback(cq) {
  const m = /^rr:([0-9a-f]{8})$/.exec(String(cq.data || ''));
  const r = m && reqs.get(m[1]);
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  const rq = r && parseRequest(r.targetId);
  if (!r || !rq || r.count || !chatId) { await answerCb(cq, 'انتهت صلاحية هذي القائمة، ابعث الرقم من جديد'); return; }
  if (rerequesting.has(r.targetId)) { await answerCb(cq, 'إعادة الطلب جارية لهذي الحلقة'); return; }
  rerequesting.add(r.targetId);
  try {
    await answerCb(cq, 'جاري مسح الترتيب وإعادة الطلب...');
    reqs.delete(m[1]);
    await editMsg(cq.message, r.head.concat(rtl('🧹 جاري مسح ترتيب التراكات والقائمة المحفوظة...')).join('\n'));
    const cleared = await dropListAndOrder(r.targetId);
    try {
      const araFetch = require('../sources/araFetch');
      for (const id of cleared.ids) {
        const x = /^(tt\d+):(\d+):(\d+)$/.exec(id);
        if (x) araFetch.forgetResults(x[1], +x[2], +x[3]);
      }
    } catch (e) {}
    console.log('[إعادة طلب] ' + cleared.ids.join(' + ') + ': ' + cleared.pins + ' ترتيب، ' + cleared.lists + ' قائمة' + (cleared.failed ? ' (' + cleared.failed + ' خطوة فشلت)' : ''));
    const lines = [cleared.failed
      ? '⚠️ المسح ما اكتمل (قاعدة البيانات ما ردّت بـ ' + cleared.failed + ' خطوة)، جاري إعادة الطلب.'
      : '🧹 انمسح ترتيب التراكات والقائمة المحفوظة. جاري إعادة الطلب بإعدادات الخانات الحالية.',
      '🎞 التراكات المصحّحة ما انمسحت.'];
    await editMsg(cq.message, r.head.concat(lines.map(x => rtl(x))).join('\n'));
    await onRequest(chatId, rq, 0, true);
  } finally {
    rerequesting.delete(r.targetId);
  }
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

function batchConfigOf(raw) {
  try { return JSON.parse(raw); } catch { return JSON.parse(decodeURIComponent(raw)); }
}

function configWithModel(raw, model) {
  try {
    const d = batchConfigOf(raw);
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
  const label = t.ext.toUpperCase() + ' تراك ' + menuTrackNumber(t) + (t.sourceLang ? ' · ' + t.site + ' ' + t.sourceLang : '');
  if (t.ai && !settings.get('show_ai_always')) { await answerCb(cq, 'عرض AI مطفأ؛ اختَر تراك المصحح أو فعّل AI بالإعدادات'); return; }
  if (r.count && t.ai && r.model && !aiModelSupported(r.model)) { await answerCb(cq, 'اختَر Gemini 3.1 Lite أو 3.5 Lite لدفعة AI'); return; }
  if (r.count) {
    await answerCb(cq, 'بدأت الدفعة');
    reqs.delete(m[1]);
    const opt = BATCH_MODELS.find(x => x.model === (r.model || ''));
    const head = r.model ? r.head.concat(rtl('🧠 الموديل: ' + latin(opt ? opt.label : r.model))) : r.head;
    await startBatch({ chat: cq.message && cq.message.chat, messageId: cq.message && cq.message.message_id, targetId: r.targetId, title: r.title, head, track: t, count: r.count, allMode: r.allMode, remainingIds: r.remainingIds, model: r.model || '', gapMs: r.gapMin ? r.gapMin * 60000 : 0 });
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

const COUNTS = [4, 6, 8, 10, 'ALL', 'END'];
const ABSOLUTE_BATCH_LIMIT = 50;
const GAP_SMALL_MS = 5 * 60 * 1000;
const GAP_BIG_MS = 10 * 60 * 1000;
function batchGapMs(count) { return (count || 0) <= 4 ? GAP_SMALL_MS : GAP_BIG_MS; }
const GAP_CHOICES_MIN = [5, 10];
const gapMinOf = (count, chosen) => chosen || (batchGapMs(count) / 60000);
function batchLineText(count, chosen, allMode) {
  const boundary = allMode === 'series' ? 'إلى نهاية العمل' : allMode === 'absolute' ? 'بالترقيم المطلق' : 'تتوقف بنهاية الموسم';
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
    reply_markup: { inline_keyboard: [COUNTS.map(n => ({ text: n === 'END' ? 'للنهاية' : String(n), callback_data: 'bn:' + n })), [{ text: 'إلغاء', callback_data: 'bn:0' }]] }
  });
}

async function onCountCallback(cq) {
  const value = String(cq.data || '').slice(3);
  const n = COUNTS.find(option => String(option) === value);
  if (value === '0') { pendingCount = null; await answerCb(cq, 'تم الإلغاء'); await editMsg(cq.message, rtl('تم إلغاء الدفعة.')); return; }
  if (!n) { await answerCb(cq, 'خيار غير صالح'); return; }
  pendingCount = { n, at: Date.now() };
  const label = n === 'END' ? 'للنهاية — إلى آخر حلقة متوفرة من العمل' : n === 'ALL' ? 'ALL — إلى نهاية الموسم، أو حتى 50 حلقة بالترقيم المطلق' : n + ' حلقات';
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
    const episodes = new Set();
    const all = new Map();
    const aired = new Map();
    const airedEpisodes = new Set();
    const now = Date.now();
    for (const v of videos) {
      const s = parseInt(v.season, 10);
      const e = parseInt(v.episode != null ? v.episode : v.number, 10);
      if (!(s > 0) || !(e > 0)) continue;
      episodes.add(s + ':' + e);
      if (e > (all.get(s) || 0)) all.set(s, e);
      const t = v.released ? Date.parse(v.released) : NaN;
      if (isNaN(t) || t <= now) {
        airedEpisodes.add(s + ':' + e);
        if (e > (aired.get(s) || 0)) aired.set(s, e);
      }
    }
    const v = all.size ? { all, aired, airedEpisodes, episodeCount: episodes.size, title: res.data.meta.name } : null;
    if (v) metaCache.set(imdb, { v, at: Date.now() });
    return v;
  } catch (e) {
    return null;
  }
}

function seriesPlan({ imdb, season, episode }, meta) {
  if (!meta?.all.has(season)) return { error: '⚠️ تعذّر تحديد حلقات العمل.' };
  const absolute = season === 1 && episode > meta.all.get(1);
  const ids = [];
  let offset = 0;
  for (const [s, last] of [...meta.all].sort((a,b) => a[0] - b[0])) {
    for (let e = 1; e <= last; e++) {
      if (meta.airedEpisodes.has(s + ':' + e)) ids.push(imdb + ':' + (absolute ? '1:' + (offset + e) : s + ':' + e));
    }
    offset += last;
  }
  const start = ids.indexOf([imdb,season,episode].join(':'));
  if (start < 0) return { error: '⚠️ حلقة البداية خارج نطاق الحلقات المتوفرة.' };
  return { ids: ids.slice(start), count: ids.length - start, mode: 'series' };
}

async function nextInSeries(ids, current, skipAhead) {
  const end = { end: 'انتهت حلقات العمل المتوفرة' };
  if (current + 1 >= ids.length) return end;
  let skip;
  try { skip = await skipAhead?.(ids[current], null, null, true); } catch {}
  if (skip?.allFiller) return { end: 'باقي حلقات العمل حشو' };
  let next = current + 1;
  if (skip?.targetId) {
    const index = ids.indexOf(skip.targetId, next);
    if (index >= 0) next = index;
    else if (ids.length - next <= skip.skipped) return end;
  }
  const fillerIds = ids.slice(current + 1, next);
  return { id: ids[next], consumed: next - current, skipped: fillerIds.length, fillerIds, from: skip?.from, to: skip?.to };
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

async function epInfo(id) {
  try {
    const ep = notify && notify.describeEpisode ? await notify.describeEpisode(id) : null;
    if (ep && ep.text) return { text: ep.text, altId: ep.alt && ep.alt.id ? String(ep.alt.id) : '' };
  } catch (e) {}
  return { text: id, altId: '' };
}

async function epText(id) { return (await epInfo(id)).text; }

function renderBatch(b) {
  const out = [rtl('📦 دفعة تجهيز: ' + b.count + ' حلقات'), ...b.head.slice(0, 1), rtl('📄 التراك: ' + latin(b.ext.toUpperCase() + ' ' + displayTrackNumber(b.ext, b.track, b.ai)))];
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
  if (!b.chat) return Promise.resolve(null);
  return tg('sendMessage', { chat_id: b.chat.id, text: lines.map(rtl).join('\n'), disable_web_page_preview: true }).catch(() => {});
}

function pushBatch(b) {
  if (!b.chat) return Promise.resolve();
  return editMsg({ chat: b.chat, message_id: b.messageId }, renderBatch(b));
}

function pickBatchTrack(tracks, ext, want, pin, ai = false) {
  const same = (tracks || []).filter(x => x.ext === ext && x.track >= 1 && !!x.ai === ai).sort((a, b) => a.track - b.track);
  if (!same.length) return null;
  if (pin) {
    const match = same.find(x => x.pinned && (ai ? aiPins : srcpins).matches(pin,
      { url: x.url, _site: x.source, name: x.name, lang: x.sourceLang }));
    if (match) return { t: match, exact: true, pinned: true };
  }
  if (ai) {
    const pinned = same.find(x => x.pinned);
    if (pinned) return { t: pinned, exact: pinned.track === want, pinned: true };
  }
  const exact = same.find(x => x.track === want);
  if (exact) return { t: exact, exact: true };
  if (ai) {
    const t = aiJobs.chooseTrack(same, want);
    return { t, exact: false };
  }
  const lower = same.filter(x => x.track < want);
  return { t: lower.length ? lower[lower.length - 1] : same[0], exact: false };
}

const BATCH_REPORT_WAIT_MS = 15 * 60 * 1000;
const BATCH_REPORT_KEEP = 10;
const BATCH_REPORT_ROW = 9;
const BATCH_REPORT_LIST = 8;
const BATCH_REASONS_MAX = 8;
const BATCH_WAITING_MAX = 6;
const batchReports = new Map();
const batchWaiting = new Set();
const batchPersistence = () => settings.get('persistent_batches') === true;
const batchStorageError = 'تعذّر حفظ حالة الدفعة في قاعدة البيانات. جرّب مرة ثانية.';
const batchBusy = 'في دفعة نشطة أو بانتظار الاستئناف. اكتب /stop لإيقافها.';
async function durableBatchLive() {
  const doc = await batchState.read();
  return !!doc?.state && new Date(doc.until) > new Date();
}
const batchReportKey = /^(?:[0-9a-f]{8}|[0-9a-f]{24})$/;
const newBatchKey = () => crypto.randomBytes(12).toString('hex');
let batchRecoveryTimer;
let batchRecovering = false;
let batchAdmission = false;

function hydrateReport(saved) {
  const { eps, retryRun, ...fields } = saved;
  const rep = { ...fields, eps: [], byId: new Map(), timer: null, durable: true };
  for (const row of eps) {
    const rec = addRec(rep, { ...row, ...(row.res === null && row.dispatching ? { res: undefined } : {}) });
    if (row.altId) setAlt(rep, rec, row.altId);
  }
  rep.retryRun = retryRun ? { stopped: retryRun.stopped, recs: retryRun.indexes.map(i => rep.eps[i]).filter(Boolean) } : null;
  return rep;
}

function writeReport(rep, leased = false) {
  if (!rep.durable) return Promise.resolve();
  const saved = reportSnapshot(rep);
  const write = (rep.reportWrite || Promise.resolve()).catch(() => {}).then(async () => {
    rep.reportVersion = await batchState.saveReport(saved, rep.reportVersion, leased);
  }).catch(e => {
    if (e.code === 'REPORT_OWNERSHIP_LOST') forgetStaleReport(rep);
    throw e;
  });
  rep.reportWrite = write;
  return write;
}

function forgetStaleReport(rep) {
  rep.reportLost = true;
  if (rep.timer) clearTimeout(rep.timer);
  rep.timer = null;
  batchWaiting.delete(rep);
  if (batchReports.get(rep.key) === rep) batchReports.delete(rep.key);
}

function persistBatch(b) {
  if (!b.owner) return Promise.resolve();
  const state = snapshot(b);
  const write = (b.write || Promise.resolve()).then(async () => {
    if (await batchState.save(b.owner, state)) {
      b.stopped = true;
      wakeBatch(b);
    }
  });
  b.write = write;
  return write;
}

function wakeBatch(b) {
  if (b.timer) clearTimeout(b.timer);
  if (b.wake) b.wake();
}

function loseBatch(b, error) {
  if (b.lost || b.released) return;
  b.lost = true;
  wakeBatch(b);
  logErr('تعذر حفظ الدفعة؛ أوقفت إطلاق حلقات جديدة', error);
  if (error?.message !== 'batch lease lost' && !error?.batchLease) {
    batchNotice(b, ['⚠️ تعذّر حفظ تقدم الدفعة؛ توقفت عن بدء حلقات جديدة.']);
  }
}

function ownBatch(b, owner) {
  b.owner = owner;
  b.rep.durable = !!owner || !!b.rep.durable;
  b.rep.runner = b;
  b.rep.runKey = b.runKey;
  activeBatch = b;
  if (owner) {
    b.heartbeat = setInterval(() => {
      // A checkpoint already extends the lease. Do not write an older
      // snapshot on a heartbeat, or queue unbounded writes during an outage.
      if (b.heartbeatBusy || b.lost) return;
      b.heartbeatBusy = true;
      batchState.save(owner).then(stop => {
        if (stop && !b.released) { b.stopped = true; wakeBatch(b); }
      }).catch(e => loseBatch(b, e)).finally(() => { b.heartbeatBusy = false; });
    }, HEARTBEAT_MS);
    b.heartbeat.unref?.();
  }
}

async function releaseBatch(b, terminal) {
  clearInterval(b.heartbeat);
  try {
    if (b.owner && terminal && !b.lost) {
      await b.write;
      await batchState.finish(b.owner);
    } else if (b.owner && !b.lost) await batchState.pause(b.owner);
  } finally {
    b.released = true;
    if (b.rep.runner === b) b.rep.runner = null;
    if (activeBatch === b) activeBatch = null;
  }
}

function restoredRun(state) {
  const b = { ...state.batch, runKey: state.key, rep: hydrateReport(state.report), restored: true };
  // Reuse the existing Telegram context for service keys. The original batch
  // model override, not the operator's current selection, drives this batch.
  b.rawOverride = b.model ? configWithModel(ctx?.rawConfig, b.model) : '';
  b.firstPath = pathFor(b.firstRef, b.rawOverride || ctx?.rawConfig);
  return b;
}

async function findReport(key) {
  if (!batchReportKey.test(key)) return null;
  // Read across instances; local-only reports still work with persistence off.
  const local = batchReports.get(key);
  if (local && (!local.durable || local.retrying && activeBatch?.rep === local)) return local;
  return (await batchState.loadReport(key).then(r => r && hydrateReport(r))) || local || null;
}

async function savedBatchResult(rep, rec) {
  const done = () => ({ kind: 'done', pin: 'none', pinRetry: false, secs: 0, doneBy: '', ts: Date.now() });
  if (rep.ai) {
    if (!rec.aiKey) return null;
    const rows = await db.aiJobsByEpisode([rec.storageId || rec.id, rec.id]);
    const match = rows?.find(d => d.ext === rep.ext && (d.key === rec.aiKey || d.requestedKey === rec.aiKey || d.linkKey === rec.aiKey));
    if (match) {
      return { ...done(), jobKey: match.key, targetId: match.id };
    }
    const legacy = await db.loadDoc('job', rec.aiKey);
    return legacy?.content ? { ...done(), jobKey: rec.aiKey, targetId: rec.storageId || rec.id } : null;
  }
  for (const id of new Set([rec.storageId || rec.id, rec.altId || rec.id, rec.id])) {
    const stored = await db.loadDoc('job', trackKey('ARA-' + rep.ext.toUpperCase(), id, rec.track || rep.track));
    if (stored?.content) return { ...done(), targetId: id };
  }
  return null;
}

async function recoverLaunched(b) {
  // Only invoked after a manual claim. Already saved episodes merely regain
  // their report status; an interrupted job reuses its original stream/cache.
  for (const rec of b.rep.eps) {
    if (b.stopped || b.lost) break;
    if (rec.kind !== 'ep' || rec.result || (rec.res !== true && !rec.retrying) || rec === b.rep.eps[b.pending?.index]) continue;
    const saved = await savedBatchResult(b.rep, rec);
    if (saved) {
      rec.result = saved; rec.retrying = false;
    } else if (pathRef(rec.path)) {
      if (b.nextAt > Date.now()) await sleepFor(b, b.nextAt - Date.now());
      await persistBatch(b);
      if (b.stopped || b.lost) break;
      const r = await startPath(pathFor(pathRef(rec.path), b.rawOverride || ctx?.rawConfig), true, b);
      rec.res = r;
      rec.retrying = false;
      b.nextAt = Date.now() + (r ? (b.retryIds ? b.rep.gapMs || batchGapMs(b.retryIds.length) : b.gapMs || batchGapMs(b.count)) : READY_GAP_MS);
    }
    await persistBatch(b);
  }
}

async function recoverBatches() {
  if (batchRecovering) return;
  batchRecovering = true;
  try {
    const doc = batchPersistence() && await batchState.read();
    const paused = doc?.state && new Date(doc.until) <= new Date();
    const terminal = paused && (doc.state.batch.final || doc.stopRequested || doc.state.batch.stopped);
    const notice = paused && !terminal && await batchState.takeNotice(doc);
    if (notice) {
      const { batch: b, report: rep } = doc.state;
      const n = doc.state.kind === 'retry' ? b.offset : b.started || 0;
      const total = doc.state.kind === 'retry' ? b.retryIds.length : b.count;
      const completed = rep.eps.filter(r => r.kind === 'ep' && recIcon(r) !== '❔' && !['🧩', '❌'].includes(recIcon(r))).length;
      try {
        const msg = await tg('sendMessage', { chat_id: b.chat.id, text: [
          rtl(doc.state.kind === 'retry' ? '⏸ توقفت دفعة إعادة المتعثرة عند إعادة التشغيل' : '⏸ توقفت دفعة التجهيز عند إعادة التشغيل'),
          ...b.head.slice(0, 1),
          rtl((b.ai ? 'AI ' : 'ARA ') + b.ext.toUpperCase() + ' ' + displayTrackNumber(b.ext, b.track, b.ai) +
            ' · أُرسلت ' + n + '/' + total + ' · جاهزة بحسب التقرير: ' + completed)
        ].join('\n'), reply_markup: { inline_keyboard: [[{ text: '▶️ استئناف الدفعة', callback_data: 'bs:' + doc.state.key }]] } });
        if (!msg?.message_id) throw new Error('batch notice not acknowledged');
      } catch (e) { await batchState.releaseNotice(doc, notice); throw e; }
      await batchState.confirmNotice(doc, notice);
    }
    if (terminal && !activeBatch && !batchAdmission) {
      // Terminal checkpoint: restore report publication, never dispatch.
      const claim = await batchState.claim(null, doc.state.key);
      if (claim) {
        const b = restoredRun(claim.state);
        b.stopped = b.stopped || claim.stopped;
        ownBatch(b, claim.owner);
        launchRunner(b);
      }
    }
    for (const { report: saved } of await batchState.pendingReports()) {
      if ([...batchWaiting].some(rep => rep.key === saved.key)) continue;
      const rep = hydrateReport(saved);
      for (const rec of rep.eps) {
        if (rec.kind !== 'ep' || rec.result || (rec.res !== true && !rec.retrying)) continue;
        rec.result = await savedBatchResult(rep, rec);
        if (rec.result) rec.retrying = false;
      }
      if (!pendingOf(rep) || rep.deadline <= Date.now()) await finalizeReport(rep);
    }
  } catch (e) { logErr('تعذر استعادة حالة الدفعات', e); }
  finally { batchRecovering = false; }
}

function launchRunner(b) {
  const work = async () => {
    if (b.restored && !b.stopped && !b.final) await recoverLaunched(b);
    if (b.retryIds) return runRetry(b.rep, b, b.retryIds.map(i => b.rep.eps[i]).filter(Boolean));
    return runBatch(b);
  };
  work().catch(async e => {
    loseBatch(b, e);
    batchWaiting.delete(b.rep);
    await releaseBatch(b, false).catch(() => {});
  });
}

async function onBatchResume(cq) {
  const key = cq.data.slice(3);
  if (!batchReportKey.test(key)) return answerCb(cq, 'زر غير صالح');
  if (!batchPersistence()) return answerCb(cq, 'حفظ الدفعات مطفأ من الإعدادات.');
  if (activeBatch || batchAdmission) return answerCb(cq, batchBusy);
  batchAdmission = true;
  try {
    if (!ctx) await loadCtx();
    if (!ctx) return await answerCb(cq, 'افتح حلقة من Nuvio مرة وحدة أول.');
    const claim = await batchState.claim(null, key);
    if (!claim) return await answerCb(cq, 'الدفعة شغالة أو انتهت، أو أن النسخة السابقة لم تتوقف بعد.');
    if (claim.state.kind === 'batch' && claim.state.batch.ai && !settings.get('show_ai_always') && !claim.state.batch.stopped && !claim.stopped) {
      await batchState.pause(claim.owner);
      return await answerCb(cq, 'فعّل عرض AI من الإعدادات قبل الاستئناف.');
    }
    const b = restoredRun(claim.state);
    b.stopped = b.stopped || claim.stopped;
    ownBatch(b, claim.owner);
    trackRep(b.rep);
    await answerCb(cq, b.stopped ? 'الدفعة موقوفة.' : 'استؤنفت الدفعة ✅').catch(() => {});
    if (!b.stopped) await batchNotice(b, ['▶️ استؤنفت الدفعة بنجاح', ...b.head.slice(0, 1)]);
    launchRunner(b);
  } catch (e) {
    logErr('تعذر استئناف الدفعة', e);
    await answerCb(cq, batchStorageError);
  } finally { batchAdmission = false; }
}

const pad2 = n => (n < 10 ? '0' : '') + n;
const mmss = s => Math.floor(s / 60) + ':' + pad2(s % 60);
const arEps = n => arCount(n, 'حلقة وحدة', 'حلقتين', 'حلقات', 'حلقة');

function arDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return s + ' ثانية';
  const mins = Math.round(s / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const mp = arCount(m, 'دقيقة', 'دقيقتين', 'دقائق', 'دقيقة');
  if (!h) return mp;
  const hp = h === 1 ? 'ساعة' : h === 2 ? 'ساعتين' : h <= 10 ? h + ' ساعات' : h + ' ساعة';
  return m ? hp + ' و' + mp : hp;
}

function parseEpId(id) {
  const m = /^tt\d+:(\d+):(\d+)$/.exec(String(id || ''));
  return m ? { season: +m[1], ep: +m[2] } : { season: 0, ep: 0 };
}

const trackOfPath = path => { const m = /[?&]track=(\d+)/.exec(String(path || '')); return m ? +m[1] : 0; };

function newBatchRep(b) {
  return {
    key: newBatchKey(), chat: b.chat, msg: null, ai: b.ai, ext: b.ext, track: b.track, allMode: b.allMode,
    title: b.title, head: b.head.slice(0, 1), startId: b.targetId, rawOverride: b.rawOverride, gapMs: b.gapMs, count: b.count,
    startedAt: Date.now(), final: '', eps: [], byId: new Map(), ended: false, done: false, timer: null, retrying: false,
    durationSec: 0, slowText: undefined, retryRun: null, text: '', entities: []
  };
}

function trackRep(rep) {
  while (batchWaiting.size >= BATCH_WAITING_MAX) {
    const old = batchWaiting.values().next().value;
    batchWaiting.delete(old);
    finalizeReport(old).catch(() => {});
  }
  batchWaiting.add(rep);
}

function addRec(rep, rec) {
  rep.eps.push(rec);
  if (rec.kind === 'ep') {
    rep.byId.set(rec.id, rec);
    if ((rep.ai || rep.durable) && rec.storageId && !rep.byId.has(rec.storageId)) rep.byId.set(rec.storageId, rec);
  }
  return rec;
}

function addFillerRecs(rep, cur, nx) {
  const p = parseEpId(cur);
  for (let i = 1; i < (nx.consumed || 1) && i <= 60; i++) addRec(rep, { kind: 'skip', why: 'filler', season: p.season, ep: p.ep + i });
}

function setAlt(rep, rec, altId) {
  rec.altId = altId || '';
  if (rec.altId && !rep.byId.has(rec.altId)) rep.byId.set(rec.altId, rec);
  const m = /^tt\d+:1:(\d+)$/.exec(rec.altId);
  rec.abs = m && rec.season !== 1 ? m[1] : '';
}

const PROBLEM_ICONS = new Set(['⚠️', '🧩', '❌', '❔']);

function recIcon(rec) {
  if (rec.kind === 'skip') return '⏭';
  const r = rec.result;
  if (!r) return rec.res === null ? '❌' : rec.res === false ? '☑️' : '❔';
  if (r.kind === 'done') {
    if (r.pin === 'on') return r.pinRetry ? '🔄' : '📌';
    return r.pin === 'missing' || r.pin === 'moved' ? '⚠️' : '✅';
  }
  if (r.kind === 'partial') return r.allFailed ? '❌' : '🧩';
  return '❌';
}

const epRef = rec => String(rec.ep) + (rec.abs ? ' (' + rec.abs + ')' : '');

function epsPhrase(recs) {
  const shown = recs.slice(0, BATCH_REPORT_LIST);
  const more = recs.length - shown.length;
  return (recs.length === 1 ? 'حلقة ' : 'حلقات ') + latin(shown.map(epRef).join(', ')) + (more > 0 ? ' و' + more + ' أخرى' : '');
}

function modelsLine(eps) {
  const by = new Map();
  for (const rec of eps) {
    const r = rec.result;
    if (!r || !r.doneBy || (r.kind !== 'done' && r.kind !== 'partial')) continue;
    if (!by.has(r.doneBy)) by.set(r.doneBy, []);
    by.get(r.doneBy).push(rec);
  }
  if (!by.size) return '';
  const rows = [...by.entries()].sort((a, b) => b[1].length - a[1].length);
  const parts = ['🧠 ' + latin(rows[0][0]) + ': ' + arEps(rows[0][1].length)];
  for (const [name, recs] of rows.slice(1)) parts.push('🚑 إنقاذ بـ ' + latin(name) + ': ' + epsPhrase(recs));
  return parts.join(' · ');
}

function googleLine(t0, t1) {
  if (!notify || !notify.apiErrorsBetween) return '';
  const g = notify.apiErrorsBetween(t0, t1);
  if (!g.overload && !g.quota && !g.other) return '⚡ Google: بدون أخطاء';
  return '⚡ اختناق Google (503): ' + g.overload + ' · حصة (429): ' + g.quota + (g.other ? ' · غيرها: ' + g.other : '');
}

function googleHint(rec) {
  if (!notify || !notify.apiErrorsBetween) return '';
  const g = notify.apiErrorsBetween(rec.startedAt || 0, (rec.result && rec.result.ts) || Date.now());
  return g.quota ? ' (حصة Google 429)' : g.overload ? ' (اختناق Google 503)' : '';
}

function reasonOf(rep, rec, icon) {
  const r = rec.result;
  if (rec.kind === 'skip') return 'تخطيتها (' + (rec.why === 'list' ? 'تعذر جلب القائمة' : 'ما لقيت أي ' + rep.ext.toUpperCase()) + ')';
  if (!r) return icon === '❌' ? 'تعذر بدء التجهيز.' : 'ما وصلتني نتيجتها (يمكن لسا شغّالة، تابع إشعاراتها).';
  const pinName = r.pinInfo ? latin((r.pinInfo.site + ' ' + r.pinInfo.pack).trim()) : '';
  if (icon === '⚠️') {
    return r.pin === 'moved' && r.pinInfo
      ? 'المثبّت (' + pinName + ') وقع بتراك ' + r.at + ' بدل ' + r.pinInfo.track + '.'
      : 'المثبّت' + (pinName ? ' (' + pinName + ')' : '') + ' ما كان بقائمة الجلب أصلاً، استعملت الترتيب العادي.';
  }
  if (icon === '🧩') return 'ناقص ' + r.missing + ' سطر من ' + r.total + ' بعد ' + (r.rounds || '?') + ' جولات' + googleHint(rec) + '.';
  if (r.kind === 'partial') return 'فشل كلي، كل الأسطر ما انترجمت' + googleHint(rec) + '.';
  if (r.kind === 'failed') return 'الملف الأصلي ما انحمّل أو ما انستخرج.';
  return 'خطأ غير متوقع' + (r.error ? ': ' + r.error : '') + '.';
}

function retryListOf(rep) {
  return rep.eps.filter(rec => {
    if (rec.kind !== 'ep' || rec.retrying) return false;
    const ic = recIcon(rec);
    return ic === '🧩' || ic === '❌';
  });
}

function buildBatchReport(rep) {
  const eps = rep.eps.filter(r => r.kind === 'ep');
  const icons = rep.eps.map(recIcon);
  const lines = [];
  const quotes = [];
  const add = t => { lines.push(t); return lines.length - 1; };
  const s0 = parseEpId(rep.startId);
  add(rtl('📊 تقرير الدفعة'));
  for (const h of rep.head) add(h);
  add(rtl('📄 التراك: ' + latin((rep.ai ? 'AI ' : '') + rep.ext.toUpperCase() + ' ' + displayTrackNumber(rep.ext, rep.track, rep.ai)) + (rep.allMode === 'absolute' || rep.allMode === 'series' || !s0.season ? '' : ' — الموسم ' + s0.season)));
  add(rtl(rep.final || '🏁 انتهت الدفعة'));
  const lastTs = Math.max(rep.startedAt, ...eps.map(r => (r.result && r.result.ts) || r.startedAt || 0));
  if (!rep.durationSec) rep.durationSec = Math.round((lastTs - rep.startedAt) / 1000);
  if (rep.slowText === undefined) {
    let slow = null;
    for (const rec of eps) if (rec.result && rec.result.secs > (slow ? slow.result.secs : 0)) slow = rec;
    rep.slowText = slow ? ' · 🐢 الأبطأ: حلقة ' + latin(epRef(slow) + ' (' + mmss(slow.result.secs) + ')') : '';
  }
  add(rtl('⏱ ' + arDuration(rep.durationSec) + rep.slowText));
  add('');

  const bucket = { '✅': [], '☑️': [], '📌': [], '🔄': [], '⚠️': [], '🧩': [], '❌': [], '❔': [] };
  const skipped = [];
  let filler = 0;
  rep.eps.forEach((rec, i) => {
    if (rec.kind === 'skip') { if (rec.why === 'filler') filler++; else skipped.push(rec); return; }
    bucket[icons[i]].push(rec);
  });
  const cnt = (ic, label, recs, withEps) => add(rtl(ic + ' ' + label + ': ' + recs.length + (withEps ? ' — ' + epsPhrase(recs) : '')));
  if (bucket['✅'].length) cnt('✅', 'تمت', bucket['✅']);
  if (bucket['☑️'].length) cnt('☑️', 'جاهزة أصلاً', bucket['☑️']);
  if (bucket['📌'].length) cnt('📌', 'مثبّت من أول محاولة', bucket['📌']);
  if (bucket['🔄'].length) cnt('🔄', 'رجع بإعادة المحاولة', bucket['🔄'], true);
  if (rep.retryRun) {
    const ok = rep.retryRun.recs.filter(rec => !PROBLEM_ICONS.has(recIcon(rec))).length;
    add(rtl('🔁 إعادة المتعثرة: نجحت ' + ok + ' من ' + rep.retryRun.recs.length + (rep.retryRun.stopped ? ' (توقفت الإعادة)' : '')));
  }
  const q0 = lines.length;
  if (bucket['⚠️'].length) cnt('⚠️', 'المثبّت غير موجود', bucket['⚠️'], true);
  if (bucket['🧩'].length) cnt('🧩', 'ناقص أسطر', bucket['🧩'], true);
  if (bucket['❌'].length) cnt('❌', 'فشل', bucket['❌'], true);
  if (bucket['❔'].length) cnt('❔', 'ما وصلت نتيجتها', bucket['❔'], true);
  if (skipped.length) cnt('⏭', 'تخطيت', skipped, true);
  const hasProblem = lines.length > q0;
  if (hasProblem) quotes.push([q0, lines.length - 1]);
  else if (eps.length) add(rtl('✨ بدون أي تعثّر'));
  if (filler) add(rtl('⏭ حشو تجاوزته: ' + filler));

  add('');
  add(rtl('🗺 الحلقات'));
  const mapStart = rep.allMode === 'series' ? Math.max(0, rep.eps.length - 90) : 0;
  if (mapStart) add(rtl('الخريطة تعرض آخر 90 حلقة، والإحصائية تشمل الدفعة كلها.'));
  for (let i = mapStart; i < rep.eps.length; i += BATCH_REPORT_ROW) {
    const chunk = rep.eps.slice(i, i + BATCH_REPORT_ROW);
    const a = chunk[0];
    const z = chunk[chunk.length - 1];
    const label = a.season === z.season
      ? a.season + ':' + pad2(a.ep) + (chunk.length > 1 ? '–' + pad2(z.ep) : '')
      : a.season + ':' + pad2(a.ep) + '–' + z.season + ':' + pad2(z.ep);
    add(rtl(latin(label) + ' ' + icons.slice(i, i + BATCH_REPORT_ROW).join('')));
  }
  const LEGEND = [['✅', 'جاهز'], ['☑️', 'جاهز أصلاً'], ['📌', 'مثبّت'], ['🔄', 'بالإعادة'], ['⚠️', 'المثبّت غائب'], ['🧩', 'ناقص أسطر'], ['❌', 'فشل'], ['❔', 'بلا نتيجة'], ['⏭', 'تخطي']];
  const present = new Set(icons);
  add(rtl(LEGEND.filter(x => present.has(x[0])).map(x => x[0] + ' ' + x[1]).join(' · ')));

  const probs = [];
  rep.eps.forEach((rec, i) => {
    if (rec.kind === 'skip' ? rec.why !== 'filler' : PROBLEM_ICONS.has(icons[i])) probs.push({ rec, ic: icons[i] });
  });
  if (probs.length) {
    add('');
    add(rtl('🔎 الأسباب:'));
    const r0 = lines.length;
    for (const x of probs.slice(0, BATCH_REASONS_MAX)) add(rtl('• حلقة ' + latin(epRef(x.rec)) + ': ' + reasonOf(rep, x.rec, x.ic)));
    if (probs.length > BATCH_REASONS_MAX) add(rtl('… و' + (probs.length - BATCH_REASONS_MAX) + ' حالات ثانية'));
    quotes.push([r0, lines.length - 1]);
  }

  const ml = modelsLine(eps);
  const gl = googleLine(rep.startedAt, lastTs);
  if (ml || gl) add('');
  if (ml) add(rtl(ml));
  if (gl) add(rtl(gl));

  const text = lines.join('\n');
  const starts = [];
  let off = 0;
  for (const l of lines) { starts.push(off); off += l.length + 1; }
  const entities = quotes
    .map(([a, b]) => ({ type: 'blockquote', offset: starts[a], length: starts[b] + lines[b].length - starts[a] }))
    .filter(e => e.length > 0 && e.offset + e.length <= text.length);
  const rl = retryListOf(rep);
  const rows = [];
  const style = trackStyle(rep.ext, rep.ai);
  if (rl.length) rows.push([withStyle({ text: '🔁 أعد المتعثرة فقط (' + arEps(rl.length) + ')', callback_data: 'bq:' + rep.key }, style)]);
  rows.push([withStyle({ text: '📦 نزّل كل الدفعة', callback_data: 'bz:' + rep.key }, style)]);
  const markup = { inline_keyboard: rows };
  return { text, entities, markup };
}

function sendReport(rep, text, entities, markup) {
  if (!rep.chat) return Promise.resolve();
  const body = { text, ...(entities && entities.length ? { entities } : {}), ...(markup ? { reply_markup: markup } : {}), disable_web_page_preview: true };
  if (rep.msg && rep.msg.message_id) return tg('editMessageText', { chat_id: rep.chat.id, message_id: rep.msg.message_id, ...body });
  return tg('sendMessage', { chat_id: rep.chat.id, ...body, disable_notification: true }).then(m => { if (m && m.message_id) rep.msg = m; });
}

async function finalizeReport(rep) {
  if (rep.done || rep.finalizing || rep.reportLost) return;
  rep.finalizing = true;
  if (rep.durable) {
    try {
      await rep.reportWrite;
      const version = await batchState.claimReport(rep.key, rep.reportVersion);
      if (!version) {
        // Recovery will read the current snapshot again. Never attach a
        // new revision to the stale report already held in memory.
        forgetStaleReport(rep);
        return;
      }
      rep.reportVersion = version;
    } catch (e) {
      logErr('تعذر حجز تقرير الدفعة', e);
      forgetStaleReport(rep);
      return;
    } finally { rep.finalizing = false; }
  }
  rep.done = true;
  if (rep.timer) { clearTimeout(rep.timer); rep.timer = null; }
  batchWaiting.delete(rep);
  try {
    if (rep.durable) for (const rec of rep.eps) {
      if (rec.kind !== 'ep' || rec.result || (rec.res !== true && !rec.retrying)) continue;
      rec.result = await savedBatchResult(rep, rec);
      if (rec.result) rec.retrying = false;
    }
    const out = buildBatchReport(rep);
    rep.text = out.text;
    rep.entities = out.entities;
    if (rep.durable && !await batchState.reportOwned(rep.key, rep.reportVersion)) {
      forgetStaleReport(rep);
      return;
    }
    try { await sendReport(rep, out.text, out.entities, out.markup); }
    catch (e) { if (!rep.durable || !/message is not modified/i.test(e.message)) throw e; }
    await writeReport(rep, true);
    console.log('[دفعة] تقرير الدفعة انبعث (' + rep.eps.filter(r => r.kind === 'ep').length + ' حلقة' + (rep.retryRun ? ' | بعد إعادة المتعثرة' : '') + ')');
  } catch (e) {
    if (rep.durable) rep.done = false;
    console.log('[دفعة] تعذر تحديث رسالة التقرير: ' + scrub(e && e.message) + ' ⟵ عمل الإضافة لم يتأثر.');
  }
}

function pendingOf(rep) {
  return rep.eps.filter(r => r.kind === 'ep' && (r.res === true || r.retrying) && !r.result).length;
}

function checkFinalize(rep) {
  if (!rep.ended || rep.done || rep.reportLost) return;
  if (rep.timer) { clearTimeout(rep.timer); rep.timer = null; }
  if (pendingOf(rep) === 0) { finalizeReport(rep).catch(() => {}); return; }
  rep.timer = setTimeout(() => { rep.timer = null; finalizeReport(rep).catch(() => {}); },
    rep.durable ? Math.max(0, rep.deadline - Date.now()) : BATCH_REPORT_WAIT_MS);
  if (rep.timer.unref) rep.timer.unref();
}

async function attachReport(rep, msg) {
  rep.ended = true;
  rep.msg = msg && msg.message_id ? msg : null;
  if (!rep.chat || !rep.eps.some(r => r.kind === 'ep')) { batchWaiting.delete(rep); return; }
  batchReports.set(rep.key, rep);
  while (batchReports.size > BATCH_REPORT_KEEP) batchReports.delete(batchReports.keys().next().value);
  if (rep.durable) {
    rep.deadline ||= Date.now() + BATCH_REPORT_WAIT_MS;
    if (rep.runner?.restored) {
      const old = await batchState.loadReport(rep.key);
      if (old?.runKey === rep.runKey) {
        // If this run already archived its snapshot, hand off to report
        // recovery instead of overwriting progress made since the checkpoint.
        if (!old.retrying) {
          batchWaiting.delete(rep);
          batchReports.set(rep.key, hydrateReport(old));
          return;
        }
        // The retry can crash just after marking the report as retrying,
        // before the new revision reaches the active batch checkpoint.
        await batchState.save(rep.runner.owner);
        rep.reportVersion = old.reportVersion;
      }
    }
    rep.archived = true;
    await writeReport(rep);
  }
  checkFinalize(rep);
}

function onBatchResult(r) {
  if (!r || !batchWaiting.size) return;
  for (const rep of [...batchWaiting]) {
    if (rep.runner?.lost) continue;
    const rec = rep.byId.get(r.targetId) || (r.altId ? rep.byId.get(r.altId) : null);
    if (!rec || rec.kind !== 'ep' || r.label !== (rep.ai ? '' : 'ARA-') + rep.ext.toUpperCase()) continue;
    if (rec.track && r.trackNum && rec.track !== r.trackNum) continue;
    if (rep.ai && rec.aiKey && r.requestedKey && rec.aiKey !== r.requestedKey && rec.aiKey !== r.jobKey && rec.aiKey !== r.linkKey) continue;
    if (rec.res !== true && !rec.retrying && !((rep.ai || rep.durable && rec.dispatching) && rec.res === undefined)) continue;
    rec.result = r;
    rec.retrying = false;
    const runner = rep.runner;
    if (runner?.owner && !rep.archived) persistBatch(runner).catch(e => loseBatch(runner, e));
    else if (rep.durable && rep.ended && !rep.finalizing && (!runner || rep.archived)) writeReport(rep).catch(e => logErr('تعذر حفظ نتيجة حلقة الدفعة', e));
    checkFinalize(rep);
  }
}
if (notify && notify.onResult) notify.onResult(onBatchResult);

async function runRetry(rep, rb, list) {
  const gap = rep.gapMs || batchGapMs(list.length);
  const processed = list.slice(0, rb.offset || 0);
  try {
    for (let i = rb.offset || 0; !rb.final && i < list.length && !rb.stopped && !rb.lost; i++) {
      if (i > 0 && !rb.pending) {
        await sleepFor(rb, rb.owner ? rb.nextAt - Date.now() : gap);
        if (rb.stopped || rb.lost) break;
      }
      const rec = list[i];
      const interrupted = !!rb.pending;
      const prev = interrupted ? rb.pending.prev : rec.result;
      const tid = (prev && prev.targetId) || rec.altId || rec.id;
      const mark = () => {
        rec.result = null;
        rec.retrying = true;
        rec.startedAt = Date.now();
        if (rep.ai && prev?.jobKey) rec.aiKey = prev.jobKey;
      };
      // Fence clearing/fetching without committing a false "dispatched"
      // state. A crash before prepare() must leave the old result intact.
      if (!interrupted && rb.owner && await batchState.save(rb.owner)) rb.stopped = true;
      if (rb.stopped || rb.lost) break;
      processed.push(rec);
      if (!rb.owner) mark();
      const prepare = async selected => {
        mark();
        if (selected) {
          Object.assign(rec, { storageId: selected.targetId || tid, site: selected.site, url: selected.url });
          rec.path = selected.path;
          if (!rep.byId.has(rec.storageId)) rep.byId.set(rec.storageId, rec);
        }
        rb.pending = { index: rep.eps.indexOf(rec), prev: prev || null, ref: pathRef(rec.path) };
        await persistBatch(rb);
        if (rb.stopped || rb.lost) throw new Error('batch stopped');
      };
      let r;
      if (rb.pending || rb.owner && rep.ai) {
        if (!rb.pending) await prepare();
        else await persistBatch(rb);
        const path = pathFor(rb.pending.ref, rb.rawOverride || ctx?.rawConfig);
        const saved = interrupted && await savedBatchResult(rep, rec);
        if (saved) rec.result = saved;
        if (rec.result?.kind === 'done') r = { state: 'ready' };
        else if (rb.stopped || rb.lost) break;
        else r = path ? (rep.ai ? await retryAiPath(path, rb) : await startPath(path, true, rb).then(x =>
          ({ state: x === null ? 'failed' : x ? 'started' : 'ready' }))) : { state: 'failed' };
      } else {
        // Archived reports keep only a source reference. Restore the
        // existing add-on context even when this retry runs without a lease.
        const aiPath = rep.ai && rep.durable ? pathFor(pathRef(rec.path), rb.rawOverride || ctx?.rawConfig) : rec.path;
        r = rep.ai ? await retryAiPath(aiPath, rb) :
          await retryEpisode(tid, rep.ext, rec.track || rep.track, 'm', rb.rawOverride || rep.rawOverride || undefined, rb.owner ? prepare : null, rb)
            .catch(e => { if (rb.owner) throw e; return { state: 'failed' }; });
      }
      if (r.selected && r.state !== 'failed') Object.assign(rec, { storageId: r.selected.targetId || tid, site: r.selected.site, url: r.selected.url });
      if (r.state === 'started') {
        if (rec.res === null) rec.res = true;
      } else {
        rec.retrying = false;
        rec.result = r.state === 'ready' ? rec.result || { kind: 'done', pin: 'none', pinRetry: false, secs: 0, doneBy: '', ts: Date.now() } : rec.result || prev;
      }
      rb.offset = i + 1;
      rb.pending = null;
      rb.nextAt = Date.now() + gap;
      await persistBatch(rb);
    }
  } catch (e) {
    if (rb.owner && !rb.stopped) throw e;
    console.log('[دفعة] خطأ بإعادة المتعثرة: ' + scrub(e && e.message));
  }
  if (rb.lost) { batchWaiting.delete(rep); return releaseBatch(rb, false); }
  if (rb.stopped && rb.pending) {
    const rec = rep.eps[rb.pending.index];
    if (!rec.result) rec.result = rb.pending.prev;
    rec.retrying = false;
  }
  rep.retrying = false;
  rep.retryRun = { recs: processed, stopped: !!rb.stopped };
  rep.done = false;
  rb.final = 'retry-ended';
  await persistBatch(rb);
  await attachReport(rep, rep.msg);
  await releaseBatch(rb, true);
}

async function onBatchDownload(cq) {
  const rep = await findReport(cq.data.slice(3)).catch(e => { logErr('تعذر قراءة تقرير الدفعة', e); return null; });
  if (!rep || rep.chat?.id !== cq.message.chat.id) return answerCb(cq, 'انتهت صلاحية تقرير الدفعة.');
  if (rep.retrying || !rep.done) return answerCb(cq, 'انتظر تحديث التقرير بعد إعادة الناقص.');
  await answerCb(cq);
  return getter.pack.startBatchDownload(rep.chat.id, rep);
}

async function onBatchRetryCallback(cq) {
  const key = cq.data.slice(3);
  if (!batchReportKey.test(key)) return answerCb(cq, 'زر غير صالح');
  if (activeBatch || batchAdmission) return answerCb(cq, batchBusy);
  batchAdmission = true;
  try {
    const rep = await findReport(key);
    if (!rep || rep.chat?.id !== cq.message.chat.id) return await answerCb(cq, 'انتهت صلاحية تقرير الدفعة.');
    if (rep.retrying || !rep.done) return await answerCb(cq, 'انتظر تحديث التقرير.');
    const list = retryListOf(rep);
    if (!list.length) return await answerCb(cq, 'ما في حلقات متعثرة.');
    if (!ctx) await loadCtx();
    if (!ctx) return await answerCb(cq, 'افتح حلقة من Nuvio مرة وحدة أول');
    rep.retrying = true;
    rep.deadline = 0;
    rep.archived = false;
    if (!rep.msg && cq.message?.message_id) rep.msg = cq.message;
    const rb = { chat: rep.chat, head: rep.head, ai: rep.ai, ext: rep.ext, track: rep.track, model: rep.model,
      rawOverride: rep.rawOverride || (rep.model ? configWithModel(ctx.rawConfig, rep.model) : ''),
      stopped: false, nextAt: 0, runKey: newBatchKey(), rep,
      retryIds: list.map(r => rep.eps.indexOf(r)), offset: 0 };
    const claim = batchPersistence() ? await batchState.claim(snapshot(rb))
      : await durableBatchLive() ? null : { local: true };
    if (!claim) { rep.retrying = false; return await answerCb(cq, batchBusy); }
    ownBatch(rb, claim.owner);
    trackRep(rep);
    if (rb.owner) {
      try { await writeReport(rep); }
      catch (e) {
        // A stale report must not replace the current Telegram message or
        // start a retry after it was refused by the report store.
        batchWaiting.delete(rep);
        await releaseBatch(rb, true);
        throw e;
      }
    }
    await answerCb(cq, 'جاري إعادة التجهيز...').catch(() => {});
    const note = rtl('🔁 بدأت إعادة ' + arEps(list.length) + ' (وحدة ورا الثانية) ⏳ يتحدّث التقرير لما تخلص. /stop للإيقاف');
    await sendReport(rep, rep.text + '\n' + note, rep.entities, null).catch(() => {});
    console.log('[دفعة] إعادة المتعثرة: ' + list.length + ' حلقة');
    launchRunner(rb);
  } catch (e) {
    logErr('تعذر بدء إعادة المتعثرة', e);
    await answerCb(cq, batchStorageError);
  } finally { batchAdmission = false; }
}

async function runBatch(b) {
  let cur = b.cur || b.targetId;
  let left = b.left ?? (b.stopped || b.final ? 0 : b.allMode ? b.count - 1 : await leftInSeason(cur));
  let site = b.site;
  let started = b.started || 0;
  let skipRun = b.skipRun || 0;
  const notes = b.notes || [];
  const checkpoint = async () => {
    Object.assign(b, { cur, left, site, started, skipRun, notes });
    await persistBatch(b);
  };
  const rep = b.rep;
  try {
    while (!b.final && !b.lost && started < b.count && !b.stopped) {
      let path = b.firstPath;
      let fb = b.pending?.fb || '';
      if (started > 0 && !b.pending) {
        const nx = b.remainingIds
          ? await nextInSeries(b.remainingIds, b.count - left - 1, filler?.skipFillerAhead)
          : await nextOf(cur, left);
        if (nx.end) { b.final = '🏁 ' + (b.allMode === 'absolute' ? 'انتهت الحلقات المتاحة للتجهيز ضمن نطاق الدفعة' : nx.end) + ' (جهزت ' + started + ' من ' + b.count + ')'; break; }
        await sleepFor(b, b.nextAt - Date.now());
        if (b.stopped || b.lost) break;
        const EXT = b.ext.toUpperCase();
        const epNo = nx.id.split(':').slice(1).join(':');
        let pick = null;
        let listOk = false;
        for (let a = 0; a <= BATCH_LIST_RETRIES && !b.stopped && !b.lost; a++) {
          if (a > 0) { await sleepFor(b, BATCH_LIST_RETRY_MS); if (b.stopped || b.lost) break; }
          const tracks = await fetchTracks('series', nx.id, b.rawOverride, true).catch(() => null);
          if (tracks) listOk = true;
          pick = pickBatchTrack(tracks, b.ext, b.track, b.pin, b.ai);
          if (pick) break;
        }
        if (b.stopped || b.lost) break;
        if (nx.fillerIds) {
          for (const id of nx.fillerIds) addRec(rep, { kind: 'skip', why: 'filler', ...parseEpId(id) });
        } else addFillerRecs(rep, cur, nx);
        left -= nx.consumed;
        cur = nx.id;
        if (!pick) {
          skipRun++;
          const why = listOk ? 'ما لقيت أي ' + EXT : 'تعذر جلب القائمة';
          addRec(rep, { kind: 'skip', why: listOk ? 'nopick' : 'list', id: cur, ...parseEpId(cur) });
          const skipMsg = '⏭ ' + epNo + ': تخطيتها (' + why + ')';
          b.lines.push(skipMsg);
          notes.push(skipMsg);
          if (nx.skipped > 0) b.lines.push('⏭ تجاوزت ' + arCount(nx.skipped, 'حلقة حشو', 'حلقتين حشو', 'حلقات حشو', 'حلقة حشو'));
          console.log('[دفعة] ' + nx.id + ': تخطيتها (' + why + ')');
          if (!b.remainingIds && skipRun >= BATCH_MAX_SKIPS) { b.final = '⏹ توقفت: تخطيت ' + skipRun + ' حلقات ورا بعض (' + why + ') (جهزت ' + started + ' من ' + b.count + ')'; break; }
          b.nextAt = Date.now() + BATCH_SKIP_GAP_MS;
          await checkpoint();
          await pushBatch(b);
          continue;
        }
        skipRun = 0;
        path = pick.t.path;
        site = pick.t.site;
        const shown = displayTrackNumber(b.ext, pick.t.track, b.ai);
        const wanted = displayTrackNumber(b.ext, b.track, b.ai);
        if (pick.pinned && pick.t.track !== b.track) {
          fb = ' ⟵ ' + EXT + ' ' + shown + ' 📌';
        } else if (!pick.exact) {
          fb = ' ⟵ ' + EXT + ' ' + shown + ' بدل ' + wanted;
          notes.push('🔁 ' + epNo + ': صححت ' + EXT + ' ' + shown + ' بدل ' + EXT + ' ' + wanted + ' (ما لقيت ' + EXT + ' ' + wanted + ')');
          console.log('[دفعة] ' + nx.id + ': ما لقيت ' + EXT + ' ' + wanted + ' ⟵ صححت ' + EXT + ' ' + shown);
        }
        if (nx.skipped > 0) {
          const skippedText = arCount(nx.skipped, 'حلقة حشو', 'حلقتين حشو', 'حلقات حشو', 'حلقة حشو');
          b.lines.push('⏭ تجاوزت ' + skippedText);
          const nxText = await epText(nx.id);
          batchNotice(b, ['⏭ تجاوز حلقات الحشو', ...b.head.slice(0, 1), 'تجاوزت ' + skippedText + (nx.skipped > 1 && nx.from && nx.to ? ' (من ' + nx.from + ' إلى ' + (/^\d+$/.test(nx.to) ? +nx.to - 1 : nx.to) + ')' : ''), '➡️ التالية: ' + nxText]);
        }
      }
      let rec = b.pending && rep.eps[b.pending.index];
      const interrupted = !!rec;
      if (rec) {
        path = pathFor(pathRef(rec.path), b.rawOverride || ctx?.rawConfig);
      } else {
        const params = new URL(path, 'http://localhost').searchParams;
        rec = addRec(rep, { kind: 'ep', id: cur, storageId: params.get('id') || cur, url: params.get('url'), site, ...parseEpId(cur), track: trackOfPath(path), aiKey: aiJobs.fromPath(path)?.key, path, startedAt: Date.now(), res: undefined, result: null, retrying: false, altId: '', abs: '' });
        if (b.owner) {
          rec.dispatching = true;
          b.pending = { index: rep.eps.length - 1, fb };
        }
      }
      await checkpoint();
      if (b.stopped || b.lost) break;
      const saved = interrupted && await savedBatchResult(rep, rec);
      if (b.stopped || b.lost) break;
      const res = (saved || rec.result?.kind === 'done') ? false : await startPath(path, true, b);
      if (saved) rec.result = saved;
      rec.res = res;
      delete rec.dispatching;
      b.pending = null;
      const info = await epInfo(cur);
      const txt = info.text;
      setAlt(rep, rec, info.altId);
      if (res === null && b.ai) {
        rec.result = { kind: 'failed', error: 'تعذّر بدء تراك AI', ts: Date.now() };
        started++;
        b.lines.push('❌ تعذّر بدء ' + txt);
        b.nextAt = Date.now() + BATCH_SKIP_GAP_MS;
        await checkpoint();
        await pushBatch(b);
        continue;
      }
      if (res === null) { b.final = '⏹ توقفت: تعذر بدء ' + txt + ' (جهزت ' + started + ' من ' + b.count + ')'; break; }
      started++;
      b.lines.push((res ? '⏳ ' : '✅ جاهزة أصلاً: ') + started + '. ' + txt + fb);
      console.log('[دفعة] ' + started + '/' + b.count + ' ' + cur + (res ? ': بدأ التجهيز' : ': جاهزة أصلاً'));
      b.nextAt = Date.now() + (res ? (b.gapMs || batchGapMs(b.count)) : READY_GAP_MS);
      await checkpoint();
      if (started >= b.count) break;
      await pushBatch(b);
    }
    if (!b.final && !b.stopped) b.final = '🏁 انتهت الدفعة: جهزت ' + started + ' من ' + b.count;
  } catch (e) {
    if (b.owner) throw e;
    b.final = '⏹ توقفت بسبب خطأ (جهزت ' + started + ' من ' + b.count + ')';
    console.log('[دفعة] خطأ: ' + (e && e.message));
  }
  if (b.lost) { batchWaiting.delete(rep); return releaseBatch(b, false); }
  if (b.stopped && b.pending) {
    const rec = rep.eps[b.pending.index];
    if (rec && b.restored && rec.res === undefined) rec.res = true;
    if (rec && rec.res === undefined) {
      rep.eps.splice(b.pending.index, 1);
      rep.byId.delete(rec.id);
      if (rep.byId.get(rec.storageId) === rec) rep.byId.delete(rec.storageId);
    }
  }
  if (b.stopped) b.final = '⏹ تم الإيقاف (جهزت ' + started + ' من ' + b.count + ')، واللي بدأت تكمل بالخلفية.';
  b.nextAt = 0;
  rep.final = b.final;
  await checkpoint();
  if (!b.owner && activeBatch === b) activeBatch = null;
  await pushBatch(b);
  const shown = notes.slice(0, BATCH_NOTES_MAX);
  if (notes.length > shown.length) shown.push('… و' + (notes.length - shown.length) + ' ملاحظات ثانية');
  rep.final = b.final;
  const endMsg = rep.msg || await batchNotice(b, ['📦 انتهت الدفعة', ...b.head.slice(0, 1), b.final.replace(/^[^ ]+ /, ''), ...(shown.length ? ['', ...shown] : [])]);
  if (endMsg?.message_id) {
    rep.msg = endMsg;
    await checkpoint();
  }
  await attachReport(rep, endMsg);
  await releaseBatch(b, true);
}

async function startBatch({ chat, messageId, targetId, title, head, track, count, allMode, remainingIds, model, gapMs }) {
  if (activeBatch || batchAdmission) {
    if (chat) await tg('sendMessage', { chat_id: chat.id, text: rtl('في دفعة شغالة حالياً، اكتب /stop لإيقافها قبل ما تبدأ ثانية.') }).catch(() => {});
    return;
  }
  if (track.ai && !settings.get('show_ai_always')) return;
  if (track.ai && model && !aiModelSupported(model)) {
    if (chat) await tg('sendMessage', { chat_id: chat.id, text: rtl('دفعات AI تدعم 3.1 Lite أو 3.5 Lite فقط. اختر واحداً منهما.') });
    return;
  }
  const pin = track.pinned ? { site: track.source, ...(track.ai ? { lang: track.sourceLang } : { pack: srcpins.packOf(track.url) }), name: track.name, strictPack: true } : null;
  let rawOverride = '';
  let firstPath = track.path;
  if (model) {
    const fail = async why => { if (chat) await tg('sendMessage', { chat_id: chat.id, text: rtl('⚠️ ' + why + ' ما بدأت الدفعة، جرّب مرة ثانية.') }).catch(() => {}); };
    rawOverride = ctx && ctx.rawConfig ? configWithModel(ctx.rawConfig, model) : null;
    if (!rawOverride) { await fail('تعذر تبديل الموديل بإعدادك.'); return; }
    firstPath = swapPathConfig(track.path, rawOverride);
    if (!firstPath) {
      const tr = await fetchTracks(/^tt\d+$/.test(targetId) ? 'movie' : 'series', targetId, rawOverride, true).catch(() => null);
      const t2 = pin ? pickBatchTrack(tr, track.ext, track.track, pin, track.ai)?.t
        : tr?.find(x => x.ext === track.ext && x.track === track.track && !!x.ai === !!track.ai);
      firstPath = t2?.path || '';
    }
    if (!firstPath) { await fail('تعذر تجهيز مسار التراك بالموديل المختار.'); return; }
  }
  const b = { chat, messageId, targetId, title, head, ai: !!track.ai, site: track.site, ext: track.ext, track: track.track, pin, firstPath, count, allMode, remainingIds, gapMs: gapMs || 0, model: model || '', rawOverride, lines: [], final: '', nextAt: 0, stopped: false, timer: null, wake: null };
  b.rep = newBatchRep(b);
  b.runKey = b.rep.key;
  if (activeBatch || batchAdmission) return batchNotice(b, [batchBusy]);
  batchAdmission = true;
  try {
    if (batchPersistence() && chat) {
      // Freeze the actual supported default too; don't persist any credentials.
      const savedModel = settings.get('corrector_model');
      const cfg = ctx?.rawConfig ? batchConfigOf(ctx.rawConfig) || {} : {};
      const site = isMistralModel(cfg.model) ? 'mistral' : cfg.model || geminiModelFor();
      const effectiveModel = b.model || (b.ai
        ? selectAiModel(true, geminiModelFor(site === 'mistral' ? cfg.translationModel : site), savedModel, cfg.batchCorrectorModel).model
        : selectCorrectorModel(site, savedModel, cfg.batchCorrectorModel));
      if (!b.model) {
        const raw = ctx?.rawConfig && configWithModel(ctx.rawConfig, effectiveModel);
        if (raw) {
          b.model = effectiveModel;
          b.rawOverride = raw;
          b.firstPath = pathFor(pathRef(b.firstPath), raw);
        }
      }
      b.rep.model = b.model;
      const claim = await batchState.claim(snapshot(b));
      if (!claim) return await batchNotice(b, [batchBusy]);
      ownBatch(b, claim.owner);
    } else {
      if (await durableBatchLive()) return await batchNotice(b, [batchBusy]);
      ownBatch(b);
    }
    trackRep(b.rep);
  } catch (e) {
    logErr('تعذر بدء الدفعة', e);
    return await batchNotice(b, [batchStorageError]);
  } finally { batchAdmission = false; }
  console.log('[دفعة] بدأت: ' + targetId + ' ' + b.ext.toUpperCase() + ' ' + displayTrackNumber(b.ext, b.track, b.ai) + ' × ' + count + ' | فاصل ' + ((gapMs || batchGapMs(count)) / 60000) + ' د' + (model ? ' | موديل ' + model : ''));
  launchRunner(b);
}

async function stopBatch(chatId) {
  let b = activeBatch;
  if (!b && !batchAdmission) {
    batchAdmission = true;
    try {
      const doc = await batchState.read();
      if (doc?.state?.batch.chat.id === chatId) {
        if (new Date(doc.until) > new Date()) {
          // The old process can still own this run during a rolling deploy.
          await batchState.requestStop(doc.state.key);
          await tg('sendMessage', { chat_id: chatId, text: rtl('⏹ جاري إيقاف الدفعة...') });
          return;
        }
        const claim = await batchState.claim(null, doc.state.key);
        if (claim) {
          b = restoredRun(claim.state);
          b.stopped = true;
          ownBatch(b, claim.owner);
          trackRep(b.rep);
          await persistBatch(b);
          launchRunner(b);
          await tg('sendMessage', { chat_id: chatId, text: rtl('⏹ جاري إيقاف الدفعة...') }).catch(() => {});
          return;
        }
      }
    } catch (e) {
      if (b?.owner) { loseBatch(b, e); await releaseBatch(b, false); }
      await tg('sendMessage', { chat_id: chatId, text: rtl(batchStorageError) }).catch(() => {});
      return;
    } finally { batchAdmission = false; }
  }
  if (!b) { await tg('sendMessage', { chat_id: chatId, text: rtl('ما في دفعة شغالة.') }).catch(() => {}); return; }
  b.stopped = true;
  wakeBatch(b);
  try { if (activeBatch === b) await persistBatch(b); }
  catch (e) { loseBatch(b, e); return; }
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
  const aiModel = currentCorrectorModel();
  if (settings.get('show_ai_always') && !aiModelSupported(aiModel)) L.push(rtl('⚠️ موديل المصحح غير مدعوم للـAI؛ سيستخدم AI Gemini 3.1 Lite.'));
  L.push(rtl('🤖 عرض AI دائماً (' + SRC_NAME[settings.source('show_ai_always')] + '): ' + onOff(settings.get('show_ai_always'))));
  L.push(rtl('💾 حفظ الدفعات بعد إعادة التشغيل: ' + onOff(batchPersistence())));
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
  rows.push(slots.map((n, i) => ({ text: (i + 1) + ': ' + slotLabel(n), style: trackStyle('ass'), callback_data: 'st:s:' + i })));
  rows.push([{ text: '↩️ ترتيب ASS الافتراضي', style: trackStyle('ass'), callback_data: 'st:sd' }]);
  rows.push(srtSlots.map((n, i) => ({ text: 'SRT ' + (i + 1) + ': ' + slotLabel(n), style: trackStyle('srt'), callback_data: 'st:r:' + i })));
  rows.push([{ text: '↩️ ترتيب SRT الافتراضي', style: trackStyle('srt'), callback_data: 'st:rd' }]);
  const mp = MODEL_PRESETS.map((m, i) => ({ text: (m.id === model ? '✅ ' : '') + m.label, callback_data: 'st:m:' + i }));
  rows.push(mp.slice(0, 2), mp.slice(2));
  rows.push([{ text: '🧠 موديل المصحح الأساسي', callback_data: 'st:cmh' }]);
  const cm = currentCorrectorModel();
  const cp = CORRECTOR_PRESETS.map((m, i) => ({ text: (m.id === cm ? '✅ ' : '') + m.label, callback_data: 'st:cm:' + i }));
  rows.push(cp.slice(0, 2), cp.slice(2));
  rows.push([withStyle(tgl('🤖 AI دائماً', settings.get('show_ai_always'), 'a'), 'primary')]);
  rows.push([tgl('💾 حفظ الدفعات', batchPersistence(), 'b')]);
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
  } else if (op === 'b') {
    r = await settings.set('persistent_batches', !batchPersistence());
    if (batchPersistence()) void recoverBatches();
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

const bestMenu = require('./tgnotify').createBestMenu({ tg, rtl, latin, loadCtx, getCtx: () => ctx, withTimeout, fetchTracks, MAX_TRACK, editMsg, logErr, answerCb, search });
const { askBest, showBestTracks, onBestTitle, onBestCallback } = bestMenu;

let searchBusy = false;
let lastSearch = Promise.resolve();

function startSearch(fn) {
  if (searchBusy) return false;
  searchBusy = true;
  lastSearch = Promise.resolve().then(fn).catch(e => logErr('خطأ بالبحث', e)).finally(() => { searchBusy = false; });
  return true;
}

const aiActionsInFlight = new Set();
async function retryAiPath(path, batch) {
  if (!aiJobs.fromPath(path)) return { state: 'notfound' };
  const started = await startPath(path + '&airetry=1', true, batch);
  return { state: started === null ? 'failed' : started ? 'started' : 'ready' };
}
async function onAiAction(cq) {
  const m = /^aj:([drpu]):([a-f0-9]{24})$/.exec(String(cq.data || ''));
  if (!m || aiActionsInFlight.has(m[2])) return answerCb(cq, 'جاري تنفيذ الإجراء أو أن الزر قديم.');
  aiActionsInFlight.add(m[2]);
  try {
    const d = await db.loadDoc('ai-action', m[2]);
    if (!d || !aiJobs.validId(d.id) || d.key !== aiJobs.keyOf(d.ext, d.id, d.url, d.lang)) return answerCb(cq, 'الزر قديم أو التراك غير متاح.');
    const shown = displayTrackNumber(d.ext, d.track, true);
    if (m[1] === 'r') {
      if (!ctx) await loadCtx();
      if (!ctx) return answerCb(cq, 'افتح Nuvio مرة وحدة أول.');
      const raw = aiModelSupported(d.primary) ? configWithModel(ctx.rawConfig, d.primary) : ctx.rawConfig;
      const q = new URLSearchParams({ id: d.id, track: d.track, url: d.url, ...(d.lang ? { src: d.lang } : {}) });
      const r = await retryAiPath((raw ? '/' + encodeURIComponent(raw) : '') + '/stream-ai.' + d.ext + '?' + q);
      return answerCb(cq, r.state === 'started' ? 'بدأت إعادة التجهيز.' : r.state === 'ready' ? 'التراك مكتمل.' : 'تعذرت إعادة المحاولة.');
    }
    const doc = await db.loadDoc('job', d.key);
    if (!doc?.content) return answerCb(cq, 'التراك غير محفوظ أو غير مكتمل.');
    const chat = cq.message.chat.id;
    if (m[1] === 'd') {
      const title = await notify.titleOf(d.id, d.id.includes(':') ? 'series' : 'movie').catch(() => null);
      if (Buffer.byteLength(doc.content) > 5 * 1024 * 1024) return answerCb(cq, 'الملف كبير جداً.');
      await answerCb(cq, 'جاري الإرسال');
      return getter.sendDoc(chat, getter.fileNameOf(getter.slugTitle(title, d.id.split(':')[0]), d.id, 'AI-' + (d.ext === 'ass' ? shown : d.n), d.ext), Buffer.from(doc.content));
    }
    if (!settings.get('show_ai_always') || !/^tt\d+:\d+:\d+$/.test(d.id)) return answerCb(cq, 'التثبيت متاح لمسلسل مع تفعيل AI.');
    const item = { url: d.url, _site: d.site, name: d.name, lang: d.pinLang || 'eng' };
    const current = await aiPins.forSeries(d.id);
    const hit = current.find(p => p.kind === d.ext && aiPins.matches(p, item));
    if (m[1] === 'u') {
      if (!hit || d.pinToken !== aiPins.tokenOf(hit)) return answerCb(cq, 'تغيّر التثبيت؛ افتح /pin من جديد.');
      const r = await aiPins.remove(d.id, hit.kind, hit.track, d.pinToken);
      return answerCb(cq, r.ok ? 'أُلغي تثبيت مصدر AI' + (d.ext === 'ass' ? ' — ASS ' + hit.track : '') + '.' : 'تعذّر إلغاء التثبيت.');
    }
    if (!d.site || !aiJobs.releaseName(d.name)) return answerCb(cq, 'ما عندي اسم إصدار يكفي لتثبيت هذا المصدر.');
    const currentSlot = current.find(p => p.kind === d.ext && p.track === d.n);
    if (currentSlot && !hit) return answerCb(cq, 'هذا المكان مثبّت بمصدر آخر. ألغِه أولاً من /pin.');
    const title = await notify.titleOf(d.id, 'series').catch(() => '');
    const r = await aiPins.add(d.id, { kind: d.ext, track: d.n, site: d.site, name: d.name, lang: item.lang, title },
      { expectedPin: currentSlot ? JSON.stringify(currentSlot) : null });
    await answerCb(cq, r.ok ? 'تم تثبيت مصدر AI' + (d.ext === 'ass' ? ' — ASS ' + shown : '') + '.' : 'تعذّر تثبيت المصدر.');
    if (r.ok && cq.message.reply_markup?.inline_keyboard) {
      const pinToken = aiPins.tokenOf(r.pin);
      const descriptor = { ...d, pinToken };
      const token = aiJobs.digest(d.key, 'unpin', pinToken);
      if (await db.saveDoc('ai-action', token, descriptor)) {
        const rows = cq.message.reply_markup.inline_keyboard.map(row => row.map(btn => btn.callback_data === cq.data
          ? { text: '📌 مثبّت' + (d.ext === 'ass' ? ' · ASS ' + r.pin.track : '') + ' ✓ (اضغط للإلغاء)', callback_data: 'aj:u:' + token } : btn));
        await tg('editMessageReplyMarkup', { chat_id: chat, message_id: cq.message.message_id, reply_markup: { inline_keyboard: rows } });
      }
    }
  } catch (e) {
    logErr('إجراء تراك AI', e);
    return answerCb(cq, 'تعذّر الإجراء، جرّب مرة ثانية.');
  } finally { aiActionsInFlight.delete(m[2]); }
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
    if (cq && /^aj:/.test(data)) return await onAiAction(cq);
    if (cq && /^go:/.test(data)) return await onGoCallback(cq);
    if (cq && /^rr:/.test(data)) return await onRerequestCallback(cq);
    if (cq && /^pk:/.test(data)) return await getter.pack.callback(cq);
    if (cq && /^gt:/.test(data)) return await getter.onGetCallback(cq);
    if (cq && /^dl:/.test(data)) return await getter.onDlCallback(cq);
    if (cq && /^p[nuda]:/.test(data)) return await pinner.onPinCallback(cq);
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
    if (cq && /^bs:/.test(data)) return await onBatchResume(cq);
    if (cq && /^bz:/.test(data)) return await onBatchDownload(cq);
    if (cq && /^bq:/.test(data)) return await onBatchRetryCallback(cq);
    if (cq && /^c[yn]:/.test(data)) return await onClearCallback(cq);
    if (cq) return await answerCb(cq, 'خيار غير صالح');
    const text = String((u.message && u.message.text) || '').trim();
    const clearAi = /^\/clear(?:@\w+)?\s+ai(?:\s+(track|tt\d+(?::\d+:\d+)?))?$/i.exec(text);
    if (clearAi) {
      const d = await lastAiOf();
      const arg = clearAi[1]?.toLowerCase();
      return showClearPrompt(chatId, arg && arg !== 'track' ? arg : d?.targetId, undefined, true, arg === 'track' ? d?.key : null, d);
    }
    try { if (await external.handle(chatId, msg)) return; }
    catch (e) { await externalError(e); return; }
    if (text.startsWith('/')) getter.pack.cancelInput(chatId);
    else if (text && await getter.pack.input(chatId, text)) return;
    if (/^\/best(?:@\w+)?$/i.test(text)) return await askBest(chatId);
    if (text.startsWith('/')) bestMenu.cancelInput();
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
    const best = bestMenu.current();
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
        await showClearPrompt(chatId, rq.targetId, pendingClear.messageId, pendingClear.ai);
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
    { command: 'batch', description: 'جهّز دفعة حلقات (4/6/8/10/ALL/للنهاية)' },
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
        void recoverBatches();
        batchRecoveryTimer = setInterval(recoverBatches, HEARTBEAT_MS);
        batchRecoveryTimer.unref?.();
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

function start(settingsReady) {
  if (!ENABLED || running) return;
  running = true;
  stopped = false;
  console.log('[بوت التحكم] تيليغرام يسمع أوامرك ⟵ ابعث /find أو /clear.');
  startDbWatch();
  simkl.start();
  Promise.resolve(settingsReady).catch(() => {}).then(() => stopped ? (running = false) : loop()).catch(() => { running = false; });
}

function stop() { stopped = true; clearInterval(batchRecoveryTimer); simkl.stop(); }

search.init({ tg, withTimeout, logErr, answerCb, scrub, loadCtx, getCtx: () => ctx, getMeta, onRequest, takeCount, onBestTitle });
external.init({ tg, answerCb, getMeta, titleOf: (id,type) => notify?.titleOf(id,type), sendDoc: getter.sendDoc, tgDownload: search.tgDownload });
getter.init({ getMeta, cinemetaSearch, tg, withTimeout, logErr, answerCb, scrub, loadCtx, getCtx: () => ctx, parseRequest, loadLast, idsOf });
pinner.init({ tg, withTimeout, logErr, answerCb });
namesFix.init({ tg, withTimeout, logErr, answerCb, editMsg, rtl, latin, getNamesCur: () => namesCur, loadNamePins, sendNamesView, getMeta, trackKey, dropMem: key => { for (const fn of memDrops) { try { fn(key); } catch (e) {} } }, searchGemini: search.searchGemini, extractJson: search.extractJson, titleOf: sid => (notify && notify.titleOf ? notify.titleOf(sid, 'series') : null), LABELS, MAX_TRACK });
loadCtx().catch(() => {});

module.exports = {
  start, stop, batchDispatch: batchState.dispatchState, holdBatchEpisode: batchState.holdEpisode, noteTrack, noteAiTrack, registerAiClear, registerAraClear, noteContext, onDrop, enabled: ENABLED,
  _t: { recoverBatches, seriesPlan, nextInSeries, sendSettings, onSettingsCallback, onSlotsCmd, settingsText, settingsKeyboard, currentSlots, handleUpdate, keyOf, hashOf, parseRequest, fetchTracks, startPath, askCount, startBatch, stopBatch, pickBatchTrack, onBatchResult, onAiAction, leftInSeason, nextOf, getMeta, clearEpisode, clearTrack, clearOrder, configWithModel, swapPathConfig, trackRows, askOrder, onOrderTarget, orderAsks, getPendingOrder: () => pendingOrder, checkDbSize, reqs, finds, parseFind, parseQuery, parseEpisode, isPlainSearchText, cinemetaSearch, mergeResults, nameSim, foldText, osaDistance, jaroWinkler, trigramSim, extractJson, rankItems, onFind, getPendingEp: () => search.getPendingEp(), idle: () => lastSearch, isSearchBusy: () => searchBusy, getCtx: () => ctx, isBatchActive: () => !!activeBatch }
};
