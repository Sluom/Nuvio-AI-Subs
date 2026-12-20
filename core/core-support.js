'use strict';
const { sourceId } = require('./source-identity');

// ai-slots.js
function initAiSlots() {
// Keep backup sources with the same episode, format and provider configuration.
function createAiSlots({ db, validate, limit, maxCandidates, searchMs, itemMs, raceMs }) {
    const cache = new Map();
    const locks = new Map();
    const sourceEntry = item => !item || (sourceId(item._site) === item._site && sourceId(item._source) === item._source)
        ? item : { ...item, _site: sourceId(item._site), _source: sourceId(item._source) };

    async function withState(key, work) {
        const previous = locks.get(key) || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            let state = cache.get(key);
            if (!state) {
                state = await db.loadList(key, 'ai-slots') || { pool: [], slots: [], rejected: [], repairs: [] };
            }
            cache.delete(key);
            cache.set(key, state);
            if (cache.size > 128) cache.delete(cache.keys().next().value);
            return work(state);
        });
        locks.set(key, task);
        try { return await task; }
        finally { if (locks.get(key) === task) locks.delete(key); }
    }

    const save = (key, state) => db.saveList(key, 'ai-slots', key, {
        pool: state.pool, slots: state.slots, rejected: state.rejected, repairs: state.repairs
    });

    function* eligible(candidates, unavailable, rejected) {
        const seen = new Set();
        for (const item of candidates) {
            if (!item || (rejected && item._bad)) continue;
            let url;
            try { url = new URL(item.url).href; } catch { continue; }
            if (seen.has(url) || unavailable.has(url) || rejected?.has(url)) continue;
            seen.add(url);
            yield { item, url };
        }
    }

    function availableCount(key, candidates, unavailable = new Set()) {
        if (!candidates.length) return Promise.resolve(0);
        return withState(key, state => {
            let count = 0;
            for (const _ of eligible(candidates, unavailable, new Set(state.rejected))) count++;
            return count;
        });
    }

    async function list(key, candidates, preferred = [], unavailable = new Set(), { ordered = false } = {}) {
        return withState(key, async state => {
            // Ordered search and its sufficiency check use the same filter.
            // Rejected candidates must not consume any part of the pool cap.
            const rejected = ordered ? new Set(state.rejected) : null;
            const pool = [];
            const seen = new Set();
            for (const { item, url } of eligible(candidates, unavailable, rejected)) {
                seen.add(url);
                pool.push({ url, lang: item.lang, _site: sourceId(item._site), _source: sourceId(item._source),
                    _osFileId: item._osFileId, _sig: item._sig, name: item.name || item.fileName || item.subtitleFileName || item.title || item.origName });
                if (pool.length >= maxCandidates + limit) break;
            }
            // Explicitly pinned hits may be past the normal backup-pool cap.
            for (const { item } of preferred) {
                if (unavailable.has(item.url) || seen.has(item.url) || rejected?.has(item.url) || (ordered && item._bad)) continue;
                pool.push({ url: item.url, lang: item.lang, _site: sourceId(item._site), _source: sourceId(item._source),
                    _osFileId: item._osFileId, _sig: item._sig, name: item.name });
                seen.add(item.url);
            }
            const before = JSON.stringify([state.pool.map(sourceEntry), state.slots]);
            state.pool = pool;
            const selected = pool.slice(0, limit);
            const reserved = new Set();
            for (const [i, repair] of state.repairs.entries()) {
                if (!repair || (!seen.has(repair.original) && !seen.has(repair.url))) continue;
                const item = pool.find(s => s.url === repair.url);
                if (item && !state.rejected.includes(item.url)) {
                    selected[i] = item;
                    reserved.add(i);
                }
            }
            for (const { track, item } of preferred) {
                const i = track - 1;
                const hit = pool.find(s => s.url === item.url);
                if (i < 0 || i >= limit || !hit) continue;
                if (state.rejected.includes(hit.url)) continue;
                for (let j = 0; j < selected.length; j++) if (j !== i && selected[j]?.url === hit.url) {
                    selected[j] = null;
                    reserved.delete(j);
                }
                selected[i] = hit;
                reserved.add(i);
            }
            const used = new Set([...reserved].map(i => selected[i].url));
            for (let i = 0; i < selected.length; i++) {
                if (reserved.has(i)) continue;
                const item = selected[i];
                if (!item || used.has(item.url) || state.rejected.includes(item.url)) selected[i] = null;
                else used.add(item.url);
            }
            for (let i = 0; i < selected.length; i++) {
                if (selected[i]) continue;
                const next = pool.find(s => !used.has(s.url) && !state.rejected.includes(s.url));
                if (next) { selected[i] = next; used.add(next.url); }
            }
            state.slots = Array.from(selected, s => s?.url || null);
            if (before !== JSON.stringify([pool, state.slots])) await save(key, state);
            return selected;
        });
    }

    async function replace(key, slot, failedUrl, context) {
        return withState(key, async state => {
            if (state.slots[slot] !== failedUrl) return null;
            const banned = new Set(state.rejected);
            banned.add(failedUrl);
            const end = Date.now() + searchMs;
            const language = state.pool.find(s => s.url === failedUrl)?.lang;
            const candidates = state.pool.filter(s => !state.slots.includes(s.url) && !banned.has(s.url))
                .sort((a, b) => Number(b.lang === language) - Number(a.lang === language));
            for (const item of candidates.slice(0, maxCandidates)) {
                const ms = Math.min(itemMs, end - Date.now());
                if (ms <= 0) break;
                let text;
                try { text = await raceMs(validate(item, context), ms); }
                catch { continue; }
                if (typeof text !== 'string') continue;
                if (!text) { banned.add(item.url); continue; }
                state.repairs[slot] = { original: state.repairs[slot]?.original || failedUrl, url: item.url };
                state.slots[slot] = item.url;
                state.rejected = [...banned].slice(-100);
                await save(key, state);
                return { item: sourceEntry(item), text };
            }
            state.slots[slot] = null;
            state.rejected = [...banned].slice(-100);
            await save(key, state);
            return null;
        });
    }
    function resolve(key, slot, url) {
        return withState(key, state => {
            const repair = state.repairs[slot];
            if (repair?.original !== url || state.slots[slot] !== repair.url) return null;
            return sourceEntry(state.pool.find(item => item.url === repair.url));
        });
    }

  const describe = (key, url) => withState(key, state => sourceEntry(state.pool.find(item => item.url === url)) || null);
  async function findUsablePin(key, candidates, context, { unavailable, checked, deadline, retry }) {
    const rejected = await withState(key, state => new Set(state.rejected));
    const seen = new Set();
    for (const item of candidates) {
      let url;
      try { url = new URL(item.url).href; } catch { continue; }
      if (seen.has(url)) continue;
      seen.add(url);
      if (rejected.has(url) || item._bad) { unavailable.add(url); continue; }
      const ms = Math.min(itemMs, deadline - Date.now());
      if (ms <= 0) { unavailable.add(url); continue; }
      if (!checked.has(url)) checked.set(url, Promise.resolve()
        .then(() => raceMs(validate({ ...item, url }, { ...context, fresh: retry && unavailable.has(url) }), ms))
        .then(text => typeof text === 'string' && !!text, () => false));
      if (await checked.get(url)) {
        unavailable.delete(url);
        return { ...item, url };
      }
      unavailable.add(url);
    }
    return null;
  }

  return { list, availableCount, replace, resolve, describe, findUsablePin };
}

