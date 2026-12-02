'use strict';
const crypto = require('crypto');
const db = require('../core/db');
const { applyPins, applyNameExclusions, bookKey } = require('../ai/name-book');
const { applyReplaceRules } = require('../ai/fix-rules');

let H = null;
const init = h => { H = h; };

const STEP_TIMEOUT_MS = 8000;
const SCAN_TIMEOUT_MS = 60000;
const SCAN_CONCURRENCY = 6;
const PENDING_TTL_MS = 10 * 60 * 1000;
const GEMINI_DEADLINE_MS = 12000;
const MAX_OPS = 8;
const MAX_PINS = 300;
const MAX_RULES = 100;
const KITSU_MAX_EPISODES = 1000;

const AR_NAME = /^[ء-ٰٟ-ۓ]+(?: [ء-ٰٟ-ۓ]+){0,2}$/;
const AR_PHRASE = /^[ء-ٰٟ-ۓ]+(?: [ء-ٰٟ-ۓ]+){0,5}$/;
const TOKEN_RE = /[ء-ٰٟ-ۓ]+/g;
const MARK_CHARS = /["“”„«»()]/;
const STRIP_MARKS = /["“”„«»()]/g;
const STRONG = /(شيل|امسح|احذف|ازل|تنصيص|نصص|اقواس)/;
const WEAK = /(بدل|غير|رجع|ضع|حط|خلي|اجعل)/;

const hintNorm = s => String(s).replace(/[ً-ٰٟـ]/g, '').replace(/[أإآ]/g, 'ا');

function cleanWord(w) {
  let s = String(w == null ? '' : w).replace(/["'“”«»()\[\]]/g, '').replace(/[ً-ٰٟـ]/g, '').replace(/\s+/g, ' ').trim();
  const m = /^(?:كلمة|كلمه|اسم)\s+(.+)$/.exec(s);
  if (m) s = m[1];
  return s;
}

function validateOps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const o of raw) {
    if (out.length >= MAX_OPS) break;
    if (!o || typeof o !== 'object') continue;
    const op = String(o.op || '');
    const word = cleanWord(o.word);
    if (!['nomark', 'person', 'place', 'auto', 'replace'].includes(op) || !word) continue;
    let item;
    if (op === 'replace') {
      const to = cleanWord(o.to);
      if (!AR_PHRASE.test(word) || !AR_PHRASE.test(to) || bookKey(word) === bookKey(to)) continue;
      item = { op, word, to };
    } else {
      if (!AR_NAME.test(word) || bookKey(word).replace(/ /g, '').length < (op === 'person' || op === 'place' ? 2 : 1)) continue;
      item = { op, word };
    }
    const id = op + '|' + bookKey(word);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

const W = '[\\u0621-\\u064A\\u0671-\\u06D3]+';
const WORD = '(' + W + '(?:\\s+' + W + '){0,2}?)';
const PHRASE = '(' + W + '(?:\\s+' + W + '){0,4}?)';
const VERB = '(?:شيل|امسح|احذف|[اأإ]زل|[اأإ]لغ[يى]?)';
const MARK = '(?:ال)?(?:تنصيص|[اأإ]قواس)(?:\\s+و\\s*(?:ال)?(?:تنصيص|[اأإ]قواس))?';
const KW = '(?:(?:كلمه|كلمة|اسم)\\s*)?';
const PUT = '(?:\\s+(?:و\\s*)?(?:ضع|[اأإ]ضع|حط|[اأإ]حط|وضع)\\s+(تنصيص|[اأإ]قواس)(?:\\s+مكانها|\\s+مكانه)?)?';
const RX = [
  { re: new RegExp('^' + VERB + '\\s+' + MARK + '\\s+(?:من|عن|ل)?\\s*' + KW + WORD + PUT + '$'), make: m => ({ op: m[2] ? (/^تنصيص/.test(m[2]) ? 'person' : 'place') : 'nomark', word: m[1] }) },
  { re: new RegExp('^' + VERB + '\\s+' + KW + WORD + '\\s+(?:من|عن)\\s+' + MARK + '$'), make: m => ({ op: 'nomark', word: m[1] }) },
  { re: new RegExp('^نصص\\s+' + KW + WORD + '$'), make: m => ({ op: 'person', word: m[1] }) },
  { re: new RegExp('^[اأإ]قواس\\s+' + KW + WORD + '$'), make: m => ({ op: 'place', word: m[1] }) },
  { re: new RegExp('^(?:خلي|خل|اجعل|ضع|حط)\\s+' + KW + WORD + '\\s+(?:بين\\s+)?(تنصيص|[اأإ]قواس|مكان|منظم[هة]|(?:اسم\\s+)?شخص)$'), make: m => ({ op: /^(?:تنصيص|شخص|اسم)/.test(m[2]) ? 'person' : 'place', word: m[1] }) },
  { re: new RegExp('^(?:بدل|استبدل|غير)\\s+(?:(?:كلمه|كلمة|عباره|عبارة|جمله|جملة|الجمله|الجملة)\\s+)?' + PHRASE + '\\s+(?:[اإ]لى|الي|ب|=>|->|←|⟵)\\s+' + PHRASE + '$'), make: m => ({ op: 'replace', word: m[1], to: m[2] }) },
  { re: new RegExp('^(?:رجع|[اأإ]رجع)\\s+' + KW + WORD + '\\s+(?:ل|ال|لل|[اإ]لى)?\\s*(?:ال)?تلقائي$'), make: m => ({ op: 'auto', word: m[1] }) }
];

function parseRegex(text) {
  const out = [];
  for (const line of String(text).split(/\n+/)) {
    const t = line.replace(/[ً-ٰٟـ]/g, '').replace(/[.،؛!؟]+$/g, '').replace(/\s+/g, ' ').trim();
    if (!t) continue;
    for (const r of RX) {
      const m = r.re.exec(t);
      if (m) { out.push(r.make(m)); break; }
    }
  }
  return out;
}

const GEMINI_PROMPT = [
  'أنت محوّل أوامر لبوت تنصيص أسماء الترجمة. حوّل جملة المستخدم (عربية أو عراقية) إلى أوامر JSON فقط، بدون أي شرح.',
  'الأوامر الممكنة:',
  '{"op":"nomark","word":"X"} = الكلمة بدون تنصيص ولا أقواس (شيل/امسح/احذف التنصيص أو الأقواس عن الكلمة).',
  '{"op":"person","word":"X"} = الكلمة بتنصيص كاسم شخص (مثل: نصص X، خلي X اسم شخص، امسح الأقواس من X وضع تنصيص مكانها).',
  '{"op":"place","word":"X"} = الكلمة بأقواس كمكان أو منظمة (مثل: خلي X بين أقواس، امسح التنصيص من X وضع أقواس مكانها).',
  '{"op":"auto","word":"X"} = رجّع الكلمة للتعامل التلقائي.',
  '{"op":"replace","word":"X","to":"Y"} = بدّل الكلمة أو العبارة X بـ Y.',
  'القواعد: الكلمات عربية فقط وتُنقل كما كتبها المستخدم بدون تغيير وبدون كلمة "كلمة" أو "اسم" أو علامات. الاسم أو الكلمة في الأوامر الأربعة الأولى حتى 3 كلمات، وفي التبديل حتى 6.',
  'إذا فيها عدة أوامر أخرجها كلها بالترتيب. إذا الجملة ليست أمراً من هذه الأوامر أخرج [].',
  'أخرج مصفوفة JSON فقط.'
].join('\n');

async function parseWithGemini(text) {
  if (!H.searchGemini) return null;
  const r = await H.searchGemini({
    prompt: GEMINI_PROMPT + '\nالجملة:\n"""\n' + text + '\n"""',
    deadline: Date.now() + GEMINI_DEADLINE_MS,
    wantJson: true, grounding: false, temperature: 0, thinking: 'minimal'
  });
  if (!r || !r.text) return null;
  const j = H.extractJson(r.text);
  return Array.isArray(j) ? j : null;
}

async function parseOps(text) {
  let ops = validateOps(parseRegex(text));
  if (ops.length) return ops;
  try {
    const g = await parseWithGemini(text);
    if (g) ops = validateOps(g);
  } catch (e) { ops = []; }
  return ops;
}

const isAss = c => /^\s*\[Script Info\]/im.test(c) || /^Dialogue:/m.test(c);
const DIALOGUE = /^(Dialogue:[^,\r\n]*,(?:[^,\r\n]*,){8})(.*)$/;
const DRAWING = /\{[^}]*\\p[1-9][^}]*\}/;

function mapCues(content, fn) {
  const src = String(content);
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  let changed = 0;
  if (isAss(src)) {
    for (let i = 0; i < lines.length; i++) {
      const m = DIALOGUE.exec(lines[i]);
      if (!m || DRAWING.test(m[2])) continue;
      const before = m[2].replace(/\\N/g, '\n');
      const after = fn(before);
      if (after !== before) {
        lines[i] = m[1] + after.replace(/\n/g, '\\N');
        changed++;
      }
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes('-->')) continue;
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== '') j++;
      if (j === i + 1) continue;
      const block = lines.slice(i + 1, j);
      const before = block.join('\n');
      const after = fn(before);
      if (after !== before) {
        const next = after.split('\n');
        lines.splice(i + 1, block.length, ...next);
        j += next.length - block.length;
        changed++;
      }
      i = j - 1;
    }
  }
  return { content: lines.join(eol), changed };
}

