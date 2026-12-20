// Series pins only. The pack identifies a release, the provider account identifies its uploader.
const { sourceId, TSUBDL } = require('../core/source-identity');
const pinPack = (() => {
// Used only by the opposite-provider retry of a user's series pin.
const { TSUBDL, sourceId } = require('../core/source-identity');

const WAIT_MS = 3000;
const LANG = { ara: 'AR', eng: 'EN', heb: 'HE', hin: 'HI' };
const packOfPin = pin => pin?.pack || pin?.rescuePack || '';
function opposite(pin) {
    const site = sourceId(pin?.site);
    return /^\d+-\d+$/.test(packOfPin(pin)) && (site === 'subdl' || site === TSUBDL)
        ? (site === 'subdl' ? TSUBDL : 'subdl') : null;
}
const itemSite = item => sourceId(item?._site || item?._source);
function samePack(pin, item, pins, wanted = packOfPin(pin)) {
    const other = opposite(pin);
    return !!other && itemSite(item) === other && pins.packOf(item.url) === wanted;
}
function matchesRescue(pin, item, pins) {
    return !!pin && !!item?._packPin && item._packPin === pins.tokenOf(pin) && samePack(pin, item, pins);
}

// Reject conflicting explicit S/E evidence; episode-scoped plain files may have
// no episode in the filename. Archive selection additionally requires an episode match.
function episodeAgrees(label, { season, episode }) {
    for (const m of String(label || '').matchAll(/(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._\-]*e(\d{1,4})|(\d{1,3})x(\d{1,4}))(?=$|[^0-9])/gi)) {
        if (Number(m[1] || m[3]) !== Number(season) || Number(m[2] || m[4]) !== Number(episode)) return false;
    }
    for (const m of String(label || '').matchAll(/(?:^|[^a-z0-9])(?:ep(?:isode)?|e)[ ._\-]*0*(\d{1,4})(?=$|[^0-9])/gi)) {
        if (Number(m[1]) !== Number(episode)) return false;
    }
    for (const m of String(label || '').matchAll(/(?:^|[^a-z0-9])(?:season[ ._\-]*|s)0*(\d{1,3})(?=$|[ ._\/\\-])/gi)) {
        if (Number(m[1]) !== Number(season)) return false;
    }
    return true;
}

function textLanguage(cues, lang) {
    const scripts = { eng: /\p{Script=Latin}/gu, heb: /\p{Script=Hebrew}/gu, hin: /\p{Script=Devanagari}/gu };
    if (!scripts[lang]) return false;
    const text = cues.map(c => c.text).join(' ').replace(/\{[^}]*\}|<[^>]*>|\\[nNh]/g, ' ');
    const letters = text.match(/\p{L}/gu)?.length || 0;
    return !!letters && (text.match(scripts[lang])?.length || 0) > letters / 2;
}

