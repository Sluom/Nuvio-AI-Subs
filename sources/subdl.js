const { TSUBDL, TSUBDL_LABEL } = require('../core/source-identity');
const axios = require('axios');
const { createHmac, randomBytes } = require('node:crypto');
const { requestAioSubDL } = (() => {
'use strict';
const axios = require('axios');
const API = 'https://api.subdl.com/api/v1/subtitles';

// AIOsubs-style IMDb search. No alternate account, proxy, challenge handling,
// download replay or token acquisition. Keep the same caller-owned API key.
async function requestAioSubDL({ key, imdbId, season, episode, isSeries, wanted }) {
    const params = {
        imdb_id: imdbId,
        api_key: key,
        type: isSeries ? 'tv' : 'movie',
        ...(isSeries ? { season_number: season, episode_number: episode } : {}),
        languages: wanted.join(',')
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
        const response = await axios.get(API, {
            params,
            timeout: 2000,
            signal: controller.signal,
            maxRedirects: 0,
            headers: { 'User-Agent': 'NuvioSubtitles v1.0.0', Accept: 'application/json' }
        });
        const data = response.data || {};
        const rows = Array.isArray(data.subtitles) ? data.subtitles : Array.isArray(data.results) ? data.results : [];
        if (!data.status && !rows.length) return [];
        // AIOsubs accepts a nonempty list without a status flag. Only actual
        // subtitle rows proceed to the common language/episode/pack filters.
        if (data.status === false) return [];
        return rows;
    } finally {
        clearTimeout(timer);
    }
}
return { requestAioSubDL };
})();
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
// Used only by the existing operational AIO failure line.
let aioErrorSalt;
try { aioErrorSalt = randomBytes(32); } catch { /* Unrecognized codes stay redacted. */ }
const codes = new Set(['download_token_required', 'download_limit_exceeded', 'invalid_api_key', 'rate_limit_exceeded', 'too_many_requests',
    'unauthorized', 'forbidden', 'not_found', 'account_suspended', 'invalid_request', 'link_expired',
    'timeout', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
    'ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE', 'ERR_CANCELED', 'ERR_INVALID_URL', 'ERR_FR_TOO_MANY_REDIRECTS',
    'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
    'Z_DATA_ERROR', 'Z_BUF_ERROR', 'ERR_BUFFER_TOO_LARGE']);