return { createAiSlots };
}

// ara-clear.js
function initAraClear() {
'use strict';

const { randomUUID } = require('node:crypto');
const db = require('./core').database;

const labels = ['ARA-SRT', 'ARA-ASS'];
const validId = id => /^(?:tt\d+(?::\d+:\d+)?|kitsu:\d+:\d+)$/.test(id);
const matchJob = (id, key) => labels.some(label => key.startsWith(label + '_' + id + '_'));
const lineTarget = (id, key) => key.startsWith('ARB2_') && key.includes('|') && key.slice(5, key.indexOf('|')).endsWith('_' + id);
const mapKeys = (id, url, rev) => ({
  line: 'ARB2_' + rev + '_' + id + '|' + url,
  names: 'ARB2_names_' + id + '|' + url
});

// ARA only. Count queued jobs, running jobs and their outstanding writes.
const active = new Map(), clearing = new Set();
const epochs = new Map();
const blocked = id => clearing.has(id);
function begin(id) {
  if (blocked(id)) return false;
  active.set(id, (active.get(id) || 0) + 1);
  return true;
}
function end(id) {
  const left = (active.get(id) || 1) - 1;
  if (left) active.set(id, left);
  else active.delete(id);
}

function savedUrls(rows, id) {
  const urls = [];
  for (const row of rows) {
    for (const sub of Array.isArray(row.value?.subs) ? row.value.subs : []) {
      try {
        const u = new URL(sub.path, 'https://local.invalid');
        if (/\/stream-ara\.(?:srt|ass)$/.test(u.pathname) && u.searchParams.get('id') === id) {
          const url = u.searchParams.get('url');
          if (url) urls.push(url);
        }
      } catch {}
    }
  }
  return urls;
}

async function clear(ids, { rev, tag, jobsInMemory, dropMemory, normalizeUrl }) {
  ids = [...new Set(ids.map(String))];
  const result = { ids, corrected: 0, lines: 0, names: 0, memory: 0, failed: 0 };
  if (!ids.length || ids.some(id => !validId(id))) return { ...result, failed: 1 };
  if (ids.some(id => blocked(id) || active.has(id))) return { ...result, busy: true };
  for (const id of ids) {
    clearing.add(id);
    epochs.set(id, (epochs.get(id) || 0) + 1);
  }
  try {
    // The old documents have opaque IDs. This durable boundary prevents an
    // unidentifiable old source from being reused after a process restart.
    if (!await db.markAraCleared(ids, randomUUID())) return { ...result, failed: 1 };
    const foundLists = (await Promise.resolve().then(() => db.savedListsForEpisodes(ids)).catch(() => null)) || [];
    const keys = { jobs: new Set(), lines: new Set(), names: new Set() };
    for (const id of ids) {
      const pins = await Promise.resolve().then(() => db.loadDoc('job', 'corr_pins_' + id + tag)).catch(() => null);
      const data = dropMemory(id);
      result.memory += data.lines.length;
      const urls = new Set(savedUrls(foundLists, id));
      for (const line of data.lines) {
        keys.lines.add(line);
        urls.add(line.slice(line.indexOf('|') + 1));
      }
      for (const job of jobsInMemory(id)) keys.jobs.add(job);
      for (const kind of ['srt', 'ass']) {
        for (const source of Array.isArray(pins?.[kind]) ? pins[kind] : []) if (source?.url) urls.add(source.url);
        for (let n = 1; n <= 4; ++n)
          keys.jobs.add('ARA-' + kind.toUpperCase() + '_' + id + '_track' + n + '_' + rev + tag);
      }
      for (const raw of [...urls]) {
        try { urls.add(normalizeUrl(raw)); } catch {}
      }
      for (const url of urls) {
        const keysForUrl = mapKeys(id, url, rev);
        keys.lines.add(keysForUrl.line);
        keys.names.add(keysForUrl.names);
        for (const label of labels) for (const src of ['', '_hev2', '_hiv2'])
          keys.jobs.add(label + '_' + id + '_' + url + src + '_' + rev + tag);
      }
    }
    const counts = await db.deleteAraCorrections(ids, keys);
    for (const [kind, n] of Object.entries(counts)) {
      if (Number.isSafeInteger(n) && n >= 0) result[kind] = n;
      else result.failed++;
    }
    return result;
  } catch (e) {
    console.log('[ARA clear] failed: ' + (e?.code || e?.name || 'unknown'));
    return { ...result, failed: result.failed + 1 };
  } finally {
    ids.forEach(id => clearing.delete(id));
  }
}

return { clear, blocked, begin, end, isActive: id => active.has(id), version: id => epochs.get(id) || 0, validId, matchJob, lineTarget, mapKeys };
}

