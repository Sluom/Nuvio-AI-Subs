const { markProfile } = require('./mark-profile');
const axios = require('axios');
const crypto = require('crypto');
const { getSubDL } = require('./subdl');
const obs = require('./subdl-observe');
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

module.exports = { isHearingImpairedMeta, detectSdhInLines, forgetResults, fetchOsLegacyArabic, fetchOsMirrorArabic, getArabicSubsForCorrection, getRawArabicSubContent, resolveEpInfoForUrl, verifyArabicSub, _t: { buildFinalArabicLists, applyAssSlots, applySiteSlots, parseAssSlots, markRetryRecovered } };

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
const MAX_RESULT_CACHE = 100;
const VERIFY_LEGACY = false;

function slotSite(token) {
    const t = String(token || '').trim().toLowerCase();
    if (!t) return '';
    if (t === 'any' || t === '*') return 'any';
    if (t === 'subdl' || t === 'subdl-top') return t;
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
            if (sg && used.has(sg)) { if (!dups.has(x)) { dups.add(x); skipped[x._site] = (skipped[x._site] || 0) + 1; obs.rowEvent(x, 'slot_rejection', { lane: label === 'ASS' ? 'shared_ass' : 'corrector_srt', reason: 'configured_slot_signature_already_taken' }); } continue; }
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
        if (chosen[i]) { out.push(chosen[i]); obs.chosen(chosen[i], label, i + 1, slots[i], 'matched_configured_source'); }
        else { const g = takeFrom(() => true); if (g) { out.push(g); obs.chosen(g, label, i + 1, slots[i], slots[i] === 'any' ? 'any_site' : 'configured_source_no_available_unique_candidate'); }
            else if (['subdl', 'subdl-top'].includes(slots[i])) obs.chosen(null, label, i + 1, slots[i], 'no_available_unique_candidate'); }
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
        obs.rowEvent(pl.item, 'source_pin', { lane: label === 'ASS' ? 'shared_ass' : 'corrector_srt', reason: 'matched_series_pin', requested: p.track, assigned: pl.track });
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

function rememberUrlEpOverride(url, epOverride) {
    if (!url || !epOverride) return;
    if (urlEpOverrideMap.size >= 500) {
        const first = urlEpOverrideMap.keys().next().value;
        if (first) urlEpOverrideMap.delete(first);
    }
    urlEpOverrideMap.set(cleanPath(url), epOverride);
}

function resolveEpInfoForUrl(url, defaultEpInfo) {
    if (!url) return defaultEpInfo;
    return urlEpOverrideMap.get(cleanPath(url)) || defaultEpInfo;
}

async function loadSubText(url, subsourceKey, epInfo, subdlKey) {
    const osComId = isOsComUrl(url);
    if (osComId) return downloadOsComText(osComId);
    const { fetchAndExtractSub } = require('../ai/ai').shared;
    return fetchAndExtractSub(url, subsourceKey, epInfo, '', false, subdlKey);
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

function withTimeout(promise, ms, name, flag, observation) {
    let timer;
    const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
            if (flag) flag.hit = true;
            if (observation) { observation.expired = true; obs.emit(observation, 'source_deadline', { ms, acceptedByCaller: 0 }); }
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

async function verifyArabicSub(s, subsourceKey, epInfo = null, verifyTimeoutMs = VERIFY_TIMEOUT_MS, subdlKey = '') {
    let timer, verificationDeadline = false;
    obs.rowEvent(s, 'verify', { reason: 'started' });
    try {
        const { extractCuesUniversal } = require('../ai/ai').shared;
        const effectiveEpInfo = s._epOverride || resolveEpInfoForUrl(s.url, epInfo);
        const primaryRawKey = makeRawKey(s.url, epInfo);
        const effectiveRawKey = makeRawKey(s.url, effectiveEpInfo);
        let text = getRawCache(primaryRawKey) || getRawCache(effectiveRawKey);
        if (text) obs.io(s, 'raw_text_cache_hit', { bytes: Buffer.byteLength(text) });
        if (!text) {
            text = await Promise.race([
                obs.run(s, () => loadSubText(s.url, subsourceKey, effectiveEpInfo, subdlKey)),
                new Promise((_, rej) => { timer = setTimeout(() => { verificationDeadline = true; rej(new Error('timeout')); }, verifyTimeoutMs); })
            ]);
        }
        if (!text || !String(text).trim()) { obs.rowEvent(s, 'verify', { reason: 'empty_text_returned_null_without_bad_flag' }); return null; }

        const cacheBoth = txt => {
            setRawCache(primaryRawKey, txt);
            if (effectiveRawKey !== primaryRawKey) setRawCache(effectiveRawKey, txt);
        };

        const metaSdh = isHearingImpairedMeta(s);

        if (detectAssContent(text, s)) {
            const assCheck = isCleanArabicAssText(text);
            if (!assCheck.ok) {
                s._bad = true;
                obs.rowEvent(s, 'verify', { reason: 'rejected', format: 'ass', check: assCheck.reason });
                return null;
            }
            cacheBoth(text);
            const finalSdh = metaSdh || assCheck.isSdhContent;
            const verified = { ...s, format: 'ass', _sig: assCheck.sig, _punct: assCheck.marks.preference, _sdhMeta: metaSdh, _verified: true, _isSdh: finalSdh, hearingImpaired: finalSdh, _badSpelling: assCheck.isBadSpelling };
            obs.carry(s, verified);
            obs.rowEvent(s, 'verify', { reason: 'verified', format: 'ass', hi: finalSdh, badSpelling: assCheck.isBadSpelling });
            return verified;
        }

        const cues = extractCuesUniversal(text);
        const check = isCleanArabicSrtText(text, cues);
        if (!check.ok) {
            s._bad = true;
            obs.rowEvent(s, 'verify', { reason: 'rejected', format: 'srt', check: check.reason, cues: cues.length });
            return null;
        }
        const sig = crypto.createHash('md5')
            .update(check.cuesText.replace(/[^\p{L}\p{N}]+/gu, ''))
            .digest('hex');
        cacheBoth(text);
        const finalSdh = metaSdh || check.isSdhContent;
        const punct = markProfile(cues.map(c => c.text)).preference;
        const item = { ...s, format: 'srt', _sig: sig, _punct: punct, _sdhMeta: metaSdh, _verified: true, _isSdh: finalSdh, hearingImpaired: finalSdh, _badSpelling: check.isBadSpelling };
        obs.carry(s, item);
        obs.rowEvent(s, 'verify', { reason: 'verified', format: 'srt', cues: cues.length, hi: finalSdh, badSpelling: check.isBadSpelling });
        return item;
    } catch (e) {
        obs.rowEvent(s, 'verify', { reason: verificationDeadline ? 'verification_deadline_http_may_continue' : 'exception_returned_null_without_bad_flag', status: obs.status(e?.response?.status), code: obs.safe(e?.code), error: obs.safe(e?.message) });
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function getRawArabicSubContent(targetUrl, subsourceKey, epInfo = null, subdlKey = '') {
    const effectiveEpInfo = resolveEpInfoForUrl(targetUrl, epInfo);
    const primaryKey = makeRawKey(targetUrl, epInfo);
    const effectiveKey = makeRawKey(targetUrl, effectiveEpInfo);
    const cached = getRawCache(primaryKey) || getRawCache(effectiveKey);
    if (cached) { obs.io(targetUrl, 'raw_text_cache_hit', { bytes: Buffer.byteLength(cached) }); return cached; }
    const text = await loadSubText(targetUrl, subsourceKey, effectiveEpInfo, subdlKey);
    if (!text || !String(text).trim()) {
        throw new Error('ملف الترجمة فارغ');
    }
    setRawCache(primaryKey, text);
    if (effectiveKey !== primaryKey) setRawCache(effectiveKey, text);
    return text;
}

function runFastParallelCheck(candidates, subsourceKey, epInfo, windowMs, perItemTimeoutMs = VERIFY_TIMEOUT_MS, subdlKey = '') {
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
            try {
                const res = await verifyArabicSub(item, subsourceKey, epInfo, perItemTimeoutMs, subdlKey);
                if (res) verified.push(res);
            } catch {
            }
        }
    });
    const allPromise = Promise.all(workers).then(finish);
    return { verified, windowPromise, allPromise };
}

function lightweightPreFilter(list, siteKey, pins = []) {
    const assList = [];
    const srtList = [];
    const seenUrls = new Set();
    const seenFileIds = new Set();
    const seenNames = new Set();
    const traceUrls = new Map(), traceIds = new Map(), traceNames = new Map();
    const ordered = siteKey === 'subdl'
        ? [
            ...list.filter(x => x && x.url && !String(x.url).includes('strem.top')),
            ...list.filter(x => x && x.url && String(x.url).includes('strem.top'))
        ]
        : list;
    for (const raw of ordered) {
        if (!raw || !raw.url) continue;
        const urlStr = String(raw.url);
        if (rarFileRe.test(urlStr)) { obs.rowEvent(raw, 'pre_filter', { reason: 'rar_link' }); continue; }
        const isHi = isHearingImpairedMeta(raw);
        const item = {
            ...raw,
            hearingImpaired: isHi,
            _isSdh: isHi,
            _source: raw._source || siteKey,
            _site: siteKey === 'subdl' && raw._source === 'subdl-top' ? 'subdl-top' : siteKey
        };
        const isAss = item.format === 'ass' || assFormatRe.test(item.subFormat || '') || assFileRe.test(item.fileName || item.title || urlStr);
        if (isAss) {
            assList.push({ ...item, format: 'ass' });
            obs.carry(raw, assList[assList.length - 1]);
            obs.rowEvent(raw, 'pre_filter', { reason: 'eligible_ass', hi: isHi });
            continue;
        }
        const cleanU = cleanPath(urlStr);
        if (seenUrls.has(cleanU)) { obs.rowEvent(raw, 'pre_filter', { reason: 'duplicate_url' }, traceUrls.get(cleanU)); continue; }
        if (item._osFileId) {
            if (seenFileIds.has(item._osFileId)) { obs.rowEvent(raw, 'pre_filter', { reason: 'duplicate_existing_file_id' }, traceIds.get(item._osFileId)); continue; }
            seenFileIds.add(item._osFileId);
            if (siteKey === 'subdl') traceIds.set(item._osFileId, raw);
        }
        seenUrls.add(cleanU);
        if (siteKey === 'subdl') traceUrls.set(cleanU, raw);
        const nameKey = normalizeNameSig(item.fileName || item.title || '');
        if (nameKey && nameKey.length > 6 && seenNames.has(nameKey) && srtList.length >= MAX_SRT_PER_SITE
            && !pins.some(pin => pin.kind === 'srt' && srcpins.matches(pin, item))) {
            obs.rowEvent(raw, 'pre_filter', { reason: 'duplicate_normalized_name_after_site_threshold' }, traceNames.get(nameKey));
            continue;
        }
        if (nameKey) seenNames.add(nameKey);
        if (siteKey === 'subdl' && nameKey && !traceNames.has(nameKey)) traceNames.set(nameKey, raw);
        const uniqueSig = item._sig || item._osFileId || cleanU;
        srtList.push({ ...item, format: 'srt', _sig: uniqueSig });
        obs.carry(raw, srtList[srtList.length - 1]);
        obs.rowEvent(raw, 'pre_filter', { reason: 'eligible_srt', hi: isHi });
    }
    return {
        assList: sortByConsistentTemplate(assList),
        srtList: sortByConsistentTemplate(srtList)
    };
}

function buildFinalArabicLists({ legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre = { assList: [], srtList: [] }, verifiedZipItems, strictDedupe = false, pins = [], quietPins = false, quietMissing = false, priorityPins = false }) {
    // Keep the existing combined pre-filter and verification queue. Only the
    // catalog lanes are independent, so the network and ZIP policies stay unchanged.
    const subdlTopSrtList = subdlPre.srtList.filter(x => x._site === 'subdl-top');
    const subdlOfficialSrtList = subdlPre.srtList.filter(x => x._site !== 'subdl-top');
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
        const verified = verifiedZipItems.filter(x => x && !x._bad && x.format === kind);
        const remaining = lists.flatMap(pre => pre[kind + 'List'])
            .filter(x => x && !x._bad && x._route !== 'aio' && !verifiedUrls.has(cleanPath(x.url)));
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
            verifiedZipItems.filter(v => v && (v._site === siteKey || siteKey === 'subdl' && v._site === 'subdl-top') && v.format === 'ass' && !v._bad)
        );

        const preferredCopies = preferMeasuredMarks(siteVerifiedAss, item => item._sig &&
            JSON.stringify([item._sig, !!item._isSdh, !!item._badSpelling]));
        for (const v of preferredCopies) {
            const u = cleanPath(v.url);
            if (seenUrls.has(u)) { obs.rowEvent(v, 'catalog_filter', { lane: 'shared_ass', reason: 'duplicate_url' }, verifiedOut.find(x => cleanPath(x.url) === u)); continue; }
            seenUrls.add(u);
            if (v._sig) globalAssCount++;
            verifiedOut.push(v);
        }

        const sortedPreAss = sortByConsistentTemplate(preAssList);
        for (const a of sortedPreAss) {
            if (a._bad) { obs.rowEvent(a, 'catalog_filter', { lane: 'shared_ass', reason: 'bad_flag' }); continue; }
            const u = cleanPath(a.url);
            if (seenUrls.has(u) || verifiedUrls.has(u)) { obs.rowEvent(a, 'catalog_filter', { lane: 'shared_ass', reason: 'url_already_verified_or_selected' }); continue; }
            if (a._route === 'aio') { obs.rowEvent(a, 'catalog_filter', { lane: 'shared_ass', reason: 'aio_requires_verified_content' }); continue; }
            if (strictDedupe && globalAssCount >= CORRECTOR_MAX && !assSlotSites.has(a._site || siteKey)) { obs.rowEvent(a, 'catalog_filter', { lane: 'shared_ass', reason: 'background_ass_verified_limit_without_configured_site' }); continue; }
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
    for (const siteKey of ['subdl', 'subdl-top', 'subsource', 'opensubtitles', 'os_legacy', 'oscom']) {
        const arr = sortByConsistentTemplate(
            verifiedZipItems.filter(v => v && v._site === siteKey && v.format === 'srt' && !v._bad)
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
            verifiedZipItems.filter(v => v && v._site === siteKey && v.format === 'srt' && !v._bad)
        );

        for (const v0 of siteVerifiedSrt) {
            if (verifiedOut.length >= MAX_SRT_PER_SITE) {
                if (['subdl', 'subdl-top'].includes(siteKey)) for (const rest of siteVerifiedSrt.slice(siteVerifiedSrt.indexOf(v0))) obs.rowEvent(rest, 'catalog_filter', { lane: 'srt_pool', reason: 'site_srt_cap' });
                break;
            }
            const v = (v0._sig && bestBySig.get(srtGroupKey(v0))) || v0;
            // A preferred copy from the other SubDL lane belongs to its own
            // allowance, not both. Keep the existing signature winner.
            if (v._site !== siteKey && ['subdl', 'subdl-top'].includes(siteKey) &&
                ['subdl', 'subdl-top'].includes(v._site)) {
                obs.rowEvent(v0, 'catalog_filter', { lane: 'srt_pool', reason: 'preferred_verified_content_copy' }, v);
                continue;
            }
            const uKey = cleanPath(v.url);
            const sKey = v._sig || uKey;
            const osId = v._osFileId || '';
            if (v !== v0) obs.rowEvent(v0, 'catalog_filter', { lane: 'srt_pool', reason: 'preferred_verified_content_copy' }, v);
            if (seenCleanUrls.has(uKey) || seenSigs.has(sKey) || (osId && seenOsIds.has(osId))) { obs.rowEvent(v, 'catalog_filter', { lane: 'srt_pool', reason: seenCleanUrls.has(uKey) ? 'duplicate_url' : seenSigs.has(sKey) ? 'duplicate_content_signature' : 'duplicate_existing_file_id' }, ['subdl', 'subdl-top'].includes(siteKey) ? verifiedOut.find(x => cleanPath(x.url) === uKey || x._sig === sKey) : undefined); continue; }
            if (!srtSlots.length && v._sig && globalSeenSrtSigs.has(v._sig)) { obs.rowEvent(v, 'catalog_filter', { lane: 'srt_pool', reason: 'cross_site_content_signature' }); continue; }
            seenCleanUrls.add(uKey);
            seenSigs.add(sKey);
            if (!srtSlots.length && v._sig) globalSeenSrtSigs.add(v._sig);
            if (osId) seenOsIds.add(osId);
            verifiedOut.push(v);
        }

        const sortedPreSrt = sortByConsistentTemplate(preSrtList);
        for (const p of sortedPreSrt) {
            if (verifiedOut.length + unverifiedOut.length >= MAX_SRT_PER_SITE) {
                if (['subdl', 'subdl-top'].includes(siteKey)) for (const rest of sortedPreSrt.slice(sortedPreSrt.indexOf(p))) obs.rowEvent(rest, 'catalog_filter', { lane: 'srt_pool', reason: 'site_srt_cap_unverified_pass' });
                break;
            }
            if (p._bad) { obs.rowEvent(p, 'catalog_filter', { lane: 'srt_pool', reason: 'bad_flag' }); continue; }
            const uKey = cleanPath(p.url);
            if (verifiedUrls.has(uKey)) { obs.rowEvent(p, 'catalog_filter', { lane: 'unverified_srt_pass', reason: 'represented_by_verified_url' }); continue; }
            if (p._route === 'aio') { obs.rowEvent(p, 'catalog_filter', { lane: 'srt_pool', reason: 'aio_requires_verified_content' }); continue; }
            const sKey = p._sig || uKey;
            const osId = p._osFileId || '';
            if (seenCleanUrls.has(uKey) || seenSigs.has(sKey) || globalSeenSrtSigs.has(sKey) || (osId && seenOsIds.has(osId))) { obs.rowEvent(p, 'catalog_filter', { lane: 'srt_pool', reason: seenCleanUrls.has(uKey) ? 'duplicate_url' : seenSigs.has(sKey) || globalSeenSrtSigs.has(sKey) ? 'duplicate_existing_signature' : 'duplicate_existing_file_id' }); continue; }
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

    const subdlSrt = collectSiteSrt('subdl', subdlOfficialSrtList);
    const subdlTopSrt = collectSiteSrt('subdl-top', subdlTopSrtList);
    const subsourceSrt = collectSiteSrt('subsource', subsourcePre.srtList);
    const osSrt = collectSiteSrt('opensubtitles', osPre.srtList);
    const legacySrt = collectSiteSrt('os_legacy', legacyPre.srtList);
    const oscomSrt = collectSiteSrt('oscom', oscomPre.srtList);
    const wyzieSrt = collectSiteSrt('wyzie', wyziePre.srtList || []);
    for (const item of [...subdlSrt.slice(READY_SRT_PER_SITE), ...subdlTopSrt.slice(READY_SRT_PER_SITE)]) obs.rowEvent(item, 'catalog_filter', { lane: 'ready_srt', reason: 'ready_srt_site_cap' });
    const readyCap = l => l.slice(0, READY_SRT_PER_SITE);
    let readySrt = [...readyCap(subdlSrt), ...readyCap(subdlTopSrt), ...readyCap(subsourceSrt), ...readyCap(osSrt), ...readyCap(legacySrt), ...readyCap(oscomSrt), ...readyCap(wyzieSrt)];
    if (srtSlots.length) {
        const rank = site => {
            const index = srtSlots.indexOf(site);
            return index < 0 ? srtSlots.length : index;
        };
        const seen = new Set();
        readySrt = readySrt.sort((a, b) => rank(a._site) - rank(b._site)).filter(item => {
            const sig = srtSignature(item);
            if (seen.has(sig)) { obs.rowEvent(item, 'catalog_filter', { lane: 'ready_srt', reason: 'configured_ready_srt_signature_duplicate' }); return false; }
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
                        if (correctorSrt.length >= poolLimit) break;
                        const isSdh = isHearingImpairedMeta(c);
                        if (isSdh !== allowSdh) continue;
                        const isBad = !!c._badSpelling;
                        if (isBad !== allowBad) continue;
                        const u = cleanPath(c.url);
                        const scope = srtSlots.length ? c._site + '|' : '';
                        const sig = scope + (c._sig || u);
                        const nameSig = normalizeNameSig(c.fileName || c.title || '');
                        const nameKey = scope + nameSig;
                        if (c._bad || seenCorr.has(u) || seenCorrSigs.has(sig)) {
                            obs.rowEvent(c, 'catalog_filter', { lane: 'corrector_srt', reason: c._bad ? 'bad_flag' : seenCorr.has(u) ? 'url_already_in_corrector_pool' : 'corrector_signature_duplicate' }); continue;
                        }
                        if (!c._verified && nameSig && nameSig.length > 8 && seenCorrNames.has(nameKey)) { obs.rowEvent(c, 'catalog_filter', { lane: 'corrector_srt', reason: 'unverified_name_duplicate' }); continue; }
                        if (!!c._verified !== pass) continue;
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
    pickInto([...subdlSrt.filter(c => !isStremLink(c)), ...subsourceSrt, ...subdlSrt.filter(isStremLink), ...subdlTopSrt]);
    if (correctorSrt.length < poolLimit) pickInto([...osSrt, ...legacySrt, ...oscomSrt, ...wyzieSrt]);
    if (correctorSrt.length >= poolLimit) for (const item of [...subdlSrt, ...subdlTopSrt]) if (!correctorSrt.includes(item)) obs.rowEvent(item, 'catalog_limit', { lane: 'corrector_srt_limit', reason: 'pool_full_at_end' });
    if (srtSlots.length || srtPins.length) {
        let picked = correctorSrt.slice();
        if (srtSlots.length) {
            const pinned = srtPins.map(pin => picked.find(item => srcpins.matches(pin, item)) ||
                pinnedCandidates('srt', [pin])[0]).filter(Boolean);
            const reserved = new Set(pinned.map(srtSignature));
            for (const item of picked) if (reserved.has(srtSignature(item)) && !pinned.includes(item)) obs.rowEvent(item, 'catalog_filter', { lane: 'corrector_srt', reason: 'signature_reserved_for_pin' });
            // Keep copies from different sites until the configured slots choose a representative.
            picked = applySiteSlots(picked.filter(item => !reserved.has(srtSignature(item))), srtSlots, 'SRT', srtSignature);
            const seen = new Set();
            picked = [...pinned, ...picked].filter(item => {
                const sig = srtSignature(item);
                if (seen.has(sig) && !pinned.includes(item)) { obs.rowEvent(item, 'catalog_filter', { lane: 'corrector_srt', reason: 'signature_after_configured_slots' }); return false; }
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
        for (const item of picked.slice(CORRECTOR_MAX)) obs.rowEvent(item, 'catalog_filter', { lane: 'corrector_srt', reason: 'final_corrector_slot_cap' });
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
            subdlTopSrt: subdlTopSrt.length,
            subsourceSrt: subsourceSrt.length,
            osSrt: osSrt.length,
            legacySrt: legacySrt.length,
            oscomSrt: oscomSrt.length,
            wyzieSrt: wyzieSrt.length
        }
    };
}

async function fetchAllSourcesOnce({ imdbId, season, episode, type, subdlKey, subsourceKey, isPrefetch = false, pins = [] }) {
    const timeouts = isPrefetch ? BG_SOURCE_TIMEOUTS : SOURCE_TIMEOUTS;
    const observation = obs.open(imdbId, season, episode, isPrefetch ? 'background' : 'foreground');
    const sourceDefs = [
        { key: 'os_legacy', name: 'opensubtitles.org', run: () => fetchOsLegacyArabic(imdbId, season, episode, isPrefetch) },
        { key: 'os_mirror', name: 'opensubtitles', run: () => fetchOsMirrorArabic(imdbId, season, episode, type, isPrefetch) },
        { key: 'subdl', name: 'SubDL', run: () => getSubDL({ imdbId, season, episode, apiKey: subdlKey, languages: ['AR'], includePacks: true, observation,
            keepPack: pins.length ? item => pins.some(pin => srcpins.matches(pin, item)) : undefined }) },
        { key: 'subsource', name: 'Subsource', run: () => getSubSource({ imdbId, season, episode, apiKey: subsourceKey, language: 'arabic' }) },
        { key: 'oscom', name: 'opensubtitles.com', run: () => getOsCom({ imdbId, season, episode }) },
        { key: 'wyzie', name: 'Wyzie', run: () => getWyzieAss({ imdbId, season, episode, type, isPrefetch }) }
    ];
    const timeoutFlag = { hit: false };
    const settled = await Promise.allSettled(
        sourceDefs.map(d => withTimeout(Promise.resolve().then(d.run), timeouts[d.key], d.name, timeoutFlag, d.key === 'subdl' ? observation : null))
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

async function getArabicSubsForCorrectionOnce({ imdbId, season, episode, type, subdlKey, subsourceKey, isPrefetch = false, noCache = false, retryPending = false, preview = false, priorityPins = false }) {
    const cacheKey = resultKeyOf({ imdbId, season, episode, subdlKey, subsourceKey, priorityPins });
    const hit = resultCache.get(cacheKey);

    if (!preview && !noCache && hit && Date.now() - hit.time < RESULT_TTL) {
        if (!isPrefetch || hit.isComplete) { obs.list(hit.value, 'arabic_result_cache', { mode: isPrefetch ? 'background' : 'foreground', imdb: obs.target(imdbId), season: obs.count(season), episode: obs.count(episode) }); return hit.value; }
    }

    let seriesPins = [];
    if (!preview && (type === 'series' || (season != null && episode != null))) {
        try { seriesPins = await srcpins.forSeries(imdbId); } catch (_) {}
    }
    if (priorityPins) seriesPins = srcpins.firstSlots(seriesPins);
    const pins = priorityPins ? seriesPins : [];

    let { osLegacyList, osMirrorList, subdlRawList, subsourceRawList, oscomRawList, wyzieRawList, timedOut } = await fetchAllSourcesOnce({
        imdbId, season, episode, type, subdlKey, subsourceKey, isPrefetch, pins
    });

    let absUsedEp = null;
    const totalInitial = osLegacyList.length + osMirrorList.length + subdlRawList.length + subsourceRawList.length;
    if (season != null && parseInt(season, 10) > 1 && totalInitial < 2) {
        const absEp = await getAbsoluteEpisodeNumber(imdbId, season, episode);
        if (absEp) {
            console.log('[ترقيم مطلق 🔄] الموسم ' + season + ' الحلقة ' + episode + ' لم يرجع ترجمات كافية (' + totalInitial + '). جاري البحث بالرقم المطلق: الموسم 1 الحلقة ' + absEp + '...');
            const absOverride = { season: '1', episode: String(absEp) };
            absUsedEp = absEp;
            const absRes = await fetchAllSourcesOnce({
                imdbId, season: 1, episode: absEp, type, subdlKey, subsourceKey, isPrefetch, pins
            });
            if (absRes.timedOut) timedOut = true;
            const tagAbs = list => list.map(item => {
                if (item && item.url) rememberUrlEpOverride(item.url, absOverride);
                const updated = { ...item, _epOverride: absOverride };
                obs.carry(item, updated);
                return updated;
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
    const subdlPre = lightweightPreFilter(subdlRawList, 'subdl', pins);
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
    const isSubdlTop = item => item._site === 'subdl-top' && item._source === 'subdl-top';
    const isStremSrtLink = item => String(item.url).includes('strem.top');
    const isTopSrtVerifiable = item => isSubdlTop(item) &&
        /^https:\/\/subdl\.strem\.top\//i.test(String(item.url));
    // Independent candidate caps; all sources still share the existing workers and deadlines.
    const subdlZips = [
        ...subdlPre.assList.filter(item => !isSubdlTop(item)),
        ...subdlPre.srtList.filter(item => !isSubdlTop(item) && !isStremSrtLink(item))
    ].slice(0, maxPerSite);
    const subdlTopZips = [
        ...subdlPre.assList.filter(isSubdlTop),
        ...subdlPre.srtList.filter(item => isSubdlTop(item) &&
            (!isStremSrtLink(item) || isTopSrtVerifiable(item)))
    ].slice(0, maxPerSite);
    const subsourceZips = [...subsourcePre.assList, ...subsourcePre.srtList].slice(0, maxPerSite);
    const osZips = [...osPre.assList, ...osPre.srtList].slice(0, maxPerSite);
    const legacyZips = VERIFY_LEGACY ? [...legacyPre.assList, ...legacyPre.srtList].slice(0, maxPerSite) : [];
    const oscomZips = oscomIsBackup ? [...oscomPre.assList.slice(0, OSCOM_VERIFY_EACH), ...oscomPre.srtList.slice(0, OSCOM_VERIFY_EACH)] : [];
    const maxZips = Math.max(subdlZips.length, subdlTopZips.length, subsourceZips.length, osZips.length, legacyZips.length, oscomZips.length);

    for (let i = 0; i < maxZips; i++) {
        if (subdlZips[i]) zipCandidates.push(subdlZips[i]);
        if (subdlTopZips[i]) zipCandidates.push(subdlTopZips[i]);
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

    for (const item of [...subdlPre.assList, ...subdlPre.srtList]) {
        const queued = candidates.includes(item);
        obs.rowEvent(item, 'verify', { reason: queued ? 'queued' : item.format === 'srt' && isStremSrtLink(item) && !isTopSrtVerifiable(item) ? 'not_queued_by_existing_srt_link_policy' : 'not_queued_per_site_cap', ...(queued && { pinPriority: priorityCandidates.includes(item) }) });
    }
    const job = runFastParallelCheck(candidates, subsourceKey, epInfo, windowMs, itemTimeoutMs, subdlKey);
    await job.windowPromise;

    const snapshot = preview
        ? job.verified.map(item => { const copy = { ...item, _sig: cleanPath(item.url) }; obs.carry(item, copy); return copy; })
        : job.verified.slice();
    const value = buildFinalArabicLists({
        legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre,
        verifiedZipItems: snapshot,
        strictDedupe: isPrefetch,
        pins: seriesPins,
        priorityPins,
        quietMissing: retryPending
    });
    if (timedOut) value.partial = true;
    obs.catalog(subdlRawList, value, { imdb: obs.target(imdbId), season: obs.count(season), episode: obs.count(episode), stage: isPrefetch ? 'background_snapshot' : 'foreground_snapshot', telegramFetched: subdlRawList.length });
    if (value.pinMissing && value.pinMissing.length) {
        try { logPinDiag(value.pinMissing, [legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre]); } catch (_) {}
    }

    if (!preview && !noCache) try {
        const kept = {};
        for (const x of [...value.ass, ...value.srt]) if (x && x._site) kept[x._site] = (kept[x._site] || 0) + 1;
        require('../telegram/tgnotify').notify.sourcesEvent({
            imdbId, type, season, episode, isPrefetch, kept, abs: absUsedEp,
            fetched: { os_legacy: osLegacyList.length, opensubtitles: osMirrorList.length, subdl: subdlRawList.filter(x => x._source !== 'subdl-top').length, 'subdl-top': subdlRawList.filter(x => x._source === 'subdl-top').length, subsource: subsourceRawList.length, oscom: oscomRawList.length, wyzie: wyzieRawList.length }
        });
    } catch (_) {}

    try {
        const ssReady = [...value.ass, ...value.srt].filter(x => x && x._site === 'subsource').length;
        console.log('[subsource] جلب ' + subsourceRawList.length + ' → بعد التصفية ' + (subsourcePre.assList.length + subsourcePre.srtList.length) + ' | جاهز (' + ssReady + ')' + (isPrefetch ? ' [تحميل مسبق]' : ''));
    } catch (_) {}

    if (!preview && (value.ass.length > 0 || value.srt.length > 0)) {
        setResultCache(cacheKey, value, isPrefetch);
    }

    if (!preview && !isPrefetch) {
        job.allPromise.then(() => {
            if (job.verified.length > snapshot.length) {
                const updated = buildFinalArabicLists({
                    legacyPre, osPre, subdlPre, subsourcePre, oscomPre, wyziePre,
                    verifiedZipItems: job.verified,
                    strictDedupe: true,
                    pins: seriesPins,
                    priorityPins,
                    quietPins: true
                });
                obs.catalog(subdlRawList, updated, { imdb: obs.target(imdbId), season: obs.count(season), episode: obs.count(episode), stage: 'late_result_cache_snapshot', telegramFetched: null });
                setResultCache(cacheKey, updated, true);
            }
        }).catch(() => {});
    }

    return value;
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
    let best = first;
    let ok = false;
    for (let i = 0; i < PIN_RETRY_WAITS_MS.length && !ok; i++) {
        const last = i === PIN_RETRY_WAITS_MS.length - 1;
        if (!args.priorityPins && Date.now() - t0 + PIN_RETRY_WAITS_MS[i] > PIN_RETRY_BUDGET_MS) break;
        console.log('[تثبيت 🔁] ' + tag + ': المثبّت (' + names + ') ما نزل ⟵ أعيد الجلب بعد ' + (PIN_RETRY_WAITS_MS[i] / 1000) + ' ث (محاولة ' + (i + 1) + ' من ' + PIN_RETRY_WAITS_MS.length + ')');
        await pinRetrySleep(PIN_RETRY_WAITS_MS[i]);
        let v = null;
        try { v = await getArabicSubsForCorrectionOnce({ ...args, noCache: true, retryPending: !last }); } catch (e) { v = null; }
        if (!v) continue;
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
    if (readyCount(best) > 0) setResultCache(key, best, true);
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