function mentions(text, key) {
  const first = key.split(' ')[0];
  for (const m of String(text).matchAll(TOKEN_RE)) {
    const k = bookKey(m[0]);
    if (k.length <= first.length + 2 && k.endsWith(first)) return true;
  }
  return false;
}

function onlyMarksDeleted(a, b) {
  let i = 0, j = 0;
  while (i < a.length) {
    if (j < b.length && a[i] === b[j]) { i++; j++; } else if (MARK_CHARS.test(a[i])) i++;
    else return false;
  }
  return j === b.length;
}

function compileOps(ops) {
  return ops.map(op => {
    if (op.op === 'auto') return { op, fn: null };
    if (op.op === 'replace') {
      const rules = [[op.word, op.to]];
      return { op, fn: t => applyReplaceRules(t, rules) };
    }
    const key = bookKey(op.word);
    if (op.op === 'nomark') {
      const blocked = new Set([key]);
      return {
        op,
        fn: t => {
          if (!MARK_CHARS.test(t) || !mentions(t, key)) return t;
          const res = applyNameExclusions(t, t, blocked);
          return res !== t && onlyMarksDeleted(t, res) ? res : t;
        }
      };
    }
    const book = applyPins(null, op.op === 'person' ? { p: [op.word], c: [] } : { p: [], c: [op.word] });
    return {
      op,
      fn: t => {
        if (!mentions(t, key)) return t;
        const res = book.apply(t);
        return res !== t && res.replace(STRIP_MARKS, '') === t.replace(STRIP_MARKS, '') ? res : t;
      }
    };
  });
}

