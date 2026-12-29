'use strict';
const { TSUBDL, TSUBDL_LABEL, sourceId, sourceLabel, pinKeySite } = require('../core/source-identity');
const pinContinuity = require('../sources/pin-continuity');
const { displayTrackNumber } = require('../core/core-support').aiJobs;

const btnStyle = (() => {
  let on = true;
  const has = m => !!(m && Array.isArray(m.inline_keyboard) && m.inline_keyboard.some(r => Array.isArray(r) && r.some(b => b && b.style)));
  const strip = m => (m && Array.isArray(m.inline_keyboard)
    ? { ...m, inline_keyboard: m.inline_keyboard.map(r => (Array.isArray(r) ? r.map(b => { if (!b || !b.style) return b; const { style, ...rest } = b; return rest; }) : r)) }
    : m);
  return {
    has,
    strip,
    prep: m => (on ? m : strip(m)),
    disable: () => { if (on) { on = false; console.log('[أزرار] تيليغرام رفض ألوان الأزرار ⟵ عطّلتها وكملت بالأزرار العادية.'); } },
    isOn: () => on
  };
})();
const withStyle = (button, style) => ({ ...button, style });
function trackStyle(ext, ai = false) {
  if (ai) return 'primary';
  switch (String(ext).toLowerCase()) {
    case 'srt': case 's': return 'success';
    case 'ass': case 'ssa': case 'a': return 'danger';
  }
}
const styledByData = b => {
  if (!b || typeof b.callback_data !== 'string') return b;
  const [action, first, second] = b.callback_data.split(':');
  const s = action === 'dl' ? 'primary'
    : action === 'pn' ? 'danger'
    : action === 'pu' ? 'success'
    : ['rt', 'pd'].includes(action) ? trackStyle(second) : undefined;
  return s ? withStyle(b, s) : b;
};

