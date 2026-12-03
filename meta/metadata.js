'use strict';

const anilist = (() => {
  const axios = require('axios');
  let httpAgent, httpsAgent;
  try { ({ httpAgent, httpsAgent } = require('../../../utils/httpAgents')); } catch (e) {}
  const ANILIST_URL = 'https://graphql.anilist.co';
  const KITSU_URL = 'https://kitsu.io/api/edge';
  const ARM_URL = 'https://arm.haglund.dev/api/v2/ids';
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
  const NEG_TTL_MS = 60 * 60 * 1000;
  const MAX_CAST = 40;
  const cache = new Map();
  const cacheSet = (key, entry) => {
    cache.set(key, entry);
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  };
  const QUERY = `query ($search: String, $idMal: Int, $id: Int) { Media(search: $search, idMal: $idMal, id: $id, type: ANIME) { id title { romaji english } description(asHtml: false) characters(sort: [ROLE, FAVOURITES_DESC], perPage: 30) { edges { role node { name { full } gender } } } } }`;
  async function resolveKitsu(kitsuId) {
    const out = { malId: null, title: '' };
    try {
      const m = await axios.get(`${KITSU_URL}/anime/${kitsuId}/mappings`, {
        params: { 'filter[externalSite]': 'myanimelist/anime' },
        headers: { Accept: 'application/vnd.api+json' },
        timeout: 8000, httpAgent, httpsAgent
      });
      const row = (m.data && m.data.data || [])[0];
      if (row && row.attributes && row.attributes.externalId) out.malId = parseInt(row.attributes.externalId, 10);
    } catch (e) {}
    if (!out.malId) {
      try {
        const a = await axios.get(`${KITSU_URL}/anime/${kitsuId}`, {
          headers: { Accept: 'application/vnd.api+json' }, timeout: 8000, httpAgent, httpsAgent
        });
        const t = a.data && a.data.data && a.data.data.attributes && a.data.data.attributes.titles;
        out.title = (t && (t.en || t.en_jp)) || '';
      } catch (e) {}
    }
    return out;
  }
  async function getTitleFromCinemeta(imdbId) {
    for (const kind of ['series', 'movie']) {
      try {
        const r = await axios.get(`https://v3-cinemeta.strem.io/meta/${kind}/${imdbId}.json`, { timeout: 6000 });
        if (r.data && r.data.meta && r.data.meta.name) return r.data.meta.name;
      } catch (e) {}
    }
    return null;
  }
  async function resolveExternal({ imdbId, tvdbId }) {
    const out = { anilistId: null, malId: null, notFound: false, error: null };
    const attempts = [];
    if (imdbId) attempts.push({ source: 'imdb', id: imdbId });
    if (tvdbId) attempts.push({ source: 'tvdb', id: tvdbId });
    let sawError = false;
    for (const param of attempts) {
      try {
        const r = await axios.get(`${ARM_URL}?source=${param.source}&id=${param.id}`, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': 'application/json' },
          timeout: 8000, httpAgent, httpsAgent
        });
        let d = r.data || {};
        if (Array.isArray(d)) d = d[0] || {};
        const al = parseInt(d.anilist, 10);
        const mal = parseInt(d.myanimelist, 10);
        if (al) out.anilistId = al;
        if (mal) out.malId = mal;
        if (out.anilistId || out.malId) return out;
      } catch (e) {
        if (!(e.response && e.response.status === 404)) {
          sawError = true;
          out.error = e.response && e.response.data ? JSON.stringify(e.response.data) : e.message;
        }
      }
    }
    out.notFound = !sawError;
    return out;
  }
  function genderLetter(g) {
    const s = String(g || '').toLowerCase();
    return s === 'male' ? 'M' : s === 'female' ? 'F' : null;
  }
  async function getAnilistCast({ kitsuId, malId, imdbId, tvdbId, title } = {}) {
    const cacheKey = `${kitsuId || ''}|${malId || ''}|${imdbId || ''}|${tvdbId || ''}|${title || ''}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.t < (hit.ttl || CACHE_TTL_MS)) return hit.data;
    try {
      let mal = malId ? parseInt(malId, 10) : null;
      let anilistId = null;
      let search = title || '';
      if (kitsuId && !mal) {
        const k = await resolveKitsu(kitsuId);
        mal = k.malId;
        if (!mal) search = k.title;
      }
      if (!mal && !anilistId && (imdbId || tvdbId)) {
        const x = await resolveExternal({ imdbId, tvdbId });
        anilistId = x.anilistId;
        mal = x.malId;
        if (!anilistId && !mal && imdbId) {
          const cinemetaTitle = await getTitleFromCinemeta(imdbId);
          if (cinemetaTitle) search = cinemetaTitle;
        }
        if (!anilistId && !mal && !search) {
          const data = {
            ok: false,
            reason: x.notFound ? 'غير موجود بقاعدة ARM (غالباً ليس أنمي)' : `ARM فشل: ${x.error}`,
            cast: [], promptBlock: ''
          };
          if (x.notFound) cacheSet(cacheKey, { t: Date.now(), ttl: NEG_TTL_MS, data });
          return data;
        }
      }
      if (!mal && !anilistId && !search) return { ok: false, reason: 'ما قدرت أحدد الأنمي', cast: [], promptBlock: '' };
      const variables = anilistId ? { id: anilistId } : (mal ? { idMal: mal } : { search });
      const r = await axios.post(ANILIST_URL, { query: QUERY, variables }, {
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        timeout: 10000, httpAgent, httpsAgent
      });
      const media = r.data && r.data.data && r.data.data.Media;
      if (!media) return { ok: false, reason: 'ما لقيت الأنمي على AniList', cast: [], promptBlock: '' };
      const cleanDesc = (media.description || '').replace(/<[^>]*>?/gm, '').trim();
      const cast = [];
      const seen = new Set();
      for (const e of (media.characters && media.characters.edges) || []) {
        const name = e.node && e.node.name && e.node.name.full;
        const g = genderLetter(e.node && e.node.gender);
        if (!name || !g) continue;
        const k = name.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        cast.push({ character: name, gender: g, role: e.role });
        if (cast.length >= MAX_CAST) break;
      }
      const promptBlock = cast.length
        ? `STORY OVERVIEW:\n${cleanDesc || 'No overview available.'}\n\nKNOWN CHARACTERS (from AniList; M = male, F = female). Use only to decide gender when the line or story clearly refers to this character:\n` +
          cast.map(c => `${c.character} = ${c.gender}`).join('\n')
        : '';
      const data = {
        ok: cast.length > 0, source: 'anilist', kind: 'anime',
        title: (media.title && (media.title.english || media.title.romaji)) || '',
        cast, promptBlock
      };
      cacheSet(cacheKey, { t: Date.now(), data });
      return data;
    } catch (e) {
      return { ok: false, reason: `AniList فشل: ${e.message}`, cast: [], promptBlock: '' };
    }
  }
  return { getAnilistCast };
})();

const animeCast = (() => {
  const ANILIST_URL = 'https://graphql.anilist.co';
  const KITSU_URL = 'https://kitsu.io/api/edge';
  const REQUEST_TIMEOUT_MS = 8000;
  const MAX_PAGES = 4;
  const MAX_LINES = 150;
  const MAX_ALIASES = 4;
  const MAX_MEM = 60;
  const memCache = new Map();
  const QUERY = `query ($id: Int, $idMal: Int, $search: String, $page: Int) {
  Media(id: $id, idMal: $idMal, search: $search, type: ANIME) {
    id
    characters(page: $page, perPage: 25, sort: [ROLE, RELEVANCE]) {
      pageInfo { hasNextPage }
      nodes { name { full alternative } gender }
    }
  }
}`;
  function genderLetter(g) {
    const s = String(g || '').trim().toLowerCase();
    if (s === 'male') return 'M';
    if (s === 'female') return 'F';
    return null;
  }
  function cleanName(n) {
    const s = String(n || '').replace(/[\r\n=]/g, ' ').replace(/\s+/g, ' ').trim();
    return s.length >= 2 && s.length <= 40 ? s : '';
  }
  async function fetchJson(url, options, fetchImpl) {
    const f = fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!f) return { ok: false, status: 0, json: null };
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
      const res = await f(url, { ...options, signal: ctrl ? ctrl.signal : undefined });
      let json = null;
      try { json = await res.json(); } catch (e) {}
      return { ok: !!res.ok, status: res.status, json };
    } catch (e) {
      return { ok: false, status: 0, json: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function kitsuToMal(kitsuId, fetchImpl) {
    const url = `${KITSU_URL}/anime/${encodeURIComponent(kitsuId)}/mappings?${encodeURIComponent('filter[externalSite]')}=${encodeURIComponent('myanimelist/anime')}`;
    const r = await fetchJson(url, { headers: { Accept: 'application/vnd.api+json' } }, fetchImpl);
    if (!r.ok || !r.json || !Array.isArray(r.json.data) || !r.json.data.length) return null;
    const id = parseInt(r.json.data[0] && r.json.data[0].attributes && r.json.data[0].attributes.externalId, 10);
    return Number.isInteger(id) ? id : null;
  }
  async function fetchCharacters(variables, fetchImpl) {
    const nodes = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await fetchJson(ANILIST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: QUERY, variables: { ...variables, page } })
      }, fetchImpl);
      if (r.status === 429) return { nodes, rateLimited: true };
      const chars = r.ok && r.json && r.json.data && r.json.data.Media && r.json.data.Media.characters;
      if (!chars) return { nodes, rateLimited: false };
      nodes.push(...(Array.isArray(chars.nodes) ? chars.nodes : []));
      if (!(chars.pageInfo && chars.pageInfo.hasNextPage)) break;
    }
    return { nodes, rateLimited: false };
  }
  function buildLines(nodes) {
    const byName = new Map();
    const blocked = new Set();
    const order = [];
    const put = (name, letter) => {
      const n = cleanName(name);
      if (!n) return;
      const k = n.toLowerCase();
      if (blocked.has(k)) return;
      const cur = byName.get(k);
      if (!cur) { byName.set(k, { name: n, letter }); order.push(k); return; }
      if (cur.letter !== letter) { byName.delete(k); blocked.add(k); }
    };
    for (const node of nodes) {
      if (!node || !node.name) continue;
      const letter = genderLetter(node.gender);
      if (!letter) continue;
      put(node.name.full, letter);
      const alts = (Array.isArray(node.name.alternative) ? node.name.alternative : []).slice(0, MAX_ALIASES);
      for (const a of alts) put(a, letter);
    }
    return order.filter(k => byName.has(k)).slice(0, MAX_LINES).map(k => `${byName.get(k).name} = ${byName.get(k).letter}`);
  }
  function remember(key, lines) {
    memCache.set(key, lines);
    if (memCache.size > MAX_MEM) memCache.delete(memCache.keys().next().value);
  }
  async function getAnimeCastBlock({ anilistId, malId, kitsuId, title, db, fetchImpl } = {}) {
    const key = [anilistId || '', malId || '', kitsuId || '', String(title || '').trim().toLowerCase()].join('|');
    if (!anilistId && !malId && !kitsuId && !String(title || '').trim()) return '';
    if (memCache.has(key)) return memCache.get(key).join('\n');
    if (db) {
      try {
        const stored = await db.loadDoc('anilist', key);
        if (Array.isArray(stored) && stored.length > 0) {
          remember(key, stored);
          return stored.join('\n');
        }
      } catch (e) {}
    }
    let variables = null;
    if (anilistId && Number.isInteger(Number(anilistId))) variables = { id: Number(anilistId) };
    else if (malId && Number.isInteger(Number(malId))) variables = { idMal: Number(malId) };
    else if (kitsuId) {
      const mal = await kitsuToMal(kitsuId, fetchImpl);
      if (mal) variables = { idMal: mal };
    }
    if (!variables && String(title || '').trim()) variables = { search: String(title).trim() };
    if (!variables) return '';
    const { nodes, rateLimited } = await fetchCharacters(variables, fetchImpl);
    if (rateLimited && nodes.length === 0) return '';
    const lines = buildLines(nodes);
    if (lines.length === 0) return '';
    remember(key, lines);
    if (db) {
      try { db.saveDoc('anilist', key, lines); } catch (e) {}
    }
    return lines.join('\n');
  }
  function mergeCastBlocks(...blocks) {
    const seen = new Set();
    const out = [];
    for (const b of blocks) {
      for (const l of String(b || '').split('\n')) {
        const m = l.match(/^(.+?)\s*=\s*(M|F)$/i);
        if (!m) continue;
        const k = m[1].trim().toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(`${m[1].trim()} = ${m[2].toUpperCase()}`);
      }
    }
    return out.join('\n');
  }
  return { getAnimeCastBlock, mergeCastBlocks };
})();

const ceeMap = (() => {
  const axios = require('axios');

  const MAP_URL = process.env.CEE_MAP_URL || 'https://sluom.github.io/cinemana-catalog/cee-map.json';
  const CEE_BASE = (process.env.CEE_BASE || 'https://cee.buzz').replace(/\/+$/, '');
  const LIVE_ENABLED = false;
  const REFRESH_MS = 60 * 60 * 1000;
  const RETRY_MS = 2 * 60 * 1000;
  const LIVE_OK_MS = 6 * 60 * 60 * 1000;
  const LIVE_FAIL_MS = 2 * 60 * 1000;
  const LIVE_TIMEOUT_MS = 7000;
  const LIVE_CACHE_MAX = 5000;

  let mapData = null;
  let loadedAt = 0;
  let lastFailAt = 0;
  let loading = null;

  const str = v => (v === undefined || v === null ? '' : String(v).trim());
  const imdbOf = d => {
      const m = str(d && d.imdbUrlRef).match(/tt\d+/);
      return m ? m[0] : '';
  };

  async function fetchMap() {
      const r = await axios.get(MAP_URL, {
          timeout: 20000,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': 'application/json' },
          params: { t: Math.floor(Date.now() / REFRESH_MS) }
      });
      const d = r.data;
      if (!d || typeof d !== 'object' || !d.movies || !d.series || !d.eps) throw new Error('شكل الملف غير صحيح');
      return d;
  }

  async function loadMap() {
      const now = Date.now();
      if (mapData && now - loadedAt < REFRESH_MS) return mapData;
      if (lastFailAt && now - lastFailAt < RETRY_MS) return mapData;
      if (loading) return loading;
      loading = (async () => {
          try {
              const d = await fetchMap();
              mapData = d;
              loadedAt = Date.now();
              lastFailAt = 0;
              console.log('[CEE Map] تم تحميل الخريطة: أفلام=' + Object.keys(d.movies).length +
                  ' مسلسلات=' + Object.keys(d.series).length + ' حلقات=' + Object.keys(d.eps).length);
          } catch (e) {
              lastFailAt = Date.now();
              console.error('[CEE Map] فشل تحميل الخريطة: ' + e.message);
          } finally {
              loading = null;
          }
          return mapData;
      })();
      return loading;
  }

  const liveCache = new Map();

  async function liveInfo(nb) {
      const r = await axios.get(CEE_BASE + '/api/android/allVideoInfo/id/' + encodeURIComponent(nb), {
          timeout: LIVE_TIMEOUT_MS,
          headers: {
              'Accept': 'application/json',
              'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
              'Referer': CEE_BASE
          }
      });
      const d = r.data;
      if (!d || typeof d !== 'object' || !d.nb) throw new Error('رد غير صالح من سينمانا');
      return d;
  }

  async function resolveLive(nb) {
      const d = await liveInfo(nb);
      const isSeries = parseInt(d.kind, 10) === 2;
      let imdbId = imdbOf(d);
      let title = str(d.en_title) || str(d.ar_title);
      let year = str(d.year);
      if (!isSeries) {
          return { ok: true, type: 'movie', imdbId, title, year, reason: imdbId ? '' : 'no-imdb', live: true };
      }
      const root = parseInt(d.rootSeries, 10) || 0;
      if (!imdbId && root > 0) {
          try {
              const rd = await liveInfo(String(root));
              imdbId = imdbOf(rd);
              title = str(rd.en_title) || str(rd.ar_title) || title;
              year = str(rd.year) || year;
          } catch (e) { }
      }
      return {
          ok: true,
          type: 'series',
          imdbId,
          season: parseInt(d.season, 10) || 1,
          episode: parseInt(d.episodeNummer, 10) || 1,
          title,
          year,
          reason: imdbId ? '' : 'no-imdb',
          live: true
      };
  }

  function liveLookup(nb) {
      const now = Date.now();
      const hit = liveCache.get(nb);
      if (hit && now < hit.until) return hit.promise;
      if (liveCache.size >= LIVE_CACHE_MAX) liveCache.delete(liveCache.keys().next().value);
      const entry = { promise: null, until: now + LIVE_OK_MS };
      entry.promise = resolveLive(nb).then(
          res => {
              if (res.imdbId) {
                  console.log('[CEE Live] cee:' + nb + ' -> ' + res.imdbId + (res.title ? ' (' + res.title + ')' : ''));
              } else {
                  entry.until = Date.now() + LIVE_FAIL_MS;
                  console.log('[CEE Live] cee:' + nb + ': سينمانا ما عندها رقم IMDb لهذا العمل' + (res.title ? ' | ' + res.title + ' ' + (res.year || '') : ''));
              }
              return res;
          },
          err => {
              entry.until = Date.now() + LIVE_FAIL_MS;
              const code = err && err.response ? 'HTTP ' + err.response.status : (err && (err.code || err.message)) || 'unknown';
              console.error('[CEE Live] cee:' + nb + ' فشل السؤال المباشر لسينمانا: ' + code);
              return { ok: false, reason: 'live-failed:' + code };
          }
      );
      liveCache.set(nb, entry);
      return entry.promise;
  }

  async function liveFallback(nb, parts) {
      if (!LIVE_ENABLED) return { ok: false, reason: 'not-found' };
      const res = await liveLookup(nb);
      if (res && res.ok && parts.length >= 4) {
          return { ...res, type: 'series', season: parseInt(parts[2], 10) || 1, episode: parseInt(parts[3], 10) || 1 };
      }
      return res;
  }

  function fromSeries(map, seriesNb, season, episode) {
      const info = map.series[seriesNb];
      const imdbId = info && info.i ? info.i : '';
      return {
          ok: true,
          type: 'series',
          imdbId,
          season: parseInt(season, 10) || 1,
          episode: parseInt(episode, 10) || 1,
          title: info ? info.n : '',
          year: info ? info.y : '',
          reason: imdbId ? '' : (info ? 'no-imdb' : 'series-not-found')
      };
  }

  async function resolveCeeId(targetId) {
      const parts = String(targetId || '').split(':');
      if (parts[0] !== 'cee' || !parts[1]) return { ok: false, reason: 'not-cee' };
      const nb = parts[1];
      const map = await loadMap();
      if (!map) return liveFallback(nb, parts);

      if (parts.length >= 4) {
          if (map.series[nb]) return fromSeries(map, nb, parts[2], parts[3]);
          return liveFallback(nb, parts);
      }

      const ep = map.eps[nb];
      if (ep) return fromSeries(map, ep[0], ep[1], ep[2]);

      const mv = map.movies[nb];
      if (mv) {
          return {
              ok: true,
              type: 'movie',
              imdbId: mv.i || '',
              title: mv.n || '',
              year: mv.y || '',
              reason: mv.i ? '' : 'no-imdb'
          };
      }
      return liveFallback(nb, parts);
  }

  return { resolveCeeId, loadMap };
})();

const filler = (() => {
  const axios = require('axios');

  function normalizeBase(raw) {
      let u = String(raw || '').trim();
      if (!u) return '';
      u = u.replace(/^stremio:\/\//i, 'https://');
      if (!/^https?:\/\//i.test(u)) return '';
      u = u.replace(/[?#].*$/, '').replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '');
      return u;
  }
  const BASE = normalizeBase(process.env.AIOMETADATA_URL);
  let BASE_HOST = '';
  try { BASE_HOST = BASE ? new URL(BASE).host : ''; } catch { BASE_HOST = ''; }

  const FETCH_TIMEOUT_MS = 20000;
  const CACHE_TTL_MS = 6 * 3600 * 1000;
  const FAIL_RETRY_MS = 5 * 60 * 1000;
  const MAX_SHOWS = 100;
  const MAX_SCAN = 1000;

  const showCache = new Map();
  const inflight = new Map();
  let warnedNoUrl = false;

  const posInt = v => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : null;
  };

  function buildShow(videos) {
      const seq = [];
      for (const v of videos || []) {
          if (!v) continue;
          const s = posInt(v.season);
          const e = posInt(v.episode != null ? v.episode : v.number);
          if (!s || !e) continue;
          const mixed = v.isMixedFiller === true;
          const filler = v.isFiller === true && !mixed;
          const entry = { s, e, id: String(v.id || ''), filler, mixed };
          const score = Number(v.imdbRating);
          if (score > 0 && score <= 10) entry.rating = { score, votes: posInt(v.imdbVotes) };
          seq.push(entry);
      }
      seq.sort((a, b) => a.s - b.s || a.e - b.e);
      const index = new Map();
      const uniq = [];
      for (const x of seq) {
          const key = x.s + ':' + x.e;
          if (index.has(key)) continue;
          index.set(key, uniq.length);
          uniq.push(x);
      }
      let maxS1 = 0;
      for (const x of uniq) if (x.s === 1 && x.e > maxS1) maxS1 = x.e;
      return { seq: uniq, index, maxS1 };
  }

  async function fetchShow(key) {
      const t0 = Date.now();
      const r = await axios.get(BASE + '/meta/series/' + (key.startsWith('kitsu:') ? key : encodeURIComponent(key)) + '.json', {
          timeout: FETCH_TIMEOUT_MS,
          responseType: 'json',
          headers: { 'User-Agent': 'Nuvio-AI-Subs', 'Accept': 'application/json' }
      });
      const body = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      const videos = body && body.meta && Array.isArray(body.meta.videos) ? body.meta.videos : null;
      if (!videos) throw new Error('رد aiometadata بلا قائمة حلقات');
      const show = buildShow(videos);
      if (!show.seq.length) throw new Error('aiometadata لم يرجع حلقات عادية');
      show.imdb = String(body.meta._imdbId || body.meta.imdb_id || '');
      return show;
  }

  async function getShow(key) {
      const hit = showCache.get(key);
      if (hit && Date.now() - hit.at < (hit.ok ? CACHE_TTL_MS : FAIL_RETRY_MS)) return hit.ok ? hit : null;
      if (inflight.has(key)) return inflight.get(key);
      const p = fetchShow(key)
          .then(show => {
              if (showCache.size >= MAX_SHOWS) {
                  const oldest = showCache.keys().next().value;
                  if (oldest) showCache.delete(oldest);
              }
              const entry = { at: Date.now(), ok: true, seq: show.seq, index: show.index, maxS1: show.maxS1, imdb: show.imdb };
              showCache.set(key, entry);
              return entry;
          })
          .catch(e => {
              console.error('[فلر] تعذّر قراءة aiometadata لـ ' + key + (BASE_HOST ? ' (' + BASE_HOST + ')' : '') + ': ' + e.message);
              showCache.set(key, { at: Date.now(), ok: false });
              return null;
          })
          .finally(() => { inflight.delete(key); });
      inflight.set(key, p);
      return p;
  }

  async function skipKitsu(targetId, kid, kepRaw, detail) {
      if (!/^\d+$/.test(kid)) return null;
      const kep = posInt(kepRaw);
      if (!kep) return null;
      const t0 = Date.now();
      const show = await getShow('kitsu:' + kid);
      if (!show) return null;

      const tm = /^(tt\d+):/.exec(String(targetId));
      if (tm && /^tt\d+$/.test(show.imdb || '') && show.imdb !== tm[1]) {
          console.log('[فلر] kitsu:' + kid + ': رقم IMDb عند aiometadata (' + show.imdb + ') لا يطابق ' + tm[1] + ' ⟵ تجاوز الحشو متوقف لهذه الحلقة.');
          return null;
      }

      const cur = show.seq.findIndex(x => x.id === 'kitsu:' + kid + ':' + kep);
      if (cur < 0) return null;

      const nextIdx = cur + 1;
      const nextItem = show.seq[nextIdx];
      if (!nextItem || !nextItem.filler) return null;

      let to = nextIdx;
      while (show.seq[to] && show.seq[to].filler && to - nextIdx < MAX_SCAN) to++;
      const target = show.seq[to];
      if (!target || target.filler) return detail ? { allFiller: true } : null;
      const tmk = /^kitsu:(\d+):(\d+)$/.exec(target.id);
      if (!tmk || tmk[1] !== kid) return null;

      return {
          targetId: target.id,
          from: String(nextItem.e),
          to: String(target.e),
          skipped: to - nextIdx,
          kind: target.mixed ? 'mixed' : 'canon',
          ms: Date.now() - t0
      };
  }

  async function skipFillerAhead(targetId, kitsuId, kitsuEp, detail) {
      if (!targetId) return null;
      if (!BASE) {
          if (!warnedNoUrl) {
              warnedNoUrl = true;
              console.log('[فلر] AIOMETADATA_URL غير مضبوط في Render ⟵ تجاوز الحشو متوقف (التجهيز يعمل بالحلقة التالية العادية).');
          }
          return null;
      }
      if (kitsuId) return skipKitsu(targetId, String(kitsuId).trim(), kitsuEp, detail);
      const m = /^(tt\d+):(\d+):(\d+)$/.exec(String(targetId));
      if (!m) return null;
      const imdbId = m[1];
      const season = parseInt(m[2], 10);
      const ep = parseInt(m[3], 10);
      if (!(season >= 1) || !(ep >= 1)) return null;

      const t0 = Date.now();
      const show = await getShow(imdbId);
      if (!show) return null;

      let absolute = false;
      let cur = show.index.get(season + ':' + ep);
      if (cur === undefined) {
          if (season === 1 && ep > show.maxS1 && ep <= show.seq.length) {
              cur = ep - 1;
              absolute = true;
          } else {
              return null;
          }
      }

      const nextIdx = cur + 1;
      const nextItem = show.seq[nextIdx];
      if (!nextItem || !nextItem.filler) return null;

      let to = nextIdx;
      while (show.seq[to] && show.seq[to].filler && to - nextIdx < MAX_SCAN) to++;
      const target = show.seq[to];
      if (!target || target.filler) return detail ? { allFiller: true } : null;

      const idOf = i => absolute ? (imdbId + ':1:' + (i + 1)) : (imdbId + ':' + show.seq[i].s + ':' + show.seq[i].e);
      const labelOf = i => {
          const x = show.seq[i];
          return (absolute || x.s === season) ? String(absolute ? i + 1 : x.e) : x.s + 'x' + x.e;
      };

      return {
          targetId: idOf(to),
          from: labelOf(nextIdx),
          to: labelOf(to),
          skipped: to - nextIdx,
          kind: target.mixed ? 'mixed' : 'canon',
          ms: Date.now() - t0
      };
  }

  async function episodeRating(imdb, season, episode) {
      if (!BASE) return null;
      const show = await getShow(imdb);
      if (!show || (show.imdb && show.imdb !== imdb)) return null;
      let index = show.index.get(season + ':' + episode);
      if (index === undefined && +season === 1 && +episode > show.maxS1 && +episode <= show.seq.length) {
          // Only infer absolute numbering across a continuous regular episode list.
          let s = 1, e = 0;
          for (const row of show.seq.slice(0, +episode)) {
              if (row.s === s + 1 && row.e === 1) { s++; e = 0; }
              if (row.s !== s || row.e !== ++e) return null;
          }
          index = +episode - 1;
      }
      return show.seq[index]?.rating || null;
  }

  return {
      episodeRating,
      skipFillerAhead,
      _test: {
          normalizeBase,
          buildShow,
          reset() { showCache.clear(); inflight.clear(); warnedNoUrl = false; }
      }
  };
})();

const tmdb = (() => {
  const axios = require('axios');
  let httpAgent, httpsAgent;
  try { ({ httpAgent, httpsAgent } = require('../../../utils/httpAgents')); } catch (e) {}
  const BASE = 'https://api.themoviedb.org/3';
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
  const MAX_CAST = 40;
  const cache = new Map();
  function authConfig(userKey) {
    const rawKey = userKey || '';
    const key = String(rawKey).replace(/["'\s]/g, '').replace(/^Bearer/i, '');
    if (!key) return null;
    if (key.length > 40) return { headers: { Authorization: `Bearer ${key}` }, params: {} };
    return { headers: {}, params: { api_key: key } };
  }
  async function tmdbGet(path, params = {}, userKey = null) {
    const auth = authConfig(userKey);
    if (!auth) throw new Error('TMDB API Key غير موجود في الإعدادات');
    const r = await axios.get(BASE + path, {
      headers: auth.headers,
      params: { ...auth.params, ...params },
      timeout: 8000,
      httpAgent, httpsAgent
    });
    return r.data;
  }
  function parseStremioId(id) {
    const parts = String(id || '').trim().split(':');
    const imdbId = parts[0];
    const season = parts[1] ? parseInt(parts[1], 10) : null;
    const episode = parts[2] ? parseInt(parts[2], 10) : null;
    return { imdbId, season: Number.isInteger(season) ? season : null, episode: Number.isInteger(episode) ? episode : null };
  }
  const genderLetter = g => (g === 1 ? 'F' : g === 2 ? 'M' : null);
  function cleanCharacter(name) {
    const n = String(name || '')
      .replace(/\((?:[^)]*)\)/g, '')
      .replace(/\[(?:[^\]]*)\]/g, '')
      .split('/')[0]
      .replace(/\s+/g, ' ')
      .trim();
    if (!n) return '';
    if (/^(self|himself|herself|themselves|narrator|uncredited|various|extra)$/i.test(n)) return '';
    return n;
  }
  function addEntry(list, seen, character, actor, gender, order) {
    const ch = cleanCharacter(character);
    const g = genderLetter(gender);
    if (!ch || !g) return;
    const k = ch.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    list.push({ character: ch, actor: actor || '', gender: g, order: order ?? 999 });
  }
  async function getTmdbCast(stremioId, userKey = null) {
    const { imdbId, season, episode } = parseStremioId(stremioId);
    if (!/^tt\d+$/.test(imdbId || '')) return { ok: false, reason: 'الرقم ليس IMDb صالح', cast: [], promptBlock: '' };
    const safeKeySuffix = userKey ? userKey.slice(-4) : 'env';
    const cacheKey = `${imdbId}:${season || ''}:${episode || ''}-${safeKeySuffix}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.t < CACHE_TTL_MS) return hit.data;
    try {
      const found = await tmdbGet(`/find/${imdbId}`, { external_source: 'imdb_id' }, userKey);
      const wantTv = season !== null;
      const movie = (found.movie_results || [])[0];
      const tv = (found.tv_results || [])[0];
      const ep = (found.tv_episode_results || [])[0];
      let kind, id, title;
      if (wantTv && tv) { kind = 'tv'; id = tv.id; title = tv.name; }
      else if (!wantTv && movie) { kind = 'movie'; id = movie.id; title = movie.title; }
      else if (tv) { kind = 'tv'; id = tv.id; title = tv.name; }
      else if (movie) { kind = 'movie'; id = movie.id; title = movie.title; }
      else if (ep) { kind = 'tv'; id = ep.show_id; title = ep.name; }
      else return { ok: false, reason: 'ما لقيت العمل على TMDB', cast: [], promptBlock: '' };
      const list = [];
      const seen = new Set();
      let overviewText = '';
      if (kind === 'movie') {
        const c = await tmdbGet(`/movie/${id}`, { append_to_response: 'credits' }, userKey);
        overviewText = c.overview || (movie && movie.overview) || '';
        for (const p of (c.credits?.cast || [])) addEntry(list, seen, p.character, p.name, p.gender, p.order);
      } else {
        const jobs = [tmdbGet(`/tv/${id}/aggregate_credits`, {}, userKey)];
        if (season !== null && episode !== null) {
          jobs.push(tmdbGet(`/tv/${id}/season/${season}/episode/${episode}`, { append_to_response: 'credits' }, userKey));
        }
        const [agg, epDetails] = await Promise.allSettled(jobs);
        if (epDetails && epDetails.status === 'fulfilled') {
          overviewText = epDetails.value.overview || '';
          const epCredits = epDetails.value.credits || {};
          for (const p of [...(epCredits.cast || []), ...(epCredits.guest_stars || [])]) {
            addEntry(list, seen, p.character, p.name, p.gender, p.order);
          }
        }
        if (agg.status === 'fulfilled') {
          for (const p of (agg.value.cast || [])) {
            const roles = (p.roles || []).slice().sort((a, b) => (b.episode_count || 0) - (a.episode_count || 0));
            addEntry(list, seen, roles[0] && roles[0].character, p.name, p.gender, p.order);
          }
        }
        if (!overviewText && tv) overviewText = tv.overview || '';
      }
      list.sort((a, b) => a.order - b.order);
      const cast = list.slice(0, MAX_CAST);
      const promptBlock = cast.length
        ? `STORY OVERVIEW:\n${overviewText || 'No overview available.'}\n\nKNOWN CHARACTERS (from TMDB; M = male, F = female). Use only to decide gender when the line or story clearly refers to this character:\n` +
          cast.map(c => `${c.character} = ${c.gender}`).join('\n')
        : '';
      const data = { ok: cast.length > 0, source: 'tmdb', kind, title, cast, promptBlock };
      cache.set(cacheKey, { t: Date.now(), data });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      return data;
    } catch (e) {
      const msg = (e.response && e.response.data && e.response.data.status_message) || e.message;
      return { ok: false, reason: `TMDB فشل: ${msg}`, cast: [], promptBlock: '' };
    }
  }
  async function getOriginalLanguage(imdbId, type, userKey) {
    if (!userKey) return '';
    try {
      const result = await tmdbGet('/find/' + imdbId, { external_source: 'imdb_id' }, userKey);
      const matches = type === 'series' ? result.tv_results : result.movie_results;
      return String(matches && matches[0] && matches[0].original_language || '').toLowerCase();
    } catch (e) { return ''; }
  }
  return { getTmdbCast, parseStremioId, getOriginalLanguage };
})();

