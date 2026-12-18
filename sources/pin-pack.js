// Used only by the final retry of a user's series pin.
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
            const continuity = require('./pin-continuity');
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
                            require('./pin-continuity').strictEpisode(row, { season, episode }))) continue;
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
                        require('./pin-continuity').receipt(pin, item, pinStore);
                    hits.push({ pin, item: { ...item, _packPin: token } });
                    break;
                }
            }
            return hits;
        } catch { return []; }
    }));
    return results.flat();
}
module.exports = { WAIT_MS, opposite, matchesRescue, episodeAgrees, textLanguage, fetchOppositePacks };