function episodeIdsOf(sid, meta) {
  const ids = new Set();
  if (/^kitsu:\d+$/.test(sid)) {
    for (let n = 1; n <= KITSU_MAX_EPISODES; n++) ids.add(sid + ':' + n);
    return [...ids];
  }
  let total = 0;
  for (const [season, last] of meta.all) {
    for (let e = 1; e <= last; e++) ids.add(sid + ':' + season + ':' + e);
    total += last;
  }
  for (let n = 1; n <= total; n++) ids.add(sid + ':1:' + n);
  return [...ids];
}

async function listStored(sid) {
  let meta = null;
  if (!/^kitsu:\d+$/.test(sid)) {
    meta = await H.getMeta(sid);
    if (!meta) return { error: 'meta' };
  }
  const all = [];
  for (const id of episodeIdsOf(sid, meta)) {
    for (const label of H.LABELS) {
      for (let n = 1; n <= H.MAX_TRACK; n++) all.push({ id, key: H.trackKey(label, id, n) });
    }
  }
  const found = await H.withTimeout(db.existingDocKeys('job', all.map(x => x.key)), SCAN_TIMEOUT_MS);
  if (!found) return { error: 'db' };
  return { items: all.filter(x => found.has(x.key)) };
}

async function processStored(items, compiled, write) {
  const total = compiled.map(() => 0);
  const res = { lines: 0, tracks: 0, eps: new Set(), failed: 0, perOp: total };
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const it = items[next++];
      const doc = await H.withTimeout(db.loadDoc('job', it.key), STEP_TIMEOUT_MS);
      if (!doc || typeof doc.content !== 'string') continue;
      const local = compiled.map(() => 0);
      const out = mapCues(doc.content, text => {
        let t = text;
        compiled.forEach((c, idx) => {
          if (!c.fn) return;
          const n = c.fn(t);
          if (n !== t) { local[idx]++; t = n; }
        });
        return t;
      });
      if (!out.changed) continue;
      if (write) {
        const ok = await H.withTimeout(db.saveDoc('job', it.key, Object.assign({}, doc, { content: out.content })), STEP_TIMEOUT_MS);
        if (!ok) { res.failed++; continue; }
        H.dropMem(it.key);
      }
      res.lines += out.changed;
      res.tracks++;
      res.eps.add(it.id);
      local.forEach((n, idx) => { total[idx] += n; });
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, items.length) }, worker));
  return res;
}

