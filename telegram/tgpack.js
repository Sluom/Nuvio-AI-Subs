'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Zip = require('adm-zip');
const db = require('../core/db');
const subdl = require('../sources/subdl');
const subsource = require('../sources/subsource');
const { shared } = require('../ai/ai');

const PART_BYTES = 36 * 1024 * 1024;
const sessions = new Map();
let H;
const init = helpers => { H = helpers; };
const pad = n => String(n).padStart(2, '0');
const button = (text, run) => ({ text, run });

async function discard(s) {
  if (s.dir) await fs.rm(s.dir, { recursive: true, force: true });
  s.dir = null;
}

function expire(s) {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (s.busy) return expire(s);
    if (sessions.get(s.chat) === s) sessions.delete(s.chat);
    discard(s).catch(() => {});
  }, 20 * 60 * 1000);
  s.timer.unref();
}

async function menu(s, text, rows = []) {
  const token = crypto.randomBytes(5).toString('hex');
  const actions = [];
  const inline_keyboard = rows.map(row => row.map(b => {
    const i = actions.push(b.run) - 1;
    return { text: b.text, callback_data: 'pk:' + token + ':' + i };
  }));
  const body = { chat_id: s.chat, text, reply_markup: { inline_keyboard } };
  if (s.mid) await H.tg('editMessageText', { ...body, message_id: s.mid });
  else s.mid = (await H.tg('sendMessage', body)).message_id;
  s.actions = actions;
  s.token = token;
}

function run(s, task) {
  s.busy = true;
  expire(s);
  Promise.resolve().then(task).catch(async e => {
    H.logErr('تحميل بكج', new Error(e.response?.status ? 'HTTP ' + e.response.status : 'تعذر إكمال العملية'));
    await H.tg('sendMessage', { chat_id: s.chat, text: 'تعذّر إكمال البكج. جرّب الزر مرة ثانية أو ابدأ من /get.' });
  }).catch(() => {}).finally(() => { s.busy = false; expire(s); });
}

async function start(chat, query) {
  const prev = sessions.get(chat);
  if (prev?.busy) return H.tg('sendMessage', { chat_id: chat, text: 'جاري تجهيز البكج الحالي.' });
  if (prev) { clearTimeout(prev.timer); await discard(prev); }
  const s = { chat, input: true };
  sessions.set(chat, s);
  expire(s);
  if (query) return input(chat, query);
  await menu(s, '📦 اكتب اسم المسلسل أو معرّف IMDb، مثلاً Naruto Shippuden أو tt0988824.');
}

function cancelInput(chat) {
  const s = sessions.get(chat);
  if (s) s.input = false;
}

async function input(chat, text) {
  const s = sessions.get(chat);
  if (!s?.input || s.busy) return false;
  s.input = false;
  run(s, async () => {
    const q = text.trim();
    if (/^tt\d+$/i.test(q)) return series(s, { id: q.toLowerCase() });
    const results = await H.cinemetaSearch('series', q);
    if (!results?.length) {
      s.input = true;
      return menu(s, 'ما لقيت مسلسل. جرّب اسم ثاني أو ابعث معرّف tt.');
    }
    await menu(s, 'اختَر المسلسل', results.slice(0, 12).map(r => [
      button(r.name + (r.year ? ' · ' + r.year : ''), () => series(s, r))
    ]));
  });
  return true;
}

async function callback(cq) {
  const chat = cq.message.chat.id;
  if (cq.data === 'pk:start') { await H.answerCb(cq); return start(chat); }
  const [, token, n] = cq.data.split(':');
  const s = sessions.get(chat);
  if (!s || s.token !== token || !s.actions[n]) return H.answerCb(cq, 'القائمة قديمة، افتح /get');
  if (s.busy) return H.answerCb(cq, 'جاري تجهيز البكج');
  const action = s.actions[n];
  run(s, action);
  await H.answerCb(cq);
}