async function fetchOppositePacks(pins, { imdbId, season, episode, subdlKey, ara, pinStore, within, timeout, validate, packFor }) {
    if (!/^tt\d+$/.test(imdbId || '') || season == null || episode == null || !subdlKey) return [];
    const providers = require('./subdl');
    const groups = new Map();
    for (const pin of pins) {
        const site = opposite(pin), lang = ara ? 'ara' : pin.lang;
        if (!site || !LANG[lang]) continue;
        const key = site + '|' + lang;
        if (!groups.has(key)) groups.set(key, { site, lang, pins: [] });
        groups.get(key).pins.push(pin);
    }
    const results = await Promise.all([...groups.values()].map(async ({ site, lang, pins: wanted }) => {
        try {
            const target = pin => {
                const id = packFor?.(pin);
                return /^\d+-\d+$/.test(id || '') ? id : packOfPin(pin);
            };
            const exact = (pin, row) => samePack(pin, row, pinStore, target(pin));
            const continuity = module.exports;
            const args = { imdbId, season, episode, isSeries: true, includePacks: true, pinPack: true,
                keepPack: row => wanted.some(pin => exact(pin, row)) };
            const rows = await within(site === TSUBDL
                ? providers.getTSubDL({ ...args, apiKey: subdlKey, languages: [LANG[lang]] })
                : providers.fetchOfficial({ ...args, key: subdlKey, wanted: [LANG[lang]] }), timeout);
            if (!Array.isArray(rows)) return [];
            const used = new Set(), considered = new Set(), hits = [];
            for (const pin of wanted) {
                for (const row of rows) {
                    if (!row?.url || used.has(row.url) || row._bad || row.lang !== lang || !exact(pin, row) ||
                        !(target(pin) === packOfPin(pin) ? episodeAgrees(row.fileName || row.name, { season, episode }) :
                            module.exports.strictEpisode(row, { season, episode }))) continue;
                    if (target(pin) === packOfPin(pin) && continuity.crossedSeason(pin, { season, episode }) &&
                        !continuity.apiOrNameAgrees(row, { season, episode }) && !/\.zip(?:[?#]|$)/i.test(row.url)) continue;
                    const id = pin.kind + '|' + row.url;
                    if (considered.has(id)) continue;
                    considered.add(id);
                    let item;
                    const strictSeason = target(pin) === packOfPin(pin) && continuity.crossedSeason(pin, { season, episode }) &&
                        !continuity.apiOrNameAgrees(row, { season, episode });
                    try { item = await validate(row, pin, strictSeason); } catch { continue; }
                    if (!item) continue;
                    used.add(row.url);
                    const token = target(pin) === packOfPin(pin) ? pinStore.tokenOf(pin) :
                        module.exports.receipt(pin, item, pinStore);
                    hits.push({ pin, item: { ...item, _packPin: token } });
                    break;
                }
            }
            return hits;
        } catch { return []; }
    }));
    return results.flat();
}
return { WAIT_MS, opposite, matchesRescue, episodeAgrees, textLanguage, fetchOppositePacks };
})();
const { episodeAgrees } = pinPack;
const crypto = require('node:crypto');

const siteOf = row => sourceId(row?._site || row?._source || '');
const nameOf = row => row?.fileName || row?.name || row?.subtitleFileName || row?.title || '';
// Only confirmed provider scopes, keyed to the active pin revision; never persisted.
const provedScopes = new Map();
const numeric = x => /^\d+(?:-\d+)?$/.test(x || '');
function ownerOf(row) {
    if (typeof row?._pinOwnerKey === 'string' && /^(?:id:[1-9]\d*|user:[^\u0000-\u001f]{2,100})$/.test(row._pinOwnerKey)) return row._pinOwnerKey;
    const value = row?._pinOwner ?? row?.uploader;
    const id = value?.uploader_id ?? value?.userId ?? value?.user_id ?? value?.id;
    if (/^[1-9]\d*$/.test(String(id ?? ''))) return 'id:' + id;
    const name = typeof value === 'string' ? value : value?.username || value?.userName || value?.nickname;
    const key = String(name || '').normalize('NFC').trim().toLowerCase();
    return key.length >= 2 && key.length <= 100 && /[\p{L}\p{N}]/u.test(key) &&
        !/[\u0000-\u001f]/.test(key) &&
        !/^(?:anonymous|unknown|deleted|guest|n\/a|system|admin(?: upload)?|subscene|subdl|subsource|opensubtitles|hearing impaired)$/i.test(key)
        ? 'user:' + key : '';
}

function scope(name) {
    const s = String(name || '');
    const episodes = [...s.matchAll(/(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._-]*e(\d{1,4})(?:(?:[ ._]*-[ ._]*e?|e)(\d{1,4}))?|(\d{1,3})x(\d{1,4})(?:[ ._]*-[ ._]*(\d{1,4}))?)(?!\d)/gi)];
    if (episodes.length === 1) {
        const m = episodes[0];
        const from = +(m[2] || m[5]), to = +(m[3] || m[6] || from);
        if (to >= from) return { season: +(m[1] || m[4]), from, to };
    }
    if (episodes.length) return null;
    const seasons = [...s.matchAll(/(?:^|[^a-z0-9])(?:s|season[ ._-]*)(\d{1,3})(?=$|[^a-z0-9])/gi)];
    if (seasons.length !== 1 || /^\s*-\s*(?:s|season)/i.test(s.slice(seasons[0].index + seasons[0][0].length))) return null;
    return { season: +seasons[0][1], from: null, to: null };
}
const covers = (s, ep) => s && s.season === +ep.season && (s.from == null || (s.from <= +ep.episode && s.to >= +ep.episode));
const anchorOf = pin => {
    const named = scope(pin.name);
    if (named && pin.origin && !covers(named, pin.origin)) return null;
    return named || (pin.origin && { season: pin.origin.season, from: null, to: null });
};
const originId = pin => pin.origin?.id || pin.pack || pin.rescuePack;
const canContinue = (pin, ep) => pin && ep && numeric(originId(pin)) && !!anchorOf(pin) && !covers(anchorOf(pin), ep);
const crossedSeason = (pin, ep) => canContinue(pin, ep) && +anchorOf(pin).season !== +ep.season;
function originalMatch(store, pin, row, ep) {
    return store.matches(pin, row) && !crossedSeason(pin, ep) && (!canContinue(pin, ep) ||
        (siteOf(row) === sourceId(pin.site) && store.packOf(row.url) === originId(pin)));
}

