'use strict';
const { TSUBDL, TSUBDL_LABEL, sourceId, sourceLabel } = require('../core/source-identity');
const aiJobs = require('../core/core-support').aiJobs;
const { parseVideoName, packNames, videoStemOf } = require('./telegram-support').videoNames;
const { trackStyle } = require('./tgnotify');
const { renderStoredAra } = require('../ai/corrector');
const { applySubtitleFixes } = require('../ai/subtitle-fixes');

const packs = (() => {
  const crypto = require('node:crypto');
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const Zip = require('adm-zip');
  const db = require('../core/core').database;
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

  const episodePrompt = [
    '📥 أرسل واحد من هذني:',
    '• معرّف الفيلم فقط، مثل tt0993846',
    '• معرّف المسلسل مع الموسم والحلقة، مثل tt0306414:1:2',
    '• اسم ملف الفيديو، مثل لوست 1-2.mkv، حتى تستلم الترجمة بنفس الاسم.'
  ].join('\n');

  async function newSession(chat, mode) {
    const prev = sessions.get(chat);
    if (prev?.busy) { await H.tg('sendMessage', { chat_id: chat, text: 'جاري تجهيز البكج الحالي.' }); return null; }
    if (prev) { clearTimeout(prev.timer); await discard(prev); }
    const s = { chat, mode, input: true };
    sessions.set(chat, s);
    expire(s);
    return s;
  }

  async function start(chat, query, mode = 'pack') {
    const s = await newSession(chat, mode);
    if (!s) return;
    if (mode === 'episode') return menu(s, episodePrompt);
    if (query) return input(chat, query);
    await menu(s, '📦 اكتب اسم المسلسل أو معرّف IMDb، مثلاً Naruto Shippuden أو tt0988824.');
  }

  async function startBatchDownload(chat, rep) {
    const s = await newSession(chat, 'batch');
    if (!s) return;
    s.input = false;
    s.slug = H.slugTitle(rep.title, rep.startId.split(':')[0]);
    s.label = 'دفعة ' + (rep.title || s.slug) + ' · ' + (rep.ai ? 'AI ' : '') + rep.ext.toUpperCase() + ' ' + aiJobs.displayTrackNumber(rep.ext, rep.track, rep.ai);
    s.stored = [];
    s.wanted = [];
    for (const rec of rep.eps) {
      if (rec.kind !== 'ep') continue;
      const ep = { season: rec.season, episode: rec.ep, abs: rec.id, tag: 'S' + pad(rec.season) + 'E' + pad(rec.ep) };
      s.wanted.push(ep);
      if (rec.result ? rec.result.kind !== 'done' : rec.res == null) continue;
      const id = rec.result?.targetId || rec.storageId || rec.id;
      const n = rec.track || rep.track;
      if (rep.ai) {
        let key = rec.result?.jobKey || rec.aiKey || aiJobs.fromPath(rec.path)?.key;
        if (key && !rec.result?.jobKey) {
          const resolved = (await aiJobs.discover(db, [id]).catch(() => null))?.find(d => d.requestedKey === key || d.linkKey === key);
          if (resolved) key = resolved.key;
        }
        if (key) s.stored.push({ ep, ai: true, ext: rep.ext, n: aiJobs.displayTrackNumber(rep.ext, n, true), key,
          filename: H.fileNameOf(s.slug, rec.id, 'AI-' + aiJobs.displayTrackNumber(rep.ext, n, true), rep.ext) });
        continue;
      }
      const label = 'ARA-' + rep.ext.toUpperCase();
      s.stored.push({ ep, ext: rep.ext, n, id, key: H.trackKey(label,id,n),
        legacyKey: rec.url && H.legacyKey(label,id,rec.url), filename: H.fileNameOf(s.slug,rec.id,rec.site,rep.ext) });
    }
    s.episodes = s.wanted;
    return batchMenu(s);
  }

  async function batchMenu(s) {
    const preview = s.names ? '\n' + [...s.names.values()].slice(0,3).join('\n') : '';
    await menu(s, s.label + preview, [
      [button(s.names ? '📦 جهّز بالأسماء المختارة' : '📦 جهّز بالأسماء الأصلية', () => prepare(s,true,[]))],
      [button('✏️ سمّي الترجمات مثل فيديوهاتي', async () => {
        s.input = 'names';
        await menu(s,'ابعث مثال من الدفعة مثل لوست 1-10.mkv، أو قائمة أسماء كل اسم بسطر.');
      })]
    ]);
  }

  function cancelInput(chat) {
    const s = sessions.get(chat);
    if (s) s.input = false;
  }

  async function input(chat, text) {
    const s = sessions.get(chat);
    if (!s?.input || s.busy) return false;
    if (s.input === 'names') {
      let names;
      try { names = packNames(text, s.wanted); }
      catch (e) { await H.tg('sendMessage', { chat_id: chat, text: e.message }); return true; }
      s.names = names;
      s.input = false;
      run(s, () => s.mode === 'batch' ? batchMenu(s) : scope(s, s.scope));
      return true;
    }
    if (s.mode === 'episode' && !s.video?.episode) {
      const target = H.parseRequest(text);
      if (target && (target.season == null || (target.season && target.episode))) {
        s.input = false;
        if (target.season != null && !s.video) {
          await H.onGetCmd(chat, target.targetId);
        } else {
          await H.onGetCmd(chat, target.targetId, s.video?.stem, async () => {
            if (sessions.get(chat) !== s) return;
            s.input = true;
            expire(s);
            await H.tg('sendMessage', { chat_id: chat,
              text: 'هذا معرّف مسلسل. أرسل المعرّف مع الموسم والحلقة، مثل ' + target.imdb + ':1:2.' });
          });
        }
        return true;
      }
      const movieIdPrompt = 'أرسل معرّف الفيلم مثل tt0993846 حتى أطابق اسم الترجمة مع الفيديو.';
      if (s.video) {
        await H.tg('sendMessage', { chat_id: chat, text: movieIdPrompt });
        return true;
      }
      s.video = parseVideoName(text);
      if (!s.video) {
        const stem = videoStemOf(text, true);
        if (stem) {
          s.video = { stem };
          await menu(s, movieIdPrompt);
        } else await H.tg('sendMessage', { chat_id: chat, text: episodePrompt });
        return true;
      }
      text = s.video.query;
      if (!text) {
        await menu(s, 'اكتب اسم المسلسل أو معرّف IMDb حتى أطابق الحلقة.');
        return true;
      }
    }
    s.input = false;
    run(s, async () => {
      const q = text.trim();
      if (/^tt\d+$/i.test(q)) return series(s, { id: q.toLowerCase() });
      const results = await H.cinemetaSearch('series', q);
      if (!results?.length) {
        s.input = true;
        return H.tg('sendMessage', { chat_id: chat, text: 'ما لقيت مسلسل. جرّب اسم ثاني أو ابعث معرّف tt.' });
      }
      await menu(s, 'اختَر المسلسل', results.slice(0, 12).map(r => [
        button(r.name + (r.year ? ' · ' + r.year : ''), () => series(s, r))
      ]));
    });
    return true;
  }

  async function callback(cq) {
    const chat = cq.message.chat.id;
    if (cq.data === 'pk:episode') { await H.answerCb(cq); return start(chat, null, 'episode'); }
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
    if (s.video) return H.onGetCmd(s.chat, [result.id,s.video.season,s.video.episode].join(':'), s.video.stem);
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
        s.episodes.push({ season, episode, aired: meta.airedEpisodes?.has(season + ':' + episode) ?? true, abs: s.episodes.length + 1, tag: 'S' + pad(season) + 'E' + pad(episode) });
      }
    }
    const contiguous = [...meta.all.keys()].every((_, i) => meta.all.has(i + 1)) &&
      meta.episodeCount === s.episodes.length;
    for (const ep of s.episodes) ep.ids = [[s.imdb, ep.season, ep.episode].join(':'),
      ...(contiguous && ep.season > 1 ? [s.imdb + ':1:' + ep.abs] : [])];
    const rows = [[button('كل المسلسل', () => scope(s, 0))]];
    const seasons = [...meta.all.keys()].sort((a,b) => a-b);
    for (let i = 0; i < seasons.length; i += 4) {
      rows.push(seasons.slice(i, i+4).map(n => button('م ' + n, () => scope(s, n))));
    }
    await menu(s, '📦 ' + s.title + '\nاختَر نطاق البكج', rows);
  }

  async function scope(s, season) {
    s.scope = season;
    s.format = '';
    s.wanted = s.episodes.filter(ep => !season || season === ep.season);
    s.label = s.title + ' · ' + (season ? 'الموسم ' + season : 'كل المسلسل');
    const preview = s.names ? '\nمعاينة الأسماء (الامتداد حسب التراك):\n' + [...s.names.values()].slice(0,3).join('\n') : '';
    await menu(s, s.label + preview + '\nاختَر الترجمات', [
      [button('✏️ سمّي الترجمات مثل فيديوهاتي', async () => {
        s.input = 'names';
        await menu(s, 'ابعث مثال واحد مثل لوست 1-1.mkv لتسمية كل الحلقات بنفس النمط، أو قائمة أسماء كل اسم بسطر. الحلقات خارج القائمة تحتفظ بتسميتها العادية.');
      })],
      [button('📁 مصحّحة عندي وترجماتي الخاصة', () => corrected(s))],
      [button('🤖 ترجمات AI المحفوظة', () => storedAiMenu(s))],
      [button('📦 جاهزة من المواقع', () => catalog(s, false))],
      ...(H.getCtx?.()?.extendedShortId ? [[button('📦 SubDL Extended: الحلقات المرشحة المحفوظة', () => extendedCatalog(s))]] : [])
    ]);
  }

  async function ownedAi(rows) {
    const extended = require('../sources/subdl-extended');
    if (!rows.some(d => extended.parseRef(d.url))) return rows;
    const scope = await extended.ownerScope(H.getCtx?.()?.extendedShortId).catch(() => '');
    return rows.filter(d => { const ref = extended.parseRef(d.url); return !ref || ref.scope === scope; });
  }

  async function storedAi(s) {
    const eps = new Map();
    for (const ep of s.wanted) for (const id of [s.imdb + ':' + ep.season + ':' + ep.episode, s.imdb + ':1:' + ep.abs]) {
      if (!eps.has(id)) eps.set(id, ep);
    }
    const candidates = await aiJobs.discover(db, [...eps.keys()]);
    if (!candidates) throw new Error('Database unavailable');
    const ready = await db.existingDocKeys('job', candidates.map(d => d.key));
    if (!ready) throw new Error('Database unavailable');
    const owned = await ownedAi(candidates);
    return owned.filter(d => ready.has(d.key) && eps.has(d.id)).map(d => ({
      ep: eps.get(d.id), ext: d.ext, n: d.n, ai: true, key: d.key,
      variant: aiJobs.digest(d.key).slice(0, 8)
    })).sort((a, b) => a.ep.season - b.ep.season || a.ep.episode - b.ep.episode || a.n - b.n);
  }

  async function storedAiMenu(s) {
    s.format = '';
    s.stored = await storedAi(s);
    const count = new Set(s.stored.map(it => it.ep.abs)).size;
    await menu(s, s.label + '\nترجمات AI محفوظة لـ ' + count + ' من ' + s.wanted.length + ' حلقة.', [
      ...(count ? [[button('📥 جهّز ZIP من المخزن', () => prepare(s, true, []))]] : []),
      [button('رجوع', () => scope(s, s.scope))]
    ]);
  }

  async function stored(s, episodes = s.wanted, formats = ['srt', 'ass']) {
    const candidates = [];
    for (const ep of episodes) for (const ext of formats) for (let n = 1; n <= 4; n++) {
      for (const id of ep.ids) candidates.push({ ep, ext, n, id, key: H.trackKey('ARA-' + ext.toUpperCase(), id, n) });
    }
    const extendedId = H.getCtx?.()?.extendedShortId;
    if (extendedId) {
      const canonical = new Map(episodes.map(ep => [s.imdb + ':' + ep.season + ':' + ep.episode, ep]));
      const rows = await require('../sources/subdl-extended').findCorrections(extendedId, [...canonical.keys()], formats).catch(() => []);
      for (const row of rows) if (canonical.has(row.id)) candidates.push({ ep: canonical.get(row.id), ext: row.ext, n: row.track, id: row.id, key: row.key });
    }
    const found = await db.existingDocKeys('job', candidates.map(x => x.key));
    if (!found) throw new Error('Database unavailable');
    return candidates.filter(x => found.has(x.key));
  }

  const missingOf = (s, items) => {
    const covered = new Set(items.map(x => x.ep.abs));
    return s.wanted.filter(ep => ep.aired && !covered.has(ep.abs));
  };
  const distinctTracks = items => [...new Map(items.slice().reverse().map(x => [x.ep.abs + ':' + x.n, x])).values()]
    .sort((a,b) => a.ep.abs - b.ep.abs || a.n - b.n);

  async function corrected(s) {
    const items = await stored(s);
    const tracks = await require('../core/core').externalTracks.list({ series: s.imdb });
    const byId = new Map(s.wanted.flatMap(ep => ep.ids.map(id => [id, ep])));
    const privateItems = tracks.flatMap(t => byId.has(t.target) ? [{ ep: byId.get(t.target), ext: t.value.ext, external: t._id }] : []);
    const present = ['srt', 'ass'].filter(ext => items.some(x => x.ext === ext));
    const formats = present.length ? present : ['srt', 'ass'];
    const rows = formats.map(ext => {
      const coverage = new Set(items.filter(x => x.ext === ext).map(x => x.ep.abs)).size;
      return [button(ext.toUpperCase() + ' · ' + coverage + ' / ' + s.wanted.length, () => correctedFormat(s, ext))];
    });
    if (privateItems.length) rows.push([button('📥 جهّز ترجماتي الخاصة ZIP', () => {
      s.stored = privateItems;
      s.format = '';
      return prepare(s, true, []);
    })]);
    rows.push([button('رجوع', () => scope(s, s.scope))]);
    const privateCoverage = new Set(privateItems.map(x => x.ep.abs)).size;
    const privateNote = privateCoverage ? '\nالأرشيف الخاص يغطي ' + privateCoverage + ' حلقة.' : '';
    await menu(s, s.label + privateNote + '\n' + (present.length ? 'اختَر صيغة المصحّحات المخزّنة:' : 'ما في مصحّحات مخزّنة. اختَر صيغة للتصحيح:'), rows);
  }

  async function correctedFormat(s, ext) {
    const storedItems = await stored(s, s.wanted, [ext]);
    s.stored = distinctTracks(storedItems);
    s.format = ext;
    const count = new Set(s.stored.map(it => it.ep.abs)).size;
    const missing = missingOf(s, storedItems);
    const rows = [];
    if (count) rows.push([button('📥 جهّز مصحّحات ' + ext.toUpperCase() + ' ZIP', () => prepare(s, true, []))]);
    if (missing.length) rows.push([button('✨ إكمال تصحيح بقية الحلقات (' + missing.length + ')', async () => {
      const history = await stored(s, s.episodes, [ext]);
      const current = s.scope ? history.filter(x => x.ep.season === s.scope) : history;
      const pending = missingOf(s, current);
      if (!pending.length) return correctedFormat(s, ext);
      return H.openCompletionBatch(s.chat, s.title, ext, pending.map(ep => ep.ids), history);
    })]);
    if (count < s.wanted.length) rows.push([button('📦 ' + (count ? 'كمّل الناقص من حزمة تختارها' : 'ابحث عن حزمة جاهزة'), () => catalog(s, !!count))]);
    rows.push([button('رجوع', () => corrected(s))]);
    await menu(s, s.label + '\n' + ext.toUpperCase() + ' يغطي ' + count + ' من ' + s.wanted.length + ' حلقة.', rows);
  }

  async function extendedCatalog(s) {
    const owner = H.getCtx?.()?.extendedShortId;
    if (!owner) return scope(s, s.scope);
    const extended = require('../sources/subdl-extended');
    const byId = new Map(s.wanted.map(ep => [[s.imdb, ep.season, ep.episode].join(':'), ep]));
    const scopeId = await extended.ownerScope(owner);
    const rows = scopeId ? await extended.cachedTracks(owner, [...byId.keys()]) : [];
    const candidates = [];
    for (const row of rows || []) {
      const url = row.url;
      const ref = extended.parseRef(url);
      if (!ref || ref.scope !== scopeId) continue;
      const { id, ext } = ref;
      const ep = byId.get(id);
      if (!ep) continue;
      candidates.push({ ep, id, ext, url, track: row.track });
    }
    const buttons = [];
    for (const ext of ['srt', 'ass']) {
      const selected = candidates.filter(row => row.ext === ext);
      const episodes = new Set(selected.map(row => row.id)).size;
      if (!episodes) continue;
      buttons.push([button('📥 افحص وجهّز ' + ext.toUpperCase() + ' · ' + episodes + ' حلقة مرشحة', async () => {
        if (H.getCtx?.()?.extendedShortId !== owner || await extended.ownerScope(owner) !== scopeId) return scope(s, s.scope);
        s.format = ext;
        return prepare(s, false, [], { owner, scopeId, rows: selected });
      })]);
    }
    buttons.push([button('رجوع', () => scope(s, s.scope))]);
    await menu(s, s.label + '\n' + (candidates.length
      ? 'مرشحات Extended من قوائم الحلقات المحفوظة. التغطية تُحسب بعد التحقق من ملفات ZIP.'
      : 'لا توجد مرشحات Extended في قوائم الحلقات المحفوظة لهذا النطاق.'), buttons);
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
    s.subdlKey = keys.subdlKey;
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

  async function prepare(s, includeStored, packs, extendedSelection) {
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
    const usedNames = new Map(), preview = [];
    async function add(ep, suffix, data, filename) {
      if (!data.length) return;
      if (size + data.length + 1024 > PART_BYTES) await flush();
      let name = filename || 'Season ' + pad(ep.season) + '/' + s.slug + '.' + ep.tag + '.EP' + ep.abs + '.' + suffix;
      const stem = s.names?.get(ep.season + ':' + ep.episode);
      if (stem) {
        const base = stem + '.' + suffix.split('.').pop();
        const copy = (usedNames.get(base) || 0) + 1;
        usedNames.set(base, copy);
        name = (copy > 1 ? 'Track ' + copy + '/' : '') + base;
        if (preview.length < 4) preview.push(name);
      }
      zip.addFile(name,data);
      size += data.length + 1024;
      files++;
      available.add(ep.abs);
    }
    if (includeStored) {
      for (const item of s.stored) {
        let key = item.key;
        let doc = item.external ? (await require('../core/core').externalTracks.get(item.external))?.value : await db.loadDoc('job',key);
        if (!doc?.content && item.legacyKey) {
          key = item.legacyKey;
          doc = await db.loadDoc('job',key);
        }
        if (!doc?.content) { failed++; continue; }
        const suffix = item.external ? 'private.' + item.external : item.ai ? 'AI.track' + item.n + (item.variant ? '.' + item.variant : '') : 'corrected.track' + item.n;
        const content = item.ai || item.external ? doc.content : await renderStoredAra(doc.content, item.ext, item.id, doc.ara, key, { mode: 'download', channel: 'zip', trackNum: item.n });
        await add(item.ep, suffix + '.' + item.ext, applySubtitleFixes(Buffer.from(content), {
          stage: 'download', mode: 'download', channel: 'zip', format: item.ext,
          kind: item.external ? 'external' : item.ai ? 'ai' : 'ara', targetId: item.id, trackNum: item.n
        }), item.filename);
        fromDb.add(item.ep.abs);
      }
    }
    for (const [packIndex, p] of packs.entries()) {
      try {
        const url = new URL(p.url);
        const headers = { 'User-Agent': 'Mozilla/5.0' };
        if (p.site === 'subsource' && url.origin === 'https://api.subsource.net') headers['X-API-Key'] = s.subsourceKey;
        if (p.site === 'subdl') headers.Referer = 'https://subdl.com/';
        const bytes = await shared.downloadSubtitleFile(url.href, headers, 60000, 64 * 1024 * 1024, false, p.site === 'subdl' ? s.subdlKey : '');
        const matched = new Set();
        let entryIndex = 0;
        for (const entry of shared.subtitleZipEntries(bytes)) {
          const ep = episodeFor(entry.entryName,p,indexes);
          if (!ep) { unknown++; continue; }
          if ((s.scope && ep.season !== s.scope) || fromDb.has(ep.abs)) continue;
          const ext = entry.entryName.split('.').pop().toLowerCase();
          if (s.format && (ext === 'ssa' ? 'ass' : ext) !== s.format) continue;
          matched.add(ep.abs);
          await add(ep, p.site + '.pack' + (packIndex+1) + '.' + (++entryIndex) + '.' + ext, shared.boundedZipEntry(entry));
        }
        selectedCoverage.push(p.site + ' · ' + String(p.name).slice(0,70) + ' · ' + matched.size + ' حلقة');
      } catch { failed++; }
    }
    if (extendedSelection) {
      const extended = require('../sources/subdl-extended');
      const seen = new Set();
      for (const [i, row] of extendedSelection.rows.entries()) {
        if (H.getCtx?.()?.extendedShortId !== extendedSelection.owner) break;
        if (seen.has(row.url)) continue;
        seen.add(row.url);
        try {
          const value = await extended.readRef(row.url, { imdbId: s.imdb, season: row.ep.season, episode: row.ep.episode });
          const content = value?.text ?? value?.content ?? value;
          if ((!Buffer.isBuffer(content) && typeof content !== 'string') || !content.length) { failed++; continue; }
          await add(row.ep, 'subdl-extended.track' + (i + 1) + '.' + row.ext, Buffer.from(content));
        } catch { failed++; }
      }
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
    const missing = s.names || s.mode === 'batch' ? s.wanted.filter(ep => !available.has(ep.abs)) : [];
    const report = [s.label, missing.length ? 'الحلقات الناقصة: ' + missing.slice(0,50).map(ep => ep.tag).join('، ') + (missing.length > 50 ? '…' : '') : '', 'تغطية الملفات: ' + available.size + ' من ' + s.wanted.length + ' حلقة · ' + files + ' ملف',
      ...preview, ...coverage, ...selectedCoverage, includeStored ? 'مصحّحة: ' + fromDb.size + ' · من المصادر: ' + (available.size-fromDb.size) : '',
      unknown ? 'تجاوزت ملفات تعذّر تحديد رقم حلقتها: ' + unknown : '', failed ? 'تعذّرت قراءة ملفات أو حزم: ' + failed : ''].filter(Boolean);
    const rows = [];
    if (s.parts.length) rows.push([button('📥 نزّل ZIP' + (s.parts.length > 1 ? ' · ' + s.parts.length + ' أجزاء' : ''), async () => {
      if (extendedSelection && (H.getCtx?.()?.extendedShortId !== extendedSelection.owner ||
          await require('../sources/subdl-extended').ownerScope(extendedSelection.owner) !== extendedSelection.scopeId)) {
        await discard(s);
        return scope(s, s.scope);
      }
      return deliver(s);
    })]);
    if (packs.length) rows.push([button('رجوع للحزم', () => packPage(s,0))]);
    if (extendedSelection) rows.push([button('رجوع إلى SubDL Extended', () => extendedCatalog(s))]);
    await menu(s,report.join('\n').slice(0,4000), rows);
  }

  async function deliver(s) {
    while (s.nextPart < s.parts.length) {
      const i = s.nextPart;
      const part = s.parts.length > 1 ? '.part' + (i+1) : '';
      const scopeName = s.mode === 'batch' ? '.batch' : s.scope ? '.S' + pad(s.scope) : '.series';
      await H.sendDoc(s.chat, s.slug + scopeName + (s.format ? '.' + s.format : '') + part + '.zip', await fs.readFile(s.parts[i]), s.label + part);
      s.nextPart++;
    }
    await discard(s);
    await menu(s,'✅ تم إرسال البكج · ' + s.label);
  }

  return { init, start, startBatchDownload, input, callback, cancelInput, _t: { storedAi } };
})();