async function series(s, result) {
  const meta = await H.getMeta(result.id);
  if (!meta?.all.size) {
    s.input = true;
    return menu(s, 'تعذّر جلب مواسم المسلسل. اكتب الاسم أو المعرّف مرة ثانية.');
  }
  s.imdb = result.id;
  s.title = result.name || meta.title || result.id;
  s.slug = H.slugTitle(s.title, s.imdb);
  s.episodes = [];
  for (const [season, count] of [...meta.all].sort((a,b) => a[0] - b[0])) {
    for (let episode = 1; episode <= count; episode++) {
      s.episodes.push({ season, episode, abs: s.episodes.length + 1, tag: 'S' + pad(season) + 'E' + pad(episode) });
    }
  }
  const rows = [[button('كل المسلسل', () => scope(s, 0))]];
  const seasons = [...meta.all.keys()].sort((a,b) => a-b);
  for (let i = 0; i < seasons.length; i += 4) {
    rows.push(seasons.slice(i, i+4).map(n => button('م ' + n, () => scope(s, n))));
  }
  await menu(s, '📦 ' + s.title + '\nاختَر نطاق البكج', rows);
}

async function scope(s, season) {
  s.scope = season;
  s.wanted = s.episodes.filter(ep => !season || season === ep.season);
  s.label = s.title + ' · ' + (season ? 'الموسم ' + season : 'كل المسلسل');
  await menu(s, s.label + '\nاختَر الترجمات', [
    [button('📁 مصحّحة عندي وترجماتي الخاصة', () => corrected(s))],
    [button('📦 جاهزة من المواقع', () => catalog(s, false))]
  ]);
}

async function stored(s) {
  const candidates = [];
  for (const ep of s.wanted) {
    const ids = new Set([s.imdb + ':' + ep.season + ':' + ep.episode, s.imdb + ':1:' + ep.abs]);
    for (const ext of ['srt','ass']) {
      for (let n = 1; n <= 4; n++) {
        const keys = [...ids].map(id => H.trackKey('ARA-' + ext.toUpperCase(), id, n));
        candidates.push({ ep, ext, n, keys });
      }
    }
  }
  const found = await db.existingDocKeys('job', candidates.flatMap(x => x.keys));
  if (!found) throw new Error('Database unavailable');
  const library = require('../core/external');
  const tracks = await library.list({series:s.imdb});
  const privateItems = tracks.flatMap(t => {
    const ep = s.episodes.find(e => t.target === [s.imdb,e.season,e.episode].join(':')) ||
      s.episodes.find(e => t.target === [s.imdb,1,e.abs].join(':'));
    return ep && s.wanted.some(e => e.abs === ep.abs) ? [{ep,ext:t.value.ext,external:t._id}] : [];
  });
  return privateItems.concat(candidates.map(x => ({ ...x, key: x.keys.find(k => found.has(k)) })).filter(x => x.key));
}

async function corrected(s) {
  s.stored = await stored(s);
  const count = new Set(s.stored.map(it => it.ep.abs)).size;
  const rows = [];
  if (count) rows.push([button('📥 جهّز المصحّحات ZIP', () => prepare(s, true, []))]);
  if (count < s.wanted.length) rows.push([button('📦 ' + (count ? 'كمّل الناقص من حزمة تختارها' : 'ابحث عن حزمة جاهزة'), () => catalog(s, !!count))]);
  await menu(s, s.label + '\nالمصحّح المخزّن يغطي ' + count + ' من ' + s.wanted.length + ' حلقة (' + s.stored.length + ' تراك).', rows);
}

async function catalog(s, mixed) {
  if (!H.getCtx()) await H.loadCtx();
  const raw = H.getCtx()?.rawConfig;
  let keys;
  try { keys = JSON.parse(raw); } catch { try { keys = JSON.parse(decodeURIComponent(raw)); } catch {} }
  if (!keys?.subdlKey && !keys?.subsourceKey) return menu(s, 'البحث عن الحزم يحتاج مفتاح SubDL أو SubSource في إعدادات الإضافة. افتح حلقة بإعداداتك ثم جرّب /get.');
  await menu(s, s.label + '\n🔎 أبحث عن الحزم العربية في فهارس المصادر…');
  const found = new Map(), failed = new Set();
  const sources = [];
  const packCache = { lists: new Map() };
  if (keys.subdlKey) sources.push(['subdl', a => subdl.fetchOfficial({ ...a, key: keys.subdlKey, wanted: ['AR'], includePacks: true })]);
  if (keys.subsourceKey) sources.push(['subsource', a => subsource.fetchApi({ ...a, key: keys.subsourceKey, language: 'arabic', packCache })]);
  const seasons = [...new Set(s.wanted.map(ep => ep.season))];
  for (const season of [null, ...seasons]) {
    await Promise.all(sources.map(async ([site, search]) => {
      let items;
      try { items = await search({ imdbId: s.imdb, season, isSeries: true, coverage: true, packSearch: true }); }
      catch { failed.add(site); return; }
      for (const item of items) {
        if (s.scope && item.coverageSeason > 0 && item.coverageSeason !== s.scope && season === null) continue;
        const uploader = item.uploader;
        const by = typeof uploader === 'string' ? uploader : uploader?.username || uploader?.userName || uploader?.nickname || '';
        if (!found.has(item.url)) found.set(item.url, { site, url: item.url, name: item.fileName, by, seasons: new Set() });
        if (item.coverageSeason > 0) found.get(item.url).seasons.add(item.coverageSeason);
      }
    }));
  }
  s.subsourceKey = keys.subsourceKey;
  s.packs = [...found.values()];
  s.selection = new Set();
  s.mixed = mixed;
  s.warning = failed.size ? '\nتعذّر فحص بعض نتائج ' + [...failed].join('، ') : '';
  await packPage(s, 0);
}

