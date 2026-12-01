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
module.exports = { getTmdbCast, parseStremioId, getOriginalLanguage };
if (require.main === module) {
  (async () => {
    const id = process.argv[2];
    if (!id) { console.log('اكتب رقم IMDb، مثال: node tmdb.js tt0111161'); process.exit(1); }
    const t0 = Date.now();
    const r = await getTmdbCast(id);
    console.log(`النتيجة: ${r.ok ? 'نجح' : 'فشل'} | ${r.title || ''} | ${r.kind || ''} | ${Date.now() - t0}ms`);
    if (!r.ok) console.log('السبب:', r.reason);
    r.cast.forEach(c => console.log(`  ${c.character}  (${c.actor})  ->  ${c.gender}`));
    console.log('\n--- النص اللي يروح للذكاء الاصطناعي ---\n' + r.promptBlock);
  })();
}