const knownText = new Map([
    ['too many requests', 'too_many_requests'], ['daily download limit exceeded', 'download_limit_exceeded'],
    ['download limit exceeded', 'download_limit_exceeded'], ['invalid api key', 'invalid_api_key'],
    ['forbidden', 'forbidden'], ['unauthorized', 'unauthorized'], ['not found', 'not_found'],
    ['invalid subdl response', 'invalid_subdl_response'], ['empty subdl subtitle', 'empty_subdl_subtitle'],
    ['عدد ملفات zip أكبر من الحد', 'archive_entry_count_limit'], ['اسم ملف zip أطول من الحد', 'archive_name_length_limit'],
    ['تداخل مجلدات zip أكبر من الحد', 'archive_path_depth_limit'], ['بيانات zip غير سليمة', 'archive_size_or_crc_mismatch'],
    ['ملف الترجمة المضغوط غير مدعوم أو أكبر من الحد', 'archive_member_size_or_encryption_or_compression_limit'],
    ['عنوان ترجمة غير صالح', 'invalid_subtitle_url'], ['وجهة تنزيل الترجمة غير مسموحة', 'download_destination_not_allowed'],
    ['ترميز تنزيل غير مدعوم', 'download_content_encoding_not_supported'], ['عدد تحويلات التنزيل تجاوز الحد', 'redirect_limit'],
    ['تحويل تنزيل غير آمن', 'redirect_downgrade_rejected'], ['ملف التنزيل أكبر من الحد', 'download_size_limit'],
    ['ملف الـ zip لا يحتوي على أي ملف ترجمة صالح (srt/ass/ssa)', 'no_supported_subtitle_member'],
]);
function safeAioErrorCode(v) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
    const value = String(v);
    // Never expose a raw provider error code in the operational log.
    if (codes.has(value)) return value;
    const fixed = knownText.get(value.trim().toLowerCase());
    if (fixed) return fixed;
    if (/^الـ ZIP فيه \d+ ملف ولا يوجد ملف للحلقة \d+$/.test(value)) return 'archive_no_requested_episode';
    if (/^ملف الـ ZIP \([\s\S]{1,1024}\) ليس للحلقة \d+$/.test(value)) return 'single_archive_member_episode_mismatch';
    let ref;
    try { ref = aioErrorSalt && createHmac('sha256', aioErrorSalt).update(value).digest('hex').slice(0, 24); } catch { return null; }
    return ref ? 'opaque#' + ref : null;
}
function aioHttpStatus(value) {
  return /^(?:\d{1,9})$/.test(String(value ?? '')) && +value <= 599 ? +value : null;
}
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
    _source: route === 'strem.top' ? TSUBDL : 'subdl',
    _route: route
  };
}
async function getJson(url, timeout) {
  let lastErr = null;
  for (let i = 0; i < USER_AGENTS.length; i++) {
    try {
      const r = await axios.get(url, {
        headers: { 'User-Agent': USER_AGENTS[i], 'Accept': 'application/json' },
        timeout
      });
      return r.data;
    } catch (e) {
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
async function subdlRequest(key, params) {
  const qs = new URLSearchParams({ api_key: key, ...params });
  return (await getJson(`${SUBDL_API}?${qs.toString()}`, 10000)) || {};
}
const isNotFound = d => !!d && !d.status && NOT_FOUND_RE.test(String(d.error || ''));
function resolveTmdb(key, imdbId, isSeries, baseParams) {
  const hit = idCache.get(imdbId);
  if (hit && hit.until > Date.now()) return Promise.resolve(hit);
  if (idPending.has(imdbId)) return idPending.get(imdbId);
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
        const data = await subdlRequest(key, { ...baseParams, film_name: rec.name });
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
async function fetchOfficial({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack, coverage, packSearch, pinPack }) {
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
    const first = await subdlRequest(key, params);
    if (!packSearch || !Array.isArray(first.subtitles)) return first;
    const subtitles = [...first.subtitles];
    for (let page = 2; page <= Number(first.total_pages); page++) {
      const next = await subdlRequest(key, { ...params, page: String(page) });
      if (!next.status || !Array.isArray(next.subtitles)) throw new Error('SubDL page unavailable');
      if (!next.subtitles.length) break;
      subtitles.push(...next.subtitles);
    }
    return { ...first, subtitles };
  }
  const runBoth = idParams => Promise.allSettled([
    query({ ...idParams, ...baseParams }),
    packSearch ? Promise.resolve({ status: true, subtitles: [] }) : subdlRequest(key, { ...idParams, ...baseParams, hi: '1' })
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
      const rec = await resolveTmdb(key, imdbId, isSeries, baseParams);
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
      if (coverage && !isNotFound(d)) throw new Error('SubDL unavailable');
      if (!isNotFound(d)) console.log(`[SubDL] رد غير متوقع: ${d.error || 'بدون تفاصيل'}`);
      return [];
    }
    return d.subtitles;
  };
  const normal = take(normalRes);
  const hiList = take(hiRes);
  return mapOfficialRows({ normal, hiList, wanted, season, episode, isSeries, includePacks, keepPack, coverage, packSearch, pinPack });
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
function mapOfficialRows({ normal, hiList = [], wanted, season, episode, isSeries, includePacks, keepPack, coverage, packSearch, pinPack, aio = false }) {
  const hiPaths = new Set(hiList.filter(s => s && s.url && s.hi === true).map(s => cleanPath(s.url)));
  const wantedSet = new Set(wanted);
  const epNum = Number(episode);
  const out = [];
  const rangeOut = [];
  for (const s of [...normal, ...hiList]) {
    if (!s || !(aio ? s.full_url || s.url : s.url)) continue;
    if ((aio || pinPack) && isSeries && s.season != null && Number(s.season) !== Number(season)) continue;
    let isRange = false;
    if (s.full_season) {
      if (!includePacks) continue;
      if (isSeries && season != null && s.season != null && Number(s.season) !== Number(season) && !(packSearch && !Number(s.season))) continue;
    } else if (!packSearch && isSeries && s.episode != null && Number(s.episode) !== epNum) {
      const ef = Number(s.episode_from), ee = Number(s.episode_end);
      if (!(includePacks && ef > 0 && ee > ef && ee <= 5000 && epNum >= ef && epNum <= ee)) continue;
      isRange = true;
    }
    if (packSearch && !s.full_season && s.episode > 0 && !(Number(s.episode_end) > Number(s.episode_from))) continue;
    const langCode = detectLang(s.language) || detectLang(s.lang);
    if (!langCode || !wantedSet.has(langCode)) continue;
    const path = cleanPath(s.url || s.full_url);
    if (aio && !safeAioLink(s.full_url || s.url)) continue;
    const item = makeSub({
      url: absUrl(s.full_url || s.url),
      name: s.release_name || s.name,
      langCode,
      hi: hiPaths.has(path) || looksHearingImpaired(s, langCode) || (aio && [true, 1, '1'].includes(s.hearing_impaired)),
      format: guessFormat(s, path),
      route: aio ? 'aio' : isRange ? 'official-range' : 'official'
    });
    item.uploader = s.author || s.uploader;
    if (s.season != null && Number(s.season) > 0) {
      const from = Number(s.episode_from ?? s.episode), to = Number(s.episode_end ?? s.episode);
      if (s.full_season) item._pinScope = { season: +s.season, from: null, to: null };
      else if (from > 0 && to >= from) item._pinScope = { season: +s.season, from, to };
    }
    if (coverage) {
      item.coverageSeason = Number(s.season);
    }
    (isRange ? rangeOut : out).push(item);
  }
  if (coverage) return out.concat(rangeOut);
  const normalRanges = out.length < 2 ? rangeOut.slice(0, MAX_RANGE_PACKS) : [];
  out.push(...normalRanges);
  if (keepPack) out.push(...rangeOut.filter(item => !normalRanges.includes(item) && keepPack(item)));
  return out;
}
async function fetchAio({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack }) {
  const rows = await requestAioSubDL({ key, imdbId, season, episode, isSeries, wanted });
  return mapOfficialRows({ normal: rows, wanted, season, episode, isSeries, includePacks, keepPack, aio: true });
}
function mapStremioList(list, route, wantedSet, fallbackLang, pinEpisode) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || !item.url) { continue; }
    if (pinEpisode && ((item.season != null && Number(item.season) !== Number(pinEpisode.season)) ||
        (item.episode != null && Number(item.episode) !== Number(pinEpisode.episode)))) continue;
    const declaredLang = detectLang(item.lang || item.language);
    const langCode = declaredLang || (!pinEpisode && fallbackLang) || null;
    if (!langCode || !wantedSet.has(langCode)) { continue; }
    const url = absUrl(item.url);
    const name = item.release_name || item.name || item.SubFileName || item.title || item.id;
    const sub = makeSub({
      url,
      name: name ? String(name) : '',
      langCode,
      hi: looksHearingImpaired(item, langCode),
      format: guessFormat(item, url),
      route
    });
    if (route === 'strem.top') {
      sub._pinOwner = item.author || item.uploader;
      if (+item.season > 0 && +item.episode > 0) sub._pinScope = { season: +item.season, from: +item.episode, to: +item.episode };
    }
    out.push(sub);
  }
  return out;
}
function stremConfig(key, langCode) {
  return Buffer.from(`${key}/${langCode}/hiInclude/`).toString('base64').replace(/=/g, '');
}
async function fetchStremTop({ key, imdbId, season, episode, isSeries, langCode, wantedSet, pinPack }) {
  const mediaType = isSeries ? 'series' : 'movie';
  const targetId = isSeries ? `${imdbId}:${season}:${episode}` : imdbId;
  const data = await getJson(`${SUBDL_STREM}/${stremConfig(key, langCode)}/subtitles/${mediaType}/${targetId}.json`, 9000);
  return mapStremioList(data && data.subtitles, 'strem.top', wantedSet, langCode, pinPack && { season, episode });
}
async function fetchMirror({ imdbId, season, episode, isSeries, wanted, wantedSet }) {
  const mediaType = isSeries ? 'series' : 'movie';
  const targetId = isSeries ? `${imdbId}:${season}:${episode}` : imdbId;
  const data = await getJson(`${SUBDL_MIRROR}/subtitles/${mediaType}/${targetId}.json`, 5000);
  return mapStremioList(data && data.subtitles, 'mirror', wantedSet, wanted.length === 1 ? wanted[0] : null);
}
async function getSubDL({ imdbId, season, episode, apiKey, languages, includePacks, keepPack, onlyTop = false, pinPack = false }) {
  const key = String(apiKey || '').trim();
  if (!key) {
    const label = onlyTop ? TSUBDL_LABEL : 'SubDL';
    console.log(`[${label}] لا يوجد مفتاح SubDL في إعدادات الإضافة، تخطيت ${label}.`);
    return [];
  }
  if (!imdbId || !/^tt\d+$/.test(imdbId)) {
    const label = onlyTop ? TSUBDL_LABEL : 'SubDL';
    console.log(`[${label}] رقم IMDb غير صالح (${imdbId || 'فاضي'})، تخطيت ${label}.`);
    return [];
  }
  const isSeries = season != null && episode != null;
  const wanted = (languages && languages.length ? languages : FOREIGN_LANGS)
    .map(c => String(c).toUpperCase()).filter(c => SUBDL_LANGS[c]);
  if (!wanted.length) return [];
  const wantedSet = new Set(wanted);
  const proxyLang = wanted.includes('EN') ? 'EN' : wanted[0];
  const tag = `${imdbId}${isSeries ? ` S${season}E${episode}` : ''} [${wanted.length === 1 ? wanted[0] : 'عدة لغات'}]`;
  const routes = [
    ['official', () => fetchOfficial({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack })],
    ['aio', () => fetchAio({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack })],
    ['strem.top', () => fetchStremTop({ key, imdbId, season, episode, isSeries, langCode: proxyLang, wantedSet, pinPack })]
  ].filter(([route]) => !onlyTop || route === 'strem.top');
  const settled = await Promise.allSettled(routes.map(([, fn]) => fn()));
  settled.forEach((r, i) => {
    if (r.status !== 'rejected') return;
    const route = routes[i][0];
    const label = route === 'strem.top' ? TSUBDL_LABEL : 'SubDL';
    const reason = route === 'aio' ? safeAioErrorCode(r.reason?.code) || aioHttpStatus(r.reason?.response?.status) || 'unavailable' : errText(r.reason);
    console.log(`[${label}] مسار ${route === 'strem.top' ? label : route} فشل لـ ${tag}: ${reason}`);
  });
  const unique = [];
  const seenRows = new Map();
  for (const s of settled.filter(r => r.status === 'fulfilled').flatMap(r => r.value)) {
    const k = cleanPath(s.url);
    if (!k) { continue; }
    const previous = seenRows.get(k);
    if (previous) {
      // Same archive: never download both. Prefer a provider-issued download
      // token over an unsigned link only when the independent search supplied it.
      if (s._route === 'aio' && previous._route !== 'aio' &&
          s.langCode === previous.langCode && s.hearingImpaired === previous.hearingImpaired && hasDownloadToken(s.url) && !hasDownloadToken(previous.url)) {
        unique[unique.indexOf(previous)] = s;
        seenRows.set(k, s);
      }
      continue;
    }
    seenRows.set(k, s);
    unique.push(s);
  }
  unique.sort((a, b) => (+a.hearingImpaired - +b.hearingImpaired) || ((b.lang === 'eng') - (a.lang === 'eng')));
  return unique;
}
const getTSubDL = opts => getSubDL({ ...opts, onlyTop: true });
module.exports = { fetchOfficial, getSubDL, getTSubDL, SUBDL_LANGS, FOREIGN_LANGS };
