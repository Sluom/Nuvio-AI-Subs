const { markProfile } = require('./mark-profile');
const axios = require('axios');
const crypto = require('crypto');
const { getSubDL } = require('./subdl');
const { getSubSource } = require('./subsource');
const { getOsCom, isOsComUrl, downloadOsComText } = require('./oscom');
const { getWyzieAss } = require('./wyzie');
const { hasEgyptianSpelling } = require('../ai/arabic-spelling');
const settings = require('../core/core').settings;
const srcpins = require('../core/core').sourcePins;

function forgetResults(imdbId, season, episode) {
    const prefix = [imdbId, season, episode].join(':') + ':';
    for (const key of [...resultCache.keys()]) if (key.startsWith(prefix)) resultCache.delete(key);
}

module.exports = { isHearingImpairedMeta, detectSdhInLines, forgetResults, fetchOsLegacyArabic, fetchOsMirrorArabic, getArabicSubsForCorrection, getRawArabicSubContent, resolveEpInfoForUrl, verifyArabicSub, subdlArabic: { isSubdl, checkText: checkedSubdlText, status: subdlVerificationStatus, verifyOriginal: verifySubdlOriginal, logReplacement: logSubdlReplacement, logAlternative: logSubdlAlternative, logDelivered: logSubdlDelivery, logSaved: logSavedSubdl }, _t: { buildFinalArabicLists, applyAssSlots, applySiteSlots, parseAssSlots, markRetryRecovered } };

const cleanPath = p => String(p || '').split('?')[0];

const LEGACY_AGENTS = ['TemporaryUserAgent', 'VLSub 0.10.3'];

const SOURCE_TIMEOUTS = { os_legacy: 4500, os_mirror: 3200, subdl: 3800, subsource: 3800, oscom: 3500, wyzie: 3500 };
const FAST_VERIFY_WINDOW_MS = 2800;
const VERIFY_TIMEOUT_MS = 2600;

const BG_SOURCE_TIMEOUTS = { os_legacy: 12000, os_mirror: 8000, subdl: 12000, subsource: 12000, oscom: 10000, wyzie: 10000 };
const BG_VERIFY_WINDOW_MS = 35000;
const BG_VERIFY_TIMEOUT_MS = 10000;
const BG_MAX_ZIPS_PER_SITE = 35;

const CONCURRENCY_LIMIT = 8;
const MAX_SRT_PER_SITE = 20;
const OSCOM_VERIFY_EACH = 2;
const CORRECTOR_MAX = 4;
const READY_SRT_PER_SITE = 4;
const RESULT_TTL = 30 * 60 * 1000;
// Partial verification must not freeze an unfinished list for the full result
// TTL. Use the existing failed-download cache interval; durable lists keep 90 days.
const DL_PENDING_GRACE_MS = 30 * 1000;
const MAX_RESULT_CACHE = 100;
const VERIFY_LEGACY = false;

function slotSite(token) {
    const t = String(token || '').trim().toLowerCase();
    if (!t) return '';
    if (t === 'any' || t === '*') return 'any';
    if (t === 'subdl') return 'subdl';
    if (t === 'subsource' || t === 'subs') return 'subsource';
    if (t.startsWith('wyz') || t === 'wiz' || t === 'wyzie') return 'wyzie';
    if (t === 'org' || t === 'legacy' || t === 'os_legacy') return 'os_legacy';
    if (t === 'com' || t === 'oscom') return 'oscom';
    if (t === 'os' || t === 'mirror' || t === 'opensubtitles') return 'opensubtitles';
    return '';
}

function parseAssSlots(raw, max) {
    const tokens = String(raw || '').split(/[\s,;|]+/).filter(Boolean).slice(0, max);
    const bad = [];
    const slots = tokens.map(t => {
        const site = slotSite(t);
        if (!site) bad.push(t);
        return site || 'any';
    });
    return { slots: slots.some(x => x !== 'any') ? slots : [], bad };
}

const slotStates = {};
function currentSlotsFor(key, label) {
    const raw = String(settings.get(key) || '');
    const c = slotStates[key];
    if (c && c.raw === raw) return c.state;
    const p = parseAssSlots(raw, 4);
    const state = { slots: p.slots, sites: new Set(p.slots.filter(x => x !== 'any')), bad: p.bad };
    slotStates[key] = { raw, state };
    if (p.slots.length) console.log('[ترتيب ' + label + ' 📌] ' + p.slots.join(','));
    if (p.bad.length) console.log('[ترتيب ' + label + ' ⚠️] أسماء غير معروفة اعتُبرت any: ' + p.bad.join(','));
    return state;
}
const currentAssSlots = () => currentSlotsFor('ass_slots', 'ASS');
const currentSrtSlots = () => currentSlotsFor('srt_slots', 'SRT');

function applyAssSlots(list, slots) { return applySiteSlots(list, slots || currentAssSlots().slots, 'ASS'); }

function applySiteSlots(list, slots, label, signature) {
    if (!slots.length || !Array.isArray(list) || !list.length) return list;
    slots = slots.slice();
    while (slots.length < CORRECTOR_MAX) slots.push('any');
    const pool = list.slice();
    const sigOf = signature || (x => (x && x._sig && !/^wyzie:/.test(String(x._sig))) ? String(x._site) + '|' + String(x._sig) : '');
    const used = new Set();
    const skipped = {};
    const dups = new Set();
    const takeFrom = pred => {
        for (let j = 0; j < pool.length; j++) {
            const x = pool[j];
            if (!x || !pred(x)) continue;
            const sg = sigOf(x);
            if (sg && used.has(sg)) { if (!dups.has(x)) { dups.add(x); skipped[x._site] = (skipped[x._site] || 0) + 1; } continue; }
            if (sg) used.add(sg);
            return pool.splice(j, 1)[0];
        }
        return null;
    };
    const chosen = new Array(slots.length).fill(null);
    if (signature) {
        const owners = new Map();
        const choices = slots.map(site => site === 'any' ? [] : pool.filter(item => item._site === site));
        const place = (i, visited) => {
            const free = choices[i].find(item => !visited.has(sigOf(item)) && !owners.has(sigOf(item)));
            if (free) {
                owners.set(sigOf(free), i);
                chosen[i] = free;
                return true;
            }
            // Free a shared translation if the earlier slot has another release from its own site.
            for (const item of choices[i]) {
                const key = sigOf(item);
                if (visited.has(key)) continue;
                visited.add(key);
                if (place(owners.get(key), visited)) {
                    owners.set(key, i);
                    chosen[i] = item;
                    return true;
                }
            }
            return false;
        };
        choices.forEach((items, i) => { if (items.length) place(i, new Set()); });
        for (const item of chosen) {
            if (!item) continue;
            used.add(sigOf(item));
            pool.splice(pool.indexOf(item), 1);
        }
    } else {
        slots.forEach((site, i) => {
            if (site === 'any') return;
            chosen[i] = takeFrom(x => x._site === site);
        });
    }
    const out = [];
    for (let i = 0; i < slots.length; i++) {
        if (chosen[i]) out.push(chosen[i]);
        else { const g = takeFrom(() => true); if (g) out.push(g); }
    }
    const sk = Object.keys(skipped);
    if (sk.length) console.log('[' + label + ' 🧩] خانات ' + label + ': تخطيت ترجمات مطابقة حرفياً لخانة سابقة (' + sk.map(k => k + ' ' + skipped[k]).join('، ') + ')');
    const rest = [...pool.filter(x => !dups.has(x)), ...pool.filter(x => dups.has(x))];
    const final = [...out, ...rest];
    for (let i = 0; i < slots.length && i < final.length;) {
        if (dups.has(final[i])) final.splice(i, 1); else i++;
    }
    return final;
}

const resultCache = new Map();
settings.onChange(k => { if (k === 'ass_slots' || k === 'srt_slots') resultCache.clear(); });
srcpins.onChange(() => resultCache.clear());

function logPinResult(label, res, quietMissing = false) {
    for (const pl of res.placed) {
        const p = pl.pin;
        console.log('[تثبيت 📌] ' + label + ' تراك ' + p.track + ' ⟵ ' + p.site + ' ' + (srcpins.packOf(pl.item && pl.item.url) || p.pack || p.name) + (pl.track !== p.track ? ' (وقع بتراك ' + pl.track + ' لقلة الترجمات)' : ''));
    }
    if (quietMissing) return;
    for (const p of res.missing) {
        console.log('[تثبيت ⚠️] ' + label + ' تراك ' + p.track + ': المثبّت (' + p.site + ' ' + (p.pack || p.name) + ') غير موجود بهالحلقة ⟵ ترتيب الخانات العادي');
    }
}
const MAX_RAW_CACHE = 150;
const rawTextCache = new Map();
const seriesMetaCache = new Map();
const urlEpOverrideMap = new Map();

const assFormatRe = /^(ass|ssa)$/i;
const assFileRe = /\.(ass|ssa)(\b|$)/i;
const rarFileRe = /\.(rar|7z)(\?|$)/i;
const osFileIdRe = /\/file\/(\d+)/i;

const HI_NAME_RE = /(?:^|[._\s\-\[\(])(sdh|hi|cc|deaf)(?=[._\s\-\]\)]|$)|hearing[\s._-]*impaired|closed[\s._-]*caption|ضعاف[\s._-]*السمع/i;
const SDH_CUE_RE = /[♪♫]|^\s*[\[\(][^\]\)\n]{2,45}[\]\)]\s*$/;

function isHearingImpairedMeta(item) {
    if (!item) return false;
    if (item._isSdh === true || item.hearingImpaired === true || item.hi === true) return true;
    if (['1', 1, true].includes(item.SubHearingImpaired)) return true;
    return [item.fileName, item.title, item.origName, item.name, item.subtitleFileName, cleanPath(item.url)]
        .filter(Boolean)
        .some(f => HI_NAME_RE.test(String(f)));
}

function detectSdhInLines(lines) {
    if (!Array.isArray(lines) || lines.length < 15) return false;
    let sdhCount = 0;
    for (const l of lines) {
        const clean = String(l || '').replace(/\{[^}]*\}|<[^>]*>/g, '').trim();
        if (SDH_CUE_RE.test(clean)) sdhCount++;
    }
    return sdhCount >= 12 && (sdhCount / lines.length) >= 0.12;
}

function setRawCache(key, text) {
    if (!key || !text) return;
    if (rawTextCache.size >= MAX_RAW_CACHE && !rawTextCache.has(key)) {
        const oldestKey = rawTextCache.keys().next().value;
        if (oldestKey) rawTextCache.delete(oldestKey);
    }
    rawTextCache.set(key, { time: Date.now(), text });
}

function getRawCache(key) {
    const hit = rawTextCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.time > RESULT_TTL) {
        rawTextCache.delete(key);
        return null;
    }
    return hit.text;
}

function makeRawKey(url, epInfo) {
    const epTag = epInfo && epInfo.season != null && epInfo.episode != null
        ? [epInfo.season, epInfo.episode].join(':')
        : 'movie';
    return [url, epTag].join('|');
}

function setResultCache(key, value, isComplete = false) {
    if (resultCache.size >= MAX_RESULT_CACHE && !resultCache.has(key)) {
        const oldestKey = resultCache.keys().next().value;
        if (oldestKey) resultCache.delete(oldestKey);
    }
    resultCache.set(key, { time: Date.now(), value, isComplete });
}

const subdlEpisodeOverrides = new Map();
function rememberUrlEpOverride(url, epOverride, subdlTarget) {
    if (!url || !epOverride) return;
    if (subdlTarget) {
        const key = makeRawKey(url, subdlTarget);
        if (subdlEpisodeOverrides.size >= 500 && !subdlEpisodeOverrides.has(key))
            subdlEpisodeOverrides.delete(subdlEpisodeOverrides.keys().next().value);
        subdlEpisodeOverrides.set(key, epOverride);
        return;
    }
    if (urlEpOverrideMap.size >= 500) {
        const first = urlEpOverrideMap.keys().next().value;
        if (first) urlEpOverrideMap.delete(first);
    }
    urlEpOverrideMap.set(cleanPath(url), epOverride);
}

