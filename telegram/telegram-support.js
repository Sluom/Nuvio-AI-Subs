'use strict';
const { sourceLabel } = require('../core/source-identity');

// batch-state.js
function initBatchState() {
'use strict';

const { randomUUID, createHash } = require('node:crypto');

const LEASE_MS = 90_000;
const HEARTBEAT_MS = 15_000;
const WRITE = { writeConcern: { w: 'majority' } };
// Telegram commands are restricted to one chat. Its one active record is also
// the cross-instance lock; reports use separate, non-TTL records.
function createBatchState(db, chat, now = () => Date.now()) {
  const active = 'active:' + chat;
  const report = key => 'report:' + chat + ':' + key;
  const get = async () => (await db.getPrimaryDb())?.collection('telegramBatches');
  const free = () => ({ until: { $lte: new Date(now()) } });
  const deadline = () => new Date(now() + LEASE_MS);
  async function read() {
    const c = await get();
    return c ? c.findOne({ _id: active }) : null;
  }
  async function claim(state, resumeKey) {
    const c = await get();
    if (!c) {
      if (process.env.MONGODB_URI || resumeKey) throw new Error('batch storage unavailable');
      return { local: true };
    }
    const owner = randomUUID();
    const filter = resumeKey
      ? { _id: active, 'state.key': resumeKey, ...free() }
      : { _id: active, state: { $exists: false } };
    const set = { owner, until: deadline(), ...(resumeKey ? {} : { state }) };
    try {
      const doc = await c.findOneAndUpdate(filter, { $set: set, $unset: { notice: '', ...(!resumeKey ? { stopRequested: '' } : {}) } },
        { ...WRITE, upsert: !resumeKey, returnDocument: 'after' });
      return doc ? { owner, state: doc.state, stopped: !!doc.stopRequested } : null;
    } catch (e) {
      if (e.code === 11000 && !resumeKey) return null;
      throw e;
    }
  }
  async function save(owner, state) {
    const c = await get();
    const filter = { _id: active, owner, until: { $gt: new Date(now()) } };
    const doc = await c.findOneAndUpdate(filter, { $set: { until: deadline(), ...(state ? { state } : {}) } },
      { ...WRITE, projection: { stopRequested: 1 }, returnDocument: 'after' });
    if (!doc) throw new Error('batch lease lost');
    return !!doc.stopRequested;
  }
  async function finish(owner) {
    const c = await get();
    const r = await c.updateOne({ _id: active, owner, until: { $gt: new Date(now()) } }, {
      $unset: { state: '', owner: '', until: '', notice: '', stopRequested: '' }
    }, WRITE);
    if (!r.matchedCount) throw new Error('batch lease lost');
  }
  async function pause(owner) {
    const c = await get();
    await c?.updateOne({ _id: active, owner }, { $set: { until: new Date(now()) } }, WRITE);
  }
  async function requestStop(key) {
    const r = await (await get()).updateOne({ _id: active, 'state.key': key }, { $set: { stopRequested: true } }, WRITE);
    return !!r.matchedCount;
  }
  async function takeNotice(doc) {
    const c = await get();
    const token = randomUUID();
    const r = await c.updateOne({ _id: active, owner: doc.owner, ...free(),
      'notice.sent': { $ne: true },
      $or: [{ notice: { $exists: false } }, { 'notice.until': { $lte: new Date(now()) } }] },
      { $set: { notice: { token, until: deadline(), sent: false } } }, WRITE);
    return r.modifiedCount ? token : null;
  }
  async function confirmNotice(doc, token) {
    await (await get()).updateOne({ _id: active, owner: doc.owner, 'notice.token': token },
      { $set: { notice: { token, sent: true } } }, WRITE);
  }
  async function releaseNotice(doc, token) {
    await (await get()).updateOne({ _id: active, owner: doc.owner, 'notice.token': token },
      { $unset: { notice: '' } }, WRITE);
  }
  async function dispatchState(owner) {
    const c = await get();
    const row = await c?.findOne({ _id: active, owner, until: { $gt: new Date(now()) },
      stopRequested: { $ne: true }, 'state.batch.stopped': { $ne: true } },
      { projection: { 'state.batch.model': 1 } });
    return row ? { model: row.state?.batch?.model || '' } : null;
  }
  async function holdEpisode(cacheKey) {
    const c = await get();
    if (!c) throw new Error('batch storage unavailable');
    const _id = 'episode:' + createHash('sha256').update(chat + '\0' + cacheKey).digest('hex');
    const token = randomUUID();
    try {
      const doc = await c.findOneAndUpdate({ _id, jobUntil: { $lte: new Date(now()) } },
        { $set: { token, jobUntil: deadline() } }, { ...WRITE, upsert: true, returnDocument: 'after' });
      if (!doc) return null;
    } catch (e) {
      if (e.code === 11000) return null;
      throw e;
    }
    let renewing = false;
    let released = false;
    const alive = async () => {
      if (released) return false;
      const r = await c.updateOne({ _id, token, jobUntil: { $gt: new Date(now()) } },
        { $set: { jobUntil: deadline() } }, WRITE);
      return !!r.matchedCount;
    };
    const timer = setInterval(() => {
      if (renewing || released) return;
      renewing = true;
      alive().then(ok => { if (!ok) clearInterval(timer); }).catch(() => {}).finally(() => { renewing = false; });
    }, HEARTBEAT_MS);
    timer.unref?.();
    return { alive, async release() {
      released = true;
      clearInterval(timer);
      await c.deleteOne({ _id, token }, WRITE);
    } };
  }
  // A revision identifies the snapshot a writer actually read. A claim also
  // rotates the revision, so neither an older snapshot nor an expired
  // finalizer can overwrite a report, even after the lease has been cleared.
  const versionOf = version => version === '' ? { $exists: false } : version;
  const reportFrom = row => row?.report ? { ...row.report, reportVersion: row.reportVersion ?? '' } : null;
  async function loadReport(key) {
    const c = await get();
    return reportFrom(await c?.findOne({ _id: report(key) }));
  }
  async function pendingReports() {
    const c = await get();
    const rows = c ? await c.find({ chat, pending: true }).toArray() : [];
    return rows.map(row => ({ report: reportFrom(row) }));
  }
  async function saveReport(rep, previous, leased = false) {
    const c = await get();
    if (!c) throw new Error('batch report storage unavailable');
    const insert = previous == null;
    const reportVersion = randomUUID();
    const filter = {
      _id: report(rep.key),
      ...(insert ? { report: { $exists: false } } : { reportVersion: versionOf(previous) }),
      reportUntil: leased ? { $gt: new Date(now()) } : { $exists: false }
    };
    try {
      const r = await c.updateOne(filter, {
        $set: { chat, report: rep, reportVersion, pending: !rep.done },
        ...(rep.done ? { $unset: { reportUntil: '' } } : {})
      }, { ...WRITE, upsert: insert && !leased });
      if (r.matchedCount || r.upsertedCount) return reportVersion;
    } catch (e) {
      if (!insert || e.code !== 11000) throw e;
    }
    throw Object.assign(new Error('batch report ownership lost'), { code: 'REPORT_OWNERSHIP_LOST' });
  }
  async function claimReport(key, previous) {
    if (previous == null) return null;
    const c = await get();
    const reportVersion = randomUUID();
    const r = await c.updateOne({ _id: report(key), pending: true, reportVersion: versionOf(previous),
      $or: [{ reportUntil: { $exists: false } }, { reportUntil: { $lte: new Date(now()) } }] },
    { $set: { reportVersion, reportUntil: deadline() } }, WRITE);
    return r.modifiedCount ? reportVersion : null;
  }
  async function reportOwned(key, version) {
    const c = await get();
    return !!(await c?.findOne({ _id: report(key), reportVersion: version, reportUntil: { $gt: new Date(now()) } }));
  }
  return { read, claim, save, finish, pause, requestStop, takeNotice, confirmNotice, releaseNotice, dispatchState, holdEpisode, loadReport, pendingReports, saveReport, claimReport, reportOwned };
}

// Batch paths already point to the saved source. Do not duplicate the Nuvio
// configuration (which holds credentials) in every episode and report.
function pathRef(path) {
  return typeof path === 'string' ? /^\/(?:[^/]+\/)?(stream-(?:ai|ara)\.(?:srt|ass)\?[^#]+)$/.exec(path)?.[1] || '' : '';
}
function pathFor(ref, raw) {
  const path = pathRef('/' + ref);
  if (!path) return '';
  return (raw ? '/' + encodeURIComponent(raw) : '') + '/' + path;
}

const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj[k] !== undefined).map(k => [k, obj[k]]));
const BATCH_KEYS = ['messageId', 'targetId', 'title', 'head', 'ai', 'site', 'ext', 'track', 'pin', 'count', 'allMode',
  'remainingIds', 'completion', 'gapMs', 'model', 'lines', 'final', 'nextAt', 'stopped', 'cur', 'left', 'started', 'skipRun', 'notes', 'pending'];
const REPORT_KEYS = ['key', 'runKey', 'ai', 'ext', 'track', 'allMode', 'title', 'head', 'startId', 'gapMs', 'count', 'model',
  'startedAt', 'completion', 'final', 'ended', 'done', 'retrying', 'durationSec', 'slowText', 'text', 'entities', 'deadline'];
function reportSnapshot(rep) {
  return {
    ...pick(rep, REPORT_KEYS), ...(rep.completion ? { completion: pick(rep.completion, ['recorded', 'preferred', 'local']) } : {}), chat: { id: rep.chat.id }, msg: rep.msg?.message_id ? { message_id: rep.msg.message_id } : null,
    eps: rep.eps.map(({ path, ...r }) => ({ ...r, ...(path ? { path: '/' + pathRef(path) } : {}) })),
    retryRun: rep.retryRun ? { stopped: rep.retryRun.stopped, indexes: rep.retryRun.recs.map(r => rep.eps.indexOf(r)) } : null
  };
}
function snapshot(b) {
  return {
    key: b.runKey, kind: b.retryIds ? 'retry' : 'batch',
    batch: { ...pick(b, BATCH_KEYS), chat: { id: b.chat.id }, firstRef: pathRef(b.firstPath) || b.firstRef || '',
      pending: b.pending || null, retryIds: b.retryIds || null, offset: b.offset || 0 },
    report: { ...reportSnapshot({ ...b.rep, runKey: b.runKey }), reportVersion: b.rep.reportVersion ?? null }
  };
}

return { createBatchState, snapshot, reportSnapshot, pathRef, pathFor, LEASE_MS, HEARTBEAT_MS };
}

