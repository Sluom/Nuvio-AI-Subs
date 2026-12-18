const { TSUBDL, sourceId } = require('../core/source-identity');
const axios = require('axios');
const { getSubDL, getTSubDL } = require('./subdl');
const { getSubSource } = require('./subsource');
const { settings } = require('../core/core');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const ADDONS = [
  ['Wizdom', 'https://4b139a4b7f94-wizdom-stremio-v2.baby-beamup.club'],
  ['fusiontv', 'https://stremiosubs.fusiontv.co']
];

const LANGS = {
  he: { re: /^he(b|$|[-_])/, iso3: 'heb', subdl: 'HE', subsource: 'hebrew', name: 'العبرية' },
  hi: { re: /^hi(n|$|[-_])/, iso3: 'hin', subdl: 'HI', subsource: 'hindi', name: 'الهندية' }
};

const SDH_RE = /\bsdh\b|\bhoh\b|\bcc\b|\bdeaf\b|hearing[\s._-]*impaired|closed[\s._-]*caption/;
const ASS_RE = /\.(ass|ssa)(?:$|[?\s])|\[(ass|ssa)\]/;

const textOf = s => [s.title, s.id, s.url, s.name, s.fileName, s.SubFileName, s.subtitleFileName]
  .filter(Boolean).map(x => String(x).toLowerCase()).join(' ');

function usable(s, code) {
  if (!s || !s.url) return false;
  if (s.hearingImpaired === true || s.SubHearingImpaired === '1' || s.SubHearingImpaired === 1) return false;
  const t = textOf(s);
  if (SDH_RE.test(t) || (code === 'he' && /\bhi\b/.test(t))) return false;
  if (s.format === 'ass' || s.format === 'ssa' || ASS_RE.test(t)) return false;
  return true;
}

const pick = (s, code, src) => ({
  url: s.url,
  lang: LANGS[code].iso3,
  fileName: s.fileName || s.title || s.name || s.SubFileName || s.subtitleFileName || src,
  format: 'srt',
  hearingImpaired: false,
  _source: src
});

const langOk = (s, code) => LANGS[code].re.test(String((s && s.lang) || '').toLowerCase());

const stageOs = (osList, code) =>
  (osList || []).filter(s => s && langOk(s, code) && usable(s, code)).map(s => pick(s, code, 'opensubtitles'));

async function stageAddon(base, type, targetId, code, src) {
  const r = await axios.get(base + '/subtitles/' + type + '/' + targetId + '.json', {
    timeout: 8000,
    headers: { 'User-Agent': UA, 'Accept': 'application/json' }
  });
  const list = Array.isArray(r.data && r.data.subtitles) ? r.data.subtitles : [];
  return list.filter(s => s && langOk(s, code) && usable(s, code)).map(s => pick(s, code, src));
}

async function stageSubdl(a, code, onlyTop = false) {
  const list = await (onlyTop ? getTSubDL : getSubDL)({
    imdbId: a.imdbId, season: a.season, episode: a.episode,
    apiKey: a.subdlKey, languages: [LANGS[code].subdl]
  });
  return list.filter(s => usable(s, code)).map(s => pick(s, code, s._source || 'subdl'));
}

async function stageSubsource(a, code) {
  const list = await getSubSource({
    imdbId: a.imdbId, season: a.season, episode: a.episode,
    apiKey: a.subsourceKey, language: LANGS[code].subsource
  });
  return list.filter(s => usable(s, code)).map(s => pick(s, code, 'subsource'));
}

const BUDGET_MS = 7000;
const CACHE_TTL = 30 * 60 * 1000;
const SHORT_TTL = 2 * 60 * 1000;
const cache = new Map();

async function getHebHindiSubs(a) {
  const want = a.want || 4;
  if (!a.imdbId) return [];
  const fullKey = a.targetId || [a.imdbId, a.season, a.episode].join(':');
  const searchSites = !!settings.get('show_ai_always');
  const cKey = searchSites ? fullKey : fullKey + ':no-subdl-subsource';
  // An existing full list is still usable when searches are disabled.
  const fullHit = !searchSites && cache.get(fullKey);
  const hit = fullHit && Date.now() - fullHit.time < fullHit.ttl ? fullHit : cache.get(cKey);
  if (hit && Date.now() - hit.time < hit.ttl) return hit.list;
  const out = [];
  const store = (list, ttl) => {
    if (searchSites !== !!settings.get('show_ai_always')) return;
    cache.set(cKey, { time: Date.now(), list, ttl });
    if (cache.size > 100) cache.delete(cache.keys().next().value);
  };
  const run = collect(a, want, out).then(() => store(out.slice(), CACHE_TTL));
  const timer = new Promise(resolve => setTimeout(() => {
    console.log('[عبري/هندي] انتهت المهلة (' + (BUDGET_MS / 1000) + 's)، أكمل بما وُجد: ' + out.length + '/' + want);
    store(out.slice(), SHORT_TTL);
    resolve();
  }, BUDGET_MS));
  await Promise.race([run.catch(() => {}), timer]);
  return out.slice();
}

async function collect(a, want, out) {
  let limit;
  const take = list => {
    for (const s of list) {
      if (out.length >= limit) return;
      if (!out.some(o => o.url === s.url)) out.push(s);
    }
  };
  const safe = (label, p) => Promise.resolve(p).catch(e => {
    console.log('[' + label + '] فشل: ' + (e && e.message));
    return [];
  });
  for (const code of ['he', 'hi']) {
    limit = code === 'he' ? Math.min(2, want) : want;
    if (out.length >= limit) continue;
    const parts = [];
    const fromOs = stageOs(a.osList, code);
    parts.push('OpenSubtitles v3=' + fromOs.length);
    take(fromOs);
    if (out.length < limit) {
      const addons = await Promise.all(
        ADDONS.map(([name, base]) => safe(name, stageAddon(base, a.type, a.targetId, code, name.toLowerCase())))
      );
      addons.forEach((l, i) => { parts.push(ADDONS[i][0] + '=' + l.length); take(l); });
    } else {
      ADDONS.forEach(([name]) => parts.push(name + '=-'));
    }
    if (out.length < limit) {
      const keyed = await Promise.all([
        safe('SubDL', stageSubdl(a, code)),
        safe('Subsource', stageSubsource(a, code))
      ]);
      parts.push('SubDL=' + keyed[0].length, 'Subsource=' + keyed[1].length);
      keyed.forEach(take);
    } else {
      parts.push('SubDL=-', 'Subsource=-');
    }
    console.log('[' + LANGS[code].name + '] ' + parts.join(' | ') + ' | المجموع=' + out.length + '/' + want);
  }
}

// A pin search must bypass the capped/cached general Hebrew/Hindi list.
async function getHebHindiPinSources(args, site, lang, readOsList) {
  const code = lang === 'heb' ? 'he' : lang === 'hin' ? 'hi' : null;
  if (!code) return [];
  if (site === 'subdl') return stageSubdl(args, code);
  if (sourceId(site) === TSUBDL) return stageSubdl(args, code, true);
  if (site === 'subsource') return stageSubsource(args, code);
  if (site === 'opensubtitles') return stageOs(await readOsList(), code);
  const addon = ADDONS.find(([name]) => name.toLowerCase() === site);
  return addon ? stageAddon(addon[1], args.type, args.targetId, code, site) : [];
}

module.exports = { getHebHindiSubs, getHebHindiPinSources };