function resolveEpInfoForUrl(url, defaultEpInfo) {
    if (!url) return defaultEpInfo;
    return subdlEpisodeOverrides.get(makeRawKey(url, defaultEpInfo)) ||
        (!isSubdl(url) && urlEpOverrideMap.get(cleanPath(url))) || defaultEpInfo;
}

async function loadSubText(url, subsourceKey, epInfo) {
    const osComId = isOsComUrl(url);
    if (osComId) return downloadOsComText(osComId);
    const { fetchAndExtractSub } = require('../ai/ai').shared;
    return fetchAndExtractSub(url, subsourceKey, epInfo);
}

async function getAbsoluteEpisodeNumber(imdbId, season, episode) {
    const sNum = parseInt(season, 10);
    const eNum = parseInt(episode, 10);
    if (!imdbId || !imdbId.startsWith('tt') || isNaN(sNum) || isNaN(eNum) || sNum <= 1) {
        return null;
    }
    let seasonCounts = seriesMetaCache.get(imdbId);
    if (!seasonCounts) {
        try {
            const res = await axios.get('https://v3-cinemeta.strem.io/meta/series/' + imdbId + '.json', {
                timeout: 2200
            });
            const videos = (res.data && res.data.meta && Array.isArray(res.data.meta.videos)) ? res.data.meta.videos : [];
            if (videos.length > 0) {
                seasonCounts = new Map();
                for (const v of videos) {
                    const vs = parseInt(v.season, 10);
                    const ve = parseInt(v.episode != null ? v.episode : v.number, 10);
                    if (!isNaN(vs) && vs > 0 && !isNaN(ve) && ve > 0) {
                        const prevMax = seasonCounts.get(vs) || 0;
                        if (ve > prevMax) seasonCounts.set(vs, ve);
                    }
                }
                if (seasonCounts.size > 0) {
                    if (seriesMetaCache.size >= 200) {
                        const oldest = seriesMetaCache.keys().next().value;
                        if (oldest) seriesMetaCache.delete(oldest);
                    }
                    seriesMetaCache.set(imdbId, seasonCounts);
                }
            }
        } catch (e) {
            console.log('[ترقيم مطلق] تعذر جلب تقسيمة المواسم من Cinemeta: ' + e.message);
            return null;
        }
    }
    if (!seasonCounts || !seasonCounts.size) return null;
    let offset = 0;
    for (let s = 1; s < sNum; s++) {
        const count = seasonCounts.get(s);
        if (!count) return null;
        offset += count;
    }
    const absEp = offset + eNum;
    return absEp > eNum ? absEp : null;
}

function withTimeout(promise, ms, name, flag) {
    let timer;
    const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
            if (flag) flag.hit = true;
            console.log('[جلب عربي - ' + name + '] تجاوز ' + (ms / 1000).toFixed(1) + ' ثانية، تجاهلته وكملت بالباقي.');
            resolve([]);
        }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function extractOsFileId(url) {
    const m = String(url || '').match(osFileIdRe);
    return m ? m[1] : null;
}

function normalizeNameSig(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/\.(srt|ass|ssa|zip|gz)$/i, '')
        .replace(/[^\p{L}\p{N}]+/gu, '');
}

function computeReleaseTemplateInfo(item) {
    const isSdh = isHearingImpairedMeta(item);
    const sdhRank = isSdh ? '1' : '0';

    const raw = String((item && (item.fileName || item.title || item.origName || item.name)) || '').trim();
    const fallbackUrl = cleanPath((item && item.url) || '').split('/').pop() || '';
    const base = (raw || fallbackUrl)
        .toLowerCase()
        .replace(/\.(srt|ass|ssa|sub|zip|gz|rar|7z)$/gi, '');

    const bracketMatch = base.match(/^\s*\[([^\]]+)\]/);
    const animeGroup = bracketMatch ? bracketMatch[1].replace(/\s+/g, '') : '';

    const stripped = base
        .replace(/\[[0-9a-f]{8}\]/gi, '')
        .replace(/\bs0*\d+[._\s-]*e0*\d+(?:[._\s-]*e?0*\d+)?\b/gi, '')
        .replace(/\b\d+x0*\d+\b/gi, '')
        .replace(/\b(?:season|s)[._\s-]*0*\d+\b/gi, '')
        .replace(/\b(?:episode|ep|e)[._\s-]*0*\d+(?:v\d+)?\b/gi, '')
        .replace(/(?:^|[._\s-\[\(])(sdh|hi|cc|deaf)(?=[._\s-\]\)]|$)/gi, ' ')
        .replace(/(?:^|[._\s-\[\(])0*\d{1,4}(?:v\d+)?(?=[._\s-\]\)]|$)/g, ' ');

    const sceneMatch = stripped.match(/-([a-z0-9]{2,15})$/i);
    const sceneGroup = sceneMatch ? sceneMatch[1].toLowerCase() : '';

    let sourceTier = 4;
    if (/\b(web[._\s-]*dl|webdl|amzn|nf|netflix|dsnp|atvp|hmax|cr|crunchyroll|b-global|hidive)\b/i.test(stripped)) {
        sourceTier = 1;
    } else if (/\b(web[._\s-]*rip|webrip|web)\b/i.test(stripped)) {
        sourceTier = 2;
    } else if (/\b(blu[._\s-]*ray|bdrip|brrip|remux)\b/i.test(stripped)) {
        sourceTier = 3;
    }

    const cleanTemplate = stripped.replace(/[^\p{L}\p{N}]+/gu, '');
    const groupKey = animeGroup || sceneGroup || '';
    const sortKey = [
        sdhRank,
        String(sourceTier),
        groupKey,
        cleanTemplate || fallbackUrl.toLowerCase()
    ].join('|');

    return { sortKey, sourceTier, groupKey, isSdh };
}

// Unknown measurements keep their original catalog positions.
function preferMeasuredMarks(list, groupOf) {
    const groups = new Map();
    list.forEach((item, index) => {
        const group = groupOf(item);
        if (!group || !Number.isFinite(item._punct)) return;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(index);
    });
    const ordered = list.slice();
    for (const positions of groups.values()) {
        const candidates = positions.map(i => list[i]).sort((a, b) => b._punct - a._punct);
        positions.forEach((index, i) => { ordered[index] = candidates[i]; });
    }
    return ordered;
}

function sortByConsistentTemplate(list) {
    if (!Array.isArray(list) || list.length <= 1) return list;
    const templates = new Map(list.map(item => [item, computeReleaseTemplateInfo(item)]));
    const ordered = list.slice().sort((a, b) => {
        const left = templates.get(a).sortKey, right = templates.get(b).sortKey;
        return left < right ? -1 : left > right ? 1 : 0;
    });
    if (!ordered.some(item => Number.isFinite(item._punct))) return ordered;
    return preferMeasuredMarks(ordered, item => {
        const { isSdh, sourceTier, groupKey } = templates.get(item);
        return JSON.stringify([isSdh, !!item._badSpelling, sourceTier, groupKey]);
    });
}

async function fetchOsLegacyArabic(imdbId, season, episode, isPrefetch = false, coverage = false) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const numericId = imdbId.replace(/^tt0*/, '');
    const hasSE = season != null && episode != null;
    const primaryUrl = hasSE
        ? 'https://rest.opensubtitles.org/search/episode-' + episode + '/imdbid-' + numericId + '/season-' + season + '/sublanguageid-ara'
        : 'https://rest.opensubtitles.org/search/imdbid-' + numericId + '/sublanguageid-ara';
    const reqTimeout = isPrefetch ? 5500 : 2500;

    async function requestWithAgent(url, ua, phase = '', xOnly = false) {
        const label = xOnly ? ua + ' - X فقط' : ua;
        try {
            const response = await axios.get(url, {
                headers: xOnly ? { 'User-Agent': 'node', 'X-User-Agent': ua, 'Accept': 'application/json' } : { 'User-Agent': ua, 'X-User-Agent': ua, 'Accept': 'application/json' },
                timeout: reqTimeout,
                validateStatus: () => true
            });
            if (!response || response.status < 200 || response.status >= 300) {
                if (coverage) throw new Error('provider lookup unavailable');
                console.log('[جلب عربي - opensubtitles.org (' + label + ')' + phase + '] HTTP ' + (response ? response.status : 'بدون رد'));
                const failed = [];
                if (response && (response.status === 401 || response.status === 403)) failed._blocked = true;
                return failed;
            }
            let json = response.data;
            if (typeof json === 'string') {
                try { json = JSON.parse(json); } catch { json = []; }
            }
            if (coverage && !Array.isArray(json)) throw new Error('invalid provider response');
            const arr = Array.isArray(json) ? json : [];
            return arr;
        } catch (err) {
            if (coverage) throw err;
            console.log('[جلب عربي - opensubtitles.org (' + label + ')' + phase + '] خطأ طلب: ' + err.message);
            return [];
        }
    }

    async function fetchLegacyData(url, phase = '', startIdx = 0) {
        let usedIdx = startIdx;
        let firstResults = await requestWithAgent(url, LEGACY_AGENTS[startIdx], phase);
        if (firstResults._blocked) {
            const otherIdx = startIdx === 0 ? 1 : 0;
            const second = await requestWithAgent(url, LEGACY_AGENTS[otherIdx], phase + ' - وكيل ثاني');
            firstResults = second;
            if (!second._blocked) usedIdx = otherIdx;
        }
        const combined = [];
        const seenIds = new Set();
        for (const item of firstResults) {
            if (!item || !item.SubDownloadLink) continue;
            const key = String(item.IDSubtitleFile || item.SubDownloadLink);
            if (seenIds.has(key)) continue;
            seenIds.add(key);
            combined.push(item);
        }
        if (firstResults._blocked) combined._blocked = true;
        combined._idx = usedIdx;
        return combined;
    }

    const legacyFormat = r => {
        const f = String(r.SubFormat || '').toLowerCase();
        const n = String(r.SubFileName || '').toLowerCase();
        if (assFormatRe.test(f) || assFileRe.test(n)) return 'ass';
        if (f === 'srt' || /\.srt$/.test(n)) return 'srt';
        return null;
    };

    try {
        let data = await fetchLegacyData(primaryUrl);
        if (!coverage && hasSE && !data._blocked && !data.some(r => legacyFormat(r) === 'ass')) {
            const fallbackUrl = 'https://rest.opensubtitles.org/search/imdbid-' + numericId + '/sublanguageid-ara';
            const fallbackData = await fetchLegacyData(fallbackUrl, ' - بحث ثاني', data._idx || 0);
            const epNum = parseInt(episode, 10);
            const epRe = new RegExp('(?:e|ep|episode)[._ -]*0*' + epNum + '(?:[^0-9]|$)', 'i');
            data = [...data, ...fallbackData.filter(r => legacyFormat(r) === 'ass' && epRe.test(r.SubFileName || ''))];
        }
        const out = [];
        for (const e of data) {
            if (!e || !e.SubDownloadLink) continue;
            const format = legacyFormat(e);
            if (!format) continue;
            const link = String(e.SubDownloadLink);
            const fName = e.SubFileName || e.MovieReleaseName || (format === 'ass' ? 'OS_Legacy_Ara_ASS' : 'OS_Legacy_Ara_SRT');
            const isHi = ['1', 1, true].includes(e.SubHearingImpaired) || HI_NAME_RE.test(fName);
            out.push({
                url: link,
                format,
                fileName: fName,
                hearingImpaired: isHi,
                _isSdh: isHi,
                uploader: e.UserNickName,
                _source: 'os_legacy',
                _site: 'os_legacy',
                _osFileId: String(e.IDSubtitleFile || extractOsFileId(link) || ''),
                _sig: e.SubHash || normalizeNameSig(e.SubFileName || link)
            });
        }
        out._raw = data.length;
        return out;
    } catch (e) {
        if (coverage) throw e;
        const why = e.code || (e.cause && (e.cause.code || e.cause.message)) || '';
        console.log('[جلب عربي - opensubtitles.org] خطأ: ' + e.message + (why ? ' | السبب: ' + why : ''));
        return [];
    }
}