const downloads = (() => {
  const axios = require('axios');
  const crypto = require('crypto');
  const db = require('../core/core').database;
  const { CORRECTOR_REV, TRACKS_TAG } = require('../ai/corrector');
  let notify = null;
  try { notify = require('./tgnotify').notify; } catch (e) { notify = null; }

  const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const API = 'https://api.telegram.org/bot';
  const PORT = process.env.PORT || 7000;
  const RLM = '‏';
  const LRI = '⁦';
  const PDI = '⁩';
  const rtl = t => RLM + t;
  const latin = t => LRI + t + PDI;

  const LIST_TIMEOUT_MS = 120000;
  const FILE_TIMEOUT_MS = 30000;
  const STEP_TIMEOUT_MS = 8000;
  const MAX_GETS = 60;
  const MAX_FILE_BYTES = 5 * 1024 * 1024;
  const NOOP = '-';

  let H = {};
  const pack = packs;
  function init(h) {
    H = h || {};
    pack.init({ ...H, trackKey, legacyKey: (label,id,url) => [label,id,url].join('_') + '_' + CORRECTOR_REV + TRACKS_TAG, fileNameOf, sendDoc, slugTitle, onGetCmd });
  }

  const gets = new Map();

  const trackKey = (label, id, n) => [label, id, 'track' + n].join('_') + '_' + CORRECTOR_REV + TRACKS_TAG;
  const pad2 = n => String(n).padStart(2, '0');

  function getCmd(text) {
    const m = /^\/(?:get|download)(?:@\w+)?(?:\s+(.*))?$/i.exec(String(text || '').trim());
    return m ? String(m[1] || '').trim() : null;
  }

  function slugTitle(title, fallback) {
    const s = String(title || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '').slice(0, 50).replace(/\.+$/, '');
    return s || fallback;
  }

  function fileNameOf(slug, targetId, site, ext) {
    const m = /^tt\d+:(\d+):(\d+)$/.exec(String(targetId));
    const se = m ? '.S' + pad2(m[1]) + 'E' + pad2(m[2]) : '';
    const st = String(sourceLabel(site) || '').replace(/[^A-Za-z0-9.]+/g, '') || 'sub';
    return slug + se + '.' + st + '.' + ext;
  }

  function classify(subs) {
    const items = [];
    for (const sub of subs || []) {
      try {
        const u = new URL(sub.url);
        const match = /\/stream-(ara|ai|raw)\.(srt|ass)$/.exec(u.pathname);
        if (!match) continue;
        const [, kind, ext] = match;
        const track = Number(u.searchParams.get('track'));
        const number = kind === 'ai' ? (ext === 'ass' ? aiJobs.displayTrackNumber(ext, track, true) : Number(/-(\d+)$/.exec(sub.id)?.[1]) || track) : sub.siteNumber || track;
        items.push({ kind, ext, track, number, site: sourceLabel(sub.site), sourceLang: sub.sourceLang, sourceId: sub.sourceId, id: sub.id,
          rel: kind === 'raw' ? String(sub.rel || '').trim() : '',
          srcUrl: u.searchParams.get('url'), path: u.pathname + u.search, ready: sub.ready === true });
      } catch {}
    }
    return items;
  }

  const GROUPS = {
    'ara-srt': 'مصحّح-ara-srt',
    'ara-ass': 'مصحّح-ara-ass',
    'ai-srt': 'مصحّح-ai-srt',
    'ai-ass': 'مصحّح-ai-ass',
    'raw-srt': '— جاهز SRT (بدون تصحيح) —',
    'raw-ass': '— جاهز ASS (بدون تصحيح) —'
  };

  function rememberGet(g) {
    const key = crypto.randomBytes(4).toString('hex');
    gets.set(key, g);
    while (gets.size > MAX_GETS) gets.delete(gets.keys().next().value);
    return key;
  }

  function keyboardOf(h, g) {
    const rows = [];
    for (const [key, title] of Object.entries(GROUPS)) {
      const [kind, ext] = key.split('-');
      const style = trackStyle(ext, kind === 'ai');
      const buttons = [];
      g.items.forEach((it, i) => {
        if (it.kind + '-' + it.ext !== key) return;
        const status = it.kind === 'raw' ? (it.site === 'wyzie' ? ' 🔗' : '') : (it.ready ? ' ✅' : ' ⌛');
        buttons.push([{ text: it.number + '.' + [sourceLabel(it.site), it.sourceLang, it.sourceId].filter(Boolean).join('-') + status,
          style, callback_data: 'gt:' + h + ':' + i }]);
      });
      if (buttons.length) rows.push([{ text: title, style, callback_data: 'gt:' + h + ':' + NOOP }], ...buttons);
    }
    return { inline_keyboard: rows };
  }

  async function fetchList(type, targetId) {
    const ctx = H.getCtx();
    const config = ctx.extendedShortId || ctx.rawConfig;
    const path = (config ? '/' + encodeURIComponent(config) : '')
      + '/subtitles/' + type + '/' + encodeURIComponent(targetId).replace(/%3A/gi, ':') + '.json?bgq=1&download=1';
    const r = await axios.get('http://127.0.0.1:' + PORT + path, {
      headers: { 'x-forwarded-host': ctx.host || ('127.0.0.1:' + PORT), 'x-forwarded-proto': ctx.proto || 'https' },
      timeout: LIST_TIMEOUT_MS, validateStatus: () => true
    });
    let data = r.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = null; } }
    return (r.status === 200 && data && Array.isArray(data.subtitles)) ? data.subtitles : null;
  }

  async function onGetCmd(chatId, arg, videoStem, onSeriesId) {
    const send = (text, markup) => H.tg('sendMessage', { chat_id: chatId, text, reply_markup: markup, disable_web_page_preview: true });
    try {
      const rq = arg ? H.parseRequest(arg) : null;
      if (!rq) {
        if (arg && !/^tt\d/i.test(arg)) return pack.start(chatId, arg);
        let ex = '/get tt33043892 2 1';
        if (!arg) {
          try {
            const l = await H.loadLast();
            const lq = l && l.targetId ? H.parseRequest(String(l.targetId).replace(/:/g, ' ')) : null;
            if (lq) ex = '/get ' + lq.imdb + (lq.season ? ' ' + lq.season + ' ' + lq.episode : '');
          } catch (e) {}
        }
        await send([rtl(arg ? 'ما فهمت رقم العمل. اكتب الأمر هيج:' : 'اكتب /get ثم رقم العمل والموسم والحلقة، مثلاً:'), latin(ex)].join('\n'), { inline_keyboard: [[{ text: '📦 تحميل بكج مسلسل', callback_data: 'pk:start' }], [{ text: '📥 تحميل حلقات/أفلام', callback_data: 'pk:episode' }]] });
        return;
      }
      if (!rq.season && await H.getMeta(rq.imdb)) return onSeriesId ? onSeriesId() : pack.start(chatId, rq.imdb);
      const library = require('../core/core').externalTracks;
      let ids = [rq.targetId];
      try { ids = await H.idsOf(rq.targetId); } catch {}
      const privateTracks = await library.list({ target: { $in: ids } }).catch(() => []);
      if (privateTracks.length) {
        const key = videoStem && rememberGet({ videoStem, items: privateTracks.map(t => ({ privateId: t._id })) });
        await send('📁 ترجماتي الخارجية', { inline_keyboard: privateTracks.map((t,i) => [
          {text:t.name, style:trackStyle(t.value?.ext, t.value?.ai), callback_data:key ? 'gt:'+key+':'+i : 'ex:download:'+t._id},
          {text:'إدارة', style:trackStyle(t.value?.ext, t.value?.ai), callback_data:'ex:manage:'+t._id}
        ]) });
      }
      const isEp = !!rq.season;
      const type = isEp ? 'series' : 'movie';
      const title = notify && notify.titleOf ? await notify.titleOf(rq.targetId, type) : null;
      if (!title) { await send(rtl('❌ ما لقيت عمل بهذا الرقم ') + latin(rq.imdb)); return; }
      if (!H.getCtx()) await H.loadCtx();
      if (!H.getCtx()) {
        await send([rtl('🎬 ' + latin(title) + ' ' + latin('(' + rq.imdb + ')')),
          rtl('ما عندي إعداداتك بالذاكرة (السيرفر تو اشتغل).'),
          rtl('افتح أي حلقة من Nuvio مرة وحدة وبعدها ارجع.')].join('\n'));
        return;
      }
      const wait = await send(rtl('🔎 جاري جلب القائمة لـ ' + latin(title) + '... (قد ياخذ حتى دقيقة)'));
      const subs = await fetchList(type, rq.targetId);
      const mid = wait && wait.message_id;
      const finish = (text, markup) => mid
        ? H.tg('editMessageText', { chat_id: chatId, message_id: mid, text, reply_markup: markup, disable_web_page_preview: true })
        : send(text, markup);
      const head = [rtl('📥 ' + 'تحميل الترجمات'), rtl('🎬 ' + latin(title) + ' ' + latin('(' + rq.imdb + ')'))];
      if (isEp) {
        let ep = null;
        try { ep = notify && notify.describeEpisode ? await notify.describeEpisode(rq.targetId) : null; } catch (e) { ep = null; }
        head.push(rtl('📺 ' + ((ep && ep.text) || ('الموسم ' + rq.season + ' الحلقة ' + rq.episode))));
      }
      const show = require('../core/core').settings.get('show_ai_always');
      const extended = require('../sources/subdl-extended');
      const items = classify(subs).filter(x => x.kind !== 'ai' || x.ready || extended.parseRef(x.srcUrl) || show);
      const foundAi = await aiJobs.discover(db, ids).catch(() => null);
      if (foundAi?.length) {
        const available = await db.existingDocKeys('job', foundAi.map(d => d.key));
        const shownKeys = new Set(items.filter(x => x.kind === 'ai' && x.ready).map(x => aiJobs.fromPath(x.path)?.key));
        const scope = foundAi.some(d => extended.parseRef(d.url)) ? await extended.ownerScope(H.getCtx?.()?.extendedShortId).catch(() => '') : '';
        for (const d of foundAi) {
          const ref = extended.parseRef(d.url);
          if ((ref && ref.scope !== scope) || !available?.has(d.key) || shownKeys.has(d.key)) continue;
          items.push({ kind: 'ai', ready: true, number: d.n, ext: d.ext, id: 'AI-' + d.ext + '-' + d.n,
            site: d.site, sourceLang: d.pinLang, sourceId: aiJobs.digest(d.key).slice(0, 6), jobKey: d.key });
        }
      }
      if (!subs && !items.length) { await finish(head.concat(rtl('⚠️ تعذر جلب القائمة، جرّب بعد شوي.')).join('\n')); return; }
      if (!items.length) { await finish(head.concat(rtl('ما لقيت تراكات لهذا العمل.')).join('\n')); return; }
      const g = { targetId: rq.targetId, title, videoStem, slug: slugTitle(title, rq.imdb), items, ids };
      const h = rememberGet(g);
      head.push(rtl('✅ جاهز للتحميل   ⌛ يحتاج تجهيز (الضغطة تبدأ التجهيز)   🔗 رابط'));
      await finish(head.join('\n'), keyboardOf(h, g));
    } catch (e) {
      H.logErr('خطأ بأمر /get', e);
      try { await send(rtl('⚠️ صار خطأ أثناء جلب القائمة، جرّب مرة ثانية.')); } catch (e2) {}
    }
  }

  async function sendDoc(chatId, name, buf, caption) {
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('document', new Blob([buf], { type: 'application/octet-stream' }), name);
    if (caption) fd.append('caption', String(caption).slice(0, 1000));
    const r = await fetch(API + TG_TOKEN + '/sendDocument', { method: 'POST', body: fd, signal: AbortSignal.timeout(buf.length > MAX_FILE_BYTES ? 120000 : 30000) });
    if (!r.ok) {
      let d = '';
      try { d = (await r.json()).description || ''; } catch (e) {}
      throw new Error(H.scrub('sendDocument HTTP ' + r.status + (d ? ' | ' + d : '')));
    }
  }

  const dispName = res => {
    const cd = String((res.headers && res.headers['content-disposition']) || '');
    const m = /filename="?([^";]+)"?/i.exec(cd);
    return m ? m[1] : '';
  };

  async function onGetCallback(cq) {
    const m = /^gt:([0-9a-f]{8}):(\d+|-)$/.exec(String(cq.data || ''));
    if (!m) return;
    if (m[2] === NOOP) { await H.answerCb(cq); return; }
    const g = gets.get(m[1]);
    const it = g && g.items[+m[2]];
    if (!it) { await H.answerCb(cq, 'انتهت صلاحية القائمة، اكتب /get من جديد'); return; }
    const chatId = cq.message && cq.message.chat && cq.message.chat.id;
    if (it.jobKey && it.kind === 'ai') {
      const doc = await db.loadDoc('job', it.jobKey);
      if (!doc?.content) return H.answerCb(cq, 'هذا التراك لم يعد محفوظاً.');
      return deliver(cq, chatId, g, it, Buffer.from(doc.content));
    }
    if (it.privateId) {
      const track = await require('../core/core').externalTracks.get(it.privateId);
      if (!track?.value?.content) return H.answerCb(cq, 'التراك غير متوفر');
      await H.answerCb(cq, 'جاري الإرسال 📥');
      return sendDoc(chatId, g.videoStem + '.' + track.value.ext, applySubtitleFixes(Buffer.from(track.value.content), {
        stage: 'download', mode: 'download', channel: 'get', format: track.value.ext, kind: 'external', targetId: g.targetId
      }));
    }
    if (!H.getCtx()) await H.loadCtx();
    const ctx = H.getCtx();
    if (!ctx) { await H.answerCb(cq, 'افتح حلقة من Nuvio مرة وحدة أول'); return; }
    const tag = it.ext.toUpperCase() + ' تراك ' + it.number;
    try {
      const res = await axios.get('http://127.0.0.1:' + PORT + it.path + (it.kind === 'raw' ? '&prefetch=1' : '&nopf=1'), {
        headers: { 'x-forwarded-host': ctx.host || ('127.0.0.1:' + PORT), 'x-forwarded-proto': ctx.proto || 'https' },
        timeout: FILE_TIMEOUT_MS, validateStatus: () => true, responseType: 'arraybuffer', maxRedirects: 0
      });
      const fname = dispName(res);
      if (it.kind !== 'raw') {
        if (/^Trans-Track/i.test(fname) && res.status === 200) {
          await deliver(cq, chatId, g, it, Buffer.from(res.data));
          if (!it.ready) {
            it.ready = true;
            H.tg('editMessageReplyMarkup', { chat_id: chatId, message_id: cq.message.message_id, reply_markup: keyboardOf(m[1], g) }).catch(() => {});
          }
          return;
        }
        if (/^Trans-Partial/i.test(fname)) {
          await H.answerCb(cq, 'التراك غير مكتمل. استخدم «أكمل الناقص فقط» من الإشعار.');
          return;
        }
        if (/^Trans-Failed/i.test(fname)) {
          await H.answerCb(cq, 'هذا التراك فشل قبل، اضغط مرة ثانية لإعادة المحاولة');
          return;
        }
        console.log('[طلب يدوي] ' + g.targetId + ' ' + tag + ': بدأ التجهيز (من /get)');
        await H.answerCb(cq, (it.kind === 'ai' ? 'بدأت ترجمة ' : 'بدأ تصحيح ') + tag + ' ⌛');
        return;
      }
      if (res.status === 200 && res.data && res.data.length) {
        await deliver(cq, chatId, g, it, Buffer.from(res.data));
        return;
      }
      await sendLink(cq, chatId, g, it, res);
    } catch (e) {
      H.logErr('خطأ بتحميل تراك /get', e);
      await H.answerCb(cq, 'تعذر التحميل، جرّب مرة ثانية');
    }
  }

  async function deliver(cq, chatId, g, it, buf) {
    buf = applySubtitleFixes(buf, { stage: 'download', mode: 'download', channel: 'get',
      format: it.ext, kind: it.kind, targetId: g.targetId, trackNum: it.track ?? it.number });
    if (buf.length > MAX_FILE_BYTES) { await H.answerCb(cq, 'الملف كبير جداً'); return; }
    await H.answerCb(cq, 'جاري الإرسال 📥');
    const name = g.videoStem ? g.videoStem + '.' + it.ext : fileNameOf(g.slug, g.targetId, it.site, it.ext);
    const caption = it.id + (it.rel ? ' · ' + it.rel : '');
    await sendDoc(chatId, name, buf, caption);
  }

  async function sendLink(cq, chatId, g, it, res) {
    const loc = String((res.headers && res.headers.location) || '');
    const link = /^https?:\/\//i.test(loc) ? loc : it.srcUrl;
    await H.answerCb(cq, 'السيرفر ما يقدر ينزله، أرسلت لك الرابط');
    const lines = [rtl('🔗 ' + latin(it.id) + ' — السيرفر ما يقدر ينزل هذا التراك، افتح الرابط من جهازك:')];
    if (link) lines.push(link);
    if (it.rel) lines.push(latin(it.rel));
    await H.tg('sendMessage', { chat_id: chatId, text: lines.join('\n'), disable_web_page_preview: true });
  }

  const SITE_LABELS = { subdl: 'subdl', [TSUBDL]: TSUBDL_LABEL, subsource: 'subsource', os_legacy: 'opensubtitles.org', os_mirror: 'opensubtitles', opensubtitles: 'opensubtitles', oscom: 'opensubtitles.com', wyzie: 'wyzie' };

  async function onDlCallback(cq) {
    const m = /^dl:([sa]):(\d+):(.+)$/.exec(String(cq.data || ''));
    if (!m) return;
    const ext = m[1] === 'a' ? 'ass' : 'srt';
    const label = ext === 'ass' ? 'ARA-ASS' : 'ARA-SRT';
    const track = +m[2];
    const targetId = m[3];
    const chatId = cq.message && cq.message.chat && cq.message.chat.id;
    try {
      const doc = await H.withTimeout(db.loadDoc('job', trackKey(label, targetId, track)), STEP_TIMEOUT_MS);
      if (!doc || !doc.content) { await H.answerCb(cq, 'هذا التراك غير محفوظ (انمسح أو ما اكتمل)'); return; }
      const buf = applySubtitleFixes(Buffer.from(await renderStoredAra(String(doc.content), ext, targetId, doc.ara, trackKey(label, targetId, track), { mode: 'download', channel: 'notification', trackNum: track }), 'utf8'), {
        stage: 'download', mode: 'download', channel: 'notification', format: ext, kind: 'ara', targetId, trackNum: track
      });
      if (buf.length > MAX_FILE_BYTES) { await H.answerCb(cq, 'الملف كبير جداً'); return; }
      let site = '';
      let rel = '';
      try {
        const pins = await H.withTimeout(db.loadDoc('job', 'corr_pins_' + targetId + TRACKS_TAG), STEP_TIMEOUT_MS);
        const it = pins && Array.isArray(pins[ext]) ? pins[ext][track - 1] : null;
        if (it) {
          const raw = it._site || it._source || '';
          site = SITE_LABELS[sourceId(raw)] || raw;
          rel = String(it.name || '').trim();
        }
      } catch (e) {}
      const imdb = String(targetId).split(':')[0];
      const isMovie = /^tt\d+$/.test(targetId);
      let title = null;
      try { title = notify && notify.titleOf ? await notify.titleOf(targetId, isMovie ? 'movie' : 'series') : null; } catch (e) { title = null; }
      await H.answerCb(cq, 'جاري الإرسال 📥');
      const name = fileNameOf(slugTitle(title, imdb), targetId, site, ext);
      const caption = 'trans-' + (site || 'sub') + '-ara-' + ext + '-' + track + (rel ? ' · ' + rel : '');
      await sendDoc(chatId, name, buf, caption);
    } catch (e) {
      H.logErr('خطأ بزر التحميل', e);
      await H.answerCb(cq, 'تعذر التحميل، جرّب مرة ثانية');
    }
  }

  return { sendDoc, pack, init, getCmd, onGetCmd, onGetCallback, onDlCallback, classify, keyboardOf, slugTitle, fileNameOf, gets };
})();