async function packPage(s, page) {
  const pageSize = 6;
  const buttons = [], lines = [s.label, 'اختَر حزمة أو أكثر، ثم اضغط فحص. التغطية الفعلية تظهر من الملفات داخل ZIP.'];
  if (!s.packs.length) lines.push('ما لقيت حزم متاحة.');
  s.packs.slice(page * pageSize, (page + 1) * pageSize).forEach((p, offset) => {
    const i = page * pageSize + offset;
    const seasons = [...p.seasons].sort((a,b) => a-b);
    lines.push((i+1) + '. ' + p.site + (p.by ? ' · ' + String(p.by).slice(0,60) : '') + (seasons.length ? ' · م ' + seasons.join(',') : '') + '\n' + String(p.name || '').slice(0,140));
    buttons.push(button((s.selection.has(i) ? '✅ ' : '') + (i+1) + ' · ' + p.site, () => {
      if (s.selection.has(i)) s.selection.delete(i); else s.selection.add(i);
      return packPage(s, page);
    }));
  });
  const rows = [];
  for (let i=0; i<buttons.length; i+=2) rows.push(buttons.slice(i,i+2));
  const pages = [];
  if (page > 0) pages.push(button('السابق', () => packPage(s,page-1)));
  if ((page+1)*pageSize < s.packs.length) pages.push(button('التالي', () => packPage(s,page+1)));
  if (pages.length) rows.push(pages);
  if (s.selection.size) rows.push([button('🔎 افحص الحزم المختارة (' + s.selection.size + ')', () => prepare(s,s.mixed,[...s.selection].map(i=>s.packs[i])))]);
  await menu(s, lines.join('\n') + s.warning, rows);
}

function episodeFor(name, p, indexes) {
  const filename = name.replace(/\\/g,'/');
  const pair = filename.match(/(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._-]*e(\d{1,4})|(\d{1,3})x(\d{1,4}))(?=\D|$)/i);
  if (pair) {
    const season = Number(pair[1] || pair[3]);
    const episode = Number(pair[2] || pair[4]);
    return indexes.local.get(season + ':' + episode) || (season === 1 ? indexes.abs.get(episode) : undefined);
  }
  const n = shared.zipEpisodeOf(filename) || Number(filename.match(/[ ._-](\d{1,3})(?:v\d+)?\.(?:srt|ass|ssa)$/i)?.[1]);
  if (!n) return;
  const dir = filename.match(/(?:^|[ /._-])(?:season|s)[ ._-]*(\d{1,3})(?=\D|$)/i);
  if (dir) return indexes.local.get(Number(dir[1]) + ':' + n);
  if (p.seasons.size === 1) {
    const season = [...p.seasons][0];
    const local = indexes.local.get(season + ':' + n);
    if (local) return local;
    const absolute = indexes.abs.get(n);
    return season === 1 || absolute?.season === season ? absolute : undefined;
  }
  return indexes.abs.get(n);
}

