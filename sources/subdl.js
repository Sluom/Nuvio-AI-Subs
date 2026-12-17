const axios = require('axios');
const obs = require('./subdl-observe');
const { requestAioSubDL } = require('./subdl-aio');
const SUBDL_API = 'https://api.subdl.com/api/v1/subtitles';
const SUBDL_DL = 'https://dl.subdl.com';
const SUBDL_STREM = 'https://subdl.strem.top';
const SUBDL_MIRROR = 'https://subdl-stremio.vercel.app';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const USER_AGENTS = [BROWSER_UA, 'NuvioSubtitles v1.0.0'];
const SUBDL_LANGS = {
  EN: 'eng', JA: 'jpn', TR: 'tur', FA: 'per', RU: 'rus',
  KO: 'kor', FR: 'fre', ES: 'spa', HI: 'hin', PT: 'por',
  BR_PT: 'pob', ZH: 'chi', DE: 'ger', IT: 'ita', ID: 'ind',
  AR: 'ara', HE: 'heb'
};
const FOREIGN_LANGS = Object.keys(SUBDL_LANGS).filter(c => c !== 'AR' && c !== 'HE');
const NAME_TO_CODE = {
  english: 'EN', japanese: 'JA', turkish: 'TR', farsi_persian: 'FA', persian: 'FA',
  russian: 'RU', korean: 'KO', french: 'FR', spanish: 'ES', hindi: 'HI',
  portuguese: 'PT', brazilian_portuguese: 'BR_PT', chinese: 'ZH',
  german: 'DE', italian: 'IT', indonesian: 'ID', arabic: 'AR', hebrew: 'HE'
};
const ALIAS_TO_CODE = {
  en: 'EN', eng: 'EN', ja: 'JA', jpn: 'JA', jap: 'JA', tr: 'TR', tur: 'TR',
  fa: 'FA', per: 'FA', fas: 'FA', ru: 'RU', rus: 'RU', ko: 'KO', kor: 'KO',
  fr: 'FR', fre: 'FR', fra: 'FR', es: 'ES', spa: 'ES', hi: 'HI', hin: 'HI',
  pt: 'PT', por: 'PT', pt_br: 'BR_PT', br_pt: 'BR_PT', pb: 'BR_PT', pob: 'BR_PT',
  zh: 'ZH', zho: 'ZH', chi: 'ZH', chs: 'ZH', cht: 'ZH',
  de: 'DE', ger: 'DE', deu: 'DE', it: 'IT', ita: 'IT', id: 'ID', ind: 'ID',
  ar: 'AR', ara: 'AR', ar_sa: 'AR',
  he: 'HE', heb: 'HE', iw: 'HE'
};
function detectLang(raw) {
  const s = String(raw || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (!s) return null;
  if (ALIAS_TO_CODE[s]) return ALIAS_TO_CODE[s];
  if (NAME_TO_CODE[s]) return NAME_TO_CODE[s];
  const first = s.split(/[_(]/)[0];
  return ALIAS_TO_CODE[first] || NAME_TO_CODE[first] || null;
}
const HI_REGEX = /\bsdh\b|\bcc\b|hearing[\s._-]*impaired|hard[\s._-]*of[\s._-]*hearing|\bhoh\b|closed[\s._-]*caption|\bdeaf\b|\bh\.i\b/;
function looksHearingImpaired(item, langCode) {
  if (item.hi === true || item.hi === 1 || item.hi === '1') return true;
  const text = [item.release_name, item.name, item.SubFileName, item.title, item.id, item.url]
    .filter(Boolean).map(x => String(x).toLowerCase()).join(' ');
  if (HI_REGEX.test(text)) return true;
  return langCode !== 'HI' && /[\s._-]hi[\s._-]/.test(` ${text} `);
}
function guessFormat(item, url) {
  const t = [url, item.release_name, item.name, item.SubFileName, item.title]
    .filter(Boolean).join(' ').toLowerCase();
  return (/\.(ass|ssa)(?:$|[?\s])/.test(t) || /\[(ass|ssa)\]/.test(t)) ? 'ass' : 'srt';
}
const cleanPath = p => String(p).split('?')[0];
const errText = e => `${e?.response?.status || e?.code || ''} ${e?.message || ''}`.trim();
function absUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return `${SUBDL_DL}${s.startsWith('/') ? '' : '/'}${s}`;
}
function makeSub({ url, name, langCode, hi, format, route }) {
  return {
    url,
    fileName: name || 'SubDL',
    lang: SUBDL_LANGS[langCode] || 'eng',
    langCode,
    hearingImpaired: !!hi,
    format,
    _source: route === 'strem.top' ? 'subdl-top' : 'subdl',
    _route: route
  };
}
async function getJson(url, timeout, trace) {
  let lastErr = null;
  for (let i = 0; i < USER_AGENTS.length; i++) {
    const started = trace ? Date.now() : 0;
    try {
      const r = await axios.get(url, {
        headers: { 'User-Agent': USER_AGENTS[i], 'Accept': 'application/json' },
        timeout
      });
      obs.searchAttempt(trace, i + 1, r, null, Date.now() - started);
      obs.receive(trace, r.data);
      return r.data;
    } catch (e) {
      obs.searchAttempt(trace, i + 1, null, e, Date.now() - started);
      lastErr = e;
      if (e?.response?.status !== 403) break;
    }
  }
  throw lastErr;
}
const NOT_FOUND_RE = /can'?t find movie or tv/i;
const CINEMETA = 'https://v3-cinemeta.strem.io';
const ID_OK_TTL_MS = 24 * 3600 * 1000;
const ID_FAIL_TTL_MS = 30 * 60 * 1000;
const ID_RETRY_TTL_MS = 2 * 60 * 1000;
const MAX_ID_CACHE = 500;
const MAX_RANGE_PACKS = 3;
const idCache = new Map();
const idPending = new Map();
const loggedOnce = new Set();
function logOnce(k, msg) {
  if (loggedOnce.has(k)) return;
  if (loggedOnce.size >= 1000) loggedOnce.clear();
  loggedOnce.add(k);
  console.log(msg);
}
function setIdCache(imdbId, rec) {
  if (idCache.size >= MAX_ID_CACHE && !idCache.has(imdbId)) idCache.delete(idCache.keys().next().value);
  idCache.set(imdbId, rec);
}
async function subdlRequest(key, params, observation) {
  const trace = obs.start(observation, 'official', { method: params.imdb_id ? 'imdb' : params.tmdb_id ? 'tmdb' : 'name', hi: params.hi === '1', page: Number(params.page) || 1 });
  const qs = new URLSearchParams({ api_key: key, ...params });
  return (await getJson(`${SUBDL_API}?${qs.toString()}`, 10000, trace)) || {};
}
const isNotFound = d => !!d && !d.status && NOT_FOUND_RE.test(String(d.error || ''));
function resolveTmdb(key, imdbId, isSeries, baseParams, observation) {
  const hit = idCache.get(imdbId);
  if (hit && hit.until > Date.now()) { obs.emit(observation, 'identity_lookup_cache', { tmdbKnown: !!hit.tmdbId }); return Promise.resolve(hit); }
  if (idPending.has(imdbId)) { obs.emit(observation, 'identity_lookup_shared', {}); return idPending.get(imdbId); }
  const p = (async () => {
    const rec = { tmdbId: null, name: null, until: Date.now() + ID_RETRY_TTL_MS };
    try {
      const meta = await axios.get(`${CINEMETA}/meta/${isSeries ? 'series' : 'movie'}/${imdbId}.json`, { timeout: 4000 });
      const nm = meta && meta.data && meta.data.meta && meta.data.meta.name;
      rec.name = nm ? String(nm).trim() : null;
    } catch (e) {
      rec.name = null;
    }
    if (rec.name) {
      rec.until = Date.now() + ID_FAIL_TTL_MS;
      try {
        const data = await subdlRequest(key, { ...baseParams, film_name: rec.name }, observation);
        if (Array.isArray(data.subtitles)) for (const row of data.subtitles) obs.rowEvent(row, 'provider_filter', { reason: 'title_lookup_identity_only' });
        const found = Array.isArray(data.results) ? data.results.find(r => r && r.imdb_id === imdbId && r.tmdb_id) : null;
        if (found) {
          rec.tmdbId = String(found.tmdb_id);
          rec.until = Date.now() + ID_OK_TTL_MS;
        }
      } catch (e) {
        rec.until = Date.now() + ID_RETRY_TTL_MS;
      }
    }
    setIdCache(imdbId, rec);
    return rec;
  })().finally(() => idPending.delete(imdbId));
  idPending.set(imdbId, p);
  return p;
}
async function fetchOfficial({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack, coverage, packSearch, observation }) {
  const distinct = observation === undefined;
  if (distinct) {
    observation = obs.open(imdbId, season, episode, packSearch ? 'official_only_pack' : coverage ? 'official_only_coverage' : 'official_only');
    obs.emit(observation, 'search_start', { imdb: observation?.imdb, season: observation?.season, episode: observation?.episode, mode: observation?.mode, languages: wanted });
  }
  let reported;
  try {
  const baseParams = {
    languages: wanted.join(','),
    type: isSeries ? 'tv' : 'movie',
    ...(coverage ? { comment: '1' } : {}),
    subs_per_page: '30'
  };
  if (isSeries && season != null) {
    baseParams.season_number = String(season);
    if (!packSearch) baseParams.episode_number = String(episode);
    baseParams.season = String(season);
    if (!packSearch) baseParams.episode = String(episode);
  }
  async function query(params) {
    const first = await subdlRequest(key, params, observation);
    if (!packSearch || !Array.isArray(first.subtitles)) return first;
    const subtitles = [...first.subtitles];
    for (let page = 2; page <= Number(first.total_pages); page++) {
      const next = await subdlRequest(key, { ...params, page: String(page) }, observation);
      if (!next.status || !Array.isArray(next.subtitles)) throw new Error('SubDL page unavailable');
      if (!next.subtitles.length) break;
      subtitles.push(...next.subtitles);
    }
    return { ...first, subtitles };
  }
  const runBoth = idParams => Promise.allSettled([
    query({ ...idParams, ...baseParams }),
    packSearch ? Promise.resolve({ status: true, subtitles: [] }) : subdlRequest(key, { ...idParams, ...baseParams, hi: '1' }, observation)
  ]);
  const bothMissing = r => r[0].status === 'fulfilled' && isNotFound(r[0].value) && (packSearch || (r[1].status === 'fulfilled' && isNotFound(r[1].value)));
  const cached = idCache.get(imdbId);
  const tmdbFirst = !!(cached && cached.tmdbId && cached.until > Date.now());
  let res = await runBoth(tmdbFirst ? { tmdb_id: cached.tmdbId } : { imdb_id: imdbId });
  if (bothMissing(res)) {
    if (tmdbFirst) {
      idCache.delete(imdbId);
      res = await runBoth({ imdb_id: imdbId });
    } else {
      const rec = await resolveTmdb(key, imdbId, isSeries, baseParams, observation);
      if (rec.tmdbId) {
        const res2 = await runBoth({ tmdb_id: rec.tmdbId });
        if (!bothMissing(res2)) {
          res = res2;
          logOnce('ok:' + imdbId, `[SubDL] ${imdbId}: بحث IMDb ما لقى العنوان ⟵ لقيته بالاسم "${rec.name}" (TMDB ${rec.tmdbId}) ⟵ أستخدمه لهذا العنوان`);
        }
      } else {
        logOnce('no:' + imdbId, `[SubDL] ${imdbId}: بحث IMDb ما لقى العنوان وبحث الاسم${rec.name ? ' "' + rec.name + '"' : ''} ما أكد نفس العنوان`);
      }
    }
  }
  const normalRes = res[0], hiRes = res[1];
  if (normalRes.status === 'rejected' && hiRes.status === 'rejected') throw normalRes.reason;
  if (bothMissing(res)) console.log(`[SubDL] ${imdbId}: رد غير متوقع: ${normalRes.value.error}`);
  const take = r => {
    if (r.status !== 'fulfilled') {
      if (coverage) throw r.reason;
      return [];
    }
    const d = r.value;
    if (!d.status || !Array.isArray(d.subtitles)) {
      if (!d.status) obs.responseRowsSkipped(d, 'provider_unsuccessful_status');
      if (coverage && !isNotFound(d)) throw new Error('SubDL unavailable');
      if (!isNotFound(d)) console.log(`[SubDL] رد غير متوقع: ${d.error || 'بدون تفاصيل'}`);
      return [];
    }
    return d.subtitles;
  };
  const normal = take(normalRes);
  const hiList = take(hiRes);
  reported = mapOfficialRows({ normal, hiList, wanted, season, episode, isSeries, includePacks, keepPack, coverage, packSearch });
  return reported;
  } finally {
    if (distinct) obs.standaloneDone(observation, reported);
  }
}
function safeAioLink(value) {
  try {
    const u = new URL(absUrl(value));
    return u.origin === SUBDL_DL && !u.username && !u.password &&
      ![...u.searchParams.keys()].some(k => /^(?:api[-_]?key|key)$/i.test(k));
  } catch { return false; }
}
function hasDownloadToken(value) {
  try {
    const params = new URL(value).searchParams;
    return ['download_token', 'token'].some(k => params.has(k) && !!params.get(k));
  } catch { return false; }
}
function mapOfficialRows({ normal, hiList = [], wanted, season, episode, isSeries, includePacks, keepPack, coverage, packSearch, aio = false }) {
  const hiPaths = new Set(hiList.filter(s => s && s.url && s.hi === true).map(s => cleanPath(s.url)));
  const wantedSet = new Set(wanted);
  const epNum = Number(episode);
  const out = [];
  const rangeOut = [];
  for (const s of [...normal, ...hiList]) {
    if (!s || !(aio ? s.full_url || s.url : s.url)) { obs.rowEvent(s, 'provider_filter', { reason: 'missing_link' }); continue; }
    if (aio && isSeries && s.season != null && Number(s.season) !== Number(season)) { obs.rowEvent(s, 'provider_filter', { reason: 'season_mismatch' }); continue; }
    let isRange = false;
    if (s.full_season) {
      if (!includePacks) { obs.rowEvent(s, 'provider_filter', { reason: 'pack_disabled' }); continue; }
      if (isSeries && season != null && s.season != null && Number(s.season) !== Number(season) && !(packSearch && !Number(s.season))) { obs.rowEvent(s, 'provider_filter', { reason: 'season_mismatch' }); continue; }
    } else if (!packSearch && isSeries && s.episode != null && Number(s.episode) !== epNum) {
      const ef = Number(s.episode_from), ee = Number(s.episode_end);
      if (!(includePacks && ef > 0 && ee > ef && ee <= 5000 && epNum >= ef && epNum <= ee)) { obs.rowEvent(s, 'provider_filter', { reason: 'episode_mismatch' }); continue; }
      isRange = true;
    }
    if (packSearch && !s.full_season && s.episode > 0 && !(Number(s.episode_end) > Number(s.episode_from))) { obs.rowEvent(s, 'provider_filter', { reason: 'pack_search_excludes_single_episode' }); continue; }
    const langCode = detectLang(s.language) || detectLang(s.lang);
    if (!langCode || !wantedSet.has(langCode)) { obs.rowEvent(s, 'provider_filter', { reason: 'language_not_requested_or_unknown' }); continue; }
    const path = cleanPath(s.url || s.full_url);
    if (aio && !safeAioLink(s.full_url || s.url)) { obs.rowEvent(s, 'provider_filter', { reason: 'invalid_aio_download_link' }); continue; }
    console.log('[SubDL Auth source]', JSON.stringify({ selected: s.full_url ? 'full_url' : 'url' }));
    const item = makeSub({
      url: absUrl(s.full_url || s.url),
      name: s.release_name || s.name,
      langCode,
      hi: hiPaths.has(path) || looksHearingImpaired(s, langCode) || (aio && [true, 1, '1'].includes(s.hearing_impaired)),
      format: guessFormat(s, path),
      route: aio ? 'aio' : isRange ? 'official-range' : 'official'
    });
    item.uploader = s.author || s.uploader;
    obs.carry(s, item);
    obs.rowEvent(item, 'provider_mapping', { reason: 'mapped', format: item.format, hi: item.hearingImpaired, normalizedLanguage: langCode, range: isRange });
    if (coverage) {
      item.coverageSeason = Number(s.season);
    }
    (isRange ? rangeOut : out).push(item);
  }
  if (coverage) return out.concat(rangeOut);
  const normalRanges = out.length < 2 ? rangeOut.slice(0, MAX_RANGE_PACKS) : [];
  out.push(...normalRanges);
  if (keepPack) out.push(...rangeOut.filter(item => !normalRanges.includes(item) && keepPack(item)));
  for (const item of rangeOut) if (!out.includes(item)) obs.rowEvent(item, 'provider_filter', { reason: 'episode_range_pack_policy' });
  return out;
}
async function fetchAio({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack, observation }) {
  const trace = obs.start(observation, 'aio', { method: 'imdb', hi: 'included', page: 1 });
  const rows = await requestAioSubDL({ key, imdbId, season, episode, isSeries, wanted, trace });
  return mapOfficialRows({ normal: rows, wanted, season, episode, isSeries, includePacks, keepPack, aio: true });
}
function mapStremioList(list, route, wantedSet, fallbackLang) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || !item.url) { obs.rowEvent(item, 'provider_filter', { reason: 'missing_link' }); continue; }
    const declaredLang = detectLang(item.lang || item.language);
    const langCode = declaredLang || fallbackLang || null;
    if (!langCode || !wantedSet.has(langCode)) { obs.rowEvent(item, 'provider_filter', { reason: 'language_not_requested_or_unknown' }); continue; }
    const url = absUrl(item.url);
    const name = item.release_name || item.name || item.SubFileName || item.title || item.id;
    out.push(makeSub({
      url,
      name: name ? String(name) : '',
      langCode,
      hi: looksHearingImpaired(item, langCode),
      format: guessFormat(item, url),
      route
    }));
    obs.carry(item, out[out.length - 1]);
    obs.rowEvent(out[out.length - 1], 'provider_mapping', { reason: 'mapped', format: out[out.length - 1].format, hi: out[out.length - 1].hearingImpaired, normalizedLanguage: langCode, languageFallback: !declaredLang });
  }
  return out;
}
function stremConfig(key, langCode) {
  return Buffer.from(`${key}/${langCode}/hiInclude/`).toString('base64').replace(/=/g, '');
}
async function fetchStremTop({ key, imdbId, season, episode, isSeries, langCode, wantedSet, observation }) {
  const mediaType = isSeries ? 'series' : 'movie';
  const targetId = isSeries ? `${imdbId}:${season}:${episode}` : imdbId;
  const data = await getJson(`${SUBDL_STREM}/${stremConfig(key, langCode)}/subtitles/${mediaType}/${targetId}.json`, 9000, obs.start(observation, 'strem.top', { method: 'imdb', hi: 'included' }));
  return mapStremioList(data && data.subtitles, 'strem.top', wantedSet, langCode);
}
async function fetchMirror({ imdbId, season, episode, isSeries, wanted, wantedSet }) {
  const mediaType = isSeries ? 'series' : 'movie';
  const targetId = isSeries ? `${imdbId}:${season}:${episode}` : imdbId;
  const data = await getJson(`${SUBDL_MIRROR}/subtitles/${mediaType}/${targetId}.json`, 5000);
  return mapStremioList(data && data.subtitles, 'mirror', wantedSet, wanted.length === 1 ? wanted[0] : null);
}
async function getSubDL({ imdbId, season, episode, apiKey, languages, includePacks, keepPack, observation, onlyTop = false }) {
  const key = String(apiKey || '').trim();
  if (!key) {
    console.log('[SubDL] لا يوجد مفتاح SubDL في إعدادات الإضافة، تخطيت SubDL.');
    return [];
  }
  if (!imdbId || !/^tt\d+$/.test(imdbId)) {
    console.log(`[SubDL] رقم IMDb غير صالح (${imdbId || 'فاضي'})، تخطيت SubDL.`);
    return [];
  }
  const isSeries = season != null && episode != null;
  const wanted = (languages && languages.length ? languages : FOREIGN_LANGS)
    .map(c => String(c).toUpperCase()).filter(c => SUBDL_LANGS[c]);
  if (!wanted.length) return [];
  const wantedSet = new Set(wanted);
  const proxyLang = wanted.includes('EN') ? 'EN' : wanted[0];
  const tag = `${imdbId}${isSeries ? ` S${season}E${episode}` : ''} [${wanted.length === 1 ? wanted[0] : 'عدة لغات'}]`;
  observation ||= obs.open(imdbId, season, episode, wanted.includes('AR') ? 'arabic' : 'foreign');
  obs.emit(observation, 'search_start', { imdb: observation?.imdb, season: observation?.season, episode: observation?.episode, mode: observation?.mode, languages: wanted });
  const routes = [
    ['official', () => fetchOfficial({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack, observation })],
    ['aio', () => fetchAio({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack, observation })],
    ['strem.top', () => fetchStremTop({ key, imdbId, season, episode, isSeries, langCode: proxyLang, wantedSet, observation })]
  ].filter(([route]) => !onlyTop || route === 'strem.top');
  const settled = await Promise.allSettled(routes.map(([, fn]) => fn()));
  settled.forEach((r, i) => {
    obs.emit(observation, 'route_finished', { route: routes[i][0], status: r.status, mapped: r.status === 'fulfilled' ? r.value.length : 0, ...(r.status === 'rejected' && { httpStatus: obs.status(r.reason?.response?.status), code: obs.safe(r.reason?.code) }) });
    if (r.status === 'rejected') console.log(`[SubDL] مسار ${routes[i][0]} فشل لـ ${tag}: ${routes[i][0] === 'aio' ? obs.safe(r.reason?.code) || obs.status(r.reason?.response?.status) || 'unavailable' : errText(r.reason)}`);
  });
  const unique = [];
  const seenRows = new Map();
  for (const s of settled.filter(r => r.status === 'fulfilled').flatMap(r => r.value)) {
    const k = cleanPath(s.url);
    if (!k) { obs.rowEvent(s, 'provider_dedup', { reason: 'missing_path' }); continue; }
    const previous = seenRows.get(k);
    if (previous) {
      // Same archive: never download both. Prefer a provider-issued download
      // token over an unsigned link only when the independent search supplied it.
      if (s._route === 'aio' && previous._route !== 'aio' &&
          s.langCode === previous.langCode && s.hearingImpaired === previous.hearingImpaired && hasDownloadToken(s.url) && !hasDownloadToken(previous.url)) {
        unique[unique.indexOf(previous)] = s;
        seenRows.set(k, s);
        obs.rowEvent(previous, 'provider_dedup', { reason: 'duplicate_replaced_by_provider_token_link' }, s);
      } else {
        obs.rowEvent(s, 'provider_dedup', { reason: 'duplicate_clean_download_path' }, previous);
      }
      continue;
    }
    seenRows.set(k, s);
    unique.push(s);
  }
  unique.sort((a, b) => (+a.hearingImpaired - +b.hearingImpaired) || ((b.lang === 'eng') - (a.lang === 'eng')));
  for (const item of unique) obs.rowEvent(item, 'search_returned', { reason: observation?.expired ? 'late_after_source_timeout' : 'forwarded' });
  obs.searchDone(observation, unique);
  return unique;
}
const getSubDLTop = opts => getSubDL({ ...opts, onlyTop: true });
module.exports = { fetchOfficial, getSubDL, getSubDLTop, SUBDL_LANGS, FOREIGN_LANGS };