// ai-jobs.js
function initAiJobs() {
'use strict';
const crypto = require('node:crypto');
const kinds = { srt: 'SRT', ass: 'ASS' };
const labelOf = ext => kinds[ext];
const numberOf = (ext, n) => Number(n) - (ext === 'ass' ? 6 : 0);
// Presentation only. Existing AI pin slots or older messages can already use 1–4.
const displayTrackNumber = (ext, track, ai) => ai && /^ass$/i.test(ext) && /^(?:[789]|10)$/.test(String(track))
  ? numberOf('ass', track) : track;
const validId = id => /^(?:tt\d+(?::\d+:\d+)?|kitsu:\d+:\d+)$/.test(String(id));
function keyOf(ext, id, url, lang) {
  return [labelOf(ext), id, url].join('_') + (/^(he|hi)$/.test(lang) ? '_' + lang + 'v2' : '');
}
function fromPath(raw) {
  try {
    const path = new URL(raw, 'http://localhost');
    const ext = /\/stream-ai\.(srt|ass)$/.exec(path.pathname)?.[1];
    const id = path.searchParams.get('id');
    const url = new URL(path.searchParams.get('url') || '').href;
    const track = Number(path.searchParams.get('track'));
    const lang = path.searchParams.get('src') || '';
    const n = numberOf(ext, track);
    if (!ext || !validId(id) || !/^https?:/.test(url) || !Number.isInteger(n) || n < 1 || n > 4) return null;
    return { ext, id, track, n, url, lang, key: keyOf(ext, id, url, lang) };
  } catch { return null; }
}
const digest = (...values) => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24);
const releaseName = value => String(value || '').trim().toLowerCase()
  .replace(/\bs\d{1,3}[ ._-]*e\d{1,4}(?:v\d+)?\b|\b\d{1,3}x\d{1,4}(?:v\d+)?\b|\bep(?:isode)?[ ._-]*\d{1,4}(?:v\d+)?\b/gi, ' ')
  .replace(/\.(?:srt|ass|ssa|zip)$/i, '').replace(/[._\s-]+/g, ' ').trim();