const describeOp = o => {
  switch (o.op) {
    case 'nomark': return o.word + ' ⟵ بدون تنصيص ولا أقواس';
    case 'person': return o.word + ' ⟵ تنصيص (اسم شخص)';
    case 'place': return o.word + ' ⟵ أقواس (مكان / منظمة)';
    case 'auto': return o.word + ' ⟵ رجوع للتعامل التلقائي';
    default: return o.word + ' ⟵ ' + o.to;
  }
};

function movePin(pins, group, word) {
  const k = bookKey(word);
  for (const g of ['p', 'c', 'blocked']) pins[g] = pins[g].filter(x => bookKey(x) !== k);
  if (group) pins[group].push(word);
}

function opsToPins(pins, ops) {
  for (const o of ops) {
    if (o.op === 'person') movePin(pins, 'p', o.word);
    else if (o.op === 'place') movePin(pins, 'c', o.word);
    else if (o.op === 'nomark') movePin(pins, 'blocked', o.word);
    else if (o.op === 'auto') movePin(pins, null, o.word);
    else {
      pins.r = pins.r.filter(r => bookKey(r[0]) !== bookKey(o.word));
      pins.r.push([o.word, o.to]);
    }
  }
  return pins.p.length + pins.c.length <= MAX_PINS && pins.blocked.length <= MAX_PINS && pins.r.length <= MAX_RULES;
}

const pending = new Map();
const newToken = () => crypto.randomBytes(4).toString('hex');
function prune() {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at >= PENDING_TTL_MS) pending.delete(k);
}

const send = (chatId, text, markup) => H.tg('sendMessage', Object.assign({ chat_id: chatId, text, disable_web_page_preview: true }, markup ? { reply_markup: markup } : {})).catch(() => null);

const HELP_TEXT = [
  'ما فهمت الأمر. جرّب مثلاً:',
  'شيل التنصيص من كلمة الرابع',
  'امسح الأقواس من كلمة ميبوكو وضع تنصيص مكانها',
  'نصص كلمة تشوجي',
  'بدّل ايها الداعر الى ايها القذر'
];