async function fetchOsMirrorArabic(imdbId, season, episode, type, isPrefetch = false, coverage = false) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const isSeries = type === 'series' || type === 'anime' || !!season;
    const mediaType = isSeries ? 'series' : 'movie';
    const targetId = isSeries && season ? [imdbId, season, episode || 1].join(':') : imdbId;
    try {
        const response = await axios.get('https://opensubtitles-v3.strem.io/subtitles/' + mediaType + '/' + targetId + '.json', {
            headers: { 'User-Agent': 'NuvioSubtitles v1.0.0' },
            timeout: isPrefetch ? 6500 : 3200
        });
        const data = response.data || {};
        const mirrorOut = (data.subtitles || [])
            .filter(s => (s.lang || '').toLowerCase().startsWith('ar') && s.url)
            .map((s, idx) => {
                const subFormat = (s.SubFormat || s.format || s.subFormat || '').toLowerCase();
                const rawUrl = (s.url || '').toLowerCase();
                const fileId = extractOsFileId(s.url) || String(s.id || (idx + 1));
                const rawName = s.SubFileName || s.title || s.name || ('OS_Mirror_Ara_' + fileId);
                const isAss = subFormat === 'ssa' || subFormat === 'ass' || assFileRe.test(rawUrl) || assFileRe.test(rawName);
                const isHi = ['1', 1, true].includes(s.SubHearingImpaired) || s.hearingImpaired === true || HI_NAME_RE.test(rawName) || HI_NAME_RE.test(rawUrl);
                return {
                    url: s.url,
                    format: isAss ? 'ass' : 'srt',
                    fileName: rawName,
                    hearingImpaired: isHi,
                    _isSdh: isHi,
                    _source: 'opensubtitles',
                    _site: 'opensubtitles',
                    _osFileId: fileId,
                    _sig: fileId || cleanPath(s.url)
                };
            });
        return mirrorOut;
    } catch (e) {
        if (coverage) throw e;
        console.log('[جلب عربي - opensubtitles] فشل: ' + e.message);
        return [];
    }
}

function isCleanArabicSrtText(text, cues) {
    if (!text || !Array.isArray(cues) || cues.length < 10) {
        return { ok: false, reason: 'cues=' + (cues ? cues.length : 0) };
    }
    const rawLines = cues.map(c => c.text || '');
    const cuesText = rawLines.join(' ').replace(/\{[^}]*\}|<[^>]*>/g, '');
    const arabicCount = (cuesText.match(/[\u0600-\u06FF]/g) || []).length;
    if (arabicCount < 150) {
        return { ok: false, reason: 'arabic=' + arabicCount };
    }
    const replacementCount = (cuesText.match(/\uFFFD/g) || []).length;
    const mojibakeCount = (cuesText.match(/[\u00C0-\u00FF]/g) || []).length;
    if (replacementCount > 5 || mojibakeCount > 15 || mojibakeCount > arabicCount * 0.05) {
        return { ok: false, reason: 'ترميز ويندوز معطوب' };
    }
    const isSdhContent = detectSdhInLines(rawLines);
    const isBadSpelling = hasEgyptianSpelling(cuesText, 7);
    return { ok: true, cuesText, isSdhContent, isBadSpelling };
}

function isCleanArabicAssText(text) {
    if (!text) return { ok: false, reason: 'empty' };
    const lines = String(text).split(/\r?\n/);
    const dialogueParts = [], marksLines = [];
    for (const line of lines) {
        if (!/^\s*Dialogue:/i.test(line)) continue;
        const parts = line.split(',');
        const rawDiag = parts.length >= 10 ? parts.slice(9).join(',') : line;
        const cleaned = rawDiag
            .replace(/\{[^}]*\}/g, ' ')
            .replace(/\\[nNh]/g, ' ')
            .trim();
        if (cleaned) {
            dialogueParts.push(cleaned);
            if (!/karaoke|lyrics|song|opening|ending|^(?:op|ed)$/i.test(parts[3]?.trim()) && !/\\p[1-9]/i.test(rawDiag)) marksLines.push(cleaned);
        }
    }
    if (dialogueParts.length < 8) {
        return { ok: false, reason: 'dialogues=' + dialogueParts.length };
    }
    const joined = dialogueParts.join(' ');
    const arabicCount = (joined.match(/[\u0600-\u06FF]/g) || []).length;
    if (arabicCount < 120) {
        return { ok: false, reason: 'arabic=' + arabicCount };
    }
    const replacementCount = (joined.match(/\uFFFD/g) || []).length;
    const mojibakeCount = (joined.match(/[\u00C0-\u00FF]/g) || []).length;
    if (replacementCount > 5 || mojibakeCount > 15 || mojibakeCount > arabicCount * 0.05) {
        return { ok: false, reason: 'ترميز معطوب' };
    }
    const normalizedForHash = joined.replace(/[^\p{L}\p{N}]+/gu, '');
    const sig = crypto.createHash('md5').update(normalizedForHash).digest('hex');
    const isSdhContent = detectSdhInLines(dialogueParts);
    const isBadSpelling = hasEgyptianSpelling(joined, 7);
    return { ok: true, sig, isSdhContent, isBadSpelling, marks: markProfile(marksLines) };
}

function detectAssContent(text, item) {
    if (!text) {
        if (item && item.format === 'ass') return true;
        const fName = (item && (item.fileName || item.title || item.url)) || '';
        return assFileRe.test(fName);
    }
    return /^\s*Dialogue:/im.test(text) || /\[Events\]/i.test(text) || /\[Script Info\]/i.test(text);
}