const episodeRatingCache = new Map();
const ratingHttp = require('axios');
const episodePattern = /^(tt\d{5,12}):(\d{1,3}):(\d{1,4})$/;

async function fetchEpisodeRating(target, trace) {
  const [, imdb, season, episode] = target.match(episodePattern);
  const signal = AbortSignal.timeout(3200);
  const options = { signal, timeout: 2500, maxContentLength: 2 * 1024 * 1024 };
  const base = 'https://api.imdbapi.dev/titles/' + imdb;
  async function lookup(season, episode) {
    trace.lookups.push(imdb + ":" + season + ":" + episode);
    trace.stage = "episodes";
    let pageToken;
    const visited = new Set();
    do {
      const { data } = await ratingHttp.get(base + '/episodes', {
        ...options, params: { season, pageSize: 50, pageToken }
      });
      const row = data.episodes?.find(e => Number(e.season) === +season && Number(e.episodeNumber) === +episode);
      if (row) {
        const score = Number(row.rating?.aggregateRating), votes = Number(row.rating?.voteCount);
        trace.score = score || null;
        trace.votes = votes || null;
        if (!(score > 0 && score <= 10)) return { unrated: true };
        return { score, votes: Number.isSafeInteger(votes) && votes > 0 ? votes : null, duration: Number(row.runtimeSeconds) || 0 };
      }
      visited.add(pageToken);
      pageToken = data.nextPageToken;
    } while (pageToken && !visited.has(pageToken) && visited.size < 40);
    return null;
  }
  async function ratingForEpisode() {
    const direct = await lookup(season, episode);
    if (direct || +season !== 1 || +episode < 2) return direct;
    // Some anime tracks use season one and the continuous episode number.
    trace.stage = "seasons";
    const { data } = await ratingHttp.get(base + '/seasons', options);
    const seasons = (data.seasons || []).filter(s => +s.season > 0).sort((a,b) => a.season - b.season);
    let remaining = +episode;
    for (const [i, item] of seasons.entries()) {
      if (+item.season !== i + 1 || !Number.isSafeInteger(item.episodeCount) || item.episodeCount < 1) break;
      if (remaining <= item.episodeCount) {
        if (!i) break;
        const mapped = await lookup(String(i + 1), remaining);
        if (!mapped || mapped.unrated) return null;
        return { ...mapped, intro: await opening(String(i + 1), remaining).catch(() => null) };
      }
      remaining -= item.episodeCount;
    }
    return null;
  }
  async function opening(season, episode) {
    const { data } = await ratingHttp.get('https://api.introdb.app/segments', {
      ...options, params: { imdb_id: imdb, season, episode }
    });
    if (!data.intro) return null;
    const start = data.intro.start_sec ?? data.intro.start_ms / 1000;
    const end = data.intro.end_sec ?? data.intro.end_ms / 1000;
    return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start ? { start, end } : null;
  }
  const [rating, intro] = await Promise.all([ratingForEpisode().catch(error => {
    trace.error = signal.aborted ? 'deadline' : (error.response?.status || error.code || 'request_failed');
    return null;
  }), opening(season, episode).catch(() => null)]);
  if (!rating || rating.unrated) {
    // getShow coalesces and caches requests for the filler and rating paths.
    let timer;
    try {
      const alternative = await Promise.race([
        filler.episodeRating(imdb, season, episode),
        new Promise(resolve => { timer = setTimeout(resolve, 1200, null); })
      ]);
      if (alternative) {
        Object.assign(trace, alternative, { source: 'AIOMetadata', result: 'ok' });
        return { ...alternative, intro };
      }
    } finally { clearTimeout(timer); }
  }
  trace.result = trace.error ? 'fetch_failed' : !rating ? 'episode_not_resolved' : rating.unrated ? 'rating_missing' : 'ok';
  return rating && !rating.unrated ? { intro, ...rating } : null;
}