const notify = (() => {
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

  const resultListeners = new Set();
  function onResult(fn) {
    if (typeof fn !== 'function') return () => {};
    resultListeners.add(fn);
    return () => resultListeners.delete(fn);
  }
  function emitResult(r) {
    for (const fn of [...resultListeners]) { try { fn(r); } catch (e) {} }
  }

  const API_ERR_KEEP_MS = 24 * 3600 * 1000;
  const API_ERR_MAX = 3000;
  const apiErrs = [];
  function apiError(status, model) {
    const now = Date.now();
    apiErrs.push({ t: now, s: Number(status) || 0, m: model ? String(model).slice(0, 40) : '' });
    if (apiErrs.length > API_ERR_MAX) apiErrs.splice(0, apiErrs.length - API_ERR_MAX);
    while (apiErrs.length && now - apiErrs[0].t > API_ERR_KEEP_MS) apiErrs.shift();
  }
  function apiErrorsBetween(t0, t1) {
    const out = { overload: 0, quota: 0, other: 0 };
    for (const e of apiErrs) {
      if (e.t < t0 || e.t > t1) continue;
      if (e.s === 503 || e.s === 500 || e.s === 502) out.overload++;
      else if (e.s === 429) out.quota++;
      else out.other++;
    }
    return out;
  }

  async function sendOne(text, markup, entities, silent) {
    try {
      const body = String(text).slice(0, 3500);
      const ents = Array.isArray(entities) ? entities.filter(e => e && e.offset >= 0 && e.length > 0 && e.offset + e.length <= body.length) : [];
      const post = mk => axios.post(
        'https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage',
        { chat_id: TG_CHAT, text: body, disable_web_page_preview: true, ...(silent ? { disable_notification: true } : {}), ...(mk ? { reply_markup: mk } : {}), ...(ents.length ? { entities: ents } : {}) },
        { timeout: 8000 }
      );
      try {
        await post(btnStyle.prep(markup));
      } catch (e) {
        if (!(e && e.response && e.response.status === 400 && btnStyle.isOn() && btnStyle.has(markup))) throw e;
        await post(btnStyle.strip(markup));
        btnStyle.disable();
      }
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
      : host === 'subdl.strem.top' ? TSUBDL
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
    return sourceLabel(site) + (pack ? ' ' + pack : '');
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
    const pins = require('../core/core').sourcePins;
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
          if (it.url === ev.url) item._packPin = it._packPin;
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

  const aiActionId = (d, kind) => require('../core/core-support').aiJobs.digest(d.key, d.track, kind, d.pinToken || '');
  const aiMissingSeen = new Map();
  async function aiMissingPin({ id, pin }) {
    if (!ENABLED) return;
    const key = [id, pin.kind, pin.track, pin.revision].join('|');
    if ((aiMissingSeen.get(key) || 0) > Date.now() - 30 * 60000) return;
    aiMissingSeen.set(key, Date.now());
    if (aiMissingSeen.size > 200) aiMissingSeen.delete(aiMissingSeen.keys().next().value);
    const title = await titleOf(id, 'series').catch(() => null);
    enqueue([rtl('⚠️ مصدر AI المثبّت ما ظهر بعد إعادة البحث'),
      rtl('🎬 ' + latin((title ? title + ' · ' : '') + id)),
      rtl('📌 ' + latin(pin.kind.toUpperCase() + ' ' + pin.track + ' · ' + sourceLabel(pin.site) + ' · ' + (pin.name || pin.pack))),
      rtl('🗓 ' + (pin.season === undefined ? 'كل المواسم' : 'الموسم ' + pin.season))].join('\n'), null, null, true);
  }
  async function aiNoticeMarkup(ev, enabled = ENABLED) {
    if (!enabled || !ev.aiJob) return null;
    const { database: db, aiSourcePins: pins, settings } = require('../core/core');
    const d = { ...ev.aiJob };
    const extended = require('../sources/subdl-extended');
    const extendedJob = extended.parseRef(d.url);
    const canPin = (extendedJob || settings.get('show_ai_always')) && /^tt\d+:\d+:\d+$/.test(d.id);
    let active;
    if (ev.kind === 'done' && canPin && extendedJob) {
      const [item] = await extended.preferred([{url:d.url,lang:d.pinLang || 'eng'}]).catch(() => []);
      if (item?.pinned) active = { track: d.n };
    }
    if (ev.kind === 'done' && canPin && !extendedJob) {
      const item = { url: d.url, _site: d.site, name: d.name, lang: d.pinLang || 'eng', _packPin: d._packPin };
      active = (await pins.forSeries(d.id)).find(p => p.kind === d.ext && (pins.matches(p, item) || pinContinuity.matchesReceipt(p, item, pins)));
      if (active) d.pinToken = pins.tokenOf(active);
    }
    const token = aiActionId(d, ev.kind);
    if (!await db.saveDoc('ai-action', token, d)) return null;
    const btn = (action, text) => ({ text, callback_data: 'aj:' + action + ':' + token });
    const shown = d.ext === 'ass' ? displayTrackNumber(d.ext, d.track ?? d.n, true) : d.n;
    const assLabel = d.ext === 'ass' ? ' · ASS ' + shown : '';
    if (ev.kind !== 'done') return { inline_keyboard: [[btn('r', (ev.kind === 'partial' ? '🔁 أكمل الناقص فقط' : '🔁 أعد المحاولة') + assLabel)]] };
    const rows = [[btn('d', '📥 تحميل ' + d.ext.toUpperCase() + ' تراك ' + shown)]];
    if (canPin && d.site && d.name) {
      const scope = active?.season === undefined ? '' : ' · موسم ' + active.season;
      rows.push([active ? btn('u', '📌 مثبّت' + (d.ext === 'ass' ? ' · ASS ' + active.track : '') + scope + ' ✓ (اضغط للإلغاء)') : btn('p', '📌 ثبّت هذا المصدر' + assLabel)]);
    }
    return { inline_keyboard: rows };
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
    const shown = displayTrackNumber(kindName, ev.trackNum, isAi);
    const head = (isAi ? 'ترجمة AI ' : '') + kindName + ' تراك ' + shown;
    const why = ev.isPrefetch ? 'تجهيز تلقائي للحلقة التالية' : 'بضغطة منك';
    const src = siteOfUrl(ev.url);
    const secs = Math.max(0, Math.round((ev.ms || 0) / 1000));
    let line = '';
    let warn = false;
    let badge = '✅';
    let title1 = '';
    let detail = [];
    let retryKinds = null;

    const tgHead = isAi ? 'ترجمة ' + latin('AI ' + kindName) + (/^\d+$/.test(String(ev.trackNum)) ? ' تراك ' + (kindName === 'ASS' ? shown : ev.aiJob?.n || shown) : '') : 'تراك ' + ev.trackNum + ' ' + latin(kindName);

    const pinSlot = ev.label === 'ARA-ASS' ? 'a' : ev.label === 'ARA-SRT' ? 's' : '';
    let pinSt = { state: 'off', pin: null };
    if (ev.kind === 'done' && pinSlot && !isMovie && ev.targetId && /^\d+$/.test(String(ev.trackNum))) {
      try { pinSt = await pinStatus(ev, pinSlot); } catch (e) { pinSt = { state: 'none', pin: null }; }
    }

    if (isAi && ev.aiJob && ev.kind === 'done') {
      const { aiSourcePins: pins, settings } = require('../core/core');
      const d = ev.aiJob;
      const extended = require('../sources/subdl-extended');
      if (extended.parseRef(d.url)) {
        const [item] = await extended.preferred([{url:d.url,lang:d.pinLang || 'eng'}]).catch(() => []);
        if (item?.pinned) pinSt = { state: 'on', pin: null };
      } else if (settings.get('show_ai_always')) {
        try {
          await pins.forSeries(d.id);
          pinSt = pins.statusFor(d.id, d.ext, d.n, { url: d.url, _site: d.site, name: d.name, lang: d.pinLang || 'eng', _packPin: d._packPin });
        } catch {}
      }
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
        detail.splice(si + 1, 0, '📌 المثبّت (' + latin(sourceLabel(pinSt.pin.site) + ' ' + (pinSt.pin.pack || pinSt.pin.name)) + ') وقع بتراك ' + pinSt.at + ' بدل تراك ' + pinSt.pin.track + ' لقلة الترجمات المختلفة بالحلقة');
      } else if (pinSt.state === 'missing' && pinSt.pin) {
        warn = true; badge = '⚠️';
        const si = detail.indexOf('src');
        detail.splice(si + 1, 0, '📌 المثبّت (' + latin(sourceLabel(pinSt.pin.site) + ' ' + (pinSt.pin.pack || pinSt.pin.name)) + ') غير موجود بهالحلقة ⟵ استعملت ترتيب الخانات العادي');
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
      const row = retryKinds.map(k => withStyle({ text: ev.kind === 'partial' ? '🔁 أكمل الناقص فقط' : '🔁 أعد المحاولة', callback_data: cb(k) }, trackStyle(slot)));
      if (row.every(b => Buffer.byteLength(b.callback_data) <= 64)) markup = { inline_keyboard: [row] };
    }
    if (ev.kind === 'done' && slot && ev.targetId && /^\d+$/.test(String(ev.trackNum))) {
      const dl = 'dl:' + slot + ':' + ev.trackNum + ':' + ev.targetId;
      if (Buffer.byteLength(dl) <= 64) {
        const rows = [[withStyle({ text: '📥 تحميل ' + kindName + ' تراك ' + ev.trackNum, callback_data: dl }, 'primary')]];
        if (pinSt.state === 'none' || pinSt.state === 'on') {
          const button = pins.noticeButton(slot, ev.trackNum, ev.targetId, pinSt.pin, pinSt.retry);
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
    if ((pinSlot || isAi) && ev.targetId) {
      emitResult({
        jobKey: ev.cacheKey, requestedKey: ev.requestedKey, linkKey: ev.aiJob?.linkKey, targetId: idStr, altId: ep.alt && ep.alt.id ? String(ep.alt.id) : '', label: ev.label, trackNum: Number(ev.trackNum) || 0,
        kind: ev.kind === 'done' || ev.kind === 'partial' || ev.kind === 'failed' ? ev.kind : 'error',
        pin: pinSt.state, pinRetry: !!pinSt.retry, at: Number(pinSt.at) || 0,
        secs, doneBy: doneBy || '', missing: Number(ev.missing) || 0, total: Number(ev.total) || 0, rounds: Number(ev.rounds) || 0,
        allFailed: ev.kind === 'partial' && !!(ev.failInfo && ev.failInfo.all),
        pinInfo: pinSt.pin ? { site: String(pinSt.pin.site || ''), pack: String(pinSt.pin.pack || pinSt.pin.name || ''), track: Number(pinSt.pin.track) || 0 } : null,
        error: ev.kind === 'done' || ev.kind === 'partial' || ev.kind === 'failed' ? '' : scrub(ev.error).slice(0, 80),
        isPrefetch: !!ev.isPrefetch, ts: Date.now()
      });
    }
    if (isAi) markup = await aiNoticeMarkup(ev).catch(() => null);
    enqueue(lines.join('\n'), markup, ents, !loud);
  }

  const modelSeen = new Map();
  const MODEL_EVENT_GAP_MS = 5 * 60 * 1000;
  async function modelReport(ev) {
    if (!ENABLED) return;
    const kind = String(ev && ev.kind || '');
    if (!AI_KIND[ev.label]) statModel(kind, ev && ev.model);
    if (kind === 'choke' || kind === 'fallback-won' || kind === 'provider-won') return;
    const key = [kind, ev.label, ev.targetId, ev.trackNum, ...(Array.isArray(ev.models) ? ev.models.slice().sort() : [])].join('|');
    const now = Date.now();
    const last = modelSeen.get(key);
    if (last && now - last < MODEL_EVENT_GAP_MS) return;
    modelSeen.set(key, now);
    if (modelSeen.size > 200) modelSeen.delete(modelSeen.keys().next().value);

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
    const format = KIND[ev.label] || ev.label || '';
    const shown = displayTrackNumber(format, ev.trackNum, !!AI_KIND[ev.label]);
    const trk = format ? 'تراك ' + (shown || '؟') + ' ' + latin(format) : '';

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
      if (Array.isArray(ev.models) && ev.models.length > 2) {
        const msg = providerFailureText(ev.models);
        if (msg) out.push(AI_KIND[ev.label] ? 'ترجمة AI: ' + msg : msg);
      } else out.push((AI_KIND[ev.label] ? '❌ ترجمة AI: الموديلان ' : '❌ الموديلان ') + m1 + ' و' + m2 + ' فشلا');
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

  const getDb = () => { try { return require('../core/core').database; } catch (e) { return null; } };
  const baghdadDay = (t = Date.now()) => new Date(t + STATS_TZ_MS).toISOString().slice(0, 10);
  const emptyStats = day => ({ day, tracks: { ASS: 0, SRT: 0 }, eps: [], lines: 0, partial: 0, failed: 0, error: 0, src: {}, choke: 0, chokeBy: {}, fbwon: 0, rescue: 0, bothFailed: 0 });

  let statsPromise = null;
  let statsPromiseDay = '';
  let statsDirty = null;
  let statsTimer = null;

  function canonicalSourceCounts(counts) {
    const totals = new Map();
    for (const [site, n] of Object.entries(counts || {})) {
      const key = sourceId(site);
      totals.set(key, (totals.get(key) || 0) + (Number(n) || 0));
    }
    return Object.fromEntries(totals);
  }

  function statsFor(day) {
    if (statsPromise && statsPromiseDay === day) return statsPromise;
    statsPromiseDay = day;
    statsPromise = (async () => {
      let data = null;
      try { const db = getDb(); data = db ? await db.loadDoc('dailystats', day) : null; } catch (e) { data = null; }
      const base = emptyStats(day);
      if (data && typeof data === 'object') {
        Object.assign(base, data, { tracks: Object.assign(base.tracks, data.tracks || {}), src: canonicalSourceCounts(data.src), chokeBy: Object.assign({}, data.chokeBy || {}), eps: Array.isArray(data.eps) ? data.eps : [] });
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
          const name = sourceId(siteOfUrl(ev.url).split(' ')[0]) || 'مصدر';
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
    const top = Object.entries(canonicalSourceCounts(s.src)).sort((a, b) => b[1] - a[1]).slice(0, 4);
    if (top.length) lines.push(rtl('🏆 أكثر المصادر: ' + top.map(([n, c]) => latin(sourceLabel(n)) + ' (' + c + ')').join(' · ')));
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

  const SITE_ROWS = [['subdl', 'subdl'], [TSUBDL, TSUBDL_LABEL], ['subsource', 'subs'], ['opensubtitles', 'os'], ['oscom', 'com'], ['os_legacy', 'org'], ['wyzie', 'wyzie']];
  function sourcesText({ title, imdbId, season, episode, fetched, kept, isPrefetch, abs }) {
    const has = season != null && episode != null && season !== '' && episode !== '';
    const id = imdbId + (has ? ':' + season + ':' + episode : '');
    const main = (title ? title + ' - ' : '') + id + (abs ? ' > 1:' + abs : '');
    const extras = [];
    if (isPrefetch) extras.push('bg');
    const tail = extras.length ? '| ' + extras.join(' | ') : '';
    const head = tail ? (main.length + tail.length > 46 ? main + '\n' + tail : main + ' ' + tail) : main;
    const count = (values, k) => values[k] ?? values[pinKeySite(k)] ?? 0;
    const cell = ([k, label]) => label + ' ' + count(fetched, k) + '=' + count(kept, k);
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

  return { trackEvent, modelEvent, aiMissingPin, mistralKeyEvent, sourcesEvent, onResult, apiError, apiErrorsBetween, enabled: ENABLED, describeEpisode, siteOfUrl, titleOf, arSeconds, _t: { aiNoticeMarkup, codeEntities, copyIdOf, sourcesText, sendDailySummary, summaryText, baghdadDay, msToNextBaghdadMidnight } };
})();

const pins = (() => {
  const db = require('../core/core').database;
  const srcpins = require('../core/core').sourcePins;
  const aiPins = require('../core/core').aiSourcePins;
  const listEngines = async () => {
    const snapshot = await db.listSrcPins();
    const [ara, ai] = await Promise.all([srcpins.listAll(snapshot), aiPins.listAll(snapshot)]);
    if (!ara) return null;
    return ara.concat((ai || []).map(row => ({ ...row, engine: 'ai' })));
  };
  const { TRACKS_TAG } = require('../ai/corrector');



  const RLM = '‏';
  const LRI = '⁦';
  const PDI = '⁩';
  const rtl = t => RLM + t;
  const latin = t => LRI + t + PDI;

  const STEP_TIMEOUT_MS = 8000;
  const MAX_SHOWN = 20;
  const KEYCAPS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

  let H = {};
  function init(h) { H = h || {}; }

  const kindName = k => (k === 'ass' ? 'ASS' : 'SRT');
  const slotOf = k => (k === 'ass' ? 'a' : 's');
  const deleteData = (imdb, pin, from) =>
    ['pd', imdb, slotOf(pin.kind), pin.track, from, srcpins.tokenOf(pin)].join(':');
  const scopeLabel = season => (season === undefined ? 'كل المواسم' : 'الموسم ' + season);

  function noticeButton(slot, track, targetId, pin, retry) {
    const tail = [slot, track, targetId];
    return pin
      ? { text: '📌 مثبّت ✓' + (pin.season === undefined ? '' : ' موسم ' + pin.season) + ' (اضغط للإلغاء)' + (retry ? ' 🔄' : ''), style: 'success',
          callback_data: ['pu', ...tail, pin.track, srcpins.tokenOf(pin)].join(':') }
      : { text: '📌 ثبّت هذا المصدر', style: 'danger', callback_data: ['pn', ...tail].join(':') };
  }

  function pinCmd(text) {
    const m = /^\/pins?(?:@\w+)?\s*$/i.exec(String(text || '').trim());
    return m ? true : null;
  }

  function pinLines(pin, imdb, withTitle) {
    const out = [];
    if (withTitle) out.push(rtl('🎬 ' + latin((pin.title ? pin.title + ' ' : '') + '(' + imdb + ')')));
    out.push(rtl('🔢 ' + latin(kindName(pin.kind)) + ' تراك ' + pin.track));
    out.push(rtl('📦 ' + latin(sourceLabel(pin.site) + (pin.pack ? ' ' + pin.pack : ''))));
    if (pin.name) out.push(rtl('📝 ' + latin(pin.name)));
    out.push(rtl('🗓 ' + scopeLabel(pin.season)));
    return out;
  }

  function listView(rows, page = 0) {
    const flat = [];
    for (const r of rows || []) for (const p of r.pins) flat.push({ imdb: r.imdb, pin: p, engine: r.engine });
    if (!flat.length) {
      return { text: [rtl('📌 ما عندك تثبيتات حالياً.'), rtl('اضغط 📌 ثبّت هذا المصدر تحت إشعار «اكتمل» لتثبيت مصدر لمسلسل.')].join('\n'), markup: null };
    }
    const clip = (value, max) => { const text = String(value || ''); return text.length > max ? text.slice(0, max - 1) + '…' : text; };
    // Pages hold at most MAX_SHOWN pins and stay under Telegram's message limit.
    const starts = [0];
    let size = 0;
    flat.forEach((x, i) => {
      const length = 90 + clip(x.pin.title || x.imdb, 60).length + x.imdb.length + clip(x.pin.name, 100).length + String(x.pin.pack || '').length;
      if (i && (i - starts.at(-1) >= MAX_SHOWN || size + length > 3600)) { starts.push(i); size = 0; }
      size += length;
    });
    const pages = starts.length;
    const at = Math.min(Math.max(0, page), pages - 1);
    const first = starts[at];
    const shown = flat.slice(first, starts[at + 1]);
    const lines = [rtl('📌 التثبيتات الحالية (' + flat.length + ')' + (pages > 1 ? ' · صفحة ' + (at + 1) + ' من ' + pages : ''))];
    const buttons = [];
    shown.forEach((x, i) => {
      const num = first + i + 1;
      const n = KEYCAPS[num - 1] || String(num);
      lines.push('');
      lines.push(rtl(n + ' 🎬 ' + latin(clip(x.pin.title || x.imdb, 60) + ' (' + x.imdb + ')')));
      lines.push(rtl('   ' + latin((x.engine === 'ai' ? 'AI ' : '') + kindName(x.pin.kind)) + ' تراك ' + x.pin.track + ' ← ' + latin(sourceLabel(x.pin.site) + (x.pin.pack ? ' ' + x.pin.pack : ''))));
      lines.push(rtl('   🗓 ' + scopeLabel(x.pin.season)));
      if (x.pin.name) lines.push(rtl('   📝 ' + latin(clip(x.pin.name, 100))));
      const short = String(x.pin.title || x.imdb).slice(0, 14);
      buttons.push({ text: '🗑 ألغِ ' + num + ' (' + short + (x.pin.season === undefined ? '' : ' · م' + x.pin.season) + ')', style: trackStyle(x.pin.kind), callback_data: x.engine === 'ai' ? ['pa', x.imdb, slotOf(x.pin.kind), x.pin.track, aiPins.tokenOf(x.pin)].join(':') : deleteData(x.imdb, x.pin, 'l') });
    });
    const kb = [];
    for (let i = 0; i < buttons.length; i += 2) kb.push(buttons.slice(i, i + 2));
    const nav = [];
    if (at > 0) nav.push({ text: 'السابق', callback_data: 'pl:' + (at - 1) });
    if (at + 1 < pages) nav.push({ text: 'التالي', callback_data: 'pl:' + (at + 1) });
    if (nav.length) kb.push(nav);
    return { text: lines.join('\n'), markup: { inline_keyboard: kb } };
  }

  async function onPinCmd(chatId) {
    try {
      const rows = await H.withTimeout(listEngines(), STEP_TIMEOUT_MS);
      if (!rows) {
        await H.tg('sendMessage', { chat_id: chatId, text: rtl('⚠️ ما قدرت أقرأ التثبيتات (قاعدة البيانات ما ردّت). جرّب بعد شوي.') }).catch(() => {});
        return;
      }
      const v = listView(rows);
      await H.tg('sendMessage', { chat_id: chatId, text: v.text, disable_web_page_preview: true, ...(v.markup ? { reply_markup: v.markup } : {}) });
    } catch (e) {
      H.logErr('خطأ بأمر التثبيت', e);
    }
  }

  // Replaces the pin button of a notification (or its season choice rows) with `rows`.
  async function swapRows(cq, slot, track, targetId, rows) {
    const kb = cq.message?.reply_markup?.inline_keyboard;
    if (!Array.isArray(kb) || !cq.message.chat) return;
    const ours = new Set([cq.data, ...['pn', 'ps', 'pe', 'pb'].map(op => [op, slot, track, targetId].join(':'))]);
    let placed = false;
    const next = kb.flatMap(row => {
      if (!row.some(item => ours.has(item.callback_data))) return [row.map(styledByData)];
      if (placed) return [];
      placed = true;
      return rows;
    });
    await H.tg('editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: { inline_keyboard: next } }).catch(() => {});
  }

  async function setRow(cq, slot, track, targetId, pin) {
    const button = noticeButton(slot, track, targetId, pin);
    if (Buffer.byteLength(button.callback_data) > 64) return;
    await swapRows(cq, slot, track, targetId, [[button]]);
  }

  async function askScope(cq, m) {
    const slot = m[1], track = +m[2], targetId = m[3];
    if (!/^tt\d+:\d+:\d+$/.test(targetId)) { await H.answerCb(cq, 'التثبيت للمسلسلات فقط'); return; }
    await srcpins.loadRemap(targetId);
    const data = op => [op, slot, track, targetId].join(':');
    await swapRows(cq, slot, track, targetId, [
      [{ text: '📌 لهذا الموسم (' + srcpins.seasonOf(targetId) + ')', style: 'danger', callback_data: data('ps') },
        { text: '📌 لكل المواسم', style: 'danger', callback_data: data('pe') }],
      [{ text: '↩️ رجوع', callback_data: data('pb') }]
    ]);
    await H.answerCb(cq, 'تثبّت لهذا الموسم لو لكل المواسم؟');
  }

  const FAIL_TEXT = {
    db: 'قاعدة البيانات ما ردّت، جرّب مرة ثانية',
    full: 'وصلت الحد الأعلى للتثبيتات (' + srcpins.MAX_PINS_PER_SERIES + ') لهذا الموسم أو لكل المواسم',
    noid: 'ما قدرت أحدد هوية هذا المصدر',
    bad: 'طلب غير صالح',
    changed: 'التثبيت اتغيّر أو هذا الزر قديم. افتح /pin حتى تشوف التثبيتات الحالية.'
  };

  async function onPin(cq, m, thisSeason) {
    const slot = m[1];
    const kind = srcpins.kindOf(slot);
    const track = +m[2];
    const targetId = m[3];
    const imdb = srcpins.imdbOf(targetId);
    if (!imdb || !/^tt\d+:\d+:\d+$/.test(targetId)) { await H.answerCb(cq, 'التثبيت للمسلسلات فقط'); return; }
    const doc = await H.withTimeout(db.loadDoc('job', 'corr_pins_' + targetId + TRACKS_TAG), STEP_TIMEOUT_MS);
    const entry = doc && Array.isArray(doc[kind]) ? doc[kind][track - 1] : null;
    if (!entry || !entry.url) { await H.answerCb(cq, 'ما لقيت معلومات هذا التراك (يمكن انمسح ترتيبه)'); return; }
    let title = null;
    try { title = notify && notify.titleOf ? await notify.titleOf(targetId, 'series') : null; } catch (e) { title = null; }
    await srcpins.loadRemap(targetId);
    const season = srcpins.seasonOf(targetId);
    // A remapped episode's numbering differs from the season's, so it cannot anchor following the uploader.
    const remapped = season !== Number(targetId.split(':')[1]);
    const pin = {
      kind, track,
      site: String(entry._site || entry._source || '').toLowerCase(),
      pack: srcpins.packOf(entry.url),
      name: String(entry.name || '').trim(),
      title: title || '',
      origin: thisSeason && remapped ? null : pinContinuity.originFrom(targetId, entry, srcpins),
      ...(thisSeason ? { season } : {})
    };
    const res = await srcpins.add(imdb, pin);
    if (!res.ok) { await H.answerCb(cq, FAIL_TEXT[res.reason] || 'تعذر التثبيت'); return; }
    if (res.already) {
      await H.answerCb(cq, '📌 هذا المصدر مثبّت بالفعل');
      await setRow(cq, slot, track, targetId, res.pin);
      return;
    }
    console.log('[تثبيت 📌] ' + imdb + ' ' + kindName(kind) + ' تراك ' + track + ' (' + scopeLabel(pin.season) + ') ⟵ ' + sourceLabel(pin.site) + ' ' + (pin.pack || pin.name));
    const overridden = !thisSeason && (await srcpins.allFor(imdb)).some(p => p.season === season && p.kind === kind);
    await H.answerCb(cq, '📌 تم التثبيت' + (thisSeason ? ' للموسم ' + season : ' لكل المواسم') +
      (overridden ? ' · الموسم ' + season + ' إله تثبيت خاص ويبقى هو الغالب' : ''));
    await setRow(cq, slot, track, targetId, res.pin);
    const chatId = cq.message && cq.message.chat && cq.message.chat.id;
    const lines = [rtl('📌 تم تثبيت المصدر'), ...pinLines(res.pin, imdb, true)];
    if (res.replaced) lines.push(rtl('🔄 استبدل تثبيت سابق: ' + latin(res.replaced.site + (res.replaced.pack ? ' ' + res.replaced.pack : ''))));
    lines.push('', rtl('✅ يسري من الحلقات الجاية.'), rtl('ℹ️ الحلقات المجهّزة قبل تبقى مثل ما هي.'));
    await H.tg('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[{ text: '🗑 ألغِ التثبيت', style: trackStyle(res.pin.kind), callback_data: deleteData(imdb, res.pin, 'c') }]] }
    }).catch(() => {});
  }

  async function onUnpinFromNotice(cq, m) {
    const [, slot, shownTrack, targetId, savedTrack, token] = m;
    const imdb = srcpins.imdbOf(targetId);
    const res = await srcpins.remove(imdb, slot, Number(savedTrack), token);
    if (!res.ok) { await H.answerCb(cq, FAIL_TEXT[res.reason] || 'تعذر الإلغاء'); return; }
    console.log('[تثبيت 🗑] ' + imdb + ' ' + kindName(srcpins.kindOf(slot)) + ' تراك ' + savedTrack + ' أُلغي');
    await H.answerCb(cq, '🗑 أُلغي التثبيت — رجع الترتيب العادي');
    await setRow(cq, slot, shownTrack, targetId, null);
  }

  async function onDelete(cq, m) {
    const imdb = m[1];
    const slot = m[2];
    const track = +m[3];
    const from = m[4];
    const res = await srcpins.remove(imdb, slot, track, m[5]);
    if (!res.ok) { await H.answerCb(cq, FAIL_TEXT[res.reason] || 'تعذر الإلغاء'); return; }
    console.log('[تثبيت 🗑] ' + imdb + ' ' + kindName(srcpins.kindOf(slot)) + ' تراك ' + track + ' أُلغي');
    const who = res.removed.title || imdb;
    await H.answerCb(cq, '🗑 أُلغي تثبيت ' + who + ' — رجع الترتيب العادي');
    const msg = cq.message;
    if (!msg || !msg.chat) return;
    if (from === 'l') {
      const rows = await H.withTimeout(listEngines(), STEP_TIMEOUT_MS);
      if (!rows) return;
      const v = listView(rows);
      await H.tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: v.text, disable_web_page_preview: true, ...(v.markup ? { reply_markup: v.markup } : {}) }).catch(() => {});
    } else {
      const lines = [rtl('🗑 أُلغي التثبيت'), ...pinLines(res.removed, imdb, true), '', rtl('الحلقات الجاية ترجع للخانات العادية.')];
      await H.tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: lines.join('\n'), disable_web_page_preview: true }).catch(() => {});
    }
  }

  async function onPinCallback(cq) {
    const data = String((cq && cq.data) || '');
    try {
      let m = /^pa:(tt\d+):([sa]):([1-4]):([0-9a-f]{16})$/.exec(data);
      if (m) {
        const r = await aiPins.remove(m[1], m[2], +m[3], m[4]);
        await H.answerCb(cq, r.ok ? 'أُلغي تثبيت مصدر AI.' : FAIL_TEXT[r.reason]);
        if (r.ok) {
          const view = listView(await listEngines() || []);
          await H.tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id,
            text: view.text, reply_markup: view.markup || {inline_keyboard: []} });
        }
        return;
      }
      m = /^pl:(\d{1,3})$/.exec(data);
      if (m) {
        const view = listView(await listEngines() || [], +m[1]);
        await H.answerCb(cq);
        await H.tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id,
          text: view.text, disable_web_page_preview: true, reply_markup: view.markup || { inline_keyboard: [] } }).catch(() => {});
        return;
      }
      m = /^pn:([sa]):(\d+):(.+)$/.exec(data);
      if (m) return await askScope(cq, m);
      m = /^p([se]):([sa]):(\d+):(.+)$/.exec(data);
      if (m) return await onPin(cq, m.slice(1), m[1] === 's');
      m = /^pb:([sa]):(\d+):(.+)$/.exec(data);
      if (m) {
        await setRow(cq, m[1], +m[2], m[3], null);
        return await H.answerCb(cq);
      }
      m = /^pu:([sa]):(\d+):(tt\d+:\d+:\d+):([1-4]):([0-9a-f]{16})$/.exec(data);
      if (m) return await onUnpinFromNotice(cq, m);
      m = /^pd:(tt\d+):([sa]):([1-4]):([lc]):([0-9a-f]{16})$/.exec(data);
      if (m) return await onDelete(cq, m);
      if (/^p[ud]:/.test(data)) await H.answerCb(cq, FAIL_TEXT.changed);
    } catch (e) {
      H.logErr('خطأ بأزرار التثبيت', e);
      await H.answerCb(cq, 'تعذر تنفيذ الطلب، جرّب مرة ثانية');
    }
  }

  return { init, pinCmd, onPinCmd, onPinCallback, listView, noticeButton };
})();

const simkl = (() => {
  const axios = require('axios');
  const db = require('../core/core').database;

  const MIN = 60000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const validImdb = id => /^tt\d{5,10}$/.test(id || '');
  const types = ['shows', 'anime', 'movies'];

  function createSimkl({ chat, send, clientId = process.env.SIMKL_CLIENT_ID }) {
    clientId = clientId?.trim();
    let timer, working = false, wakeAt = 0;
    const api = axios.create({ baseURL: 'https://api.simkl.com', timeout: 10000, maxRedirects: 0,
      params: { client_id: clientId, 'app-name': 'Nuvio-AI-Subs', 'app-version': '1.0' },
      headers: { 'User-Agent': 'Nuvio-AI-Subs/1.0', 'simkl-api-key': clientId || '', Accept: 'application/json' } });
    const message = (text, rows) => send('sendMessage', { chat_id: chat, text,
      ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) });
    const linkButton = [[{ text: '🔗 ربط حساب Simkl', callback_data: 'sk:link' }]];

    async function command(link = false) {
      if (!clientId) return message('سجّل تطبيقك في Simkl، وأضف Client ID باسم SIMKL_CLIENT_ID في إعدادات Render ثم افتح /simkl.',
        [[{ text: 'إعدادات المطوّر في Simkl', url: 'https://simkl.com/settings/developer/' }]]);
      try {
        const acquired = await db.withSimklState(chat, async (s, save) => {
          if (s.token) {
            if (!s.cursor) return message('✅ حساب Simkl مربوط، بانتظار المزامنة الأولى.');
            const items = Object.values(s.items);
            const films = items.filter(i => i.type === 'movies').length;
            return message('✅ حساب Simkl مربوط\n📺 مسلسلات وأنمي تحت المتابعة: ' + (items.length - films) +
              '\n🎬 أفلام أخطط لمشاهدتها: ' + films + '\nتنبيهات الحلقات بموعد Simkl، والأفلام عند حلول موعد الإصدار الرقمي/المنزلي حسب Simkl.');
          }
          if (!link) return message('اربط Simkl لمتابعة الحلقات وأفلام «أخطط للمشاهدة».', linkButton);
          if (!s.pin?.device || s.pin.until <= Date.now()) {
            const { data } = await api.post('/oauth2/device', { client_id: clientId, scope: 'media:read' });
            if (!data?.device_code || !data.user_code || !(data.expires_in > 0)) throw new Error('invalid pin');
            const interval = Math.max(5, Number(data.interval) || 5) * 1000;
            s.pin = { device: data.device_code, code: data.user_code, until: Date.now() + data.expires_in * 1000, interval, next: Date.now() + interval };
            await save();
          }
          wakeAt = 0;
          await message('افتح Simkl بحسابك وأدخل رمز الربط: ' + s.pin.code,
            [[{ text: 'افتح Simkl', url: 'https://simkl.com/pin/' }]]);
        });
        if (!acquired) await message('المزامنة جارية، جرّب /simkl بعد لحظات.');
      } catch (e) {
        if (e.response?.status) return message('تعذّر طلب رمز الربط من Simkl (HTTP ' + e.response.status + ').');
        await message('تعذّر فتح ربط Simkl. تحقق من اتصال Simkl وقاعدة البيانات ثم جرّب /simkl.');
      }
    }

    function storeTokens(s, data) {
      s.token = data.access_token;
      if (data.refresh_token) s.refreshToken = data.refresh_token;
      s.expiresAt = Date.now() + (Number(data.expires_in) || 604800) * 1000;
    }

    async function renew(s, save) {
      const { data } = await api.post('/oauth2/token', {
        client_id: clientId, grant_type: 'refresh_token', refresh_token: s.refreshToken
      });
      if (!data?.access_token) throw new Error('invalid token response');
      storeTokens(s, data);
      await save();
    }

    async function pollPin(s, save, now) {
      if (!s.pin.device || now >= s.pin.until) {
        delete s.pin;
        await save();
        return message('انتهى رمز Simkl. تگدر تطلب رمز جديد.', linkButton);
      }
      if (now < s.pin.next) return;
      const { data } = await api.post('/oauth2/token', {
        client_id: clientId, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: s.pin.device
      }, { validateStatus: status => status === 200 || status === 400 });
      if (data.access_token) {
        storeTokens(s, data);
        s.since = now;
        s.items = {};
        delete s.pin;
        await save();
        await message('✅ تم ربط Simkl. بدأت مزامنة قائمتك من هسه.');
      } else {
        if (data.error !== 'authorization_pending' && data.error !== 'slow_down') {
          delete s.pin;
          await save();
          return message('تعذّر إكمال التفويض. تگدر تطلب رمز جديد.', linkButton);
        }
        if (data.error === 'slow_down') s.pin.interval += 5000;
        s.pin.next = Date.now() + s.pin.interval;
        await save();
      }
    }

    async function sync(s, now) {
      const headers = { Authorization: 'Bearer ' + s.token };
      const { data: activities } = await api.get('/sync/activities', { headers });
      if (!Number.isFinite(Date.parse(activities?.all))) throw new Error('invalid activities');
      if (activities.all !== s.cursor) {
        const { data } = await api.get('/sync/all-items/', { headers, params: s.cursor ? { date_from: s.cursor } : {} });
        if (data != null && (typeof data !== 'object' || Array.isArray(data))) throw new Error('invalid library');
        for (const type of types) {
          const removed = activities[type === 'shows' ? 'tv_shows' : type]?.removed_from_list;
          if (s.cursor && Date.parse(removed) > Date.parse(s.cursor)) {
            const { data: ids } = await api.get('/sync/all-items/' + type + '/', { headers, params: { extended: 'simkl_ids_only' } });
            if (ids != null && !Array.isArray(ids[type])) throw new Error('invalid list ids');
            const remaining = new Set((ids?.[type] || []).map(row => String((row.movie || row.show)?.ids?.simkl)));
            for (const [k,v] of Object.entries(s.items)) if (v.type === type && !remaining.has(String(v.id))) delete s.items[k];
          }
          for (const row of data?.[type] || []) {
            const media = row.movie || row.show;
            const id = Number(media?.ids?.simkl);
            if (!Number.isSafeInteger(id) || id <= 0) continue;
            const k = type + id;
            if (row.status !== (type === 'movies' ? 'plantowatch' : 'watching')) { delete s.items[k]; continue; }
            const item = s.items[k] ||= { id, type, since: Math.max(s.since, Date.parse(row.added_to_watchlist_at) || 0), check: 0, events: [], sent: [] };
            item.title = media.title;
            item.imdb = media.ids.imdb || item.imdb;
            item.last = row.last_watched || '';
          }
        }
        s.cursor = activities.all;
      }
      s.nextSync = now + 15 * MIN;
    }

    let releasesIndex, releasesChecked = 0, releasesRetryAt = 0;

    function releaseDay(value) {
      if (typeof value !== 'string') return null;
      const text = value.trim();
      const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
      const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
      if (!iso && !us) return null;
      const [y, m, d] = iso ? iso.slice(1).map(Number) : [Number(us[3]), Number(us[1]), Number(us[2])];
      if (y < 1800 || m < 1 || m > 12 || d < 1 || d > 31) return null;
      const at = Date.UTC(y, m - 1, d);
      const date = new Date(at);
      return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? at : null;
    }

    const utcDay = at => Math.floor(at / DAY) * DAY;
    const dateText = at => at == null ? '-' : new Date(at).toISOString().slice(0, 10);
    const tentative = r => r.estimated === true || r.is_estimated === true ||
      /expected|estimated|predicted|tentative|cancelled|canceled|postponed|trailer|teaser|pre[ -]?order/i.test(String(r.note || '') + ' ' + String(r.status || ''));
    const errorStatus = e => e?.response?.status || e?.status || '-';

    async function releasedMovies(now) {
      if (releasesIndex && now < releasesChecked + DAY) return releasesIndex;
      if (now < releasesRetryAt) return null;
      try {
        const { data } = await axios.get('https://data.simkl.in/discover/dvd/releases_500.json', {
          params: { client_id: clientId, 'app-name': 'Nuvio-AI-Subs', 'app-version': '1.0' },
          headers: { 'User-Agent': 'Nuvio-AI-Subs/1.0', Accept: 'application/json' },
          timeout: 10000, maxRedirects: 0
        });
        const rows = Array.isArray(data) ? data : data?.movies;
        if (!Array.isArray(rows)) throw new Error('invalid Simkl DVD list');
        const index = new Map();
        for (const row of rows) {
          const film = row?.movie || row;
          const id = Number(film?.ids?.simkl_id ?? film?.ids?.simkl);
          if (Number.isSafeInteger(id) && id > 0) index.set(id, film);
        }
        if (rows.length && !index.size) throw new Error('invalid Simkl DVD IDs');
        releasesIndex = index;
        releasesChecked = now;
        releasesRetryAt = 0;
        console.log('[Simkl Movie] DVD index refreshed | movies=' + index.size);
        return index;
      } catch (e) {
        const retry = Number(e?.response?.headers?.['retry-after']);
        releasesRetryAt = now + Math.max(15 * MIN, Number.isFinite(retry) ? retry * 1000 : 0);
        console.warn('[Simkl Movie] DVD index failed | HTTP=' + errorStatus(e) + ' | fallback=movie details');
        return null;
      }
    }

    function detailReleaseDay(movie) {
      let earliest = null;
      for (const group of Array.isArray(movie.release_dates) ? movie.release_dates : []) {
        for (const r of Array.isArray(group?.results) ? group.results : []) {
          if (!r || ![4, 5].includes(Number(r.type)) || tentative(r)) continue;
          const at = releaseDay(r.release_date);
          if (at != null && (earliest == null || at < earliest)) earliest = at;
        }
      }
      return earliest;
    }

    async function refreshMovie(item, movie, now) {
      const index = await releasedMovies(now);
      const listed = index?.get(item.id);
      let at = null, source = 'none';
      if (listed && !tentative(listed)) {
        at = releaseDay(listed.dvd_date);
        if (at != null) source = 'dvd_date';
      }
      if (at == null && !(listed && tentative(listed))) {
        at = detailReleaseDay(movie);
        if (at != null) source = 'release_dates';
      }
      const today = utcDay(now);
      const since = Number.isFinite(item.since) && item.since > 0 ? utcDay(item.since) : today;
      const due = at != null && at <= today;
      const eligible = due && at >= since && !item.sent.includes('hd');
      const pending = item.events.find(e => e.key === 'hd');
      item.events = eligible ? [pending || { key: 'hd', at: now }] : [];
      item.hadHD = due;
      item.check = now + 15 * MIN;
      const state = item.sent.includes('hd') ? 'sent' : eligible ? 'queued' :
        at == null ? 'no-home-date' : at > today ? 'upcoming' : 'before-watchlist';
      const diagnostic = [source, dateText(at), dateText(since), state].join(' | ');
      if (item.homeReleaseDiagnostic !== diagnostic) {
        item.homeReleaseDiagnostic = diagnostic;
        console.log('[Simkl Movie] ' + item.id + ' | ' + item.title + ' | ' + diagnostic);
      }
    }

    async function refresh(item, now) {
      const params = { client_id: clientId };
      if (item.type === 'movies') {
        const { data } = await api.get('/movies/' + item.id, { params: { ...params, extended: 'full' } });
        if (!data?.ids || Number(data.ids.simkl) !== item.id) throw new Error('invalid movie');
        item.imdb ||= data.ids.imdb;
        await refreshMovie(item, data, now);
        return;
      }
      const anime = item.type === 'anime';
      const path = anime ? '/anime' : '/tv';
      if (!validImdb(item.imdb)) {
        const { data } = await api.get(path + '/' + item.id, { params: { ...params, extended: 'full' } });
        item.imdb = data?.ids?.imdb || '';
      }
      if (anime) params.extended = 'full_anime_seasons';
      const { data } = await api.get(path + '/episodes/' + item.id, { params });
      if (!Array.isArray(data)) throw new Error('invalid episodes');
      item.events = [];
      for (const ep of data) {
        const at = Date.parse(ep.date);
        if (ep.type !== 'episode' || !Number.isFinite(at) || at < item.since || at > now + 35 * DAY) continue;
        const season = Number(ep.tvdb?.season ?? ep.season ?? (anime ? 1 : 0));
        const episode = Number(ep.tvdb?.episode ?? ep.episode);
        if (!Number.isInteger(season) || !Number.isInteger(episode) || season < 1 || episode < 1) continue;
        item.events.push({ key: season + ':' + episode, season, episode, absolute: ep.episode, at });
      }
      item.check = now + 6 * HOUR;
    }

    async function lookup(id, type) {
      if (!clientId || !/^\d+$/.test(id) || !['movies', 'tv', 'anime'].includes(type)) return null;
      const { data } = await api.get('/' + type + '/' + id, { params: { client_id: clientId, extended: 'full' } });
      return validImdb(data?.ids?.imdb) ? data.ids.imdb : null;
    }

    function seen(item, event) {
      const m = /^(?:S(\d+))?E(\d+)$/i.exec(item.last);
      if (!m || !event.episode) return false;
      return m[1] ? +m[1] > event.season || (+m[1] === event.season && +m[2] >= event.episode)
        : +m[2] >= event.absolute;
    }

    async function tick() {
      if (working || !clientId || Date.now() < wakeAt) return;
      working = true;
      try {
        await db.withSimklState(chat, async (s, save) => {
          const now = Date.now();
          if (s.pin) return pollPin(s, save, now);
          if (!s.token) { wakeAt = now + MIN; return; }
          if (!(s.nextSync > now)) {
            try {
              if (s.refreshToken && s.expiresAt <= now + MIN) await renew(s, save);
              try { await sync(s, now); }
              catch (e) {
                if (e.response?.status !== 401 || !s.refreshToken) throw e;
                await renew(s, save);
                await sync(s, now);
              }
            }
            catch (e) {
              if (e.response?.status === 401 || e.response?.data?.error === 'invalid_grant') {
                for (const k of Object.keys(s)) delete s[k];
                await save();
                return message('انتهى تفويض Simkl، اربط حسابك مجدداً.', linkButton);
              }
              throw e;
            }
            await save();
          }
          const items = Object.values(s.items);
          for (const item of items) {
            const due = e => e.at <= now && !item.sent.includes(e.key) && !seen(item, e);
            if (item.type !== 'movies' && item.events.some(due) && item.check <= now) {
              try { await refresh(item, now); }
              catch { item.events = []; item.check = now + 10 * MIN; }
              await save();
            }
            for (const event of item.events) {
              if (event.at > now || item.sent.includes(event.key) || seen(item, event)) continue;
              const target = item.imdb + (event.episode ? ':' + event.key : '');
              const section = { shows: 'tv', anime: 'anime', movies: 'movies' }[item.type];
              const callback = validImdb(item.imdb) ? 'sk:get:' + target :
                'sk:lookup:' + section + ':' + item.id + (event.episode ? ':' + event.key : '');
              const rows = [[{ text: '📥 اجلب الترجمات', callback_data: callback }]];
              rows.push([{ text: 'عرض في Simkl', url: 'https://simkl.com/' + section + '/' + item.id }]);
              const what = event.episode ? '📺 حان موعد الموسم ' + event.season + ' الحلقة ' + event.episode + ' حسب Simkl' : '🎬 صدر الفيلم رقمياً/منزلياً حسب Simkl';
              await message(item.title + '\n' + what, rows);
              if (item.type === 'movies') console.log('[Simkl Movie] ' + item.id + ' | Telegram sent');
              item.sent.push(event.key);
              await save();
              return;
            }
          }
          const next = items.filter(i => !(i.type === 'movies' && i.sent.includes('hd')) && i.check <= now).sort((a,b) => a.check - b.check)[0];
          if (next) {
            try { await refresh(next, now); }
            catch (e) {
              next.check = now + 10 * MIN;
              if (next.type === 'movies') console.warn('[Simkl Movie] ' + next.id + ' | refresh failed | HTTP=' + errorStatus(e) + ' | retry=10m');
              if (e.response?.status === 429) wakeAt = now + Math.max(60, Number(e.response.headers?.['retry-after']) || 60) * 1000;
            }
            await save();
          } else {
            let nextAt = s.nextSync;
            for (const item of items) {
              if (item.type === 'movies' && item.sent.includes('hd')) continue;
              nextAt = Math.min(nextAt, item.check);
              for (const event of item.events) {
                if (!item.sent.includes(event.key) && !seen(item, event)) nextAt = Math.min(nextAt, event.at);
              }
            }
            wakeAt = Math.min(now + MIN, nextAt);
          }
        });
      } catch { wakeAt = Date.now() + MIN; }
      finally { working = false; }
    }
    return { command, lookup, tick, start() {
      if (clientId && !timer) { void tick(); timer = setInterval(tick, 5000); timer.unref(); }
    }, stop() { clearInterval(timer); timer = null; } };
  }

  return { createSimkl };
})();

function createBestMenu({ tg, rtl, latin, loadCtx, getCtx, withTimeout, fetchTracks, MAX_TRACK, editMsg, logErr, answerCb, search }) {
  const crypto = require('node:crypto');
  const srcpins = require('../core/core').sourcePins;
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
      if (!getCtx()) await loadCtx();
      if (!activeBest(session.token)) return;
      if (!getCtx()) {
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
      const rawConfig = getCtx().rawConfig;
      const listed = await fetchTracks(mediaType, rq.targetId, rawConfig, false, 'best');
      const tracks = listed?.filter(t => Number.isInteger(t.track) && (t.source === 'subdl-extended' ? t.track >= 21 && t.track <= 24 : t.track >= 1 && t.track <= MAX_TRACK));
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
        ...(getCtx()?.extendedShortId ? { extendedShortId: getCtx().extendedShortId } : {}),
        config: { subsourceKey: config?.subsourceKey, tmdbKey: config?.tmdbKey, epInfo }, stage: 'ready', at: Date.now() });
      const rows = [];
      for (const ext of ['srt', 'ass']) {
        const labels = tracks.filter(t => t.ext === ext).map(t => ({ text: ext.toUpperCase() + ' ' + t.track + ' · ' + sourceLabel(t.site), style: trackStyle(ext), callback_data: 'bi:' + session.token }));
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
    const pages = [{ lines: [...session.head, rtl('مدة الفحص '+session.duration+' ثانية'+(session.timedOut?' · انتهت المهلة':'')), ''], rows: [] }];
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
        append([rtl((session.type === 'movie' ? 'أفضل ترجمة للفيلم: ' : 'أفضل ترجمة للحلقة بين التراكات المفحوصة: ') + ext + ' ' + winner.track.track + (Number.isFinite(winner.score) ? ' · ' + latin(winner.score + '/100') : '') + (winner.reason ? ' · ' + winner.reason : ''))]);
      } else {
        append([rtl(ext + (group.compared === 1 ? ' · تراك فريد واحد متاح' : ' · ما انحسم ترشيح الحلقة'))]);
      }
      if (session.type === 'series') {
        const pin = group.entries.find(r=>r.track.track===group.pinWinner);
        append([rtl(pin ? 'مرشّح التثبيت بين الحزم المفحوصة: ' + ext + ' ' + pin.track.track + ' · متوسط مشترك ' + pin.average + ' · مدى الدرجات ' + pin.range : 'ترشيح التثبيت غير محسوم')]);
      }
      for (const [index, result] of group.entries.entries()) {
        const lines = index === 0 ? [rtl(ext + ' — نتائج الفحص')] : [];
        const rows = [];
        const { track, score, reason, reference, duplicateOf, failed } = result;
        const rating = failed ? 'تعذّر فحصه' : score != null ? score + '/100' : group.compared === 1 ? 'المتاح' : 'بدون درجة';
        lines.push(rtl(track.ext.toUpperCase() + ' ' + track.track + ' · ' + latin(sourceLabel(track.site)) + ' · ' + latin(rating) + (result.pinned ? ' 📌' + (result.pinSeason === undefined ? '' : ' م' + result.pinSeason) : '')));
        if (score != null && !duplicateOf) lines.push(rtl(reference ? 'المعنى مفحوص مقابل مرجع ' + latin(reference) + (result.dub ? ' · ترجمة دبلجة، الدليل أضعف' : '') : 'دون تقييم دقة المعنى'));
        if (duplicateOf) lines.push(rtl('مطابق لمحتوى تراك ' + duplicateOf));
        if (track.name) lines.push(rtl('اسم الرفع: ') + latin(track.name));
        const uploader = typeof track.uploader === 'string' ? track.uploader : track.uploader?.username || track.uploader?.userName;
        if (typeof uploader === 'string' && uploader.trim()) lines.push(rtl('الرافع: ') + latin(uploader.trim().slice(0,80)));
        const pack = srcpins.packOf(track.url);
        if (pack) lines.push(rtl('معرّف الملف أو البكج: ') + latin(pack));
        const pct = v => Number.isFinite(v) ? Math.round(v*10)/10 : '—';
        if (!failed) {
          lines.push(rtl('الأساسية ' + pct(result.base) + ' · النهائية ' + pct(score) + ' · إملاء مصري ' + (result.spellingPenalty ? '−40' : 'لم يتجاوز الحد') + ' · SDH ' + (result.sdhPenalty ? '−40' : 'دليل غير كافٍ')));
          lines.push(rtl('المعنى ' + pct(result.accuracy) + ' · اللغة ' + pct(result.language) + ' · تغطية الحوار ' + pct(result.coverage) + ' · القراءة ' + pct(result.reading) + ' · الترقيم ' + pct(result.punctuation)));
          const names=result.nameEvidence;
          if (names) {
            const n=names.counts;
            const coverage = (marked,total,rate) => total ? marked+'/'+total+' ('+pct(rate)+'٪)' : 'بلا شواهد';
            lines.push(rtl('أشخاص '+coverage(n.markedPerson,n.person,names.rates.person)+' · كيانات '+coverage(n.markedEntity,n.entity,names.rates.entity)));
            lines.push(rtl('سلامة مواضع العلامات '+pct(names.rates.precision)+' · صحة نوعها '+pct(names.rates.type)+(names.limited?' · شواهد الأسماء محدودة':'')));
          }
          if(session.type==='series') {
            lines.push(rtl('الحلقات المقروءة: '+(1+result.additional.length)+' · '+(result.additional.length ? result.additional.map(a=>a.episodeId.split(':').slice(1).join('×')+' '+pct(a.score)+'/100 ('+(a.identity==='owner'?'نفس الرافع والإصدار':'نفس الحزمة')+'، إملاء −'+a.spellingPenalty+'، SDH −'+a.sdhPenalty+')').join(' · ') : 'ثبات المصدر غير متحقق')));
            if(result.observedAverage!=null) lines.push(rtl('متوسط الحلقات المفحوصة '+result.observedAverage+' · مدى الدرجات '+result.observedRange));
          }
        }
        if (result.witnesses?.length || result.nameEvidence?.witnesses.length || result.additional?.length) {
          rows.push([{text:'🔍 اعرض الشاهد · '+ext+' '+track.track, style: trackStyle(ext), callback_data:'bw:'+session.token+':'+result.id}]);
        }
        if (reason && !duplicateOf) lines.push(rtl(reason.slice(0, 100)));
        if (!failed && !result.pin && session.type === 'series') lines.push(rtl('هوية المصدر غير كافية للتثبيت.'));
        if (result.pin && (!result.pinned || track.source === 'subdl-extended') && !session.confirm) {
          rows.push([{ text: (result.pinned ? 'ألغِ التثبيت ' : '📌 ثبّت ') + ext + ' ' + track.track, style: trackStyle(ext), callback_data: 'bp:' + session.token + ':' + result.id }]);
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
        ' بالتراك ' + latin(id.toUpperCase()) +
        (session.confirm.season === undefined ? ' (لكل المواسم).' : ' (للموسم ' + session.confirm.season + ').')));
      rows.push([{ text: 'استبدل التثبيت', style: trackStyle(current.kind), callback_data: 'bc:' + session.token + ':' + token }, { text: 'إلغاء', callback_data: 'bnx:' + session.token + ':' + token }]);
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
      text: r.track.ext.toUpperCase() + ' ' + r.track.track + ' · ' + sourceLabel(r.track.site) + (r.score != null ? ' · ' + r.score + '/100' : ''),
      style: trackStyle(r.track.ext), callback_data: 'bsr:' + session.token + ':' + r.id
    }]);
    rows.push([{ text: '↩️ رجوع للنتائج', callback_data: 'bsb:' + session.token }]);
    await editMsg(session.msg, session.head.slice(0, 1).concat(rtl('أي تراك تريد أفحص توفّره بأول حلقة من كل موسم؟')).join('\n'), { inline_keyboard: rows });
  }

  async function showCoverage(session, page = 0) {
    const { result, seasons } = session.report;
    const label = result.track.ext.toUpperCase() + ' ' + result.track.track;
    const lines = [session.head[0], rtl('📄 ' + latin(label + ' · ' + sourceLabel(result.track.site))), rtl('اسم الرفع: ') + latin(result.track.name || '—'), ''];
    const buttons = [];
    if (seasons) {
      const size = 30;
      const pages = Math.ceil(seasons.length / size);
      if (page < 0 || page >= pages) page = 0;
      for (const r of seasons.slice(page * size, (page + 1) * size)) lines.push(rtl('الموسم ' + r.season + ' · الحلقة 1 — ' + coverageLabels[r.status]));
      const confirmed = seasons.filter(r => r.status === 'owner' || r.status === 'pack').length;
      lines.push('', rtl('تأكّد التطابق بأول حلقة من ' + confirmed + ' من ' + seasons.length + ' مواسم.'));
      if (result.track.source === 'subdl-extended') lines.push(rtl('حسب الملفات المثبتة بالكاش فقط. غير المفحوص مو مفقود.'));
      const nav = [];
      if (page > 0) nav.push({ text: 'السابق', callback_data: 'bsv:' + session.token + ':' + (page - 1) });
      if (page + 1 < pages) nav.push({ text: 'التالي', callback_data: 'bsv:' + session.token + ':' + (page + 1) });
      if (nav.length) buttons.push(nav);
    } else lines.push(rtl('تعذّر جلب قائمة المواسم. تگدر تعيد الفحص.'));
    if (result.pin && !result.pinned) buttons.push([{ text: '📌 ثبّت حزمة ' + label + ' المختارة', style: trackStyle(result.track.ext), callback_data: 'bsp:' + session.token + ':' + result.id }]);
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

  const pinnable = (session, id) => {
    const group = session.results.find(group => id?.startsWith(group.ext + '-'));
    const selected = group?.entries.find(result => result.id === id);
    return selected?.pin && (!selected.pinned || selected.track.source === 'subdl-extended') ? selected : null;
  };

  // Asks whether the pin is for the season being compared or for every season.
  async function askPinScope(cq, session, id, back) {
    const selected = pinnable(session, id);
    if (!selected) return answerCb(cq, 'هذا الخيار غير متاح');
    // SubDL Extended keeps its own pin, which has no season choice.
    if (selected.track.source === 'subdl-extended') return bestPin(cq, session, id, null);
    const season = Number(session.requested?.season);
    session.stage = 'pinScope';
    session.at = Date.now();
    session.scope = { id, back };
    await answerCb(cq);
    const button = (text, op) => ({ text, style: trackStyle(selected.track.ext), callback_data: op + ':' + session.token + ':' + id });
    await editMsg(session.msg, session.head.slice(0, 1).concat(
      rtl('📌 تثبيت ' + latin(selected.track.ext.toUpperCase() + ' ' + selected.track.track + ' · ' + sourceLabel(selected.track.site))),
      rtl('تثبّته لهذا الموسم لو لكل المواسم؟'),
      rtl('ℹ️ تثبيت الموسم يغلب تثبيت كل المواسم.')
    ).join('\n'), { inline_keyboard: [
      [button('📌 لهذا الموسم (' + season + ')', 'bps'), button('📌 لكل المواسم', 'bpg')],
      [{ text: '↩️ رجوع', callback_data: 'bpx:' + session.token + ':' + id }]
    ] });
  }

  async function bestPin(cq, session, id, expectedPin, season) {
    const group = session.results.find(group => id?.startsWith(group.ext + '-'));
    const selected = group?.entries.find(result => result.id === id);
    if (!selected?.pin || (selected.pinned && selected.track.source !== 'subdl-extended')) return answerCb(cq, 'هذا الخيار غير متاح');
    session.stage = 'saving';
    try {
      if (selected.track.source === 'subdl-extended') {
        const remove = Boolean(selected.pinned);
        const ok = await require('../sources/subdl-extended').pin(selected.track.url, 'ara', remove);
        if (ok) selected.pinned = !remove;
        await answerCb(cq, ok ? (remove ? 'أُلغي تثبيت SubDL Extended' : '📌 تم تثبيت SubDL Extended للحلقات الجاية') : 'تعذّر تعديل التثبيت');
        await bestShowResults(session);
        return;
      }
      const originId = [session.imdb, session.requested?.season, session.requested?.episode].join(':');
      const origin = pinContinuity.originFrom(originId, selected.track, srcpins);
      const scope = season === undefined ? {} : { season };
      const r = await srcpins.add(session.imdb, { ...selected.pin, origin, ...scope }, { expectedPin, moveToFirst: true });
      const mark = () => {
        for (const result of group.entries) if (result.pinSeason === season) result.pinned = false;
        selected.pinned = true;
        selected.pinSeason = season;
      };
      if (r.ok) {
        session.confirm = null;
        mark();
        const current = Number(session.requested?.season);
        const overridden = season === undefined &&
          (await srcpins.allFor(session.imdb)).some(p => p.season === current && p.kind === group.ext);
        await answerCb(cq, '📌 تم تثبيت المصدر ' + (season === undefined ? 'لكل المواسم' : 'للموسم ' + season) +
          (overridden ? ' · الموسم ' + current + ' إله تثبيت خاص ويبقى هو الغالب' : ''));
      } else if (r.reason === 'changed' && r.current) {
        if (srcpins.matches({ ...r.current, strictPack: true }, { url: selected.track.url, _site: selected.pin.site, name: selected.pin.name })) {
          session.confirm = null;
          mark();
          await answerCb(cq, '📌 المصدر مثبّت بالفعل');
        } else {
          session.confirm = { id, season, current: { ...r.current }, expectedPin: JSON.stringify(r.current), token: crypto.randomBytes(6).toString('hex') };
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
      session.bestDeadline = Date.now() + search.BEST_DURATION_MS;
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
    if (op === 'bsp' && session.stage === 'coverageResult' && session.report.result.id === arg) {
      return askPinScope(cq, session, arg, 'coverageResult');
    }
    if ((op === 'bps' || op === 'bpg' || op === 'bpx') && session.stage === 'pinScope' && session.scope.id === arg) {
      if (op === 'bps') return bestPin(cq, session, arg, null, Number(session.requested?.season));
      if (op === 'bpg') return bestPin(cq, session, arg, null);
      session.stage = session.scope.back;
      await answerCb(cq);
      return session.stage === 'coverageResult' ? showCoverage(session) : bestShowResults(session);
    }
    if (session.stage !== 'done') return answerCb(cq, 'الخيار غير متاح حالياً');
    if (op === 'bw' && !session.confirm) {
      const r = session.results.flatMap(g => g.entries).find(e => e.id === arg);
      if (!r) return answerCb(cq, 'الخيار غير متاح');
      await answerCb(cq);
      const describe = w => (w.verdict === 'changed' ? 'تغيّر المعنى' : 'حافظ على المعنى') + ' · ' + w.language + '\n' + w.text;
      const parts = [];
      for (const episode of [r,...(r.additional||[])]) {
        parts.push('الحلقة '+(episode.episodeId || session.targetId));
        const marks=episode.markStats;
        if (marks) parts.push('مؤشرات الملف: '+marks.quotes+' زوج تنصيص، '+marks.parens+' زوج أقواس، '+marks.unmatched+' علامات بلا زوج. صيغ متقاربة بالكتابة: '+marks.variantGroups+'.');
        if (Number.isFinite(episode.base)) parts.push('الأساسية '+episode.base+' · النهائية '+episode.score+' · اللغة '+episode.language+' · تغطية الحوار '+episode.coverage+' · القراءة '+episode.reading+' · الترقيم '+(episode.punctuation??'—')+' · المعنى '+(episode.accuracy??'—'));
        for (const w of (episode.witnesses||[]).slice(0,2)) parts.push(describe(w));
        for (const w of (episode.nameEvidence?.witnesses||[]).slice(0,6)) {
          parts.push('مشهد '+(w.scene+1)+' · مقطع '+w.line+' · '+w.word+' · '+({person:'شخص',entity:'كيان',ordinary:'كلمة عادية'})[w.kind]+' · '+({none:'بلا علامة',quote:'تنصيص',paren:'تقويس'})[w.mark]);
        }
      }
      return editMsg(session.msg, ['شاهد المقارنة · ' + r.id, ...parts].join('\n').slice(0,3850), {inline_keyboard:[[{text:'رجوع للنتائج',callback_data:'bv:'+session.token+':'+session.page}]]});
    }
    if (op === 'bv' && !session.confirm && /^\d{1,2}$/.test(arg) && Number(arg) < session.pages) {
      session.page = Number(arg);
      await answerCb(cq);
      return bestShowResults(session);
    }
    if (op === 'bp' && !session.confirm) return askPinScope(cq, session, arg, 'done');
    if ((op === 'bc' || op === 'bnx') && session.confirm?.token === arg) {
      if (op === 'bc') return bestPin(cq, session, session.confirm.id, session.confirm.expectedPin, session.confirm.season);
      session.confirm = null;
      await answerCb(cq, 'أُلغي الاستبدال');
      return bestShowResults(session);
    }
    return answerCb(cq, 'الزر قديم، استخدم الأزرار الحالية');
  }
  function cancelInput() {
    if (bestSession?.stage === 'input') bestSession = null;
  }
  return { askBest, showBestTracks, onBestTitle, onBestCallback, cancelInput, current: () => activeBest(bestSession?.token) };
}

module.exports = { notify, pins, simkl, createBestMenu, btnStyle, withStyle, trackStyle, styledByData };