// Positive verification is separate from transport errors and from content deduplication.
const SUBDL_VERIFICATION_DIAG = true; // Temporary Render evidence; disabling this changes no decisions.
const subdlChecks = new Map();
const subdlInflight = new Map();
let subdlSearchId = 0;
const subdlDeliveryAudits = new WeakMap();
const subdlSearchGenerations = new Map();
const subdlResultGeneration = new WeakMap();
function logSubdlDelivery(value, final, mode) {
    if (SUBDL_VERIFICATION_DIAG) subdlDeliveryAudits.get(value)?.log(final, 'delivered_' + mode);
}
function logSavedSubdl(target, mode, entries) {
    if (SUBDL_VERIFICATION_DIAG && entries.length)
        console.log('[SubDL verification saved-list] ' + JSON.stringify({ target, mode, entries }));
}
function isSubdl(item) {
    if (item && typeof item === 'object') {
        const source = item._site || item._source || item.site;
        if (source) return source === 'subdl';
    }
    try {
        const host = new URL(typeof item === 'string' ? item : item?.url).hostname;
        return host === 'subdl.com' || host.endsWith('.subdl.com') ||
            host === 'subdl.strem.top' || host === 'subdl-stremio.vercel.app';
    } catch { return false; }
}
const subdlAllowed = item => !isSubdl(item) || item._verified === true && !item._bad;
const stremSubdl = x => String(x.url || '').includes('strem.top');
const arabicLetter = /(?=\p{L})\p{Script=Arabic}/u;
const cueTime = s => {
    const m = /^(\d+):([0-5]\d):([0-5]\d)[.,](\d{2,3})$/.exec(s || '');
    return m ? ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4].padEnd(3, '0')) : NaN;
};
function checkedSubdlText(text, declared) {
    const invalid = (reason, format) => ({ state: 'INVALID', stage: 'content', reason, format });
    if (typeof text !== 'string' || !text.trim()) return invalid('empty_text');
    if (/^\s*</.test(text) && /^\s*<(?:!doctype|html|head|body|\?xml)/i.test(text)) return invalid('html_body');
    if (/^\s*[\[{]/.test(text)) {
        try { if (typeof JSON.parse(text) === 'object') return invalid('json_body'); } catch {}
    }
    const { extractCuesUniversal } = require('../ai/ai').shared;
    const cues = extractCuesUniversal(text, true);
    const format = cues.length ? cues[0].srtTiming ? 'srt' : 'ass' : detectAssContent(text) ? 'ass' : 'srt';
    const validCues = cues.filter(c => {
        const [a, b] = c.srtTiming || [c.start, c.end];
        return cueTime(b) > cueTime(a);
    });
    if (!validCues.length) return invalid('no_valid_timing', format);
    // The consumer cannot safely correct a file which only passed because the
    // probe silently discarded some of its structurally bad events.
    if (validCues.length !== cues.length) return invalid('invalid_event_timing', format);
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const cleanVisible = value => value.replace(/\{[^}]*\}|<[^>]*>|\\[nNh]/g, ' ').replace(/[\p{Cf}\s]/gu, ' ').trim();
    const cueText = validCues.map(x => cleanVisible(x.text || ''));
    let timedAss;
    if (format === 'ass') {
        timedAss = lines.filter(line => /^\s*Dialogue:/i.test(line));
        if (timedAss.length !== cues.length) return invalid('unparseable_dialogue', format);
        // The current renderer accepts the historical standard ASS/SSA event
        // layout. Declared reordered time columns are not playable here.
        let section = '';
        for (const line of lines) {
            const header = /^\s*\[([^\]]+)\]/.exec(line);
            if (header) section = header[1].toLowerCase();
            const rule = section === 'events' && /^\s*Format:\s*(.+)$/i.exec(line);
            if (rule) {
                const fields = rule[1].toLowerCase().split(',').map(x => x.trim());
                if (fields[1] !== 'start' || fields[2] !== 'end' || fields[9] !== 'text')
                    return invalid('unsupported_ass_event_layout', format);
            }
        }
    } else {
        // A subtitle timing line is structural only at the start of a cue, not
        // if someone says or types an arrow inside displayed dialogue.
        const blocks = text.replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n\s*\n+/);
        let timingBlocks = 0;
        for (const block of blocks) {
            const rows = block.split('\n').map(x => x.trim()).filter(Boolean);
            if (!rows.length) continue;
            const index = /^\d+$/.test(rows[0]) ? 1 : 0;
            if (rows[index]?.includes('-->')) timingBlocks++;
            else if (index === 1 || /^\d{1,3}:\d{1,2}:/.test(rows[0]))
                return invalid('unparseable_cue', format);
        }
        if (timingBlocks !== cues.length) return invalid('unparseable_or_empty_cue', format);
    }
    if (cueText.some(x => !x)) return invalid('empty_visible_cue', format);
    const plain = cueText.join(' ');
    // Drawings are valid mixed ASS accompaniment, never dialogue evidence.
    const spoken = (format === 'ass' ? cueText.filter((_, i) => !/\\p0*[1-9]/i.test(cues[i].text)) : cueText).join(' ');
    const letters = spoken.match(/\p{L}/gu) || [];
    const arabic = letters.filter(x => arabicLetter.test(x)).length;
    if (!arabic) return invalid('non_arabic', format);
    if (arabic <= letters.length / 2) return invalid('dominant_non_arabic_dialogue', format);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(plain))
        return invalid('invalid_encoding', format);

    let check;
    if (format === 'ass') check = isCleanArabicAssText(timedAss.join('\n'));
    else {
        check = isCleanArabicSrtText(text, validCues);
        if (check.ok) {
            check.sig = crypto.createHash('md5').update(check.cuesText.replace(/[^\p{L}\p{N}]+/gu, '')).digest('hex');
            check.marks = markProfile(validCues.map(c => c.text));
        }
    }
    // A small, completely parseable Arabic caption track is not an empty or
    // truncated archive. Transport completeness and timing are checked above.
    if (!check.ok && /^(?:(?:cues|dialogues)=|arabic=)/.test(check.reason)) {
        check = { ok: true, sig: crypto.createHash('md5').update(plain.replace(/[^\p{L}\p{N}]+/gu, '')).digest('hex'),
            marks: markProfile(validCues.map(x => x.text)),
            isSdhContent: detectSdhInLines(validCues.map(x => x.text)), isBadSpelling: hasEgyptianSpelling(spoken, 7) };
    }
    if (!check.ok) return invalid(/^(?:cues|dialogues)=/.test(check.reason) ? 'insufficient_valid_cues'
        : /^arabic=/.test(check.reason) ? 'insufficient_arabic' : 'invalid_encoding', format);
    return { state: 'VERIFIED', stage: 'content', reason: declared && declared !== format ? 'format_corrected' : 'valid',
        format, sig: check.sig, punct: check.marks.preference, isSdhContent: check.isSdhContent, badSpelling: check.isBadSpelling };
}
const subdlKeyOf = (url, epInfo, format = '') => makeRawKey(url, resolveEpInfoForUrl(url, epInfo)) + '|subdl|' + format;
function subdlVerificationStatus(url, epInfo, format) {
    const hit = subdlChecks.get(subdlKeyOf(url, epInfo, format));
    return hit && Date.now() - hit.time < (hit.result.state === 'TEMP_FAILED' ? DL_PENDING_GRACE_MS : RESULT_TTL) ? hit.result : null;
}
function verifySubdlOriginal(url, subsourceKey, epInfo, format = '') {
    const key = subdlKeyOf(url, epInfo, format);
    const running = subdlInflight.get(key);
    if (running) return running.then(result => ({ ...result, origin: 'in-flight-shared' }));
    const work = (async () => {
        const raw = getRawCache(key);
        let acceptedSample, acceptedProof;
        const settled = raw || await require('../ai/ai').shared.fetchAndExtractSub(
            url, subsourceKey, resolveEpInfoForUrl(url, epInfo), '', false, {
                subdlArabic: true, format, acceptText: sample => {
                    const proof = checkedSubdlText(sample, format);
                    if (proof.state !== 'VERIFIED') return { accepted: false, reason: proof.reason };
                    if (format && proof.format !== format) return { accepted: false, reason: 'format_mismatch' };
                    acceptedSample = sample;
                    acceptedProof = proof;
                    return { accepted: true, reason: proof.reason };
                }
            });
        // The same loader also supports ordinary decoded-string adapters.
        const { text, download, extraction } = typeof settled === 'string'
            ? { text: settled, download: { kind: 'ok', cached: !!raw } } : settled ?? {};
        const origin = raw ? 'raw-cache' : download?.cached ? 'download-cache' : 'download';
        const remembered = raw && subdlVerificationStatus(url, epInfo, format);
        const result = text != null ? remembered?.state === 'VERIFIED' ? remembered
            : acceptedProof && acceptedSample === text ? acceptedProof : checkedSubdlText(text, format)
            : { state: download?.kind === 'invalid' || extraction?.kind === 'invalid' ? 'INVALID' : 'TEMP_FAILED',
                stage: download?.kind === 'ok' ? 'extraction' : 'download',
                reason: (download?.kind === 'ok' ? extraction?.reason : download?.reason) || 'no_loader_result' };
        if (!subdlChecks.has(key) && subdlChecks.size >= MAX_RAW_CACHE) subdlChecks.delete(subdlChecks.keys().next().value);
        subdlChecks.set(key, { time: Date.now(), result: { ...result, origin } });
        if (result.state === 'VERIFIED' && !raw) {
            setRawCache(key, text);
            if (result.format !== format) {
                setRawCache(subdlKeyOf(url, epInfo, result.format), text);
                subdlChecks.set(subdlKeyOf(url, epInfo, result.format), { time: Date.now(), result: { ...result, origin } });
            }
        }
        return { ...result, origin, download, extraction, text: result.state === 'VERIFIED' ? text : null };
    })().finally(() => subdlInflight.delete(key));
    subdlInflight.set(key, work);
    return work;
}
// Keep each physical record independently parseable rather than relying on
// Render accepting an arbitrarily long summary. No raw URL or upstream text.
function logSubdlChunks(label, header, rows) {
    if (!SUBDL_VERIFICATION_DIAG || !Array.isArray(rows) || !rows.length) return;
    let chunk = [], offset = 0;
    const emit = () => {
        console.log(label + ' ' + JSON.stringify({ ...header, offset, total: rows.length, rows: chunk }));
        offset += chunk.length;
        chunk = [];
    };
    for (let row of rows) {
        const candidate = JSON.stringify({ ...header, offset, total: rows.length, rows: [...chunk, row] });
        if (chunk.length && Buffer.byteLength(candidate) > 1750) emit();
        if (Buffer.byteLength(JSON.stringify({ ...header, offset, total: rows.length, rows: [row] })) > 1750)
            row = { rowId: row.rowId, disposition: row.disposition, diagnostic: 'detail_exceeded_line_budget' };
        chunk.push(row);
    }
    if (chunk.length) emit();
}
function subdlFileRef(url) {
    try {
        const parsed = new URL(url);
        return {
            fileRef: crypto.createHash('sha256').update(parsed.origin + parsed.pathname).digest('hex').slice(0, 16),
            archive: parsed.pathname.match(/(?:^|\/)(\d{1,16}(?:-\d{1,16})?)(?=\.zip$|\/download$|$)/i)?.[1]
        };
    } catch { return {}; }
}
function logSubdlAlternative({ targetId, trackNum, kind, originalUrl, originalSite, item, step, reason, selected, failure }) {
    if (!SUBDL_VERIFICATION_DIAG || !(originalSite === 'subdl' || isSubdl(originalUrl) || isSubdl(item))) return;
    const header = { targetId, track: trackNum, format: kind, ...subdlFileRef(item?.url),
        route: item?._subdlRoute || item?._route || null, site: item?._site || item?._source || null, step, reason, selected: !!selected };
    console.log('[SubDL verification alternative] ' + JSON.stringify(header));
    logSubdlChunks('[SubDL verification download attempts]', header, failure?.download?.attempts);
    logSubdlChunks('[SubDL verification archive checks]', header, failure?.extraction?.memberChecks);
}
function logSubdlReplacement({ targetId, trackNum, kind, url, source, failure, alternative, rawObservation }) {
    if (!SUBDL_VERIFICATION_DIAG || !(source?.site === 'subdl' || isSubdl(url))) return;
    const { fileRef, archive } = subdlFileRef(url);
    const safeFile = failure?.extraction?.member || failure?.extraction?.fileName;
    const route = source?.subdlRoute || (String(url).includes('strem.top') ? 'strem.top' : null);
    const event = {
        targetId, track: trackNum, format: kind, fileRef, archive: /^\d{1,16}(?:-\d{1,16})?$/.test(source?.sourceId || '') ? source.sourceId : archive || null, route,
        stage: failure?.stage || 'correction', reason: failure?.reason || 'not_proven_source_failure',
        origin: failure?.origin, previousOrigin: failure?.previousOrigin, status: failure?.download?.status, bytes: failure?.download?.bytes,
        file: safeFile, type: failure?.download?.contentType, rawObservation, alternative: alternative?.site || null
    };
    console.log('[SubDL verification replacement] ' + JSON.stringify(event));
    logSubdlChunks('[SubDL verification download attempts]', { targetId, track: trackNum, fileRef, route }, failure?.download?.attempts);
    logSubdlChunks('[SubDL verification archive checks]', { targetId, track: trackNum, fileRef, route }, failure?.extraction?.memberChecks);
}

async function verifyArabicSub(s, subsourceKey, epInfo = null, verifyTimeoutMs = VERIFY_TIMEOUT_MS, audit) {
    let timer;
    if (isSubdl(s)) {
        const check = verifySubdlOriginal(s.url, subsourceKey, s._epOverride || epInfo, s.format).then(result => {
            const actual = result.format;
            const decision = result.state === 'VERIFIED' && actual !== s.format
                ? { ...result, reason: 'format_corrected' } : result;
            const metaSdh = isHearingImpairedMeta(s);
            const finalSdh = metaSdh || result.isSdhContent;
            const item = result.state !== 'VERIFIED' ? null : { ...s, format: actual, _subdlVerified: actual, _sig: result.sig,
                _punct: result.punct, _sdhMeta: metaSdh, _verified: true, _isSdh: finalSdh, hearingImpaired: finalSdh, _badSpelling: result.badSpelling };
            audit?.finish(s, decision, item);
            return item;
        }).catch(() => {
            audit?.finish(s, { state: 'TEMP_FAILED', stage: 'verification', reason: 'verification_exception' }, null);
            return null;
        });
        audit?.start?.(s, check);
        try {
            return await Promise.race([check, new Promise(resolve => {
                timer = setTimeout(() => { audit?.timeout?.(s); resolve(null); }, verifyTimeoutMs);
            })]);
        } finally { clearTimeout(timer); }
    }
    try {
        const { extractCuesUniversal } = require('../ai/ai').shared;
        const effectiveEpInfo = s._epOverride || resolveEpInfoForUrl(s.url, epInfo);
        const primaryRawKey = makeRawKey(s.url, epInfo);
        const effectiveRawKey = makeRawKey(s.url, effectiveEpInfo);
        let text = getRawCache(primaryRawKey) || getRawCache(effectiveRawKey);
        if (!text) {
            text = await Promise.race([
                loadSubText(s.url, subsourceKey, effectiveEpInfo),
                new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), verifyTimeoutMs); })
            ]);
        }
        if (!text || !String(text).trim()) return null;

        const cacheBoth = txt => {
            setRawCache(primaryRawKey, txt);
            if (effectiveRawKey !== primaryRawKey) setRawCache(effectiveRawKey, txt);
        };

        const metaSdh = isHearingImpairedMeta(s);

        if (detectAssContent(text, s)) {
            const assCheck = isCleanArabicAssText(text);
            if (!assCheck.ok) {
                s._bad = true;
                return null;
            }
            cacheBoth(text);
            const finalSdh = metaSdh || assCheck.isSdhContent;
            return { ...s, format: 'ass', _sig: assCheck.sig, _punct: assCheck.marks.preference, _sdhMeta: metaSdh, _verified: true, _isSdh: finalSdh, hearingImpaired: finalSdh, _badSpelling: assCheck.isBadSpelling };
        }

        const cues = extractCuesUniversal(text);
        const check = isCleanArabicSrtText(text, cues);
        if (!check.ok) {
            s._bad = true;
            return null;
        }
        const sig = crypto.createHash('md5')
            .update(check.cuesText.replace(/[^\p{L}\p{N}]+/gu, ''))
            .digest('hex');
        cacheBoth(text);
        const finalSdh = metaSdh || check.isSdhContent;
        const punct = markProfile(cues.map(c => c.text)).preference;
        const item = { ...s, format: 'srt', _sig: sig, _punct: punct, _sdhMeta: metaSdh, _verified: true, _isSdh: finalSdh, hearingImpaired: finalSdh, _badSpelling: check.isBadSpelling };
        return item;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function getRawArabicSubContent(targetUrl, subsourceKey, epInfo = null, format = '', isSubdlSource) {
    if (isSubdlSource ?? (!!format && isSubdl(targetUrl))) {
        const result = await verifySubdlOriginal(targetUrl, subsourceKey, epInfo, format);
        if (result.state === 'VERIFIED' && (!format || result.format === format)) return result.text;
        throw Object.assign(new Error('SubDL: ' + (result.state === 'VERIFIED' ? 'format_mismatch' : result.reason)), {
            subdlFailure: result.state === 'VERIFIED' ? { ...result, reason: 'format_mismatch' } : result,
            ...(result.download?.status ? { response: { status: result.download.status } } : {})
        });
    }
    const effectiveEpInfo = resolveEpInfoForUrl(targetUrl, epInfo);
    const primaryKey = makeRawKey(targetUrl, epInfo);
    const effectiveKey = makeRawKey(targetUrl, effectiveEpInfo);
    const cached = getRawCache(primaryKey) || getRawCache(effectiveKey);
    if (cached) return cached;
    const text = await loadSubText(targetUrl, subsourceKey, effectiveEpInfo);
    if (!text || !String(text).trim()) {
        throw new Error('ملف الترجمة فارغ');
    }
    setRawCache(primaryKey, text);
    if (effectiveKey !== primaryKey) setRawCache(effectiveKey, text);
    return text;
}