function originFrom(target, row, store) {
    const m = /^tt\d+:(\d+):(\d+)$/.exec(target || '');
    if (!m || !row?.url) return null;
    const identity = store.packOf(row.url);
    if (!numeric(identity)) return null;
    return { season: +m[1], episode: +m[2], id: identity, owner: ownerOf(row) };
}

function receipt(pin, row, store) {
    return 'season:' + crypto.createHash('sha256').update(JSON.stringify([store.tokenOf(pin), row.url]))
        .digest('hex').slice(0, 32);
}
function matchesReceipt(pin, row, store) {
    if (!pin || !row?.url || typeof row._packPin !== 'string' || !row._packPin.startsWith('season:')) return false;
    const site = siteOf(row);
    return !!site && (site === sourceId(pin.site) ||
        (site === TSUBDL && sourceId(pin.site) === 'subdl') || (site === 'subdl' && sourceId(pin.site) === TSUBDL)) &&
        row._packPin === receipt(pin, row, store);
}

function createResolution(store, ep, { originRows, completeOwner = async row => ownerOf(row) } = {}) {
    const anchors = new Map(), targets = new Map(), latest = new Map();
    const ambiguous = Symbol('pin identity is ambiguous');
    const key = pin => store.tokenOf(pin);
    const proofKey = pin => ep?.imdbId && [ep.imdbId, key(pin), Number(ep.season)].join(':');
    function confirm(pin, row) {
        const id = store.packOf(row.url), scope = row._pinScope, k = proofKey(pin);
        if (!k || siteOf(row) !== sourceId(pin.site) || !/^\d+-\d+$/.test(id) || id === originId(pin) ||
            !covers(scope, ep) || (scope.from != null && scope.to <= scope.from)) return;
        const old = provedScopes.get(k) || [];
        const next = old.filter(e => e.id !== id || e.scope.from !== scope.from || e.scope.to !== scope.to);
        next.push({ id, scope });
        provedScopes.set(k, next.slice(-16));
        if (provedScopes.size > 256) provedScopes.delete(provedScopes.keys().next().value);
    }
    async function anchorOwner(pin, anchor) {
        if (!anchors.has(key(pin))) anchors.set(key(pin), Promise.resolve().then(async () => {
            if (pin.origin?.owner) return pin.origin.owner;
            if (!numeric(originId(pin)) || !originRows) return '';
            const rows = await originRows(pin, { season: pin.origin?.season ?? anchor.season, episode: pin.origin?.episode ?? anchor.from ?? 1 });
            const exact = rows.filter(row => siteOf(row) === sourceId(pin.site) && store.packOf(row.url) === originId(pin));
            const owners = new Set((await Promise.all(exact.map(row => completeOwner(row)))).filter(Boolean));
            return owners.size === 1 ? [...owners][0] : '';
        }).catch(() => ''));
        return anchors.get(key(pin));
    }
    async function candidate(pin, rows, skipExact) {
        const anchor = anchorOf(pin);
        if (!canContinue(pin, ep)) return null;
        const site = sourceId(pin.site);
        const candidates = new Map();
        const exact = [];
        for (const row of rows) {
            if (!row?.url || row._bad || row._epOverride || siteOf(row) !== site ||
                (pin.lang && row.lang !== pin.lang)) continue;
            const direct = /\.(srt|ass|ssa)(?:[?#]|$)/i.exec(row.url)?.[1]?.toLowerCase();
            if (direct && (direct === 'ssa' ? 'ass' : direct) !== pin.kind) continue;
            const meta = row._pinScope;
            const named = scope(nameOf(row));
            if (row.coverageSeason != null && row.coverageSeason > 0 && +row.coverageSeason !== +ep.season) continue;
            if (meta && !covers(meta, ep)) continue;
            if (!strictEpisode(row, ep)) continue;
            if (store.packOf(row.url) === originId(pin)) {
                if (crossedSeason(pin, ep) && (apiOrNameAgrees(row, ep) || /\.zip(?:[?#]|$)/i.test(row.url))) exact.push(row);
                continue;
            }
            const matchedScope = named?.from != null ? named : meta || named;
            if (!covers(matchedScope, ep)) continue;
            // For a scoped episode/range, don't substitute a competing full-season pack in the anchor season.
            if (+ep.season === anchor.season && matchedScope.from == null) continue;
            const id = store.packOf(row.url) || row.url;
            const old = candidates.get(id);
            if (old && ownerOf(old) && ownerOf(row) && ownerOf(old) !== ownerOf(row)) return ambiguous;
            if (!old || (!ownerOf(old) && ownerOf(row))) candidates.set(id, row);
        }
        if (!skipExact && exact.length) return exact[0];
        if (!candidates.size) return null;
        const owner = await anchorOwner(pin, anchor);
        if (!owner) return null;
        const same = [];
        for (const row of candidates.values()) {
            const actual = await completeOwner(row);
            if (actual === owner) same.push(row);
            else if (actual && previousTargets(pin).includes(store.packOf(row.url))) return ambiguous;
            if (same.length > 1) return ambiguous;
        }
        // Missing ownership neither proves a match nor contradicts a confirmed one.
        return same.length === 1 ? same[0] : null;
    }
    const remembered = pin => [...new Set((provedScopes.get(proofKey(pin)) || []).filter(entry => covers(entry.scope, ep)).map(entry => entry.id))];
    const previousTargets = pin => [targets.get(key(pin)), ...remembered(pin)].filter(Boolean);
    async function resolve(pin, rows, skipExact = false) {
        const marker = {};
        latest.set(key(pin), marker);
        const row = await candidate(pin, rows, skipExact).catch(() => null);
        if (latest.get(key(pin)) !== marker) return null;
        if (row === ambiguous) {
            targets.delete(key(pin));
            provedScopes.delete(proofKey(pin));
            return null;
        }
        if (row) {
            const id = store.packOf(row.url);
            if (/^\d+-\d+$/.test(id) && id !== originId(pin)) targets.set(key(pin), id);
        }
        // A missing listing on a retry is not evidence against an exact ID
        // observed in the original provider's catalog for this episode.
        return row;
    }
    const packFor = pin => {
        const known = remembered(pin);
        return targets.get(key(pin)) || (known.length === 1 ? known[0] : '');
    };
    return { resolve, packFor, confirm };
}

function apiOrNameAgrees(row, ep) {
    return covers(row._pinScope, ep) || covers(scope(nameOf(row)), ep);
}

function strictEpisode(row, ep) {
    const s = scope(nameOf(row)), meta = row._pinScope;
    // An explicitly declared range is checked in the archive by the existing strict member selector.
    return s ? covers(s, ep) : episodeAgrees(nameOf(row), ep) && (!meta || covers(meta, ep));
}

const exactOrigin = (store, pin, item) => !!originId(pin) && store.packOf(item.url) === originId(pin);
function requireExplicitSeason(store, pin, item, ep) {
    return crossedSeason(pin, ep) && store.packOf(item.url) === originId(pin) && !apiOrNameAgrees(item, ep);
}
function sameStoredSource(saved, requested) {
    return !!saved?.site && !!saved.sourceId && sourceId(saved.site) === sourceId(requested?.site) &&
        saved.sourceId === requested?.sourceId;
}

module.exports = { pinPack, sameStoredSource, requireExplicitSeason, exactOrigin, createResolution, matchesReceipt, ownerOf, originFrom, scope, receipt, strictEpisode, canContinue, originalMatch, crossedSeason, apiOrNameAgrees };