function chooseTrack(items, wanted, pinned = x => x.pinned, num = x => x.track) {
  const eligible = (items || []).filter(it => Number.isInteger(Number(num(it))) && Number(num(it)) > 0);
  return eligible.find(pinned) || eligible.slice().sort((a, b) =>
    Math.abs(Number(num(a)) - wanted) - Math.abs(Number(num(b)) - wanted) || Number(num(a)) - Number(num(b)))[0] || null;
}
async function discover(db, ids) {
  const [rows, lists] = await Promise.all([db.aiJobsByEpisode(ids), db.savedListsForEpisodes(ids)]);
  if (!rows || !lists) return null;
  const target = new Set(ids);
  const items = new Map();
  for (const list of lists) {
    for (const track of list.value?.subs || []) {
      const d = fromPath(track.path);
      if (d && target.has(d.id)) items.set(d.key, { ...d, site: sourceId(track.source), name: track.rel, pinLang: track.player?.sourceLang });
    }
    const slot = /^ai-slots:(.+):(srt|ass):[0-9a-f]{24}$/.exec(String(list.ep || ''));
    if (!slot || !target.has(slot[1])) continue;
    const [, id, ext] = slot;
    const value = list.value || {};
    const aliases = value.repairs || [];
    for (let i = 0; i < 4; i++) {
      for (const old of [value.slots?.[i], aliases[i]?.original, aliases[i]?.url]) {
        if (!old || typeof old !== 'string') continue;
        const saved = value.pool?.find(it => it.url === old);
        const tag = String(saved?.lang || '');
        const langs = !saved ? ['', 'he', 'hi'] : [/^he(b|$|[-_])/i.test(tag) ? 'he' : /^hi(n|$|[-_])/i.test(tag) ? 'hi' : ''];
        for (const lang of langs) {
          const track = i + (ext === 'ass' ? 7 : 1);
          const key = keyOf(ext, id, old, lang);
          if (!items.has(key)) items.set(key, { id, ext, track, n: i + 1, url: old, lang, key, site: sourceId(saved?._site || saved?._source || ''), name: saved?.name || '' });
        }
      }
    }
  }
  for (const d of rows) {
    if (d?.key && target.has(d.id) && labelOf(d.ext) && d.key === keyOf(d.ext, d.id, d.url, d.lang)) items.set(d.key, sourceId(d.site) === d.site ? d : { ...d, site: sourceId(d.site) });
  }
  return [...items.values()];
}
function createJobGate() {
  const active = new Map();
  let revision = 0;
  const clearing = new Set();
  const blocked = id => clearing.has(id);
  function begin(d) {
    if (blocked(d.id) || active.has(d.key)) return false;
    active.set(d.key, d);
    return true;
  }
  function alias(d, key) {
    if (active.has(key) && active.get(key) !== d) return false;
    active.set(key, d);
    return true;
  }
  function end(d) { for (const [key, job] of active) if (job === d) active.delete(key); }
  async function clear(ids, operation) {
    if (ids.some(id => blocked(id)) || [...active.values()].some(d => ids.includes(d.id))) return { busy: true };
    revision++;
    for (const id of ids) clearing.add(id);
    try { return await operation(); }
    finally { for (const id of ids) clearing.delete(id); }
  }
  return { begin, alias, end, clear, blocked, active, version: () => revision };
}
return { labelOf, numberOf, displayTrackNumber, validId, keyOf, fromPath, digest, releaseName, chooseTrack, discover, createJobGate };
}