function runFastParallelCheck(candidates, subsourceKey, epInfo, windowMs, perItemTimeoutMs = VERIFY_TIMEOUT_MS, audit) {
    const verified = [];
    let done = false, timer, resolveWindow;
    const windowPromise = new Promise(r => { resolveWindow = r; });
    const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveWindow();
    };
    if (!candidates.length) {
        finish();
        return { verified, windowPromise, allPromise: Promise.resolve() };
    }
    timer = setTimeout(finish, windowMs);
    let idx = 0;
    const workerCount = Math.min(CONCURRENCY_LIMIT, candidates.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (idx < candidates.length) {
            const item = candidates[idx++];
            if (!item) continue;
            if (audit?.stremReserve?.has(item)) {
                // Earlier candidates already reached their worker position. Do not
                // wait on them here or let the reserve increase the shared budget.
                const unique = new Set(verified.filter(x => x.format === 'srt' && !stremSubdl(x) &&
                    !x._isSdh && !x._badSpelling && ['subdl', 'subsource'].includes(x._site)).map(x => x._sig));
                if (unique.size >= READY_SRT_PER_SITE) {
                    audit.finish(item, { state: 'PENDING', stage: 'selection', reason: 'higher_priority_tracks_sufficient' }, null);
                    continue;
                }
            }
            try {
                const res = await verifyArabicSub(item, subsourceKey, epInfo, perItemTimeoutMs, isSubdl(item) ? audit : null);
                if (res && !isSubdl(item)) verified.push(res);
            } catch {
            }
        }
    });
    if (audit) audit.verified = verified;
    const workersDone = Promise.all(workers).then(finish);
    const allPromise = audit ? workersDone.then(() => Promise.all(audit.inflight)) : workersDone;
    return { verified, windowPromise, allPromise };
}

function lightweightPreFilter(list, siteKey, pins = [], audit) {
    const assList = [];
    const srtList = [];
    const seenUrls = new Set();
    const seenFileIds = new Set();
    const seenNames = new Set();
    const ordered = siteKey === 'subdl'
        ? [
            ...list.filter(x => x && x.url && !String(x.url).includes('strem.top')),
            ...list.filter(x => x && x.url && String(x.url).includes('strem.top'))
        ]
        : list;
    for (const raw of ordered) {
        if (!raw || !raw.url) continue;
        const urlStr = String(raw.url);
        if (rarFileRe.test(urlStr)) { audit?.discard(raw, 'unsupported_rar'); continue; }
        const isHi = isHearingImpairedMeta(raw);
        const item = {
            ...raw,
            hearingImpaired: isHi,
            _isSdh: isHi,
            _source: raw._source || siteKey,
            _site: siteKey,
            ...(siteKey === 'subdl' && ['official', 'official-range', 'strem.top'].includes(raw._route)
                ? { _subdlRoute: raw._route === 'official-range' ? 'official' : raw._route } : {})
        };
        audit?.map(raw, item);
        const isAss = item.format === 'ass' || assFormatRe.test(item.subFormat || '') || assFileRe.test(item.fileName || item.title || urlStr);
        if (isAss) {
            item.format = 'ass';
            assList.push(item);
            continue;
        }
        const cleanU = cleanPath(urlStr);
        if (seenUrls.has(cleanU)) { audit?.discard(item, 'duplicate_url'); continue; }
        if (item._osFileId) {
            if (seenFileIds.has(item._osFileId)) { audit?.discard(item, 'duplicate_provider_id'); continue; }
            seenFileIds.add(item._osFileId);
        }
        seenUrls.add(cleanU);
        const nameKey = normalizeNameSig(item.fileName || item.title || '');
        if (nameKey && nameKey.length > 6 && seenNames.has(nameKey) && srtList.length >= MAX_SRT_PER_SITE
            && !pins.some(pin => pin.kind === 'srt' && srcpins.matches(pin, item))) {
            audit?.discard(item, 'duplicate_release_after_site_cap');
            continue;
        }
        if (nameKey) seenNames.add(nameKey);
        const uniqueSig = item._sig || item._osFileId || cleanU;
        item.format = 'srt';
        item._sig = uniqueSig;
        srtList.push(item);
    }
    return {
        assList: sortByConsistentTemplate(assList),
        srtList: sortByConsistentTemplate(srtList)
    };
}

function buildFinalArabicLists({ legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre = { assList: [], srtList: [] }, verifiedZipItems, strictDedupe = false, pins = [], quietPins = false, quietMissing = false, priorityPins = false, selectionAudit }) {
    const mark = (item, stage, reason) => selectionAudit?.select(item, stage, reason);
    const verifiedUrls = new Set();
    for (const v of verifiedZipItems) {
        if (v && v.url) verifiedUrls.add(cleanPath(v.url));
    }

    let globalAssCount = 0;
    const pinMissing = [];
    const assPins = pins.filter(p => p && p.kind === 'ass');
    const srtPins = pins.filter(p => p && p.kind === 'srt');
    const srtSlots = currentSrtSlots().slots;
    const srtSignature = item => {
        if (item._verified && item._sig) return 'text:' + item._sig;
        const name = normalizeNameSig(item.fileName || item.title || '');
        return name.length > 8 ? 'name:' + name : 'url:' + cleanPath(item.url);
    };
    const assSlotSites = new Set([...currentAssSlots().sites, ...assPins.map(p => p.site).filter(Boolean)]);
    const globalSeenSrtSigs = new Set();
    const pinnedCandidates = (kind, requests) => {
        if (!priorityPins || !requests.length) return [];
        const lists = [subdlPre, subsourcePre, osPre, legacyPre, oscomPre, wyziePre];
        const verified = verifiedZipItems.filter(x => x && !x._bad && x.format === kind && subdlAllowed(x));
        const remaining = lists.flatMap(pre => pre[kind + 'List'])
            .filter(x => x && !x._bad && !verifiedUrls.has(cleanPath(x.url)) && !isSubdl(x));
        return requests.map(pin => verified.find(x => srcpins.matches(pin, x)) ||
            remaining.find(x => srcpins.matches(pin, x))).filter(Boolean);
    };
    const includePinned = (list, kind, requests) => {
        for (const item of pinnedCandidates(kind, requests)) {
            if (!list.some(x => cleanPath(x.url) === cleanPath(item.url))) list.push(item);
        }
        return list;
    };

    function collectSiteAss(siteKey, preAssList) {
        const verifiedOut = [];
        const unverifiedOut = [];
        const seenUrls = new Set();
        const siteVerifiedAss = sortByConsistentTemplate(
            verifiedZipItems.filter(v => v && v._site === siteKey && v.format === 'ass' && !v._bad && subdlAllowed(v))
        );

        const preferredCopies = preferMeasuredMarks(siteVerifiedAss, item => item._sig &&
            JSON.stringify([item._sig, !!item._isSdh, !!item._badSpelling]));
        if (selectionAudit && siteKey === 'subdl') {
            const kept = new Set(preferredCopies);
            for (const item of siteVerifiedAss) if (!kept.has(item)) mark(item, 'ass_site', 'duplicate_content');
        }
        for (const v of preferredCopies) {
            const u = cleanPath(v.url);
            if (seenUrls.has(u)) { mark(v, 'ass_site', 'duplicate_url_after_verification'); continue; }
            mark(v, 'ass_site', 'selected');
            seenUrls.add(u);
            if (v._sig) globalAssCount++;
            verifiedOut.push(v);
        }

        const sortedPreAss = sortByConsistentTemplate(preAssList);
        for (const a of sortedPreAss) {
            if (a._bad || isSubdl(a)) continue;
            const u = cleanPath(a.url);
            if (seenUrls.has(u) || verifiedUrls.has(u)) continue;
            if (strictDedupe && globalAssCount >= CORRECTOR_MAX && !assSlotSites.has(siteKey)) continue;
            seenUrls.add(u);
            unverifiedOut.push(a);
        }

        const combinedSiteAss = [...verifiedOut, ...unverifiedOut];
        return [
            ...combinedSiteAss.filter(x => !isHearingImpairedMeta(x) && !x._badSpelling),
            ...combinedSiteAss.filter(x => !isHearingImpairedMeta(x) && x._badSpelling),
            ...combinedSiteAss.filter(x => isHearingImpairedMeta(x) && !x._badSpelling),
            ...combinedSiteAss.filter(x => isHearingImpairedMeta(x) && x._badSpelling)
        ];
    }

    const bestBySig = new Map();
    const srtGroupKey = item => srtSlots.length ? item._site + '|' + item._sig : item._sig;
    for (const siteKey of ['subdl', 'subsource', 'opensubtitles', 'os_legacy', 'oscom']) {
        const arr = sortByConsistentTemplate(
            verifiedZipItems.filter(v => v && v._site === siteKey && v.format === 'srt' && !v._bad && subdlAllowed(v))
        );
        for (const v of arr) {
            if (!v._sig) continue;
            const key = srtGroupKey(v);
            const cur = bestBySig.get(key);
            if (!cur || Number.isFinite(cur._punct) && v._punct > cur._punct && !!v._isSdh <= !!cur._isSdh && !!v._badSpelling <= !!cur._badSpelling) bestBySig.set(key, v);
        }
    }

    function collectSiteSrt(siteKey, preSrtList) {
        const verifiedOut = [];
        const unverifiedOut = [];
        const seenSigs = new Set();
        const seenCleanUrls = new Set();
        const seenOsIds = new Set();

        const siteVerifiedSrt = sortByConsistentTemplate(
            verifiedZipItems.filter(v => v && v._site === siteKey && v.format === 'srt' && !v._bad && subdlAllowed(v))
        );

        for (const v0 of siteVerifiedSrt) {
            if (verifiedOut.length >= MAX_SRT_PER_SITE) {
                if (!selectionAudit) break;
                mark(v0, 'srt_site', 'site_verified_cap');
                continue;
            }
            const v = (v0._sig && bestBySig.get(srtGroupKey(v0))) || v0;
            if (v0 !== v) mark(v0, 'srt_site', 'duplicate_content');
            const uKey = cleanPath(v.url);
            const sKey = v._sig || uKey;
            const osId = v._osFileId || '';
            if (seenCleanUrls.has(uKey) || seenSigs.has(sKey) || (osId && seenOsIds.has(osId))) {
                if (v0 === v && !verifiedOut.includes(v))
                    mark(v, 'srt_site', seenSigs.has(sKey) ? 'duplicate_content' : 'duplicate_url_or_id');
                continue;
            }
            if (!srtSlots.length && v._sig && globalSeenSrtSigs.has(v._sig)) {
                mark(v, 'srt_site', 'duplicate_content_across_sites');
                continue;
            }
            mark(v, 'srt_site', 'selected');
            seenCleanUrls.add(uKey);
            seenSigs.add(sKey);
            if (!srtSlots.length && v._sig) globalSeenSrtSigs.add(v._sig);
            if (osId) seenOsIds.add(osId);
            verifiedOut.push(v);
        }

        const sortedPreSrt = sortByConsistentTemplate(preSrtList);
        for (const p of sortedPreSrt) {
            if (verifiedOut.length + unverifiedOut.length >= MAX_SRT_PER_SITE) break;
            if (p._bad || isSubdl(p)) continue;
            const uKey = cleanPath(p.url);
            if (verifiedUrls.has(uKey)) continue;
            const sKey = p._sig || uKey;
            const osId = p._osFileId || '';
            if (seenCleanUrls.has(uKey) || seenSigs.has(sKey) || globalSeenSrtSigs.has(sKey) || (osId && seenOsIds.has(osId))) continue;
            seenCleanUrls.add(uKey);
            seenSigs.add(sKey);
            if (osId) seenOsIds.add(osId);
            unverifiedOut.push(p);
        }

        const combinedSiteSrt = [...verifiedOut, ...unverifiedOut];
        return [
            ...combinedSiteSrt.filter(x => !isHearingImpairedMeta(x) && !x._badSpelling),
            ...combinedSiteSrt.filter(x => !isHearingImpairedMeta(x) && x._badSpelling),
            ...combinedSiteSrt.filter(x => isHearingImpairedMeta(x) && !x._badSpelling),
            ...combinedSiteSrt.filter(x => isHearingImpairedMeta(x) && x._badSpelling)
        ];
    }

    const rawAllAss = [
        ...collectSiteAss('subdl', subdlPre.assList),
        ...collectSiteAss('subsource', subsourcePre.assList),
        ...collectSiteAss('opensubtitles', osPre.assList),
        ...collectSiteAss('os_legacy', legacyPre.assList),
        ...collectSiteAss('oscom', oscomPre.assList),
        ...collectSiteAss('wyzie', wyziePre.assList)
    ];
    let allAss = applyAssSlots([
        ...rawAllAss.filter(x => !isHearingImpairedMeta(x) && !x._badSpelling),
        ...rawAllAss.filter(x => !isHearingImpairedMeta(x) && x._badSpelling),
        ...rawAllAss.filter(x => isHearingImpairedMeta(x) && !x._badSpelling),
        ...rawAllAss.filter(x => isHearingImpairedMeta(x) && x._badSpelling)
    ]);
    if (assPins.length) {
        const res = srcpins.applyPins(includePinned(allAss, 'ass', assPins), assPins, 'ass');
        allAss = res.list;
        pinMissing.push(...res.missing);
        if (!quietPins) logPinResult('ASS', res, quietMissing);
    }

    const subdlSrt = collectSiteSrt('subdl', subdlPre.srtList);
    const subsourceSrt = collectSiteSrt('subsource', subsourcePre.srtList);
    const osSrt = collectSiteSrt('opensubtitles', osPre.srtList);
    const legacySrt = collectSiteSrt('os_legacy', legacyPre.srtList);
    const oscomSrt = collectSiteSrt('oscom', oscomPre.srtList);
    const wyzieSrt = collectSiteSrt('wyzie', wyziePre.srtList || []);
    const readyCap = l => {
        if (selectionAudit) l.forEach((item, i) => mark(item, 'raw_srt', i < READY_SRT_PER_SITE ? 'selected' : 'site_display_cap'));
        return l.slice(0, READY_SRT_PER_SITE);
    };
    let readySrt = [...readyCap(subdlSrt), ...readyCap(subsourceSrt), ...readyCap(osSrt), ...readyCap(legacySrt), ...readyCap(oscomSrt), ...readyCap(wyzieSrt)];
    if (srtSlots.length) {
        const rank = site => {
            const index = srtSlots.indexOf(site);
            return index < 0 ? srtSlots.length : index;
        };
        const seen = new Set();
        readySrt = readySrt.sort((a, b) => rank(a._site) - rank(b._site)).filter(item => {
            const sig = srtSignature(item);
            if (seen.has(sig)) { mark(item, 'raw_srt', 'duplicate_content_across_sites'); return false; }
            seen.add(sig);
            return true;
        });
    }

    const seenCorr = new Set();
    const seenCorrSigs = new Set();
    const seenCorrNames = new Set();
    const correctorSrt = [];
    const poolLimit = srtSlots.length ? Infinity : srtPins.length ? 40 : CORRECTOR_MAX;
    const pickInto = pool => {
        for (const allowSdh of [false, true]) {
            for (const allowBad of [false, true]) {
                for (const pass of [true, false]) {
                    for (const c of pool) {
                        if (correctorSrt.length >= poolLimit && !selectionAudit) break;
                        const isSdh = isHearingImpairedMeta(c);
                        if (isSdh !== allowSdh) continue;
                        const isBad = !!c._badSpelling;
                        if (isBad !== allowBad) continue;
                        const u = cleanPath(c.url);
                        const scope = srtSlots.length ? c._site + '|' : '';
                        const sig = scope + (c._sig || u);
                        const nameSig = normalizeNameSig(c.fileName || c.title || '');
                        const nameKey = scope + nameSig;
                        if (!!c._verified !== pass) continue;
                        if (c._bad || seenCorr.has(u) || seenCorrSigs.has(sig)) {
                            mark(c, 'ara_pool', c._bad ? 'invalid' : 'duplicate_content_or_url');
                            continue;
                        }
                        if (!c._verified && nameSig && nameSig.length > 8 && seenCorrNames.has(nameKey)) continue;
                        if (correctorSrt.length >= poolLimit) {
                            mark(c, 'ara_pool', 'higher_ranked_candidates_filled_slots');
                            continue;
                        }
                        mark(c, 'ara_pool', 'selected');
                        seenCorr.add(u);
                        seenCorrSigs.add(sig);
                        if (nameSig && nameSig.length > 8) seenCorrNames.add(nameKey);
                        correctorSrt.push(c);
                    }
                }
            }
        }
    };
    const isStremLink = c => String(c.url || '').includes('strem.top');
    pickInto([...subdlSrt.filter(c => !isStremLink(c)), ...subsourceSrt, ...subdlSrt.filter(isStremLink)]);
    if (correctorSrt.length < poolLimit) pickInto([...osSrt, ...legacySrt, ...oscomSrt, ...wyzieSrt]);
    if (srtSlots.length || srtPins.length) {
        let picked = correctorSrt.slice();
        if (srtSlots.length) {
            const pinned = srtPins.map(pin => picked.find(item => srcpins.matches(pin, item)) ||
                pinnedCandidates('srt', [pin])[0]).filter(Boolean);
            const reserved = new Set(pinned.map(srtSignature));
            // Keep copies from different sites until the configured slots choose a representative.
            if (selectionAudit) for (const item of picked)
                if (!pinned.includes(item) && reserved.has(srtSignature(item))) mark(item, 'ara_slots', 'matching_copy_reserved_by_pin');
            picked = applySiteSlots(picked.filter(item => !reserved.has(srtSignature(item))), srtSlots, 'SRT', srtSignature);
            const seen = new Set();
            picked = [...pinned, ...picked].filter(item => {
                const sig = srtSignature(item);
                if (seen.has(sig) && !pinned.includes(item)) return false;
                seen.add(sig);
                return true;
            });
        }
        if (srtPins.length) {
            const res = srcpins.applyPins(includePinned(picked, 'srt', srtPins), srtPins, 'srt');
            picked = res.list;
            pinMissing.push(...res.missing);
            if (!quietPins) logPinResult('SRT', res, quietMissing);
        }
        if (selectionAudit) for (const [i, item] of picked.entries()) mark(item, 'ara_slots',
            i < CORRECTOR_MAX ? 'selected' : 'slot_cap_after_pins_and_site_order');
        picked = picked.slice(0, CORRECTOR_MAX);
        correctorSrt.length = 0;
        correctorSrt.push(...picked);
    }

    return {
        ass: allAss,
        srt: readySrt,
        correctorSrt,
        pinMissing,
        ...(priorityPins ? {
            preferred: {
                ass: assPins.find(pin => srcpins.matches(pin, allAss[0])),
                srt: srtPins.find(pin => srcpins.matches(pin, correctorSrt[0]))
            }
        } : {}),
        counts: {
            ass: allAss.length,
            subdlSrt: subdlSrt.length,
            subsourceSrt: subsourceSrt.length,
            osSrt: osSrt.length,
            legacySrt: legacySrt.length,
            oscomSrt: oscomSrt.length,
            wyzieSrt: wyzieSrt.length
        }
    };
}