async function prepare(s, includeStored, packs) {
  await menu(s,s.label + '\n⏳ أفحص الملفات وأجهّز البكج…');
  await discard(s);
  s.dir = await fs.mkdtemp(path.join(os.tmpdir(),'nuvio-pack-'));
  s.parts = [];
  s.nextPart = 0;
  const indexes = { local: new Map(), abs: new Map() };
  for (const ep of s.episodes) {
    indexes.local.set(ep.season + ':' + ep.episode, ep);
    indexes.abs.set(ep.abs, ep);
  }
  const available = new Set(), fromDb = new Set();
  const selectedCoverage = [];
  let zip = new Zip(), size = 0, files = 0, unknown = 0, failed = 0;
  async function flush() {
    if (!size) return;
    const file = path.join(s.dir, String(s.parts.length + 1) + '.zip');
    await fs.writeFile(file, zip.toBuffer(), { mode: 0o600 });
    s.parts.push(file);
    zip = new Zip();
    size = 0;
  }
  async function add(ep, suffix, data) {
    if (!data.length) return;
    if (size + data.length + 1024 > PART_BYTES) await flush();
    const name = 'Season ' + pad(ep.season) + '/' + s.slug + '.' + ep.tag + '.EP' + ep.abs + '.' + suffix;
    zip.addFile(name,data);
    size += data.length + 1024;
    files++;
    available.add(ep.abs);
  }
  if (includeStored) {
    for (const item of s.stored) {
      const doc = item.external ? (await require('../core/external').get(item.external))?.value : await db.loadDoc('job',item.key);
      if (!doc?.content) { failed++; continue; }
      await add(item.ep, (item.external ? 'private.' + item.external : 'corrected.track' + item.n) + '.' + item.ext, Buffer.from(doc.content));
      fromDb.add(item.ep.abs);
    }
  }
  for (const [packIndex, p] of packs.entries()) {
    try {
      const url = new URL(p.url);
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (p.site === 'subsource' && url.origin === 'https://api.subsource.net') headers['X-API-Key'] = s.subsourceKey;
      if (p.site === 'subdl') headers.Referer = 'https://subdl.com/';
      const bytes = await shared.downloadSubtitleFile(url.href, headers, 60000, 64 * 1024 * 1024);
      const matched = new Set();
      let entryIndex = 0;
      for (const entry of shared.subtitleZipEntries(bytes)) {
        const ep = episodeFor(entry.entryName,p,indexes);
        if (!ep) { unknown++; continue; }
        if ((s.scope && ep.season !== s.scope) || fromDb.has(ep.abs)) continue;
        matched.add(ep.abs);
        const ext = entry.entryName.split('.').pop().toLowerCase();
        await add(ep, p.site + '.pack' + (packIndex+1) + '.' + (++entryIndex) + '.' + ext, shared.boundedZipEntry(entry));
      }
      selectedCoverage.push(p.site + ' · ' + String(p.name).slice(0,70) + ' · ' + matched.size + ' حلقة');
    } catch { failed++; }
  }
  await flush();
  const scopes = new Map();
  for (const ep of s.wanted) if (available.has(ep.abs)) {
    if (!scopes.has(ep.season)) scopes.set(ep.season, []);
    scopes.get(ep.season).push(ep.episode);
  }
  const coverage = [];
  for (const [season, nums] of scopes) {
    const ranges = [];
    for (let i=0; i<nums.length; i++) {
      const first = nums[i];
      while (nums[i+1] === nums[i]+1) i++;
      ranges.push(first === nums[i] ? String(first) : first + '–' + nums[i]);
    }
    coverage.push('م ' + season + ' · ' + ranges.join('، '));
  }
  const report = [s.label, 'تغطية الملفات: ' + available.size + ' من ' + s.wanted.length + ' حلقة · ' + files + ' ملف',
    ...coverage, ...selectedCoverage, includeStored ? 'مصحّحة: ' + fromDb.size + ' · من المصادر: ' + (available.size-fromDb.size) : '',
    unknown ? 'تجاوزت ملفات تعذّر تحديد رقم حلقتها: ' + unknown : '', failed ? 'تعذّرت قراءة ملفات أو حزم: ' + failed : ''].filter(Boolean);
  const rows = [];
  if (s.parts.length) rows.push([button('📥 نزّل ZIP' + (s.parts.length > 1 ? ' · ' + s.parts.length + ' أجزاء' : ''), () => deliver(s))]);
  if (packs.length) rows.push([button('رجوع للحزم', () => packPage(s,0))]);
  await menu(s,report.join('\n').slice(0,4000), rows);
}

async function deliver(s) {
  while (s.nextPart < s.parts.length) {
    const i = s.nextPart;
    const part = s.parts.length > 1 ? '.part' + (i+1) : '';
    const scopeName = s.scope ? '.S' + pad(s.scope) : '.series';
    await H.sendDoc(s.chat, s.slug + scopeName + part + '.zip', await fs.readFile(s.parts[i]), s.label + part);
    s.nextPart++;
  }
  await discard(s);
  await menu(s,'✅ تم إرسال البكج · ' + s.label);
}

module.exports = { init, start, input, callback, cancelInput };