function cardText(title, sid, ops, scan) {
  const lines = [H.rtl('🧩 فهمت من كلامك' + (title ? ' (' + H.latin(title) + ')' : ' (' + sid + ')') + ':')];
  ops.forEach((o, i) => {
    const n = scan && scan.perOp ? scan.perOp[i] : null;
    const hasMarks = o.op !== 'auto';
    lines.push(H.rtl((i + 1) + ') ' + describeOp(o) + (scan && hasMarks && n != null ? ' — ' + n + ' سطر' : '')));
  });
  lines.push('');
  if (!scan) {
    lines.push(H.rtl('🔎 أفحص التراكات المصححة المخزنة…'));
  } else if (scan.error) {
    lines.push(H.rtl(scan.error === 'meta' ? '⚠️ تعذر جلب قائمة حلقات المسلسل، فما أقدر أفحص المخزن. أقدر أحفظ القاعدة للحلقات الجاية فقط.' : '⚠️ تعذر قراءة قاعدة البيانات الآن. جرّب بعد شوية.'));
  } else if (!scan.lines) {
    lines.push(H.rtl('⚠️ ما لقيت أي مكان بالتراكات المخزنة (يمكن الكلمة مكتوبة بشكل ثاني أو الحلقات ما انصححت بعد). أحفظ القاعدة للحلقات الجاية فقط؟'));
  } else {
    lines.push(H.rtl('📊 المجموع: ' + scan.lines + ' سطر بـ ' + scan.tracks + ' تراك (' + scan.eps.size + ' حلقة).'));
    lines.push(H.rtl('وتنحفظ القاعدة أيضاً للحلقات الجاية.'));
  }
  return lines.join('\n');
}

async function onText(chatId, text) {
  const cur = H.getNamesCur();
  if (!cur || Date.now() - cur.at >= PENDING_TTL_MS) return false;
  const raw = String(text || '').trim();
  if (!raw || raw.startsWith('/') || raw.length > 500 || !/[ء-ي]/.test(raw)) return false;
  const hn = hintNorm(raw);
  const strong = STRONG.test(hn);
  if (!strong && !WEAK.test(hn)) return false;
  const ops = await parseOps(raw);
  if (!ops.length) {
    if (!strong) return false;
    await send(chatId, HELP_TEXT.map((l, i) => (i ? H.rtl('• ' + l) : H.rtl(l))).join('\n'));
    return true;
  }
  const sid = cur.sid;
  prune();
  let title = null;
  try { title = H.titleOf ? await H.withTimeout(H.titleOf(sid), 6000) : null; } catch (e) { title = null; }
  const first = await send(chatId, cardText(title, sid, ops, null));
  let scan;
  const needScan = ops.some(o => o.op !== 'auto');
  if (!needScan) scan = { lines: 0, tracks: 0, eps: new Set(), perOp: ops.map(() => 0), onlyAuto: true };
  else {
    const stored = await listStored(sid);
    scan = stored.error ? { error: stored.error } : await processStored(stored.items, compileOps(ops), false);
  }
  const token = newToken();
  pending.set(token, { chatId, sid, ops, at: Date.now(), busy: false });
  const yesText = scan.error || !scan.lines ? '✅ احفظ للحلقات الجاية' : '✅ طبّق';
  const markup = { inline_keyboard: [[{ text: yesText, callback_data: 'nf:y:' + token }, { text: '❌ إلغاء', callback_data: 'nf:n:' + token }]] };
  const body = scan.onlyAuto ? cardText(title, sid, ops, null).replace(H.rtl('🔎 أفحص التراكات المصححة المخزنة…'), H.rtl('يطبق على التصحيحات الجاية.')) : cardText(title, sid, ops, scan);
  if (first && first.message_id) {
    await H.tg('editMessageText', { chat_id: chatId, message_id: first.message_id, text: body, reply_markup: markup, disable_web_page_preview: true }).catch(() => {});
  } else {
    await send(chatId, body, markup);
  }
  return true;
}