// Lifecycle remains active without the optional observation layer below.
function makeSubdlVerification(observer) {
    const scheduled = new Set();
    let temporary = false;
    return {
        observer, verified: [], inflight: [],
        plan(items, candidates) {
            for (const item of items) if (candidates.has(item)) scheduled.add(item);
            observer?.plan(items, candidates);
        },
        start(item, promise) { this.inflight.push(promise); observer?.start(item); },
        timeout(item) { observer?.timeout(item); },
        finish(item, outcome, verified) {
            scheduled.delete(item);
            if (outcome.state === 'TEMP_FAILED') temporary = true;
            if (verified) this.verified.push(verified);
            observer?.finish(item, outcome, verified);
        },
        pending: () => scheduled.size > 0,
        temporary: () => temporary
    };
}
function makeSubdlAudit(target, mode) {
    const ledger = [], mapped = new WeakMap(), records = new Map(), selection = new Map();
    let activeSearch, snapshotSeq = 0;
    const scope = ++subdlSearchId;
    const audit = {
        begin() {
            const lookup = { report: null, records: new Map() };
            ledger.push(lookup);
            activeSearch = lookup;
            return report => { lookup.report = report; if (lookup.late) audit.log(null, 'search_completed_after_deadline'); };
        },
        bind(raw) {
            if (activeSearch?.report) {
                for (const item of raw) if (item._subdlSearch) {
                    const id = { ...item._subdlSearch, search: activeSearch };
                    mapped.set(item, id);
                    activeSearch.records.set(id.rowId, id);
                }
            } else if (activeSearch) activeSearch.late = true;
        },
        map(raw, item) {
            const id = mapped.get(raw);
            if (id) {
                mapped.set(item, id);
            }
        },
        discard(item, why) {
            const id = mapped.get(item);
            if (id) records.set(id, { state: why.startsWith('duplicate') ? 'DUPLICATE' : 'INVALID', reason: why, prefiltered: true });
        },
        plan(items, candidates) {
            for (const item of items) {
                const id = mapped.get(item);
                if (id) records.set(id, { state: 'PENDING', reason: candidates.has(item) ? 'worker_queue' : 'verification_limit',
                    candidate: candidates.has(item) });
            }
        },
        start(item) {
            const rec = records.get(mapped.get(item));
            if (rec) Object.assign(rec, { started: true, reason: 'in_flight' });
        },
        timeout(item) {
            const rec = records.get(mapped.get(item));
            if (rec && !rec.completed) rec.reason = 'verification_deadline_in_flight';
        },
        finish(item, result, verified) {
            const id = mapped.get(item), rec = records.get(id);
            if (rec) Object.assign(rec, { state: result.state, reason: result.reason, completed: !!rec.started,
                stage: result.stage, origin: result.origin, actualFormat: result.format,
                status: result.download?.status, bytes: result.download?.bytes, type: result.download?.contentType,
                member: result.extraction?.member, memberCount: result.extraction?.memberCount, sig: result.sig, verifiedItem: verified,
                attempts: result.download?.attempts, memberChecks: result.extraction?.memberChecks });
        },
        select(item, stage, reason) {
            if (!isSubdl(item)) return;
            const token = item.url + '\0' + item.format;
            if (!selection.has(token)) selection.set(token, {});
            selection.get(token)[stage] = reason;
        },
        freeze() {
            return { ledger: ledger.map(lookup => ({ ...lookup, records: new Map(lookup.records) })),
                records: new Map([...records].map(([id, rec]) => [id, { ...rec }])),
                selection: new Map([...selection].map(([id, rules]) => [id, { ...rules }])) };
        },
        log(value, phase, snapshot) {
            if (!SUBDL_VERIFICATION_DIAG) return;
            const current = snapshot || { ledger, records, selection };
            const snapshotId = ++snapshotSeq;
            const routes = current.ledger.map(x => x.report?.routes || null);
            const groups = {};
            for (let i = 0; i < current.ledger.length; i++) {
                const search = current.ledger[i];
                for (const row of search.report?.rows || []) {
                    const id = search.records.get(row.rowId);
                    const rec = current.records.get(id);
                    const { sig, verifiedItem, attempts, memberChecks, ...fields } = rec ||
                        (search.late && row.status === 'selected' ? { state: 'PENDING', reason: 'source_deadline', candidate: false } : {});
                    const outputs = verifiedItem && value ? ['ass', 'srt', 'correctorSrt', 'correctorAss']
                        .filter(k => value[k]?.some(x => x && x.url === verifiedItem.url)) : [];
                    const same = sig && verifiedItem && value && ['ass', 'srt', 'correctorSrt', 'correctorAss'].some(k => value[k]?.some(x =>
                        x && x.url !== verifiedItem.url && x._verified && x.format === verifiedItem.format && x._sig === sig));
                    const rules = verifiedItem ? { ...current.selection.get(verifiedItem.url + '\0' + verifiedItem.format) } : null;
                    if (rules && current.pool && phase.startsWith('delivered_')) {
                        if (verifiedItem.format === 'ass' && current.pool.ass.some(x => x.url === verifiedItem.url)) {
                            if (!outputs.includes('ass')) rules.delivered_raw_ass = 'ass_display_cap';
                            if (!outputs.includes('correctorAss')) rules.delivered_ara_ass = 'ass_slot_cap_or_numbered_pin';
                        }
                        if (verifiedItem.format === 'srt' && current.pool.correctorSrt.some(x => x.url === verifiedItem.url) && !outputs.includes('correctorSrt'))
                            rules.delivered_ara_srt = 'existing_numbered_slots_preferred';
                    }
                    const excludedBy = rules && Object.values(rules).reverse().find(x => x !== 'selected');
                    const verified = fields.state === 'VERIFIED';
                    const disposition = outputs.length ? 'selected' : verified
                        ? value ? same ? 'duplicate_content' : excludedBy || (phase.startsWith('delivered_') ? 'not_in_delivered_slots' : 'verified_not_in_pool') : 'verified_not_listed'
                        : fields.reason || row.reason || (search.late ? 'source_deadline' : 'filtered_before_verification');
                    const key = row.route + '/' + (row.declaredFormat || row.format || 'unknown');
                    const group = groups[key] ||= { rows: [], counts: Object.fromEntries([
                        'received', 'duplicatesInitial', 'candidates', 'notCheckedLimit', 'started', 'completed',
                        'verified', 'duplicateContent', 'invalid', 'temporary', 'pending', 'selected', 'fromCache', 'sharedInFlight', 'newDownload'
                    ].map(key => [key, 0])) };
                    const c = group.counts;
                    for (const entry of ['received', ...[
                        ['duplicatesInitial', (fields.prefiltered || !rec) && disposition.startsWith('duplicate_')],
                        ['candidates', fields.candidate], ['notCheckedLimit', disposition === 'verification_limit'],
                        ['started', fields.started], ['completed', fields.completed], ['verified', verified],
                        ['duplicateContent', disposition.startsWith('duplicate_content')], ['invalid', fields.state === 'INVALID'],
                        ['temporary', fields.state === 'TEMP_FAILED'], ['pending', fields.state === 'PENDING'],
                        ['selected', outputs.length], ['fromCache', fields.origin === 'raw-cache' || fields.origin === 'download-cache'],
                        ['sharedInFlight', fields.origin === 'in-flight-shared'], ['newDownload', fields.origin === 'download' && fields.reason !== 'invalid_url']
                    ].filter(x => x[1]).map(x => x[0])]) c[entry] = (c[entry] || 0) + 1;
                    group.rows.push({ lookup: i + 1, ...row, ...fields, disposition, outputs, selection: rules || undefined });
                    const detailKeys = { scope, snapshot: snapshotId, target, mode, phase, lookup: i + 1, rowId: row.rowId, route: row.route, origin: fields.origin };
                    logSubdlChunks('[SubDL verification download attempts]', detailKeys, attempts);
                    logSubdlChunks('[SubDL verification archive checks]', detailKeys, memberChecks);
                }
            }
            // Counts and rows are separate structured lines; each row key is unique within a snapshot.
            console.log('[SubDL verification summary] ' + JSON.stringify({ scope, snapshot: snapshotId, target, mode, phase, routes,
                counts: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.counts])) }));
            for (const [i, search] of current.ledger.entries())
                logSubdlChunks('[SubDL verification search attempts]', { scope, snapshot: snapshotId, target, mode, phase, lookup: i + 1 }, search.report?.attempts);
            for (const [group, data] of Object.entries(groups))
                logSubdlChunks('[SubDL verification rows]', { scope, snapshot: snapshotId, target, mode, phase, group }, data.rows);
        }
    };
    return audit;
}
async function fetchAllSourcesOnce({ imdbId, season, episode, type, subdlKey, subsourceKey, isPrefetch = false, pins = [], subdlAudit }) {
    const timeouts = isPrefetch ? BG_SOURCE_TIMEOUTS : SOURCE_TIMEOUTS;
    const sourceDefs = [
        { key: 'os_legacy', name: 'opensubtitles.org', run: () => fetchOsLegacyArabic(imdbId, season, episode, isPrefetch) },
        { key: 'os_mirror', name: 'opensubtitles', run: () => fetchOsMirrorArabic(imdbId, season, episode, type, isPrefetch) },
        { key: 'subdl', name: 'SubDL', run: () => getSubDL({ imdbId, season, episode, apiKey: subdlKey, languages: ['AR'], includePacks: true,
            keepPack: pins.length ? item => pins.some(pin => srcpins.matches(pin, item)) : undefined,
            onSubdlSearch: subdlAudit }) },
        { key: 'subsource', name: 'Subsource', run: () => getSubSource({ imdbId, season, episode, apiKey: subsourceKey, language: 'arabic' }) },
        { key: 'oscom', name: 'opensubtitles.com', run: () => getOsCom({ imdbId, season, episode }) },
        { key: 'wyzie', name: 'Wyzie', run: () => getWyzieAss({ imdbId, season, episode, type, isPrefetch }) }
    ];
    const timeoutFlag = { hit: false };
    const settled = await Promise.allSettled(
        sourceDefs.map(d => withTimeout(Promise.resolve().then(d.run), timeouts[d.key], d.name, timeoutFlag))
    );
    const getList = idx => (settled[idx].status === 'fulfilled' && Array.isArray(settled[idx].value) ? settled[idx].value : []);
    const osPart = (name, list) => {
        if (!list.length && !list._raw) return '';
        const ass = list.filter(x => x.format === 'ass').length;
        return name + (list._raw ? ' ' + list._raw + ' ⟵' : '') + ' SRT ' + (list.length - ass) + ' ASS ' + ass;
    };
    const osParts = [osPart('org', getList(0)), osPart('مرآة', getList(1)), osPart('com', getList(4))].filter(Boolean);
    if (osParts.length) console.log('[جلب OpenSubtitles 🌐] ' + osParts.join(' | '));
    return {
        osLegacyList: getList(0),
        osMirrorList: getList(1),
        subdlRawList: getList(2),
        subsourceRawList: getList(3),
        oscomRawList: getList(4),
        wyzieRawList: getList(5),
        timedOut: timeoutFlag.hit
    };
}