// best-quality.js
function initBestQuality() {
'use strict';

const { markedSpans, ignored } = require('../sources/mark-profile');
const { acceptsNamePrefix } = require('../ai/name-guard-policy');
const { detectSdhInLines, isHearingImpairedMeta } = require('../sources/araFetch');

const WEIGHTS = Object.freeze({
  accuracy: 30,
  language: 18.75,
  reading: 11.25,
  coverage: 11.25,
  punctuation: 3.75,
  names: 25
});
const NAME_WEIGHTS = Object.freeze({ person: 40, entity: 30, precision: 20, type: 10 });
const valid = (n) => Number.isFinite(n) && n >= 0 && n <= 100;
const ratio = (n, d) => (d ? (100 * n) / d : null);
const round = (n) => Math.round(n * 100) / 100;
function weighted(values, weights, keys = Object.keys(weights)) {
  let sum = 0,
    total = 0;
  for (const k of keys)
    if (valid(values[k])) {
      sum += values[k] * weights[k];
      total += weights[k];
    }
  return total ? sum / total : null;
}

function verifyNames(samples, claims, episode, track) {
  const positions = new Map(),
    conflicts = new Set();
  let rejected = 0;
  for (const c of Array.isArray(claims) ? claims : []) {
    const line = samples[c?.scene]?.arabic?.find((l) => l.id === c.line);
    if (
      !line ||
      c.episode !== episode ||
      c.track !== track ||
      !Number.isInteger(c.scene) ||
      !Number.isInteger(c.line) ||
      !['person', 'entity', 'ordinary'].includes(c.kind) ||
      !Number.isInteger(c.start) ||
      c.start < 0 ||
      typeof c.word !== 'string' ||
      !c.word.trim() ||
      c.word !== c.word.trim() ||
      line.text.slice(c.start, c.start + c.word.length) !== c.word ||
      /[\p{L}\p{M}\p{N}]/u.test(line.text[c.start + c.word.length] || '') ||
      line.sign ||
      line.excluded ||
      ignored.test(line.text)
    ) {
      rejected++;
      continue;
    }
    const before = line.text.slice(0, c.start);
    const prefix = before.match(/[\p{L}\p{M}\p{N}]+$/u)?.[0] || '';
    if (prefix) {
      if (
        c.kind === 'ordinary' ||
        !/^(?=\p{L})\p{Script=Arabic}/u.test(c.word) ||
        !acceptsNamePrefix(
          prefix,
          c.word,
          before.slice(0, -prefix.length),
          line.text.slice(c.start + c.word.length)
        )
      ) {
        rejected++;
        continue;
      }
    }
    const tokenStart = c.start - prefix.length;
    const spans = markedSpans(line.text).spans;
    if (spans.some((s) => s.whole && s.kind === 'quote')) {
      rejected++;
      continue;
    }
    const enclosing = spans.filter(
      (s) => s.start <= c.start && s.start + s.value.length >= c.start + c.word.length
    );
    if (
      enclosing.some(
        (s) =>
          !(s.start === c.start && s.value === c.word) && !(s.start === tokenStart && s.value === prefix + c.word)
      )
    ) {
      rejected++;
      continue;
    }
    const mark = enclosing[0]?.kind || 'none';
    if (mark !== c.mark || (c.kind === 'ordinary' && mark === 'none')) {
      rejected++;
      continue;
    }
    const key = line.id + ':' + tokenStart;
    const prior = positions.get(key);
    if (prior && (prior.kind !== c.kind || prior.word !== c.word || prior.start !== c.start)) conflicts.add(key);
    positions.set(key, {
      episode,
      track,
      scene: c.scene,
      line: line.id,
      start: c.start,
      word: c.word,
      kind: c.kind,
      mark
    });
  }
  for (const key of conflicts) {
    positions.delete(key);
    rejected++;
  }
  const witnesses = [...positions.values()];
  const counts = { person: 0, entity: 0, markedPerson: 0, markedEntity: 0, ordinary: 0, correctType: 0 };
  for (const w of witnesses) {
    counts[w.kind]++;
    if (w.kind === 'ordinary' || w.mark === 'none') continue;
    counts[w.kind === 'person' ? 'markedPerson' : 'markedEntity']++;
    if (w.mark === (w.kind === 'person' ? 'quote' : 'paren')) counts.correctType++;
  }
  const marked = counts.markedPerson + counts.markedEntity;
  const rates = {
    person: ratio(counts.markedPerson, counts.person),
    entity: ratio(counts.markedEntity, counts.entity),
    precision: ratio(marked, marked + counts.ordinary),
    type: ratio(counts.correctType, marked)
  };
  return {
    witnesses,
    counts,
    rates,
    rejected,
    limited: counts.person + counts.entity < 5,
    score: weighted(rates, NAME_WEIGHTS)
  };
}

function sdhPenalty(lines, track) {
  if (track?.sdhMeta || isHearingImpairedMeta({ name: track?.name, url: track?.url })) return 40;
  // Song cues, signs and isolated stage directions are not sufficient evidence.
  const texts = lines.map((l) => (l.top || /[♪♫]/u.test(l.text) ? '' : l.text));
  const descriptions = texts.filter((t) =>
    /^\s*[[（(].*(?:صوت|موسيقى|يضحك|ضحك|تنهد|تصفيق|يصرخ|صراخ|طرق|جرس|همس|بكاء|رنين|صفير|انفجار|صمت|خطوات|زقزقة|أصوات)/u.test(
      t
    )
  );
  return descriptions.length >= 4 && new Set(descriptions).size >= 3 && detectSdhInLines(texts) ? 40 : 0;
}

function noVerifiedMarks(evidence) {
  const counts = evidence?.counts;
  return counts && counts.person + counts.entity > 0 && counts.markedPerson + counts.markedEntity === 0;
}

function grade(row, keys, nameKeys) {
  const names = noVerifiedMarks(row.nameEvidence)
    ? 0
    : row.nameEvidence
      ? weighted(row.nameEvidence.rates, NAME_WEIGHTS, nameKeys)
      : row.names;
  const base = weighted({ ...row, names }, WEIGHTS, keys);
  if (base == null) return { base: null, score: null };
  return {
    base: round(base),
    score: round(Math.max(0, Math.min(100, base - (row.spellingPenalty || 0) - (row.sdhPenalty || 0))))
  };
}

function commonBasis(rows) {
  const nameKeys = Object.keys(NAME_WEIGHTS).filter((key) => {
    // A subtitle with observed names but no markings already receives zero for
    // naming. It cannot exempt its competitors from precision or mark-type checks.
    const eligible =
      key === 'precision' || key === 'type' ? rows.filter((r) => !noVerifiedMarks(r.nameEvidence)) : rows;
    return eligible.length && eligible.every((r) => valid(r.nameEvidence?.rates[key]));
  });
  const keys = Object.keys(WEIGHTS).filter((k) =>
    k === 'names' ? nameKeys.length : rows.every((r) => valid(r[k]))
  );
  if (!rows.every((r) => r.reference && r.reference === rows[0].reference && r.dub === rows[0].dub)) {
    const i = keys.indexOf('accuracy');
    if (i >= 0) keys.splice(i, 1);
  }
  return { keys, nameKeys };
}
return { WEIGHTS, NAME_WEIGHTS, grade, verifyNames, sdhPenalty, commonBasis, valid, round };
}

// video-names.js
function initVideoNames() {
'use strict';

const digits = '0123456789٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
const numeric = s => Number([...s].map(c => digits.indexOf(c) % 10).join(''));

const VIDEO_EXT = /\.(?:mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|mpg|mpeg)$/i;

function videoStemOf(line, requireExtension = false) {
  const text = line.trim();
  if (requireExtension && !VIDEO_EXT.test(text)) return null;
  const stem = text.replace(VIDEO_EXT, '');
  if (!stem || /[\\/:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(stem) ||
      stem.startsWith('.') || /[. ]$/.test(stem) || Buffer.byteLength(stem) > 245) return null;
  return stem;
}

function parseVideoName(line) {
  const stem = videoStemOf(line);
  if (!stem) return null;
  const tokens = [...stem.matchAll(/(?<![\p{L}\p{N}])(s?)([0-9٠-٩۰-۹]{1,3})([ ._-]*e|x|-)([0-9٠-٩۰-۹]{1,4})(?![\p{L}\p{N}])/giu)];
  if (tokens.length !== 1) return null;
  const [m] = tokens;
  const season = numeric(m[2]), episode = numeric(m[4]);
  if (!season || !episode) return null;
  const prefix = stem.slice(0, m.index), suffix = stem.slice(m.index + m[0].length);
  const format = (n, sample) => {
    const offset = digits.indexOf(sample[0]) - digits.indexOf(sample[0]) % 10;
    const str = String(n).padStart(numeric(sample[0]) === 0 ? sample.length : 1, '0');
    return [...str].map(c => digits[offset + Number(c)]).join('');
  };
  return { stem, season, episode, query: prefix.replace(/[._-]+/g,' ').trim(),
    render: ep => prefix + m[1] + format(ep.season,m[2]) + m[3] + format(ep.episode,m[4]) + suffix };
}

function packNames(text, wanted) {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  const names = new Map();
  const keys = new Set(wanted.map(ep => ep.season + ':' + ep.episode));
  for (const line of lines) {
    const file = parseVideoName(line);
    if (!file) throw new Error('اكتب اسم فيديو واحد بكل سطر، مثل لوست 1-2.mkv أو Lost.S01E02.mkv.');
    const key = file.season + ':' + file.episode;
    if (!keys.has(key)) throw new Error('الحلقة ' + key + ' خارج النطاق المختار.');
    if (names.has(key)) throw new Error('رقم الحلقة مكرر بالقائمة: ' + key);
    if (lines.length === 1) {
      for (const ep of wanted) names.set(ep.season + ':' + ep.episode, file.render(ep));
    } else names.set(key, file.stem);
  }
  return names;
}

return { parseVideoName, packNames, videoStemOf };
}

function createBatchController({
  axios, crypto, db, snapshot, reportSnapshot, pathRef, pathFor, HEARTBEAT_MS,
  srcpins, aiJobs, displayTrackNumber, aiPins, aiModelSupported, selectAiModel,
  isMistralModel, geminiModelFor, selectCorrectorModel, notify, filler, settings,
  getter, withStyle, trackStyle, batchState, rtl, latin, scrub, tg, logErr, answerCb,
  codeIn, editMsg, trackKey, retryEpisode, getCtx, loadCtx, fetchTracks, startPath,
  batchConfigOf, configWithModel, swapPathConfig, PENDING_TTL_MS, retryAiPath, completionReady, selectCompletionTrack
}) {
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
  const out = [rtl('📦 دفعة تجهيز: ' + b.count + ' حلقات'), ...b.head.slice(0, 1), rtl('📄 التراك: ' + latin(b.ext.toUpperCase() + (b.completion ? '' : ' ' + displayTrackNumber(b.ext, b.track, b.ai))))];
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
  if (b.completion) b.rep.completion = b.completion;
  // Reuse the existing Telegram context for service keys. The original batch
  // model override, not the operator's current selection, drives this batch.
  b.rawOverride = b.model ? configWithModel(getCtx()?.rawConfig, b.model) : '';
  b.firstPath = pathFor(b.firstRef, b.rawOverride || getCtx()?.rawConfig);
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
  if (rep.completion) {
    const saved = await completionReady(rec.completionIds || [rec.id], rep.ext);
    if (!saved) return null;
    Object.assign(rec, { track: saved.track, storageId: saved.id });
    return { ...done(), targetId: saved.id };
  }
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
      const r = await startPath(pathFor(pathRef(rec.path), b.rawOverride || getCtx()?.rawConfig), true, b);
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
    const doc = await batchState.read();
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
  if (activeBatch || batchAdmission) return answerCb(cq, batchBusy);
  batchAdmission = true;
  try {
    if (!getCtx()) await loadCtx();
    if (!getCtx()) return await answerCb(cq, 'افتح حلقة من Nuvio مرة وحدة أول.');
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
    title: b.title, head: b.head.slice(0, 1), ...(b.completion ? { completion: b.completion } : {}), startId: b.targetId, rawOverride: b.rawOverride, gapMs: b.gapMs, count: b.count,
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
  const pinName = r.pinInfo ? latin((sourceLabel(r.pinInfo.site) + ' ' + r.pinInfo.pack).trim()) : '';
  if (icon === '⚠️') {
    return r.pin === 'moved' && r.pinInfo
      ? 'المثبّت (' + pinName + ') وقع بتراك ' + r.at + ' بدل ' + r.pinInfo.track + '.'
      : 'المثبّت' + (pinName ? ' (' + pinName + ')' : '') + ' ما كان بقائمة الجلب أصلاً، استعملت الترتيب العادي.';
  }
  if (icon === '🧩') return 'ناقص ' + r.missing + ' سطر من ' + r.total + ' بعد ' + (r.rounds || '?') + ' جولات' + googleHint(rec) + '.';
  if (r.kind === 'partial') return 'فشل كلي، كل الأسطر ما انترجمت' + googleHint(rec) + '.';
  if (r.kind === 'failed' && r.noTrack) return 'لم يتوفر تراك من الصيغة المختارة أو تعذّر جلب القائمة.';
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
  add(rtl('📄 التراك: ' + latin((rep.ai ? 'AI ' : '') + rep.ext.toUpperCase() + (rep.completion ? '' : ' ' + displayTrackNumber(rep.ext, rep.track, rep.ai))) + (rep.allMode === 'absolute' || rep.allMode === 'series' || !s0.season ? '' : ' — الموسم ' + s0.season)));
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

async function fetchCompletion(b, id) {
  for (let a = 0; a <= BATCH_LIST_RETRIES && !b.stopped && !b.lost; a++) {
    if (a) await sleepFor(b, BATCH_LIST_RETRY_MS);
    if (b.stopped || b.lost) break;
    const tracks = await fetchTracks('series', id, b.rawOverride, true, 'complete').catch(() => null);
    const t = await selectCompletionTrack(b, tracks);
    if (t) return t;
  }
  return null;
}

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
          if (rep.completion) rec.track = selected.track;
          if (!rep.byId.has(rec.storageId)) rep.byId.set(rec.storageId, rec);
        }
        rb.pending = { index: rep.eps.indexOf(rec), prev: prev || null, ref: pathRef(rec.path) };
        await persistBatch(rb);
        if (rb.stopped || rb.lost) throw new Error('batch stopped');
      };
      let r;
      if (rep.completion) {
        const ready = await savedBatchResult(rep, rec);
        if (rb.stopped || rb.lost) break;
        if (ready) { rec.result = ready; r = { state: 'ready' }; }
        else {
          if (!rb.pending) {
            const selected = !pathRef(rec.path) ? await fetchCompletion(rb, rec.id) : null;
            if (rb.stopped || rb.lost) break;
            await prepare(selected);
          }
          const path = pathFor(rb.pending.ref, rb.rawOverride || getCtx()?.rawConfig);
          const latest = await savedBatchResult(rep, rec);
          if (rb.stopped || rb.lost) break;
          if (latest) { rec.result = latest; r = { state: 'ready' }; }
          else {
            const ans = path ? await startPath(path, true, rb) : null;
            r = { state: ans === null ? 'failed' : ans ? 'started' : 'ready' };
          }
        }
      } else if (rb.pending || rb.owner && rep.ai) {
        if (!rb.pending) await prepare();
        else await persistBatch(rb);
        const path = pathFor(rb.pending.ref, rb.rawOverride || getCtx()?.rawConfig);
        const saved = interrupted && await savedBatchResult(rep, rec);
        if (saved) rec.result = saved;
        if (rec.result?.kind === 'done') r = { state: 'ready' };
        else if (rb.stopped || rb.lost) break;
        else r = path ? (rep.ai ? await retryAiPath(path, rb) : await startPath(path, true, rb).then(x =>
          ({ state: x === null ? 'failed' : x ? 'started' : 'ready' }))) : { state: 'failed' };
      } else {
        // Archived reports keep only a source reference. Restore the
        // existing add-on context even when this retry runs without a lease.
        const aiPath = rep.ai && rep.durable ? pathFor(pathRef(rec.path), rb.rawOverride || getCtx()?.rawConfig) : rec.path;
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
    if (!getCtx()) await loadCtx();
    if (!getCtx()) return await answerCb(cq, 'افتح حلقة من Nuvio مرة وحدة أول');
    rep.retrying = true;
    rep.deadline = 0;
    rep.archived = false;
    if (!rep.msg && cq.message?.message_id) rep.msg = cq.message;
    const rb = { chat: rep.chat, head: rep.head, targetId: rep.startId, completion: rep.completion, ai: rep.ai, ext: rep.ext, track: rep.track, model: rep.model,
      rawOverride: rep.rawOverride || (rep.model ? configWithModel(getCtx().rawConfig, rep.model) : ''),
      stopped: false, nextAt: 0, runKey: newBatchKey(), rep,
      retryIds: list.map(r => rep.eps.indexOf(r)), offset: 0 };
    const claim = await batchState.claim(snapshot(rb));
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
      let completionIds, ready;
      if (b.completion && !b.pending) {
        completionIds = b.completion.ids[b.offset || 0];
        if (!completionIds) break;
        cur = completionIds[0];
        if (b.nextAt > Date.now()) await sleepFor(b, b.nextAt - Date.now());
        if (b.stopped || b.lost) break;
        ready = await completionReady(completionIds, b.ext);
        const track = ready ? null : await fetchCompletion(b, cur);
        if (b.stopped || b.lost) break;
        path = track?.path || '';
        site = track?.site || '';
      } else if (started > 0 && !b.pending) {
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
        path = pathFor(pathRef(rec.path), b.rawOverride || getCtx()?.rawConfig);
      } else {
        const params = new URL(path, 'http://localhost').searchParams;
        rec = addRec(rep, { kind: 'ep', id: cur, storageId: ready?.id || params.get('id') || cur,
          ...(completionIds ? { completionIds } : {}), url: params.get('url'), site, ...parseEpId(cur), track: ready?.track || trackOfPath(path), aiKey: aiJobs.fromPath(path)?.key, path, startedAt: Date.now(), res: undefined, result: null, retrying: false, altId: '', abs: '' });
        if (b.owner) {
          rec.dispatching = true;
          b.pending = { index: rep.eps.length - 1, fb };
        }
      }
      await checkpoint();
      if (b.stopped || b.lost) break;
      const saved = (interrupted || b.completion) && await savedBatchResult(rep, rec);
      if (b.stopped || b.lost) break;
      const res = (saved || rec.result?.kind === 'done') ? false : path ? await startPath(path, true, b) : null;
      if (saved) rec.result = saved;
      rec.res = res;
      delete rec.dispatching;
      b.pending = null;
      const info = await epInfo(cur);
      const txt = info.text;
      setAlt(rep, rec, b.completion ? rec.completionIds?.find(id => id !== rec.id) : info.altId);
      if (b.completion) b.offset = (b.offset || 0) + 1;
      if (res === null && (b.ai || b.completion)) {
        rec.result = { kind: 'failed', ...(b.completion && !path ? { noTrack: true } : {}), error: b.ai ? 'تعذّر بدء تراك AI' : 'تعذّر بدء التصحيح', ts: Date.now() };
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

async function startBatch({ chat, messageId, targetId, title, head, track, count, allMode, remainingIds, completion, model, gapMs }) {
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
  let firstPath = track.path || '';
  if (model) {
    const fail = async why => { if (chat) await tg('sendMessage', { chat_id: chat.id, text: rtl('⚠️ ' + why + ' ما بدأت الدفعة، جرّب مرة ثانية.') }).catch(() => {}); };
    rawOverride = getCtx() && getCtx().rawConfig ? configWithModel(getCtx().rawConfig, model) : null;
    if (!rawOverride) { await fail('تعذر تبديل الموديل بإعدادك.'); return; }
    if (!completion) firstPath = swapPathConfig(track.path, rawOverride);
    if (!completion && !firstPath) {
      const tr = await fetchTracks(/^tt\d+$/.test(targetId) ? 'movie' : 'series', targetId, rawOverride, true).catch(() => null);
      const t2 = pin ? pickBatchTrack(tr, track.ext, track.track, pin, track.ai)?.t
        : tr?.find(x => x.ext === track.ext && x.track === track.track && !!x.ai === !!track.ai);
      firstPath = t2?.path || '';
    }
    if (!completion && !firstPath) { await fail('تعذر تجهيز مسار التراك بالموديل المختار.'); return; }
  }
  const b = { chat, messageId, targetId, title, head, ...(completion ? { completion } : {}), ai: !!track.ai, site: track.site, ext: track.ext, track: track.track, pin, firstPath, count, allMode, remainingIds, gapMs: gapMs || 0, model: model || '', rawOverride, lines: [], final: '', nextAt: 0, stopped: false, timer: null, wake: null };
  b.rep = newBatchRep(b);
  b.runKey = b.rep.key;
  if (activeBatch || batchAdmission) return batchNotice(b, [batchBusy]);
  batchAdmission = true;
  try {
    if (chat) {
      // Freeze the actual supported default too; don't persist any credentials.
      const savedModel = settings.get('corrector_model');
      const cfg = getCtx()?.rawConfig ? batchConfigOf(getCtx().rawConfig) || {} : {};
      const site = isMistralModel(cfg.model) ? 'mistral' : cfg.model || geminiModelFor();
      const effectiveModel = b.model || (b.ai
        ? selectAiModel(true, geminiModelFor(site === 'mistral' ? cfg.translationModel : site), savedModel, cfg.batchCorrectorModel).model
        : selectCorrectorModel(site, savedModel, cfg.batchCorrectorModel));
      if (!b.model) {
        const raw = getCtx()?.rawConfig && configWithModel(getCtx().rawConfig, effectiveModel);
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

function startBatchRecovery() {
  void recoverBatches();
  batchRecoveryTimer = setInterval(recoverBatches, HEARTBEAT_MS);
  batchRecoveryTimer.unref?.();
}

function stopBatchRecovery() { clearInterval(batchRecoveryTimer); }
const isBatchActive = () => !!activeBatch;

return {
  GAP_CHOICES_MIN, gapMinOf, batchLineText, BATCH_PICK_TEXT, takeCount, askCount,
  onCountCallback, getMeta, seriesPlan, nextInSeries, allBatchPlan, leftInSeason,
  nextOf, pickBatchTrack, recoverBatches, onBatchResume,
  onBatchResult, onBatchDownload, onBatchRetryCallback, startBatch, stopBatch,
  startBatchRecovery, stopBatchRecovery, isBatchActive
};
}

let batchState, bestQuality, videoNames;
module.exports = {
  get batchState() { return batchState ??= initBatchState(); },
  get bestQuality() { return bestQuality ??= initBestQuality(); },
  get videoNames() { return videoNames ??= initVideoNames(); },
  createBatchController
};