async function onCallback(cq) {
  const m = /^nf:([yn]):([0-9a-f]{8})$/.exec(String(cq.data || ''));
  if (!m) { await H.answerCb(cq, 'خيار غير صالح'); return; }
  const p = pending.get(m[2]);
  if (!p || Date.now() - p.at >= PENDING_TTL_MS) {
    pending.delete(m[2]);
    await H.answerCb(cq, 'انتهت المهلة');
    await H.editMsg(cq.message, H.rtl('انتهت المهلة. اكتب الأمر من جديد.'));
    return;
  }
  if (m[1] === 'n') {
    pending.delete(m[2]);
    await H.answerCb(cq, 'تم الإلغاء');
    await H.editMsg(cq.message, H.rtl('تم الإلغاء.'));
    return;
  }
  if (p.busy) { await H.answerCb(cq, 'جاري التنفيذ…'); return; }
  p.busy = true;
  await H.answerCb(cq, 'جاري التطبيق…');
  await H.editMsg(cq.message, H.rtl('⏳ جاري التطبيق…'));
  try {
    const pins = await H.loadNamePins(p.sid);
    if (!pins.ok) {
      await H.editMsg(cq.message, H.rtl('⚠️ ما قدرت أقرأ الأسماء المثبّتة (قاعدة البيانات ما ردّت)، اكتب الأمر من جديد.'));
      pending.delete(m[2]);
      return;
    }
    if (!opsToPins(pins, p.ops)) {
      await H.editMsg(cq.message, H.rtl('وصلت الحد الأعلى للقوائم.'));
      pending.delete(m[2]);
      return;
    }
    const saved = await db.savePins(p.sid, { p: pins.p, c: pins.c, blocked: pins.blocked, r: pins.r });
    if (!saved) {
      await H.editMsg(cq.message, H.rtl('تعذّر حفظ القاعدة، جرّب مرة ثانية.'));
      pending.delete(m[2]);
      return;
    }
    let res = null;
    let note;
    if (p.ops.every(o => o.op === 'auto')) note = '✅ رجعت للتلقائي — يطبق على التصحيحات الجاية.';
    else {
      const stored = await listStored(p.sid);
      if (stored.error) note = '✅ حفظت القاعدة للحلقات الجاية، بس تعذر فحص المخزن الآن (' + (stored.error === 'meta' ? 'قائمة الحلقات' : 'قاعدة البيانات') + ').';
      else {
        res = await processStored(stored.items, compileOps(p.ops), true);
        note = '✅ طُبّق: ' + res.lines + ' سطر بـ ' + res.tracks + ' تراك (' + res.eps.size + ' حلقة) والقاعدة محفوظة للحلقات الجاية.';
        if (res.failed) note += ' ⚠️ فشل حفظ ' + res.failed + ' تراك، أعد الأمر.';
        if (res.tracks) note += '\nيظهر بالتطبيق بعد ما تطلع من الحلقة وترجع.';
      }
    }
    pending.delete(m[2]);
    await H.editMsg(cq.message, H.rtl(note));
    await H.sendNamesView(p.chatId, p.sid, [H.rtl('✅ تم')]);
  } catch (e) {
    H.logErr('تطبيق أوامر الأسماء', e);
    pending.delete(m[2]);
    await H.editMsg(cq.message, H.rtl('⚠️ صار خطأ أثناء التطبيق. اكتب الأمر من جديد.'));
  }
}

module.exports = {
  init, onText, onCallback,
  _t: { parseRegex, validateOps, parseOps, mapCues, compileOps, mentions, onlyMarksDeleted, listStored, processStored, opsToPins, episodeIdsOf, cardText, describeOp, pending }
};