// ai-pin-retry.js
function initAiPinRetry() {
'use strict';

function createPinRetry({ waits, cooldown, budget, sleep, now = Date.now, recoverFirstWait = 0 }) {
  const active = new Map(), recent = new Map();
  return function find(key, pins, fetch, matches, { start = now(), priority = false, recover } = {}) {
    if (!pins.length) return Promise.resolve([]);
    if (active.has(key)) return active.get(key);
    if (recent.has(key) && now() - recent.get(key) < cooldown) return Promise.resolve([]);
    const result = (async () => {
      let remaining = pins.slice();
      const found = [];
      let attempts = 0;
      const recoverRemaining = async () => {
        let rescued = [];
        try { rescued = await recover(remaining, sleep); } catch { /* keep the normal fallback */ }
        for (const { pin, item } of rescued) {
          if (!remaining.includes(pin)) continue;
          remaining = remaining.filter(p => p !== pin);
          if (!found.some(old => old.url === item.url && old.ext === item.ext)) found.push(item);
        }
      };
      if (recoverFirstWait && recover && (priority || now() - start + recoverFirstWait <= budget)) {
        await recoverRemaining();
      }
      for (const ms of waits) {
        if (!remaining.length) break;
        if (!priority && now() - start + ms > budget) break;
        await sleep(ms);
        attempts++;
        // Like ARA, priority requests get both attempts even after the normal time budget.
        let sources;
        try { sources = await fetch(remaining, priority ? budget : Math.max(0, budget - (now() - start))); }
        catch { continue; }
        remaining = remaining.filter(pin => {
          const item = sources.find(entry => matches(pin, entry));
          if (!item) return true;
          if (!found.some(old => old.url === item.url && old.ext === item.ext)) found.push(item);
          return false;
        });
        if (!remaining.length) break;
      }
      if (!recoverFirstWait && remaining.length && attempts === waits.length && recover) {
        await recoverRemaining();
      }
      if (remaining.length) {
        recent.set(key, now());
        if (recent.size > 300) recent.delete(recent.keys().next().value);
      }
      return found;
    })().finally(() => active.delete(key));
    active.set(key, result);
    return result;
  };
}

return { createPinRetry };
}

let aiJobs, aiPinRetry, aiSlots, araClear;
module.exports = {
  get aiJobs() { return aiJobs ??= initAiJobs(); },
  get aiPinRetry() { return aiPinRetry ??= initAiPinRetry(); },
  get aiSlots() { return aiSlots ??= initAiSlots(); },
  get araClear() { return araClear ??= initAraClear(); }
};