function getEpisodeRating(target, diagnostic) {
  if (typeof target !== 'string' || !episodePattern.test(target)) return null;
  const cached = episodeRatingCache.get(target);
  function deliver(entry, cacheHit) {
    if (!diagnostic) return entry.promise;
    return entry.promise.then(value => {
      Object.assign(diagnostic, entry.trace, { cacheHit });
      return value;
    });
  }
  if (cached && cached.until > Date.now()) return deliver(cached, true);
  if (episodeRatingCache.size >= 600) episodeRatingCache.delete(episodeRatingCache.keys().next().value);
  const entry = { until: Date.now() + 60000, trace: { target, lookups: [] } };
  entry.promise = fetchEpisodeRating(target, entry.trace).then(value => {
    entry.until = Date.now() + (value ? 6 * 3600000 : 60000);
    return value;
  });
  episodeRatingCache.set(target, entry);
  return deliver(entry, false);
}

module.exports = { getEpisodeRating, anilist, animeCast, ceeMap, filler, tmdb };

if (require.main === module) {
  (async () => {
    const id = process.argv[2];
    if (!id) { console.log('اكتب رقم IMDb، مثال: node metadata.js tt0111161'); process.exit(1); }
    const t0 = Date.now();
    const r = await tmdb.getTmdbCast(id);
    console.log(`النتيجة: ${r.ok ? 'نجح' : 'فشل'} | ${r.title || ''} | ${r.kind || ''} | ${Date.now() - t0}ms`);
    if (!r.ok) console.log('السبب:', r.reason);
    r.cast.forEach(c => console.log(`  ${c.character}  (${c.actor})  ->  ${c.gender}`));
    console.log('\n--- النص اللي يروح للذكاء الاصطناعي ---\n' + r.promptBlock);
  })();
}