function resultKeyOf({ imdbId, season, episode, subdlKey, subsourceKey, priorityPins = false }) {
    const rawKeysStr = [subdlKey || '', subsourceKey || ''].join('|');
    const keyHash = crypto.createHash('md5').update(rawKeysStr).digest('hex').slice(0, 8);
    return [imdbId, season, episode, keyHash].join(':') + (priorityPins ? ':first' : '');
}

function logPinDiag(missing, preLists) {
    for (const p of missing) {
        let found = null;
        for (const pre of preLists) {
            if (!pre) continue;
            found = [...(pre.assList || []), ...(pre.srtList || [])].find(x => x && x.url && srcpins.matches(p, x));
            if (found) break;
        }
        const why = !found ? 'ما كان بقائمة الجلب أصلاً' : (found._bad ? 'كان بالقائمة وفشل التحقق منه (ملف غير صالح)' : 'كان بالقائمة بس ما دخل التراكات (حدّ العدد أو الوقت)');
        console.log('[تثبيت 🔍] ' + (p.kind === 'ass' ? 'ASS' : 'SRT') + ' تراك ' + p.track + ': المثبّت (' + p.site + ' ' + (p.pack || p.name) + ') ' + why);
    }
}

async function getArabicSubsForCorrectionOnce({ imdbId, season, episode, type, subdlKey, subsourceKey, isPrefetch = false, noCache = false, retryPending = false, preview = false, priorityPins = false, lookupMode }) {
    const cacheKey = resultKeyOf({ imdbId, season, episode, subdlKey, subsourceKey, priorityPins });
    const target = [imdbId, season, episode].filter(x => x != null).join(':');
    const mode = preview ? 'preview' : lookupMode || (isPrefetch ? 'background' : 'foreground');
    const hit = resultCache.get(cacheKey);

    if (!preview && !noCache && hit && Date.now() - hit.time < RESULT_TTL) {
        if (hit.isComplete || !isPrefetch && (!hit.value.subdlPending || Date.now() - hit.time < DL_PENDING_GRACE_MS)) {
            if (SUBDL_VERIFICATION_DIAG && subdlKey) console.log('[SubDL verification summary] ' + JSON.stringify({
                target, mode, phase: 'result_cache', selected: [...new Set([...hit.value.ass, ...hit.value.srt, ...hit.value.correctorSrt].filter(isSubdl))]
                    .map(x => ({ format: x.format, route: x._subdlRoute || null, archive: /^\d{1,16}(?:-\d{1,16})?$/.test(srcpins.packOf(x.url)) ? srcpins.packOf(x.url) : null }))
            }));
            return hit.value;
        }
    }

    const generation = !preview && subdlKey ? {} : null;
    if (generation) {
        if (subdlSearchGenerations.size >= MAX_RESULT_CACHE && !subdlSearchGenerations.has(cacheKey))
            subdlSearchGenerations.delete(subdlSearchGenerations.keys().next().value);
        subdlSearchGenerations.set(cacheKey, generation);
    }
    const stillCurrent = () => !generation || subdlSearchGenerations.get(cacheKey) === generation;
    let seriesPins = [];
    if (!preview && (type === 'series' || (season != null && episode != null))) {
        try { seriesPins = await srcpins.forSeries(imdbId); } catch (_) {}
    }
    if (priorityPins) seriesPins = srcpins.firstSlots(seriesPins);
    const pins = priorityPins ? seriesPins : [];

    const audit = SUBDL_VERIFICATION_DIAG && subdlKey ? makeSubdlAudit(target, mode) : null;
    const verification = makeSubdlVerification(audit);
    let { osLegacyList, osMirrorList, subdlRawList, subsourceRawList, oscomRawList, wyzieRawList, timedOut } = await fetchAllSourcesOnce({
        imdbId, season, episode, type, subdlKey, subsourceKey, isPrefetch, pins,
        subdlAudit: audit?.begin()
    });
    audit?.bind(subdlRawList);

    let absUsedEp = null;
    const totalInitial = osLegacyList.length + osMirrorList.length + subdlRawList.length + subsourceRawList.length;
    if (season != null && parseInt(season, 10) > 1 && totalInitial < 2) {
        const absEp = await getAbsoluteEpisodeNumber(imdbId, season, episode);
        if (absEp) {
            console.log('[ترقيم مطلق 🔄] الموسم ' + season + ' الحلقة ' + episode + ' لم يرجع ترجمات كافية (' + totalInitial + '). جاري البحث بالرقم المطلق: الموسم 1 الحلقة ' + absEp + '...');
            const absOverride = { season: '1', episode: String(absEp) };
            absUsedEp = absEp;
            const absRes = await fetchAllSourcesOnce({
                imdbId, season: 1, episode: absEp, type, subdlKey, subsourceKey, isPrefetch, pins,
                subdlAudit: audit?.begin()
            });
            audit?.bind(absRes.subdlRawList);
            if (absRes.timedOut) timedOut = true;
            const tagAbs = list => list.map(item => {
                if (item && item.url) rememberUrlEpOverride(item.url, absOverride, isSubdl(item) ? { season, episode } : null);
                const tagged = { ...item, _epOverride: absOverride };
                audit?.map(item, tagged);
                return tagged;
            });
            osLegacyList = [...osLegacyList, ...tagAbs(absRes.osLegacyList)];
            osMirrorList = [...osMirrorList, ...tagAbs(absRes.osMirrorList)];
            subdlRawList = [...subdlRawList, ...tagAbs(absRes.subdlRawList)];
            subsourceRawList = [...subsourceRawList, ...tagAbs(absRes.subsourceRawList)];
            oscomRawList = [...oscomRawList, ...tagAbs(absRes.oscomRawList)];
            wyzieRawList = [...wyzieRawList, ...tagAbs(absRes.wyzieRawList)];
        }
    }

    const legacyPre = lightweightPreFilter(osLegacyList, 'os_legacy', pins);
    const osPre = lightweightPreFilter(osMirrorList, 'opensubtitles', pins);
    const subdlPre = lightweightPreFilter(subdlRawList, 'subdl', pins, audit);
    const subsourcePre = lightweightPreFilter(subsourceRawList, 'subsource', pins);
    const oscomPre = lightweightPreFilter(oscomRawList, 'oscom', pins);
    const wyziePre = lightweightPreFilter(wyzieRawList, 'wyzie', pins);

    const usableCount = [legacyPre, osPre, subdlPre, subsourcePre]
        .reduce((n, p) => n + p.assList.length + p.srtList.length, 0);
    const oscomIsBackup = usableCount === 0;
    if (oscomIsBackup && oscomPre.assList.length + oscomPre.srtList.length > 0) {
        console.log('[OS.com احتياط] المواقع الأخرى فارغة ⟵ أفحص حتى ' + (OSCOM_VERIFY_EACH * 2) + ' ملفات');
    }

    const maxPerSite = isPrefetch ? BG_MAX_ZIPS_PER_SITE : 20;
    const zipCandidates = [];
    const subdlPrimary = [...subdlPre.assList, ...subdlPre.srtList.filter(x => !stremSubdl(x))];
    const subdlZips = subdlPrimary.slice(0, maxPerSite);
    // strem.top SRT used to bypass verification. Use only spare positions in the
    // existing SubDL budget; at most the existing ready per-site quota.
    const stremFallback = subdlPre.srtList.filter(stremSubdl);
    if (subdlPre.srtList.length && subdlPrimary.length < maxPerSite) {
        subdlZips.push(...stremFallback.slice(0, Math.min(READY_SRT_PER_SITE, maxPerSite - subdlZips.length)));
    }
    const subsourceZips = [...subsourcePre.assList, ...subsourcePre.srtList].slice(0, maxPerSite);
    const osZips = [...osPre.assList, ...osPre.srtList].slice(0, maxPerSite);
    const legacyZips = VERIFY_LEGACY ? [...legacyPre.assList, ...legacyPre.srtList].slice(0, maxPerSite) : [];
    const oscomZips = oscomIsBackup ? [...oscomPre.assList.slice(0, OSCOM_VERIFY_EACH), ...oscomPre.srtList.slice(0, OSCOM_VERIFY_EACH)] : [];
    const maxZips = Math.max(subdlZips.length, subsourceZips.length, osZips.length, legacyZips.length, oscomZips.length);

    for (let i = 0; i < maxZips; i++) {
        if (subdlZips[i]) zipCandidates.push(subdlZips[i]);
        if (subsourceZips[i]) zipCandidates.push(subsourceZips[i]);
        if (osZips[i]) zipCandidates.push(osZips[i]);
        if (legacyZips[i]) zipCandidates.push(legacyZips[i]);
        if (oscomZips[i]) zipCandidates.push(oscomZips[i]);
    }

    const allPre = [subdlPre, subsourcePre, osPre, legacyPre, oscomPre, wyziePre];
    const priorityCandidates = pins.map(pin => {
        const item = allPre.flatMap(pre => pre[pin.kind + 'List']).find(item => srcpins.matches(pin, item));
        return item;
    }).filter(Boolean);
    const candidates = [...new Set([...priorityCandidates, ...zipCandidates])];
    const epInfo = (season != null && episode != null) ? { season, episode } : null;
    const windowMs = isPrefetch ? BG_VERIFY_WINDOW_MS : FAST_VERIFY_WINDOW_MS;
    const itemTimeoutMs = isPrefetch ? BG_VERIFY_TIMEOUT_MS : VERIFY_TIMEOUT_MS;

    verification.stremReserve = new Set(subdlZips.filter(x => stremFallback.includes(x) && !priorityCandidates.includes(x)));
    verification.plan([...subdlPre.assList, ...subdlPre.srtList], new Set(candidates));
    const job = runFastParallelCheck(candidates, subsourceKey, epInfo, windowMs, itemTimeoutMs, verification);
    await job.windowPromise;

    const snapshot = preview
        ? job.verified.map(item => ({ ...item, _sig: cleanPath(item.url) }))
        : job.verified.slice();
    const value = buildFinalArabicLists({
        legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre,
        verifiedZipItems: snapshot,
        strictDedupe: isPrefetch,
        pins: seriesPins,
        priorityPins,
        quietMissing: retryPending, selectionAudit: audit
    });
    if (verification.pending() || verification.temporary()) value.subdlPending = true;
    const deferredWithinBackground = !isPrefetch && (subdlPrimary.length > maxPerSite ||
        subdlPrimary.length >= maxPerSite && subdlPrimary.length < BG_MAX_ZIPS_PER_SITE && stremFallback.length > 0);
    const deferForBackground = v => deferredWithinBackground && (
        subdlPre.srtList.length > 0 && v.srt.filter(isSubdl).length < READY_SRT_PER_SITE ||
        subdlPre.assList.length > 0 && v.ass.filter(isSubdl).length < CORRECTOR_MAX);
    if (generation) subdlResultGeneration.set(value, generation);
    if (deferForBackground(value)) value.subdlPending = true;
    if (timedOut || value.subdlPending) value.partial = true;
    if (audit) {
        audit.log(value, 'list_snapshot');
        const captured = { ...audit.freeze(), pool: value };
        subdlDeliveryAudits.set(value, { log: (final, phase) => audit.log(final, phase, captured) });
    }
    if (value.pinMissing && value.pinMissing.length) {
        try { logPinDiag(value.pinMissing, [legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre]); } catch (_) {}
    }

    if (!preview && !noCache) try {
        const kept = {};
        for (const x of [...value.ass, ...value.srt]) if (x && x._site) kept[x._site] = (kept[x._site] || 0) + 1;
        require('../telegram/tgnotify').notify.sourcesEvent({
            imdbId, type, season, episode, isPrefetch, kept, abs: absUsedEp,
            fetched: { os_legacy: osLegacyList.length, opensubtitles: osMirrorList.length, subdl: subdlRawList.length, subsource: subsourceRawList.length, oscom: oscomRawList.length, wyzie: wyzieRawList.length }
        });
    } catch (_) {}

    try {
        const ssReady = [...value.ass, ...value.srt].filter(x => x && x._site === 'subsource').length;
        console.log('[subsource] جلب ' + subsourceRawList.length + ' → بعد التصفية ' + (subsourcePre.assList.length + subsourcePre.srtList.length) + ' | جاهز (' + ssReady + ')' + (isPrefetch ? ' [تحميل مسبق]' : ''));
    } catch (_) {}

    if (!preview && stillCurrent() && (value.ass.length > 0 || value.srt.length > 0)) {
        setResultCache(cacheKey, value, isPrefetch && !value.partial);
    }

    if (candidates.some(isSubdl) || !preview && !isPrefetch) {
        const startingEntry = resultCache.get(cacheKey);
        job.allPromise.then(() => {
            if (job.verified.length <= snapshot.length && !verification.temporary() && !value.partial) return;
            const updated = buildFinalArabicLists({
                legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre,
                verifiedZipItems: preview ? job.verified.map(item => ({ ...item, _sig: cleanPath(item.url) })) : job.verified,
                strictDedupe: true, pins: seriesPins, priorityPins, quietPins: true, selectionAudit: audit
            });
            if (generation) subdlResultGeneration.set(updated, generation);
            if (verification.temporary() || deferForBackground(updated)) updated.subdlPending = true;
            if (timedOut || updated.subdlPending) updated.partial = true;
            if (audit) {
                audit.log(updated, 'verification_settled');
                const captured = { ...audit.freeze(), pool: updated };
                subdlDeliveryAudits.set(updated, { log: (final, phase) => audit.log(final, phase, captured) });
            }
            // Do not overwrite a newer search's result. Saved numbered slots are
            // independent of this pool and are never replaced by a late result.
            if (!preview && !noCache && stillCurrent() && (job.verified.length > snapshot.length || value.subdlPending && !updated.subdlPending) && resultCache.get(cacheKey) === startingEntry)
                setResultCache(cacheKey, updated, !updated.partial);
        }).catch(() => {});
    }

    return (!stillCurrent() && resultCache.get(cacheKey)?.value) || value;
}