const external = (() => {
  const lib = require('../core/core').externalTracks;
  const db = require('../core/core').database;
  const iconv = require('iconv-lite');
  const { applyPins, applyNameExclusions, bookKey, makeBook, buildNameBook, mergeSeriesNames, markSplitNames, restoreWholeVoice, isolateNamePrefixes, restoreNestedVoice } = require('../ai/name-book');
  const corrector = require('../ai/corrector');
  const { readingTiming } = corrector;
  const { shared } = require('../ai/ai');
  const settings = require('../core/core').settings;
  const LIMIT = 2 * 1024 * 1024;
  const timing = /^(?:(?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*(?:(?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})(?:\s|$)/;
  function parse(bytes, filename, maxBytes = LIMIT) {
    if (!bytes.length || bytes.length > maxBytes) throw new Error('حجم ملف الترجمة المقبول لحد 2 ميغابايت');
    let text;
    if (bytes[0] === 255 && bytes[1] === 254) text = iconv.decode(bytes, 'utf16-le');
    else if (bytes[0] === 254 && bytes[1] === 255) text = iconv.decode(bytes, 'utf16-be');
    else {
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { text = iconv.decode(bytes, 'windows-1256'); }
    }
    text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (/[\x00-\x08\x0e-\x1f]/.test(text) || /^\s*(?:<!doctype|<html|<\?xml|<head|<body)/i.test(text)) throw new Error('الرابط أو الملف ما يحتوي ترجمة نصية. ارفق الملف بنفس الطلب');
    const lines = text.split('\n');
    const ass = /^\[Events\]\s*$/im.test(text);
    const vtt = /^WEBVTT(?:\s|$)/.test(text);
    const timed = lines.some(l => timing.test(l.trim()));
    const ext = ass ? (/^\[V4 Styles\]/im.test(text) ? 'ssa' : 'ass') : vtt ? 'vtt' : timed ? 'srt' : 'txt';
    if (ext === 'txt' && !/\.txt$/i.test(filename)) throw new Error('تعذر تمييز صيغة الترجمة. للنص بدون توقيت ارفق ملف TXT');
    const cues = [], slots = [], events = [], groups = [];
    let count = 0, section = '', binding = null;
    function line(i, start, end, prefix = '') {
      const parts = lines[i].slice(prefix.length).split(/(\{[^}\n]*\}|<[^>\n]+>|\\[Nnh])/g);
      const slot = { i, prefix, parts, indexes: [] };
      parts.forEach((part,j) => {
        if (j % 2 || !/\p{L}/u.test(part)) return;
        slot.indexes.push([j,cues.length]);
        cues.push({ text: part, start, end });
      });
      slots.push(slot);
      if (parts.length > 1 && indexes_n(slot) > 1 && parts.every((p, j) => j % 2 === 0 || /^\\[Nn]$/.test(p))) groups.push([slot.indexes[0][1], slot.indexes.at(-1)[1]]);
      return parts.length > 1;
    }
    const indexes_n = slot => slot.indexes.length;
    for (let i=0; i<lines.length; i++) {
      const l = lines[i];
      if (ass) {
        if (/^\s*\[/.test(l)) { section = l.trim().toLowerCase(); binding = null; }
        if (section !== '[events]') continue;
        if (/^Format:/i.test(l)) binding = l.slice(l.indexOf(':')+1).toLowerCase().split(',').map(x=>x.trim());
        if (!/^Dialogue:/i.test(l)) continue;
        const fields = binding || ['layer','start','end','style','name','marginl','marginr','marginv','effect','text'];
        if (fields.at(-1) !== 'text') throw new Error('تنسيق أعمدة ASS غير مدعوم');
        let pos = 0;
        for (let n=1;n<fields.length;n++) { pos = l.indexOf(',',pos)+1; if (!pos) throw new Error('سطر ASS غير مكتمل'); }
        count++;
        if (!/\{[^}]*\\p[1-9]/.test(l.slice(pos))) {
          if (line(i,l.split(',')[fields.indexOf('start')],l.split(',')[fields.indexOf('end')],l.slice(0,pos))) {
            events.push({ first:i, last:i, pos, split: /\\[Nn]/.test(l.slice(pos)) });
          }
        }
      } else if (ext === 'txt') {
        if (l.trim()) { count++; line(i,'',''); }
      } else if (vtt && /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(l)) {
        while (i+1 < lines.length && lines[i+1].trim()) i++;
      } else if (timing.test(l.trim())) {
        count++;
        const [start,end] = l.trim().split(/\s*-->\s*/);
        const first = i + 1, c0 = cues.length, g0 = groups.length;
        let fragmented = false;
        while (i+1 < lines.length && lines[i+1].trim()) {
          if (line(++i,start,end.split(/\s/)[0])) fragmented = true;
        }
        if (ext === 'srt' && !fragmented && first < i && cues.length - c0 === i - first + 1) groups.push([c0, cues.length - 1]);
        if (ext === 'srt' && (first < i || fragmented)) events.push({ first, last:i, pos:0, split:first < i });
      }
    }
    if (!count || !cues.length) throw new Error('ما لقيت حوار قابل للقراءة في الملف');
    const sample = cues.map(c=>c.text).join(' ');
    const letters = sample.match(/\p{L}/gu)?.length || 1;
    const ratio = (sample.match(/\p{Script=Arabic}/gu)?.length || 0)/letters;
    return { text, ext, count, cues, groups, language: ratio > .75 && !/[پچژگ]/.test(sample) ? 'ara' : ratio < .1 ? 'foreign' : 'unknown',
      render(texts, markEvent) {
        if (texts.length !== cues.length) throw new Error('عدد المقاطع الناتجة غير مطابق');
        const output = [...lines];
        for (const { i, prefix, parts, indexes } of slots) {
          const next = [...parts];
          for (const [j,k] of indexes) {
            if (!texts[k]?.trim()) throw new Error('التصحيح رجّع مقطع فارغ');
            next[j] = parts[j].match(/^\s*/)[0] + texts[k].trim().replace(/[\r\n]+/g,' ') + parts[j].match(/\s*$/)[0];
          }
          output[i] = prefix + next.join('');
        }
        if (markEvent) for (const { first, last, pos, split } of events) {
          const original = lines.slice(first, last + 1).join('\n').slice(pos);
          const corrected = output.slice(first, last + 1).join('\n').slice(pos);
          const marked = markEvent(original, corrected, split);
          if (marked !== corrected) {
            const replacements = marked.split('\n');
            replacements[0] = lines[first].slice(0, pos) + replacements[0];
            output.splice(first, last - first + 1, ...replacements);
          }
        }
        const result = output.join('\n');
        if (Buffer.byteLength(result) > LIMIT * 2) throw new Error('التراك الناتج تجاوز حجم التخزين');
        if (parse(Buffer.from(result), 'output.'+ext, LIMIT * 2).count !== count) throw new Error('تعذر التحقق من التوقيتات');
        return result;
      }
    };
  }

  async function processSub(parsed, mode, cfg, target, signature, pins, readingRecord) {
    if (mode === 'raw') return parsed.text;
    let reading;
    if (mode === 'correct' && parsed.ext === 'srt') {
      try { reading = await readingTiming.planReadingAsync(parsed.text); } catch {  }
    }
    let cues = parsed.cues;
    if (mode === 'marks') {
      let book = makeBook(new Map());
      if (cfg.keys?.length) {
        const detected = await buildNameBook(cues.map(c=>c.text),cfg.keys,cfg.namesModel,shared);
        if (!detected || detected.complete === false) throw new Error('تعذّر استخراج الأسماء من الملف. جرّب مرة ثانية');
        book = detected;
      }
      if (target) {
        const memory = await db.loadMap('names','ARB2_snames_'+target.split(':')[0]);
        if (memory.has(1)) mergeSeriesNames(book, JSON.parse(memory.get(1)), target, false);
      }
      applyPins(book, pins);
      if (!book.map.size && !cfg.keys?.length && !pins?.blocked?.length) throw new Error('أضف مفتاح Gemini لاستخراج الأسماء أو ثبّت أسماء العمل بأمر /names');
      const blocked = new Set((pins?.blocked || []).map(bookKey));
      return parsed.render(cues.map(c => {
          const nested = restoreNestedVoice(c.text, c.text, book, blocked, { quotedNames: true });
          return nested !== c.text ? nested : applyNameExclusions(c.text, isolateNamePrefixes(c.text, book.apply(c.text), book, blocked), blocked);
        }),
        (original, corrected, split) => {
          const bare = s => s.replace(/[ \t]*\[[^\[\]\n]*\]/g, '');
          if (original !== corrected && original.includes('"') && /[<{]/.test(original) &&
              corrector.quoteHint(original) === 'whole' &&
              (restoreWholeVoice(original, corrected, book) === original ||
                /\[/.test(original) && restoreWholeVoice(bare(original), bare(corrected), book) === bare(original)) &&
              (!blocked.size || applyNameExclusions(original, original, blocked) === original)) return original;
          if (split) {
            const sep = /(\\[Nn]|\n)/, hint = corrector.quoteHint(original);
            const sourceParts = original.split(sep), parts = corrected.split(sep);
            const sourceLines = sourceParts.filter((_, k) => k % 2 === 0), lines = parts.filter((_, k) => k % 2 === 0);
            if (Array.isArray(hint) && hint.includes('whole') && !hint.some(h => h && h !== 'whole') &&
                sourceLines.length === hint.length && lines.length === hint.length &&
                sourceLines.every(s => /^-\s/.test(s)) && lines.every(s => /^-\s/.test(s))) {
              const restored = lines.map((l, n) => hint[n] === 'whole' ? restoreWholeVoice(sourceLines[n], l, book, true) : l);
              corrected = parts.map((p, k) => k % 2 ? p : restored[k / 2]).join('');
            }
          }
          return split ? markSplitNames(original, original, corrected, book.map, blocked, book.wordLimit()) : corrected;
        });
    }
    const keys = cfg.keys || [];
    const cache = (target || 'external') + '|external-' + signature;
    if (mode === 'translate') {
      if (!keys.length) throw new Error('أضف مفتاح Gemini في إعدادات الإضافة المربوطة');
      const cast = await shared.resolveCastPromptBlock(target, null, cfg.tmdbKey);
      const tr = await shared.translateAllCues(cues, keys, cfg.translationModel, 4, cache+'-translation', cast, '', true);
      if (tr.missing) throw new Error('بقت مقاطع بدون ترجمة. أعد المحاولة حتى يكتمل الملف');
      cues = cues.map((c,i)=>({ ...c,text:tr.texts[i] }));
    }
    if (!keys.length && !(corrector.isMistralModel(cfg.model) && corrector.mistralAvailable(keys))) throw new Error('إعدادات المصحح تحتاج مفتاح صالح');
    const units = [], spans = [];
    for (let k = 0; k < cues.length; k++) {
      const g = (parsed.groups || []).find(([a]) => a === k);
      if (g) { units.push({ ...cues[k], text: cues.slice(g[0], g[1] + 1).map(c => c.text).join('\\N') }); spans.push(g); k = g[1]; }
      else { units.push(cues[k]); spans.push([k, k]); }
    }
    const correctionOpts = { namesModel:cfg.namesModel, externalPins:pins, correctionKeyWork:{} };
    const output = await corrector.correctAllCues(units, keys, cfg.model, cache, correctionOpts);
    if (output.missing) throw new Error('التصحيح بعده ناقص. أعد المحاولة حتى يكتمل');
    const texts = [], redo = [];
    spans.forEach(([a, b], u) => {
      if (a === b) { texts[a] = output.texts[u]; return; }
      const parts = String(output.texts[u]).split(/\r?\n|\\[Nn]/);
      if (parts.length === b - a + 1) parts.forEach((p, k) => { texts[a + k] = p; });
      else redo.push([a, b]);
    });
    if (redo.length) {
      const lines = redo.flatMap(([a, b]) => cues.slice(a, b + 1));
      const again = await corrector.correctAllCues(lines, keys, cfg.model, cache + '-lines', correctionOpts);
      if (again.missing) throw new Error('التصحيح بعده ناقص. أعد المحاولة حتى يكتمل');
      let n = 0;
      for (const [a, b] of redo) for (let k = a; k <= b; k++) texts[k] = again.texts[n++];
    }
    const rendered = parsed.render(texts);
    if (!reading) return rendered;
    try {
      const result = readingTiming.applyReading(rendered, reading);
      if (readingRecord && result.readingTiming) readingRecord.readingTiming = result.readingTiming;
      readingTiming.logReading(result.stats);
      return result.content;
    } catch { return rendered; }
  }

  let H;
  const active = new Set();
  const waiting = new Map();
  const targetRe = /\b(tt\d{5,10})(?:(?:\s*:\s*|\s+)(\d{1,3})(?:\s*:\s*|\s+)(\d{1,4}))?\b/i;
  const extRe = /\.(?:srt|ass|ssa|vtt|txt)$/i;
  const rows = (id, choices, ext, ai = false) => choices.map(([text, action]) => [{ text, style: trackStyle(ext, ai || action === 'translate'), callback_data: 'ex:'+action+':'+id }]);
  const say = (chat,text,keyboard) => H.tg('sendMessage',{chat_id:chat,text,disable_web_page_preview:true,...(keyboard ? {reply_markup:{inline_keyboard:keyboard}} : {})});
  const drafts = () => lib.collection('externalDrafts');
  async function draft(id) { return (await drafts()).findOne({_id:id,owner:lib.owner}); }
  async function update(d,fields) {
    Object.assign(d,fields);
    await (await drafts()).updateOne({_id:d._id,owner:lib.owner},{$set:fields});
  }
  async function targetInfo(d,input) {
    const m = targetRe.exec(input);
    if (!m) throw new Error('اكتب معرّف IMDb للفيلم أو رقم المسلسل والموسم والحلقة');
    const imdb = m[1].toLowerCase();
    const season = +m[2], episode = +m[3];
    const inferred = /(?:^|[^a-z0-9])(?:s(\d+)[ ._-]*e(\d+)|(\d+)x(\d+))/i.exec(d.source.name);
    const guess = inferred && [imdb, +(inferred[1]||inferred[3]), +(inferred[2]||inferred[4])].join(':');
    if (m[2] && episode > 0) {
      const explicit = [imdb,season,episode].join(':');
      return update(d,{ target:explicit, alternatives:guess && explicit !== guess ? [explicit,guess] : [], explicit:true });
    }
    const meta = await H.getMeta(imdb);
    if (meta || guess) return update(d,{target:null, alternatives:guess ? [guess] : [], series:imdb,explicit:false});
    if (!await H.titleOf(imdb,'movie')) return update(d,{target:null,series:imdb,alternatives:[imdb]});
    return update(d,{target:imdb,alternatives:[],explicit:true});
  }

  async function card(chat,d) {
    waiting.set(chat,{id:d._id,action:'target'});
    if (!d.source) return say(chat,'ارفق ملف الترجمة أو ابعث رابط مباشر.');
    if (d.alternatives?.length) return say(chat,'الملف: '+d.source.name+'\nأكّد المعرّف، أو اكتب معرّف العمل والموسم والحلقة',rows(d._id,d.alternatives.map((t,i)=>[t,'choice'+i])));
    if (d.series && !d.target && !d.fileOnly) return say(chat,'اكتب رقم الموسم والحلقة، مثلاً '+d.series+':15:1',rows(d._id,[['رجّعها كملف فقط','file']]));
    if (!d.target && !d.fileOnly) return say(chat,'وصل الملف. اكتب معرّف الفيلم أو المسلسل والحلقة، أو اختَر معالجة الملف وحده.',rows(d._id,[['رجّعها كملف فقط','file']]));
    if (d.attachReady && d.target) {
      waiting.delete(chat);
      if (!await lib.binding()) throw new Error('اربط المكتبة أولاً بأمر /external');
      const track=await lib.get(d.parent);
      if (!track || track.rev!==d.parentRev) throw new Error('التراك تغيّر');
      await lib.change(track,{target:d.target,series:d.target.split(':')[0],signature:null});
      await update(d,{completed:track._id});
      return await management(chat,track._id);
    }
    waiting.delete(chat);
    if (!d.lang || d.lang === 'unknown') return say(chat,'حدّد لغة الحوار\n'+d.sample,rows(d._id,[['عربي','ar'],['لغة أجنبية','foreign']]));
    if (d.parent && !d.replaceMode) {
      const current = await lib.get(d.parent);
      if (current && (current.value.ext !== d.ext || current.target !== (d.target || null))) {
        return say(chat,'العمل أو الصيغة يختلف عن التراك السابق. تگدر تضيفه كتراك مستقل.',rows(d._id,[['أضف نسخة ثانية','new']]));
      }
    }
    if (d.parent && !d.replaceMode) return say(chat,'تريد تحديث نفس التراك لو إضافة نسخة ثانية؟',rows(d._id,[['حدّث نفس التراك','replace'],['أضف نسخة ثانية','new']]));
    const caption = d.target ? (await H.titleOf(d.target,d.target.includes(':')?'series':'movie') || '') + ' '+d.target : (d.contextTarget ? 'ملف فقط · '+d.contextTarget : 'ملف فقط');
    const choices = [[d.target?'📺 أضفها مثل ما هي':'📥 الملف الأصلي','raw']];
    if (d.lang === 'ara') choices.push(['✨ تصحيح كامل','correct'],['« » تنصيص وأقواس فقط','marks']);
    else choices.push(['🌐 ترجمة للعربي وتصحيح','translate']);
    if (!d.target && d.ext !== 'txt') choices.push(['اربط بمعرّف','attach']);
    choices.push(['غيّر لغة الحوار','lang']);
    return say(chat,caption+'\n'+d.source.name+' · '+d.ext.toUpperCase()+' · '+d.count+' مقطع',rows(d._id,choices,d.ext));
  }

  async function libraryPage(chat,tracks,page) {
    const ordered = tracks.sort((a,b)=>a.name.localeCompare(b.name) || a._id.localeCompare(b._id));
    const start = page * 12;
    const keyboard = ordered.slice(start,start+12).map(t=>[{text:t.name+' · '+(t.target || 'ملف فقط'),style:trackStyle(t.value?.ext, t.value?.ai), callback_data:'ex:manage:'+t._id}]);
    const nav = [];
    if (page) nav.push({text:'السابق',callback_data:'ex:page:'+String(page-1)});
    if (ordered.length>start+12) nav.push({text:'التالي',callback_data:'ex:page:'+String(page+1)});
    if (nav.length) keyboard.push(nav);
    return say(chat,'📁 ترجماتي الخارجية',keyboard);
  }
  async function management(chat,id) {
    const t = await lib.get(id);
    if (!t) return say(chat,'التراك انشال من المكتبة.');
    const choices = [['📥 نزّل التراك','download'],['📄 نزّل الأصل','original'],['✏️ تسمية التراك','rename']];
    if (!t.target && t.value.ext !== 'txt') choices.push(['📺 اربط بعمل','link']);
    if (t.previous) choices.push(['↩ رجّع النسخة السابقة','undo'+t.rev]);
    choices.push(['احذف من مكتبتي','remove'+t.rev]);
    return say(chat,'✅ '+t.name+' · '+(t.target || 'ملف فقط')+'\nتگدر ترد على هالرسالة بملف أو رابط لتحديث التراك.',rows(id,choices,t.value.ext,t.value.ai));
  }

  async function processDraft(chat,d,mode,force) {
    if (d.completed) return management(chat,d.completed);
    if (d.alternatives?.length || (!d.target && !d.fileOnly) || !d.lang || d.lang==='unknown' ||
        (d.parent && !d.replaceMode)) return card(chat,d);
    if ((mode==='translate' && d.lang==='ara') || (['correct','marks'].includes(mode) && d.lang!=='ara')) return card(chat,d);
    let cfg = {};
    const binding = await lib.binding();
    if (binding) {
      const link = await db.loadLink(binding.link);
      if (!link.value) throw new Error('تعذرت قراءة إعدادات الإضافة المربوطة');
      cfg = JSON.parse(link.value);
    }
    if ((d.target || ['correct','translate'].includes(mode)) && !binding)
      return say(chat,'اربط نسخة Nuvio الخاصة بيك مرة واحدة. ابعث /external وبعده رابط تثبيت إضافتك، ثم اضغط خيار الملف مرة ثانية.');
    const contextTarget = d.target || d.contextTarget || null;
    const pinResult = contextTarget ? await db.loadPins(contextTarget.split(':')[0]) : { ok:true };
    if (mode !== 'raw' && !pinResult.ok) throw new Error('تعذرت قراءة قواعد الأسماء. أعد المحاولة');
    const pins = pinResult.value || {};
    const model = corrector.selectCorrectorModel(cfg.model,settings.get('corrector_model'),'');
    const translationModel = corrector.geminiModelFor(corrector.isMistralModel(cfg.model) ? cfg.translationModel : cfg.model);
    const signature = lib.digest(JSON.stringify([contextTarget,d.source.hash,d.lang, mode, mode==='raw'?null:[corrector.CORRECTOR_REV,model,translationModel,pins]]));
    const prior = d.replaceMode==='replace' && await lib.get(d.parent);
    if (d.replaceMode==='replace' && (!prior || prior.rev !== d.parentRev)) throw new Error('التراك تغيّر. ردّ على رسالته وأرسل التحديث من جديد');
    if (prior && (prior.target !== (d.target || null) || prior.value.ext !== d.ext)) throw new Error('التحديث لازم يكون لنفس العمل. اختَر إضافة نسخة ثانية');
    const same = (await lib.list({ signature,target:d.target || null }))[0];
    if (same && (!prior || prior._id===same._id) && !force) {
      await update(d,{reuse:same._id,reuseSignature:signature,mode});
      return say(chat,'سبق وجهزت نفس الملف لنفس العمل والخيارات.',rows(d._id,[['استخدم النسخة الجاهزة','reuse'],['جهّز نسخة مستقلة','copy']],d.ext,mode==='translate'));
    }
    const parsed = parse(await lib.original(d.source),d.source.name);
    if (parsed.ext==='txt' && d.target) throw new Error('النص بدون توقيت. اختَر معالجة كملف فقط');
    await say(chat,'⏳ جاري تجهيز '+d.name);
    const readingRecord = {};
    const content = await processSub(parsed,mode,{ ...cfg,model,translationModel,namesModel:corrector.geminiModelFor(model) },contextTarget,signature,pins,readingRecord);
    const value = { content,...readingRecord,ext:parsed.ext,ai:mode==='translate',lang:mode==='raw' && d.lang!=='ara' ? 'und':'ara' };
    const id = await lib.save({...d,signature},value,prior);
    await update(d,{ completed:id });
    if (!d.target) {
      if (mode === 'raw') await H.sendDoc(chat,d.source.name,await lib.original(d.source));
      else await H.sendDoc(chat,d.name+'.'+value.ext,applySubtitleFixes(Buffer.from(content), {
        stage: 'download', mode: 'download', channel: 'file', format: value.ext, kind: 'external', targetId: d.target
      }));
    }
    return management(chat,id);
  }

  function replyId(msg) {
    return msg?.reply_markup?.inline_keyboard?.flat().map(b=>/^ex:[^:]+:([a-f0-9]{24})$/.exec(b.callback_data || '')?.[1]).find(Boolean);
  }
  async function ingest(chat,msg,text,document,url) {
    const parentId = replyId(msg.reply_to_message);
    const parent = parentId && await lib.get(parentId);
    const pending = !parent && (parentId || ['retry','upload'].includes(waiting.get(chat)?.action) && waiting.get(chat).id);
    const earlier = pending && await draft(pending);
    let filename = document?.file_name || 'subtitle';
    if (!document && url) {
      try { filename = decodeURIComponent(new URL(url).pathname.split('/').pop()) || filename; } catch {}
    }
    filename = filename.split(/[\\/]/).pop().replace(/[\x00-\x1f]/g,'').slice(0,160) || 'subtitle';
    const d = { _id:lib.token(),owner:lib.owner, name:filename.replace(/\.[^.]+$/,'').slice(0,80)||'ترجمتي الخاصة',
      target:parent?.target || earlier?.target || null,parent:parent?._id || null,parentRev:parent?.rev || 0 };
    let bytes;
    try {
      if (document?.file_size > LIMIT) throw new Error('big');
      bytes = document ? await H.tgDownload(document.file_id,LIMIT) : await shared.downloadSubtitleFile(url,{},20000,LIMIT,true);
      const parsed = parse(bytes,filename);
      Object.assign(d,{ lang:parsed.language,ext:parsed.ext,count:parsed.count,
        sample:parsed.cues.slice(0,2).map(c=>c.text.slice(0,120)).join('\n') });
    } catch (e) {
      if (document) throw new Error(e.message==='big'?'الحد 2 ميغابايت للملف': (/^[\u0600-\u06ff]/.test(e.message) ? e.message : 'تعذرت قراءة الملف. تأكد من الصيغة والحجم'));
      await (await drafts()).insertOne(d);
      const target = targetRe.exec(text.replace(url,''));
      if (target) await update(d,{target:target[0].trim().replace(/\s+/g,':')});
      waiting.set(chat,{id:d._id,action:'retry'});
      return say(chat,'تعذرت قراءة الرابط كملف ترجمة. ارفق الملف بنفس الطلب.',rows(d._id,[['أرسل ملف بديل','retry']]));
    }
    d.source = {name:filename,hash:await lib.blob(bytes)};
    await (await drafts()).insertOne(d);
    const target = targetRe.exec(url ? text.replace(url,'') : text);
    if (d.ext === 'txt') {
      const context = target || targetRe.exec(d.target || '');
      const contextTarget = context ? [context[1].toLowerCase(), ...context.slice(2).filter(Boolean).map(Number)].join(':') : null;
      await update(d,{fileOnly:true,target:null,parent:parent?.value.ext==='txt'?parent._id:null,contextTarget});
    }
    else if (target || d.target) await targetInfo(d,target?.[0] || d.target);
    return card(chat,d);
  }
  async function handle(chat,msg) {
    const text = String(msg.caption || msg.text || '').trim();
    if (/^\/external(?:@\w+)?(?:\s|$)/i.test(text)) {
      waiting.delete(chat);
      const link = text.split(/\s+/)[1];
      if (link && /^tt\d+$/i.test(link.split(':')[0])) {
        const m = targetRe.exec(text);
        if (!m) throw new Error('اكتب معرّف IMDb صالح');
        const target = [m[1].toLowerCase(),...m.slice(2).filter(Boolean).map(Number)].join(':');
        const d = {_id:lib.token(),owner:lib.owner,target};
        await (await drafts()).insertOne(d);
        waiting.set(chat,{id:d._id,action:'upload'});
        await say(chat,'ارفق الترجمة أو رابطها لـ '+target,rows(d._id,[['أرسل الترجمة','retry']]));
      } else if (link) {
        const m = /^(?:https?:\/\/[^/]+\/|stremio:\/\/[^/]+\/)?(x[\w-]{22})(?:\/manifest\.json)?\/?$/.exec(link);
        if (!m) throw new Error('ابعث رابط تثبيت الإضافة المنتهي بـ manifest.json');
        await lib.bind(m[1]);
        await say(chat,'✅ ربطت مكتبتك بنسخة Nuvio. ارجع لخيار الملف أو ارفق ترجمة.');
      } else {
        const tracks = await lib.list({});
        if (tracks.length) await libraryPage(chat,tracks,0);
        await say(chat,'ارفق الترجمة أو رابطها المباشر واكتب معرّف العمل بالتعليق. تگدر أيضاً تحوّل ملف وترد عليه بالمعرّف. لربط المكتبة مرة واحدة اكتب /external وبعده رابط تثبيت Nuvio AI Subs الخاص بيك.');
      }
      return true;
    }
    if (text.startsWith('/')) { waiting.delete(chat); return false; }
    const doc = msg.document || (!msg.document && targetRe.test(text) && msg.reply_to_message?.document);
    const url = text.match(/https?:\/\/[^\s<>]+/i)?.[0];
    if ((doc && extRe.test(doc.file_name||'')) || (!doc && url && (text===url || targetRe.test(text) || replyId(msg.reply_to_message)))) {
      await ingest(chat,msg,text,doc,url);return true;
    }
    const pending = waiting.get(chat);
    const id = replyId(msg.reply_to_message) || pending?.id;
    if (!id || !text) return false;
    if (pending?.id===id && pending.action==='rename') {
      const t = await lib.get(id);
      if (!t) return false;
      await lib.change(t,{name:text.slice(0,80)});
      waiting.delete(chat);await management(chat,id);return true;
    }
    if (!targetRe.test(text)) return false;
    if (pending?.id===id && pending.action==='link') {
      const t=await lib.get(id);
      if (!t) return false;
      const d={ _id:lib.token(),owner:lib.owner,name:t.name,source:t.source,ext:t.value.ext,lang:t.value.lang==='ara'?'ara':'foreign',
        parent:id,parentRev:t.rev,replaceMode:'replace',attachReady:true };
      await (await drafts()).insertOne(d);
      await targetInfo(d,text);await card(chat,d);return true;
    }
    const d=await draft(id);
    if (!d || d.completed) return false;
    await update(d,{fileOnly:false,series:null});
    await targetInfo(d,text);await card(chat,d);return true;
  }
  async function callback(cq) {
    const [,a,id]=cq.data.split(':');
    const chat=cq.message.chat.id;
    await H.answerCb(cq);
    if (a==='page' && /^\d{1,6}$/.test(id)) return libraryPage(chat,await lib.list({}),Number(id));
    if (!/^[a-f0-9]{24}$/.test(id) || active.has(id)) return;
    active.add(id);
    try {
      const t=await lib.get(id);
      if (t) {
        if (a==='original') return await H.sendDoc(chat,t.source.name,await lib.original(t.source));
        if (a==='download') return await H.sendDoc(chat,t.name+'.'+t.value.ext,applySubtitleFixes(Buffer.from(t.value.content), {
          stage: 'download', mode: 'download', channel: 'file', format: t.value.ext, kind: 'external', targetId: t.target
        }));
        if (a==='rename' || a==='link') {
          waiting.set(chat,{id,action:a});
          return await say(chat,a==='rename'?'اكتب الاسم الجديد للتراك':'اكتب معرّف الفيلم أو الحلقة');
        }
        if (a==='undo'+t.rev && t.previous) {
          await lib.change(t,t.previous,{previous:'',nameEdit:''});
          return await management(chat,id);
        }
        if (a==='remove'+t.rev) return await say(chat,'تشيل '+t.name+' من مكتبتك؟',rows(id,[['أكّد الحذف','delete'+t.rev]]));
        if (a==='delete'+t.rev) {
          const deleted=await (await lib.collection('externalTracks')).deleteOne({_id:id,owner:lib.owner,rev:t.rev});
          return await say(chat,deleted.deletedCount?'تم حذف التراك.':'تغيّرت النسخة. افتح التراك مرة ثانية.');
        }
        return await management(chat,id);
      }
      const d=await draft(id);
      if (!d) return await say(chat,'هذا الطلب انتهى، ارفق الملف من جديد.');
      if (d.completed) return await management(chat,d.completed);
      if (/^choice\d$/.test(a) && d.alternatives?.[+a.slice(6)]) await update(d,{target:d.alternatives[+a.slice(6)],alternatives:[]});
      else if (a==='file') await update(d,{target:null,fileOnly:true,series:null,parent:null,alternatives:[]});
      else if (a==='ar' || a==='foreign') await update(d,{lang:a==='ar'?'ara':'foreign'});
      else if (a==='lang') await update(d,{lang:'unknown'});
      else if (a==='attach') await update(d,{fileOnly:false});
      else if (a==='replace' || a==='new') await update(d,{replaceMode:a});
      else if (a==='retry') { waiting.set(chat,{id,action:'retry'});return await say(chat,'ارفق ملف الترجمة.'); }
      else if (a==='reuse' && d.reuse) {
        const ready = await lib.get(d.reuse);
        if (ready && ready.signature === d.reuseSignature) {
          await update(d,{completed:ready._id});
          if (!d.target) await H.sendDoc(chat,ready.name+'.'+ready.value.ext,applySubtitleFixes(Buffer.from(ready.value.content), {
            stage: 'download', mode: 'download', channel: 'file', format: ready.value.ext, kind: 'external', targetId: d.target
          }));
          return await management(chat,ready._id);
        }
      }
      else if (a==='copy' && d.reuse) {
        const ready = await lib.get(d.reuse);
        if (ready && ready.signature === d.reuseSignature) {
          const copy = await lib.save({...d,signature:ready.signature},ready.value,null);
          await update(d,{completed:copy});
          if (!d.target) await H.sendDoc(chat,d.name+'.'+ready.value.ext,applySubtitleFixes(Buffer.from(ready.value.content), {
            stage: 'download', mode: 'download', channel: 'file', format: ready.value.ext, kind: 'external', targetId: d.target
          }));
          return await management(chat,copy);
        }
      } else if (['raw','correct','marks','translate'].includes(a)) return await processDraft(chat,d,a,false);
      return await card(chat,d);
    } finally { active.delete(id); }
  }
  return { init:h=>{H=h;}, handle, callback, parse, processSub };
})();

const names = (() => {
  const crypto = require('crypto');
  const db = require('../core/core').database;
  const { applyPins, applyNameExclusions, bookKey, applyReplaceRules, isolateNamePrefixes, restoreNestedVoice, MAX_NAME_WORDS } = require('../ai/name-book');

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

  const AR_NAME = new RegExp('^[ء-ٰٟ-ۓ]+(?: [ء-ٰٟ-ۓ]+){0,' + (MAX_NAME_WORDS - 1) + '}$');
  const AR_PHRASE = /^[ء-ٰٟ-ۓ]+(?: [ء-ٰٟ-ۓ]+){0,5}$/;
  const TOKEN_RE = /[ء-ٰٟ-ۓ]+/g;
  const MARK_CHARS = /["“”„«»()]/;
  const STRIP_MARKS = /["“”„«»()]/g;
  const STRONG = /(شيل|امسح|احذف|ازل|تنصيص|اقتباس|نصص|تقويس|قوس|اقواس)/;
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
  const WORD = '(' + W + '(?:\\s+' + W + '){0,' + (MAX_NAME_WORDS - 1) + '}?)';
  const PHRASE = '(' + W + '(?:\\s+' + W + '){0,4}?)';
  const VERB = '(?:شيل|امسح|احذف|[اأإ]زل|[اأإ]لغ[يى]?)';
  const MARK = '(?:ال)?(?:تنصيص|تقويس|اقتباس|[اأإ]قواس)(?:\\s+و\\s*(?:ال)?(?:تنصيص|[اأإ]قواس))?';
  const KW = '(?:(?:كلمه|كلمة|اسم)\\s*)?';
  const PUT = '(?:\\s+(?:و\\s*)?(?:ضع|[اأإ]ضع|حط|[اأإ]حط|وضع)\\s+(تنصيص|[اأإ]قواس)(?:\\s+مكانها|\\s+مكانه)?)?';
  const STYLE = '(التنصيص|تنصيص|الاقتباس|اقتباس|تقويس|التقويس|[اأإ]قواس|قوسين|علامت[يا] اقتباس|علامات تنصيص)';
  const styleOp = style => /تنصيص|اقتباس/.test(style) ? 'person' : 'place';
  const RX = [
    { re: new RegExp('^(?:استبدل|بدل|غير|حول)\\s+' + STYLE + '\\s+' + KW + WORD + '\\s+(?:ب|ل|[إا]لى\\s+)(?:ال)?(تقويس|تنصيص|اقتباس|[اأإ]قواس)(?:ها|ه)?$'), make: m => ({ op: styleOp(m[3]), word: m[2] }) },
    { re: new RegExp('^(?:خلي|خل|اجعل|ضع|حط|ضيف|أضف)\\s+' + STYLE + '\\s+(?:(?:على|حول|لكلمة|لكلمه|ل)\\s*)?' + KW + WORD + '$'), make: m => ({ op: styleOp(m[1]), word: m[2] }) },
    { re: new RegExp('^(?:ضع|خلي|خل|حط|اجعل)\\s+' + KW + WORD + '\\s+(?:بين\\s+)?' + STYLE + '$'), make: m => ({ op: styleOp(m[2]), word: m[1] }) },
    { re: new RegExp('^(?:قوس|قوّس)\\s+' + KW + WORD + '$'), make: m => ({ op: 'place', word: m[1] }) },
    { re: new RegExp('^' + VERB + '\\s+' + MARK + '\\s+(?:من|عن|ل)?\\s*' + KW + WORD + PUT + '$'), make: m => ({ op: m[2] ? (/^تنصيص/.test(m[2]) ? 'person' : 'place') : 'nomark', word: m[1] }) },
    { re: new RegExp('^' + VERB + '\\s+' + KW + WORD + '\\s+(?:من|عن)\\s+' + MARK + '$'), make: m => ({ op: 'nomark', word: m[1] }) },
    { re: new RegExp('^نصص\\s+' + KW + WORD + '$'), make: m => ({ op: 'person', word: m[1] }) },
    { re: new RegExp('^[اأإ]قواس\\s+' + KW + WORD + '$'), make: m => ({ op: 'place', word: m[1] }) },
    { re: new RegExp('^(?:خلي|خل|اجعل|ضع|حط)\\s+' + KW + WORD + '\\s+(?:بين\\s+)?(تنصيص|[اأإ]قواس|مكان|منظم[هة]|(?:اسم\\s+)?شخص)$'), make: m => ({ op: /^(?:تنصيص|شخص|اسم)/.test(m[2]) ? 'person' : 'place', word: m[1] }) },
    { re: new RegExp('^(?:بدل|استبدل|غير)\\s+(?:(?:كلمه|كلمة|عباره|عبارة|جمله|جملة|الجمله|الجملة)\\s+)?' + PHRASE + '\\s+(?:[اإ]لى|الي|ب|=>|->|←|⟵)\\s+' + PHRASE + '$'), make: m => ({ op: 'replace', word: m[1], to: m[2] }) },
    { re: new RegExp('^(?:بدل|استبدل|غير|حول)\\s+' + KW + PHRASE + '\\s+(?:ب|ل)(?:كلم[ةه]\\s+)?' + PHRASE + '$'), make: m => ({ op: 'replace', word: m[1], to: m[2] }) },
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
    'القواعد: الكلمات عربية فقط وتُنقل كما كتبها المستخدم بدون تغيير وبدون كلمة "كلمة" أو "اسم" أو علامات. الاسم أو الكلمة في الأوامر الأربعة الأولى حتى 6 كلمات، وفي التبديل حتى 6.',
    'إذا فيها عدة أوامر أخرجها كلها بالترتيب. إذا الجملة ليست أمراً من هذه الأوامر أخرج [].',
    'أخرج مصفوفة JSON فقط.'
  ].join('\n');

  async function parseWithGemini(text) {
    if (!H.searchGemini) return null;
    const r = await H.searchGemini({
      prompt: GEMINI_PROMPT + '\nالجملة:\n"""\n' + text + '\n"""',
      deadline: Date.now() + GEMINI_DEADLINE_MS,
      wantJson: true, grounding: false, temperature: 0, fewerConfigRetries: true
    });
    if (!r || !r.text) return null;
    const j = H.extractJson(r.text);
    return Array.isArray(j) ? j : null;
  }

  async function parseOps(text) {
    let ops = validateOps(parseRegex(text));
    if (ops.length && ops.length === text.trim().split(/\n+/).length) return ops;
    ops = [];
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
    const occurrences = new Map();
    function visit(text, header) {
      const occurrence = occurrences.get(header) || 0;
      occurrences.set(header, occurrence + 1);
      return fn(text, header + '#' + occurrence);
    }
    if (isAss(src)) {
      for (let i = 0; i < lines.length; i++) {
        const m = DIALOGUE.exec(lines[i]);
        if (!m || DRAWING.test(m[2])) continue;
        const before = m[2].replace(/\\N/g, '\n');
        const after = visit(before, m[1]);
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
        const after = visit(before, lines[i]);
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
          const nested = restoreNestedVoice(t, t, book, undefined, { quotedNames: true });
          if (nested !== t) return nested.replace(STRIP_MARKS, '') === t.replace(STRIP_MARKS, '') ? nested : t;
          const applied = book.apply(t);
          const res = isolateNamePrefixes(t, applied, book);
          const plain = s => s.replace(STRIP_MARKS, '').replace(/\u0640/g, '');
          return res !== t && plain(res) === plain(t) ? res : t;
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
    const library = require('../core/core').externalTracks;
    const privateItems = (await library.list({series:sid,'value.lang':'ara'})).map(t => ({id:t.target,key:'external:'+t._id,external:t._id}));
    let meta = null;
    if (!/^kitsu:\d+$/.test(sid)) {
      meta = await H.getMeta(sid);
      if (!meta) return privateItems.length ? {items:privateItems} : { error: 'meta' };
    }
    const all = [];
    for (const id of episodeIdsOf(sid, meta)) {
      for (const label of H.LABELS) {
        for (let n = 1; n <= H.MAX_TRACK; n++) all.push({ id, key: H.trackKey(label, id, n) });
      }
    }
    const found = await H.withTimeout(db.existingDocKeys('job', all.map(x => x.key)), SCAN_TIMEOUT_MS);
    if (!found) return { error: 'db' };
    return { items: privateItems.concat(all.filter(x => found.has(x.key))) };
  }

  async function processStored(items, compiled, editId) {
    const total = compiled.map(() => 0);
    const res = { lines: 0, tracks: 0, eps: new Set(), failed: 0, perOp: total };
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const it = items[next++];
        const doc = await H.withTimeout(it.external ? require('../core/core').externalTracks.get(it.external).then(t => t?.value) : db.loadDoc('job', it.key), STEP_TIMEOUT_MS);
        if (!doc || typeof doc.content !== 'string') { res.failed++; continue; }
        const local = compiled.map(() => 0);
        const changes = [];
        const out = mapCues(doc.content, (text, cue) => {
          let t = text;
          compiled.forEach((c, idx) => {
            if (!c.fn) return;
            const n = c.fn(t);
            if (n !== t) { local[idx]++; t = n; }
          });
          if (editId && t !== text) changes.push({ cue, before: text, after: t });
          return t;
        });
        if (!out.changed) continue;
        if (editId) {
          const ok = await db.writeNameTrack(it.key, doc.content, out.content, { id: editId, key: it.key, changes });
          if (!ok) { res.failed++; continue; }
          H.dropMem(it.key);
        }
        res.lines += out.changed;
        res.tracks++;
        res.eps.add(it.id);
        local.forEach((n, idx) => { total[idx] += n; });
      }
    };
    const workers = await Promise.allSettled(Array.from({ length: Math.min(SCAN_CONCURRENCY, items.length) }, worker));
    for (const w of workers) if (w.status === 'rejected') throw w.reason;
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
    'شيل أو امسح أو احذف التنصيص من كلمة الرابع',
    'امسح الأقواس من كلمة ميبوكو وضع تنصيص مكانها',
    'نصص كلمة تشوجي',
    'ضع تشوجي بين تنصيص، أو خلي تقويس لكلمة كونوها',
    'استبدل تنصيص كلمة كونوها بتقويسها',
    'بدّل قرية الورق إلى كونوها، أو غيّر كونوها لقرية الورق'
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
    if (scan?.failed) lines.push(H.rtl('⚠️ تعذرت قراءة ' + scan.failed + ' تراك أثناء الفحص.'));
    return lines.join('\n');
  }

  async function onText(chatId, text) {
    const cur = H.getNamesCur();
    if (!cur || Date.now() - cur.at >= PENDING_TTL_MS) return false;
    const raw = String(text || '').trim();
    if (!raw || raw.startsWith('/') || raw.length > 500 || !/[ء-ي]/.test(raw)) return false;
    const hn = hintNorm(raw);
    const strong = STRONG.test(hn);

    const ops = await parseOps(raw);
    if (!ops.length) {
      if (!strong && !WEAK.test(hn)) return false;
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
    pending.set(token, { chatId, sid, ops, applyStored: !!scan.lines, at: Date.now(), busy: false });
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

  const editing = new Set();
  const pinGroups = ['p', 'c', 'blocked', 'r'];
  const pinKey = entry => bookKey(Array.isArray(entry) ? entry[0] : entry);

  function restoreRules(current, undo) {
    const restored = { ...current };
    let skipped = 0;
    for (const { word, op } of undo.ops) {
      const groups = op === 'replace' ? ['r'] : ['p', 'c', 'blocked'];
      const matches = entry => pinKey(entry) === bookKey(word);
      const entries = (state, group) => (state[group] || []).filter(matches);
      if (groups.every(g => JSON.stringify(entries(restored, g)) === JSON.stringify(entries(undo.before, g)))) continue;
      if (groups.some(g => JSON.stringify(entries(restored, g)) !== JSON.stringify(entries(undo.after, g)))) {
        skipped++;
        continue;
      }
      for (const g of groups) {
        const previous = undo.before[g] || [];
        const kept = (restored[g] || []).filter(entry => !matches(entry));
        for (const entry of entries(undo.before, g)) {
          const following = previous.slice(previous.indexOf(entry) + 1).find(e => kept.some(k => pinKey(k) === pinKey(e)));
          const index = following ? kept.findIndex(k => pinKey(k) === pinKey(following)) : kept.length;
          kept.splice(index, 0, entry);
        }
        restored[g] = kept;
      }
    }
    return { restored, skipped };
  }

  async function undoNames(cq, sid, id) {
    const state = await db.loadPins(sid);
    if (!state.ok) return H.answerCb(cq, 'تعذرت قراءة قاعدة البيانات');
    if (!state.undo || (id && state.undo.id !== id)) return H.answerCb(cq, 'ماكو تطبيق متاح للتراجع بهذا الزر');
    const undo = state.undo;
    if (!id) {
      await H.answerCb(cq);
      return send(cq.message.chat.id, 'ترجع آخر تطبيق؟\n' + undo.ops.map(describeOp).join('\n'),
        { inline_keyboard: [[{ text: '↩️ أكّد التراجع', callback_data: 'nf:restore:' + sid + ':' + undo.id }]] });
    }
    if (editing.has(sid)) return H.answerCb(cq, 'جاري تنفيذ أمر لهذا المسلسل');
    editing.add(sid);
    try {
      await H.answerCb(cq, 'جاري التراجع');
      let count = 0, skipped = 0;
      for await (const doc of db.nameEditedTracks(id)) {
        const { key, changes } = doc.nameEdit;
        const cues = new Map(changes.map(c => [c.cue, c]));
        const out = mapCues(doc.value.content, (text, cue) => {
          const change = cues.get(cue);
          return change && text === change.after ? change.before : text;
        });
        if (!await db.writeNameTrack(key, doc.value.content, out.content, null, id)) throw new Error('Concurrent track edit');
        H.dropMem(key);
        count += out.changed;
        skipped += changes.length - out.changed;
      }
      const { restored, skipped: rules } = restoreRules(state.value, undo);
      if (!await db.setNameEdit(sid, state.value, restored, null, id)) throw new Error('Concurrent rule edit');
      await H.editMsg(cq.message, '↩️ تم التراجع. رجّعت ' + count + ' مقطع.' +
        (skipped ? ' تجاوزت ' + skipped + ' مقطع تغيّر بعد التطبيق.' : '') +
        (rules ? ' احتفظت بالتعديلات الأحدث على القواعد.' : ''));
    } catch (e) {
      H.logErr('تراجع الأسماء', e);
      await send(cq.message.chat.id, 'تعذّر إكمال التراجع. اضغط زر التراجع مرة ثانية حتى أكمل.');
    } finally { editing.delete(sid); }
  }

  async function onCallback(cq) {
    const rollback = /^nf:(?:undo|restore):(tt\d+|kitsu:\d+)(?::([a-f0-9]{16}))?$/.exec(cq.data || '');
    if (rollback) return undoNames(cq, rollback[1], rollback[2]);
    const m = /^nf:([yn]):([0-9a-f]{8})$/.exec(String(cq.data || ''));
    if (!m) { await H.answerCb(cq, 'خيار غير صالح'); return; }
    const p = pending.get(m[2]);
    if (!p || Date.now() - p.at >= PENDING_TTL_MS) {
      pending.delete(m[2]);
      await H.answerCb(cq, 'انتهت المهلة');
      await H.editMsg(cq.message, H.rtl('انتهت المهلة. اكتب الأمر من جديد.'));
      return;
    }
    if (editing.has(p.sid)) return H.answerCb(cq, 'جاري تنفيذ أمر لهذا المسلسل');
    if (m[1] === 'n') {
      pending.delete(m[2]);
      await H.answerCb(cq, 'تم الإلغاء');
      await H.editMsg(cq.message, H.rtl('تم الإلغاء.'));
      return;
    }
    if (p.busy) { await H.answerCb(cq, 'جاري التنفيذ…'); return; }
    p.busy = true;
    editing.add(p.sid);
    try {
      await H.answerCb(cq, 'جاري التطبيق…');
      await H.editMsg(cq.message, H.rtl('⏳ جاري التطبيق…'));
      const state = await db.loadPins(p.sid);
      const before = Object.fromEntries(pinGroups.map(g => [g, state.value?.[g] || []]));
      const pins = { ...before };
      if (!state.ok) {
        await H.editMsg(cq.message, H.rtl('⚠️ ما قدرت أقرأ الأسماء المثبّتة (قاعدة البيانات ما ردّت)، اكتب الأمر من جديد.'));
        pending.delete(m[2]);
        return;
      }
      if (!opsToPins(pins, p.ops)) {
        await H.editMsg(cq.message, H.rtl('وصلت الحد الأعلى للقوائم.'));
        pending.delete(m[2]);
        return;
      }
      const editId = crypto.randomBytes(8).toString('hex');
      const saved = await db.setNameEdit(p.sid, state.value, pins, { id: editId, before, after: pins, ops: p.ops });
      if (!saved) {
        await H.editMsg(cq.message, H.rtl('تعذّر حفظ القاعدة، جرّب مرة ثانية.'));
        pending.delete(m[2]);
        return;
      }
      let res = null;
      let note;
      if (p.ops.every(o => o.op === 'auto')) note = '✅ رجعت للتلقائي — يطبق على التصحيحات الجاية.';
      else if (!p.applyStored) note = '✅ حفظت القاعدة للحلقات الجاية.';
      else {
        const stored = await listStored(p.sid);
        if (stored.error) note = '✅ حفظت القاعدة للحلقات الجاية، بس تعذر فحص المخزن الآن (' + (stored.error === 'meta' ? 'قائمة الحلقات' : 'قاعدة البيانات') + ').';
        else {
          res = await processStored(stored.items, compileOps(p.ops), editId);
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
    } finally { editing.delete(p.sid); }
  }

  return {
    init, onText, onCallback,
    _t: { parseRegex, validateOps, parseOps, mapCues, compileOps, mentions, onlyMarksDeleted, listStored, processStored, opsToPins, episodeIdsOf, cardText, describeOp, pending }
  };
})();

module.exports = { packs, downloads, external, names };
