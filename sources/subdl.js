const axios = require('axios');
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
    _source: 'subdl',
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
async function fetchOfficial({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack, coverage, packSearch }) {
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
  const hiPaths = new Set(hiList.filter(s => s && s.url && s.hi === true).map(s => cleanPath(s.url)));
  const wantedSet = new Set(wanted);
  const epNum = Number(episode);
  const out = [];
  const rangeOut = [];
  for (const s of [...normal, ...hiList]) {
    if (!s || !s.url) continue;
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
    const path = cleanPath(s.url);
    const item = makeSub({
      url: absUrl(path),
      name: s.release_name || s.name,
      langCode,
      hi: hiPaths.has(path) || looksHearingImpaired(s, langCode),
      format: guessFormat(s, path),
      route: isRange ? 'official-range' : 'official'
    });
    if (process.env.SUBDL_V2_API_KEY) require('./subdl-rescue').remember(item.url, {
      nId: s.n_id, imdbId, season, episode, language: langCode, pack: Boolean(s.full_season || isRange)
    });
    item.uploader = s.author || s.uploader;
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
function mapStremioList(list, route, wantedSet, fallbackLang) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || !item.url) continue;
    const langCode = detectLang(item.lang || item.language) || fallbackLang || null;
    if (!langCode || !wantedSet.has(langCode)) continue;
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
  }
  return out;
}
function stremConfig(key, langCode) {
  return Buffer.from(`${key}/${langCode}/hiInclude/`).toString('base64').replace(/=/g, '');
}
async function fetchStremTop({ key, imdbId, season, episode, isSeries, langCode, wantedSet }) {
  const mediaType = isSeries ? 'series' : 'movie';
  const targetId = isSeries ? `${imdbId}:${season}:${episode}` : imdbId;
  const data = await getJson(`${SUBDL_STREM}/${stremConfig(key, langCode)}/subtitles/${mediaType}/${targetId}.json`, 9000);
  return mapStremioList(data && data.subtitles, 'strem.top', wantedSet, langCode);
}
async function fetchMirror({ imdbId, season, episode, isSeries, wanted, wantedSet }) {
  const mediaType = isSeries ? 'series' : 'movie';
  const targetId = isSeries ? `${imdbId}:${season}:${episode}` : imdbId;
  const data = await getJson(`${SUBDL_MIRROR}/subtitles/${mediaType}/${targetId}.json`, 5000);
  return mapStremioList(data && data.subtitles, 'mirror', wantedSet, wanted.length === 1 ? wanted[0] : null);
}
async function getSubDL({ imdbId, season, episode, apiKey, languages, includePacks, keepPack }) {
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
  const routes = [
    ['official', () => fetchOfficial({ key, imdbId, season, episode, isSeries, wanted, includePacks, keepPack })],
    ['strem.top', () => fetchStremTop({ key, imdbId, season, episode, isSeries, langCode: proxyLang, wantedSet })]
  ];
  const settled = await Promise.allSettled(routes.map(([, fn]) => fn()));
  settled.forEach((r, i) => {
    if (r.status === 'rejected') console.log(`[SubDL] مسار ${routes[i][0]} فشل لـ ${tag}: ${errText(r.reason)}`);
  });
  const seen = new Set();
  const unique = settled
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value)
    .filter(s => {
      const k = cleanPath(s.url);
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  unique.sort((a, b) => (+a.hearingImpaired - +b.hearingImpaired) || ((b.lang === 'eng') - (a.lang === 'eng')));
  if (process.env.SUBDL_V2_API_KEY) {
    const { remember } = require('./subdl-rescue');
    for (const s of unique) remember(s.url, { imdbId, season, episode });
  }
  return unique;
}
module.exports = { fetchOfficial, getSubDL, SUBDL_LANGS, FOREIGN_LANGS };