const PIN_RETRY_WAITS_MS = [10000, 20000];
const PIN_RETRY_COOLDOWN_MS = 30 * 60 * 1000;
const PIN_RETRY_BUDGET_MS = 60 * 1000;
const pinRetryInflight = new Map();
const pinRetryDone = new Map();
srcpins.onChange(() => pinRetryDone.clear());
const pinRetrySleep = ms => new Promise(r => setTimeout(r, ms));
const readyCount = v => ((v && v.ass && v.ass.length) || 0) + ((v && v.srt && v.srt.length) || 0);

function markRetryRecovered(before, v) {
    const still = new Set((v.pinMissing || []).map(p => p.kind + ':' + p.track));
    for (const p of before || []) {
        if (still.has(p.kind + ':' + p.track)) continue;
        const list = (p.kind === 'ass' ? v.ass : v.correctorSrt) || [];
        const at = list[p.track - 1];
        const item = (at && srcpins.matches(p, at)) ? at : list.find(x => srcpins.matches(p, x));
        if (item) item._pinRetry = true;
    }
}

async function retryForPins(args, first, key, t0) {
    const tag = args.imdbId + ' ' + args.season + ':' + args.episode;
    const names = first.pinMissing.map(p => (p.kind === 'ass' ? 'ASS' : 'SRT') + ' تراك ' + p.track).join('، ');
    let best = first, newest = first;
    let ok = false;
    for (let i = 0; i < PIN_RETRY_WAITS_MS.length && !ok; i++) {
        const last = i === PIN_RETRY_WAITS_MS.length - 1;
        if (!args.priorityPins && Date.now() - t0 + PIN_RETRY_WAITS_MS[i] > PIN_RETRY_BUDGET_MS) break;
        console.log('[تثبيت 🔁] ' + tag + ': المثبّت (' + names + ') ما نزل ⟵ أعيد الجلب بعد ' + (PIN_RETRY_WAITS_MS[i] / 1000) + ' ث (محاولة ' + (i + 1) + ' من ' + PIN_RETRY_WAITS_MS.length + ')');
        await pinRetrySleep(PIN_RETRY_WAITS_MS[i]);
        let v = null;
        try { v = await getArabicSubsForCorrectionOnce({ ...args, noCache: true, retryPending: !last }); } catch (e) { v = null; }
        if (!v) continue;
        newest = v;
        markRetryRecovered(first.pinMissing, v);
        if (!v.pinMissing || !v.pinMissing.length) {
            best = v;
            ok = true;
            console.log('[تثبيت ✅🔁] ' + tag + ': رجع المثبّت بالمحاولة ' + (i + 1));
        } else {
            const recoveredMore = args.priorityPins && v.pinMissing.length < best.pinMissing.length;
            const sameMissing = !args.priorityPins || v.pinMissing.length === best.pinMissing.length;
            if (recoveredMore || (sameMissing && readyCount(v) >= readyCount(best))) best = v;
        }
    }
    if (!ok) {
        pinRetryDone.set(key, Date.now());
        console.log('[تثبيت ❌🔁] ' + tag + ': المثبّت ما رجع بعد ' + PIN_RETRY_WAITS_MS.length + ' محاولات ⟵ ترتيب الخانات العادي');
    }
    const generation = subdlResultGeneration.get(newest);
    if (readyCount(best) > 0 && (!generation || subdlSearchGenerations.get(key) === generation))
        setResultCache(key, best, generation ? !best.partial : true);
    return best;
}

async function getArabicSubsForCorrection(args) {
    const t0 = Date.now();
    const key = resultKeyOf(args);
    const canRetry = !args.preview && !!args.isPrefetch && !(pinRetryDone.get(key) && Date.now() - pinRetryDone.get(key) < PIN_RETRY_COOLDOWN_MS);
    const running = pinRetryInflight.get(key);
    if (running && canRetry) return running;
    const first = await getArabicSubsForCorrectionOnce({ ...args, retryPending: canRetry });
    if (!canRetry || !first || !first.pinMissing || !first.pinMissing.length) return first;
    const again = pinRetryInflight.get(key);
    if (again) return again;
    const p = retryForPins(args, first, key, t0).finally(() => pinRetryInflight.delete(key));
    pinRetryInflight.set(key, p);
    return p;
}
