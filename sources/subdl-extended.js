'use strict';

const axios = require('axios');
const crypto = require('crypto');

const SITE = 'subdl-extended';
const RAW = SITE + '-raw', LIST = SITE + '-list', PIN = SITE + '-pin', DONE = SITE + '-done', RECEIPT = SITE + '-receipt';
const TTL = 90 * 86400000, MAX_BYTES = 1024 * 1024, MAX_MEMBERS = 1024;
const BASE = 'https://subdl-extended.invalid';
const API = 'https://api.subdl.com/api/v1/subtitles';
const DL = 'https://dl.subdl.com';

const hash = (...values) => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 40);
const canonical = id => /^(tt\d{6,12})(?::(0|[1-9]\d{0,3}):([1-9]\d{0,4}))?$/.exec(String(id || ''));
const sl = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i');
const compact = value => sl(value).replace(/[^\p{L}\p{N}]/gu, '');
const COORDINATES = [
    /(?:^|[^a-z0-9])s0*(\d{1,4})[ ._-]*e0*(\d{1,5})(?![0-9])/g,
    /(?:^|[^a-z0-9])([1-9]\d?)x(?!26[45](?!\d))(\d{2,3})(?![0-9a-z])(?!-\d{2,3}(?![0-9a-z]))/g,
    /(?<![a-z0-9])(?:season|temporada|الموسم|(?<!\d[ ._]{0,3})sezon)[ ._-]*0*(\d{1,2})[ ._-]*(?:episode|ep|bolum|capitulo|cap|الحلقة)[ ._-]*0*(\d{1,4})(?![0-9a-z])/g,
    /(?<![a-z0-9])0*(\d{1,2})[ ._]*sezon[ ._-]*0*(\d{1,4})[ ._]*bolum/g
];
const episodes = name => { const text = sl(name); return COORDINATES.flatMap(re => [...text.matchAll(re)].map(m => [Number(m[1]), Number(m[2])])); };
const ordinal = name => [...sl(name).matchAll(/(?:\b(?:episode|ep|bolum|capitulo|chapter|e)|الحلقة)[ ._-]*0*(\d{1,4})(?!\d|[pi](?![a-z]))/gu)].map(m => Number(m[1]));
const adjacentOrdinal = name => [...sl(name).matchAll(/\bs0*\d{1,4}[ ._-]*e0*\d{1,5}\s*\(0*(\d{1,5})\)/g)].map(m => Number(m[1]));
const ambiguous = value => /(?:\d[ ._-]*[–~&/+]|e\d+\s*e\d+|\b(?:part|pt|parte|split|combined)\s*\d+)/i.test(value);
function dateTokens(name, expected) {
    const found = new Set();
    for (const m of name.matchAll(/(?:^|[^\p{L}\d])((?:19|20)?\d{2})[._-]?(0[1-9]|1[0-2])[._-]?(0[1-9]|[12]\d|3[01])(?=$|[^\p{L}\d])/gu)) {
        const year = m[1].length === 2 ? expected.slice(0, 2) + m[1] : m[1];
        const iso = year + '-' + m[2] + '-' + m[3];
        const date = new Date(iso);
        if (Number.isFinite(+date) && date.toISOString().slice(0,10) === iso) found.add(iso.replace(/-/g,''));
    }
    return [...found];
}
function dateEvidence(name, expected) {
    if (!expected) return false;
    const found = dateTokens(name,expected);
    return found.length === 1 && found[0] === expected;
}
const cleanLabel = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 180);

function scopeOf(owner, key) { return owner && key ? hash(SITE, owner, key) : ''; }
function parseRef(raw) {
    const match = /^https:\/\/subdl-extended\.invalid\/v1\/([a-f0-9]{40})\/([a-f0-9]{40})\/(tt\d{6,12}(?::(?:0|[1-9]\d{0,3}):[1-9]\d{0,4})?)\/([a-f0-9]{40})\.(srt|ass)$/.exec(String(raw || ''));
    if (!match) return null;
    return { scope: match[1], pack: match[2], id: match[3], token: match[4], ext: match[5] };
}
function sameEpisode(ref, ep) {
    const [, imdb, season, episode] = canonical(ref.id);
    return !ep || (Number(ep.season) === +season && Number(ep.episode) === +episode && (!ep.imdbId || ep.imdbId === imdb));
}
function allowedRef(url, id, ext, owner, cfg) {
    const ref = parseRef(url);
    return !ref || (cfg.subdlExtendedEnabled && ref.scope === scopeOf(owner, cfg.subdlExtendedKey) && ref.id === id && ref.ext === ext);
}

function planFor(id, meta, now = Date.now()) {
    const m = canonical(id);
    if (!m) return null;
    const [, imdb, s, e] = m;
    const movie = s == null;
    const season = movie ? null : +s, episode = movie ? null : +e;
    const direct = { id, imdb, season, episode, movie, absolute: null, offset: 0, size: 0, date: '', singleAirDate: '', otherAirDates: new Set() };
    if (movie || meta?.id !== imdb || meta.type !== 'series' || (meta.imdb_id && meta.imdb_id !== imdb) ||
        !Array.isArray(meta.videos)) return direct;
    const valid = meta.videos.filter(r => r && r.id === id && Number(r.season) === season && Number(r.episode ?? r.number) === episode);
    if (valid.length === 1) {
        const target = Date.parse(valid[0].released);
        if (Number.isFinite(target) && target <= now) {
            const iso = new Date(target).toISOString().slice(0,10);
            direct.date = iso.slice(2).replace(/-/g,'');
            for (const video of meta.videos) {
                const aired = Date.parse(video?.released);
                if (!Number.isFinite(aired) || aired > now || video.id === id) continue;
                const day = new Date(aired).toISOString().slice(0,10).replace(/-/g,'');
                if (day !== iso.replace(/-/g,'')) direct.otherAirDates.add(day);
            }
            if (meta.videos.filter(v => {
                const aired = Date.parse(v?.released);
                return Number.isFinite(aired) && new Date(aired).toISOString().startsWith(iso);
            }).length === 1 && (season < 1000 || season === Number(iso.slice(0,4)))) {
                direct.singleAirDate = iso.replace(/-/g, '');
            }
        }
    }
    if (season === 0) return direct;
    if (season >= 1000) return direct.date ? { ...direct, absolute: episode } : direct;
    const group = new Map();
    for (const row of meta.videos) {
        if (!row) continue;
        const a = Number(row.season), b = Number(row.episode ?? row.number);
        if (a === 0 || a > season) continue;
        if (!Number.isSafeInteger(a) || a < 1 || !Number.isSafeInteger(b) || b < 1 ||
            (row.number != null && Number(row.number) !== b) || row.id !== [imdb, a, b].join(':')) return direct;
        const date = Date.parse(row.released);
        if (!group.has(a)) group.set(a, new Map());
        const g = group.get(a);
        if (g.has(b)) return direct;
        g.set(b, date);
    }
    let offset = 0, previous = -Infinity;
    for (let a = 1; a <= season; a++) {
        const g = group.get(a);
        if (!g?.size) return direct;
        const limit = a < season ? g.size : episode;
        for (let b = 1; b <= limit; b++) {
            const date = g.get(b);
            if (!Number.isFinite(date) || date > now || date < previous || (a > 1 && b === 1 && date === previous)) return direct;
            previous = date;
        }
        if (a < season) offset += g.size;
    }
    const size = group.get(season).size;
    for (let i = 1; i <= size; i++) if (!group.get(season).has(i)) return direct;
    return { ...direct, absolute: offset + episode, offset, size,
        date: new Date(previous).toISOString().slice(2, 10).replace(/-/g, '') };
}

function canonicalEpisode(plan, meta) {
    if (plan.movie || plan.season <= 0 || meta?.id !== plan.imdb || meta.type !== 'series' ||
        (meta.imdb_id && meta.imdb_id !== plan.imdb) || !Array.isArray(meta.videos)) return null;
    const rows = meta.videos.filter(v => v?.id === plan.id && v.season === plan.season &&
        (v.episode ?? v.number) === plan.episode && (v.number == null || v.number === plan.episode));
    return rows.length === 1 ? rows[0] : null;
}

function mappedAnimeEpisode(plan, meta, mapping) {
    const v = canonicalEpisode(plan, meta), tvdb = meta?.tvdb_id;
    if (!v?.tvdb_id || !plan.singleAirDate || mapping?.mappings?.imdb_id !== plan.imdb ||
        !Number.isSafeInteger(tvdb) || tvdb < 1 || tvdb !== mapping.mappings.thetvdb_id ||
        !mapping.episodes || typeof mapping.episodes !== 'object') return null;
    const episodes = Object.values(mapping.episodes);
    const matches = episodes.filter(r => r?.tvdbId === v.tvdb_id);
    if (matches.length !== 1) return null;
    const r = matches[0], n = r.absoluteEpisodeNumber;
    if (r.tvdbShowId !== tvdb || r.seasonNumber !== plan.season || r.episodeNumber !== plan.episode ||
        typeof r.airDate !== 'string' || r.airDate.replace(/-/g,'') !== plan.singleAirDate ||
        !Number.isSafeInteger(n) || n <= plan.episode || n > 99999 || String(r.episode) !== String(n) ||
        episodes.some(x => x && x !== r && x.tvdbShowId === tvdb && x.seasonNumber > 0 && x.absoluteEpisodeNumber === n)) return null;
    return { number: n, proof: 'external-absolute' };
}

function broadcastNumber(row) {
    const labels = [row?.title, row?.name].filter(v => typeof v === 'string' && v.trim());
    const values = labels.map(v => /^(?:episode|episodio|capitulo|bolum|الحلقة)\s*#?\s*(\d{1,5})$|^(\d{1,5})\s*\.?\s*(?:bolum|capitulo)$/u.exec(sl(v).trim()));
    return values.length && values.every(Boolean) && values.every(m => Number(m[1] || m[2]) === Number(values[0][1] || values[0][2])) ?
        Number(values[0][1] || values[0][2]) : 0;
}
function mappedBroadcastEpisode(plan, meta, secondary) {
    const a = canonicalEpisode(plan, meta), b = canonicalEpisode(plan, secondary);
    const n = broadcastNumber(a);
    if (!n || n <= plan.episode || plan.season <= 1 || !plan.singleAirDate ||
        !Number.isSafeInteger(a?.tvdb_id) || a.tvdb_id < 1 || !Number.isSafeInteger(b?.moviedb_id) || b.moviedb_id < 1 ||
        typeof b.released !== 'string' || b.released.slice(0,10).replace(/-/g,'') !== plan.singleAirDate ||
        n !== broadcastNumber(b) || [meta,secondary].some(m => m.videos.filter(v => broadcastNumber(v) === n).length !== 1 ||
            m.videos.some(v => v?.season === 0 && (v.episode ?? v.number) === n))) return null;
    const tmdb = meta.moviedb_id;
    if (!Number.isSafeInteger(tmdb) || tmdb < 1 || tmdb !== secondary.moviedb_id) return null;
    return { number:n, tmdb, proof:'broadcast-title-mapping' };
}

function hasMarkedNumber(label, titles, number) {
    const words = titleTokens(label);
    return titles.some(t => t.length > 0 && words.some((_, i) => {
        if (!t.every((word, j) => words[i+j] === word)) return false;
        const k = i + t.length;
        const n = ['episode','ep','bolum','capitulo','chapter','e','الحلقة'].includes(words[k]) ? k+1 : k;
        return words[n] === String(number) && !/^\d+$/.test(words[n+1] || '');
    }));
}

function namedEpisode(plan, meta) {
    if (plan.movie || meta?.imdb_id !== plan.imdb || meta.id !== plan.imdb ||
        meta.type !== 'series' || !Array.isArray(meta.videos) ||
        Array.isArray(meta.genres) && meta.genres.some(g => /^(animation|anime)$/i.test(g))) return null;
    const rows = meta.videos.filter(v => v?.id === plan.id && Number(v.season) === plan.season &&
        Number(v.episode ?? v.number) === plan.episode);
    if (rows.length !== 1) return null;
    const v = rows[0], text = v.title || v.name || '', tokens = titleTokens(text);
    const day = typeof v.released === 'string' ? v.released.slice(0,10) : '';
    if (tokens.join('').length < 5 || !tokens.some(t => /\p{L}/u.test(t)) || broadcastNumber(v) ||
        /^(?:(?:episode|special|part|pilot|chapter|untitled)(?: \d+)?)$/i.test(tokens.join(' ')) ||
        !/^(?:19|20)\d\d-\d\d-\d\d$/.test(day) ||
        !Number.isFinite(Date.parse(day)) ||
        meta.videos.some(x => x !== v && Number(x?.season) === plan.season &&
            titleTokens(x?.title || x?.name).join(' ') === tokens.join(' '))) return null;
    return { tokens, day };
}
function coordinatesFromOrder(plan, named, show, entries) {
    if (!named || show?.externals?.imdb !== plan.imdb || !Number.isSafeInteger(show.id) || show.id < 1 ||
        !Array.isArray(entries) || !entries.length || entries.length > 300) return null;
    const rows = entries.filter(a => Array.isArray(a?._embedded?.episodes) && a._embedded.episodes.some(r =>
        r?.season === plan.season && r?.number === plan.episode));
    if (rows.length !== 1) return null;
    const a = rows[0], linked = a._embedded.episodes;
    if (linked.length !== 1 || !Array.isArray(a._links?.episodes) || a._links.episodes.length !== 1) return null;
    const r = linked[0];
    if (!Number.isSafeInteger(r.id) || r.id < 1 || a._links.episodes[0]?.href !== 'https://api.tvmaze.com/episodes/' + r.id ||
        r._links?.show?.href !== 'https://api.tvmaze.com/shows/' + show.id ||
        entries.filter(z => Array.isArray(z?._embedded?.episodes) && z._embedded.episodes.some(ep => ep?.id === r.id)).length !== 1 ||
        r.airdate !== named.day || titleTokens(r.name).join(' ') !== named.tokens.join(' ') ||
        titleTokens(a.name).join(' ') !== named.tokens.join(' ') || a.type !== 'regular' || r.type !== 'regular' ||
        !Number.isSafeInteger(r.runtime) || r.runtime <= 0 || a.runtime !== r.runtime ||
        !Number.isSafeInteger(a.season) || a.season < 0 || a.season > 9999 ||
        !Number.isSafeInteger(a.number) || a.number < 1 || a.number > 99999 ||
        (a.season === plan.season && a.number === plan.episode) ||
        entries.filter(z => z?.season === a.season && z?.number === a.number).length !== 1) return null;
    const displaced = entries.filter(z => z?.season === plan.season && z?.number === plan.episode);
    const other = displaced.length === 1 ? titleTokens(displaced[0].name) : [];
    return {season:a.season,episode:a.number,title:named.tokens, other, id:r.id};
}
function orderHint(data, plan, named) {
    if (!named || data?.results?.[0]?.imdb_id !== plan.imdb || !Array.isArray(data.subtitles)) return false;
    return data.subtitles.slice(0,30).some(g => Array.isArray(g?.unpack_files) && g.unpack_files.length <= MAX_MEMBERS &&
        g.unpack_files.some(m => m && hasTitleTokens(m.name,named.tokens) && hasTitleTokens(m.release_name,named.tokens) &&
            episodes(m.name).some(([s,e]) => s !== plan.season || e !== plan.episode)));
}
function compactBroadcast(label, aliases, n) {
    const value = compact(label);
    return aliases.some(t => value === t+n || ['episode','ep','e','bolum','capitulo','chapter','الحلقة'].some(prefix =>
        value === t+prefix+n || value === t+n+prefix));
}
function memberLocation(value, id, key) {
    let url;
    try { url = new URL(value, DL); } catch { return null; }
    const m = /^\/subtitle\/([A-Za-z0-9_-]{5,40})\/([A-Za-z0-9_-]{5,40})$/.exec(url.pathname);
    if (!m || url.origin !== DL || url.username || url.password || url.hash || m[2] !== id) return null;
    const qs = [...url.searchParams];
    if (qs.length && (qs.length !== 1 || qs[0][0] !== 'api_key' || qs[0][1] !== key)) return null;
    return { path: url.pathname, parent: m[1], authenticated: qs.length === 1 };
}
function archiveLocation(value, key) {
    if (typeof value !== 'string' || !value) return null;
    let url;
    try { url = new URL(value, DL); } catch { return null; }
    if (url.origin !== DL || url.username || url.password || url.hash ||
        !/^\/subtitle\/\d+-\d+\.zip$/i.test(url.pathname) ||
        [...url.searchParams].some(([k, v]) => k !== 'api_key' || v !== key) ||
        [...url.searchParams].length > 1) return null;
    return DL + url.pathname;
}
function iso(lang) {
    const code = String(lang || '').trim().toUpperCase();
    const mapped = { AR:'ara', EN:'eng', ES:'spa', PT:'por', PB:'pob', BR_PT:'pob', TR:'tur', FA:'fas', FR:'fra', KO:'kor',
        HI:'hin', HE:'heb', ID:'ind', IT:'ita', DE:'deu', RU:'rus', JA:'jpn', ZH:'zho', ZT:'zht', NL:'nld', VI:'vie', TH:'tha' };
    return mapped[code] || (/^[A-Z]{2,3}(?:[-_][A-Z]{2,4})?$/.test(code) ? code.toLowerCase().replace('_','-') : '');
}
function titleTokens(label) {
    return sl(String(label || '').replace(/[ㅡᅳ]/g,' ')).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
function hasTitleTokens(label, title) {
    const words = titleTokens(label);
    return title.length > 0 && words.some((_, i) => title.every((word, n) => words[i+n] === word));
}
const SEASON_WORDS = new Set(['s', 'season', 'sezon', 'temporada', 'الموسم']);
const EPISODE_WORDS = new Set(['e', 'ep', 'episode', 'bolum', 'capitulo', 'cap', 'chapter', 'الحلقة', 'حلقة']);
const NOISE_WORDS = new Set(('web dl webdl webrip hdtv bluray brrip bdrip hdrip dvdrip nf netflix amzn dsnp hmax hevc avc sd hd fhd uhd ' +
    'ar ara arabic en eng english tr tur turkish es spa esp spanish full final hi sdh cc sub subs subtitle subtitles ' +
    'عربي العربية مترجم مترجمة ترجمة').split(' '));
const words = value => titleTokens(String(value).replace(/(\p{L})(?=\p{Nd})/gu, '$1 ').replace(/(\p{Nd})(?=\p{L})/gu, '$1 '));
function readName(label, titles) {
    const clean = sl(label)
        .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, d => String(d.charCodeAt(0) & 15))
        .replace(/_/g, ' ')
        .replace(/[\[(](?:19|20)\d\d[\])]/g, ' ')
        .replace(/(?<![a-z0-9])(?:\d{3,4}x\d{3,4}|\d{3,4}[pi]|4k|[hx][ .-]?26[45]|(?:8|10)[ .-]?bits?|v\d)(?![a-z0-9])/g, ' ')
        .replace(/(?<![a-z])(?:ddp|dd\+|dd|eac3|ac3|aac|dts|atmos)[ .+-]*[2567][ .][01](?![0-9])/g, ' ')
        .replace(/\[[^\]\d]*\]/g, ' ');
    let list = words(clean), titled = false;
    for (const title of titles) {
        let joined = '', k = 0;
        while (k < list.length && joined.length < title.length) joined += list[k++];
        if (joined === title) { list = list.slice(k); titled = true; break; }
    }
    const numbers = [], seasons = new Set();
    let unknown = false;
    for (let i = 0; i < list.length; i++) {
        const word = list[i], next = list[i + 1];
        if (/^\d+$/.test(word)) {
            if (next === 'sezon') { seasons.add(Number(word)); i++; }
            else numbers.push(Number(word));
        } else if (SEASON_WORDS.has(word) && /^\d+$/.test(next || '')) { seasons.add(Number(next)); i++; }
        else if (!EPISODE_WORDS.has(word) && !NOISE_WORDS.has(word)) unknown = true;
    }
    return { numbers, unknown, titled, season: seasons.size === 1 ? [...seasons][0] : null, mixed: seasons.size > 1 };
}

const COUNTRY_LANGUAGES = {
    turkey: ['tur'], turkiye: ['tur'], mexico: ['spa'], spain: ['spa'], argentina: ['spa'], colombia: ['spa'], chile: ['spa'],
    peru: ['spa'], venezuela: ['spa'], brazil: ['pob', 'por'], portugal: ['por'], 'south korea': ['kor'], korea: ['kor'],
    japan: ['jpn'], india: ['hin'], iran: ['fas'], france: ['fra'], germany: ['deu'], italy: ['ita'], china: ['zho'],
    russia: ['rus'], thailand: ['tha']
};
function originalLanguages(meta) {
    for (const part of String(meta?.country || '').split(',')) {
        const found = COUNTRY_LANGUAGES[sl(part).trim()];
        if (found) return found;
    }
    return [];
}
const proofWeight = proof => proof.endsWith('-bucket') ? 2 : proof.startsWith('filename-') ? 1 : 0;

const CODEPAGES = Object.fromEntries(Object.entries({
    'windows-1254': 'tur tr', 'windows-1250': 'pl pol cs ces hu hun ro ron hr hrv sl slv sk slk bs bos',
    'windows-1251': 'rus bg bul uk ukr mk mkd', 'windows-1252': 'eng spa por pob fra deu ita nld ind da dan sv swe no nor fi fin ms msa ca cat',
    'windows-1253': 'el ell', 'windows-1257': 'lt lit lv lav et est', 'windows-874': 'tha', 'windows-1258': 'vie',
    'euc-kr': 'kor', shift_jis: 'jpn', gb18030: 'zho', big5: 'zht'
}).flatMap(([page, langs]) => langs.split(' ').map(lang => [lang, page])));
function legacyText(bytes, lang, fallback) {
    const utf16 = (bytes[0] === 255 && bytes[1] === 254) || (bytes[0] === 254 && bytes[1] === 255);
    if (!utf16) {
        const loose = new TextDecoder('utf-8').decode(bytes);
        const bad = (loose.match(/\uFFFD/g) || []).length;
        if ((loose.match(/[^\x00-\x7F\uFFFD]/g) || []).length > bad * 3) return loose;
        if (CODEPAGES[lang]) {
            try { return new TextDecoder(CODEPAGES[lang]).decode(bytes); } catch {}
        }
    }
    return typeof fallback === 'string' ? fallback : '';
}

function matchedMembers(data, plan, key) {
    const first = data?.results?.[0];
    const sameWork = first?.imdb_id === plan.imdb ||
        Boolean(plan.tmdb) && !first?.imdb_id && Number(first?.tmdb_id) === plan.tmdb;
    if (data?.status !== true || !sameWork || first.type !== (plan.movie ? 'movie' : 'tv') ||
        !Array.isArray(data.subtitles)) return [];
    const title = compact(first.name);
    if (title.length < 2) return [];
    const shortTitle = title.length < 4;
    const parentTitles = [titleTokens(first.name), titleTokens(first.slug)];
    const knownNames = [first.name, first.slug, plan.alias].filter(Boolean);
    const startsNamed = f => parentTitles.some(t => t.length > 0 && t.every((word, i) => titleTokens(f)[i] === word));
    const knownTitles = [...new Set(knownNames.map(v => words(v).join('')).filter(v => v.length >= 2))].sort((a, b) => b.length - a.length);
    const abs = plan.absolute;
    const matches = [];
    for (const group of data.subtitles.slice(0, 30)) {
        if (!group || !Array.isArray(group.unpack_files) || !group.unpack_files.length || group.unpack_files.length > MAX_MEMBERS) continue;
        const archive = archiveLocation(group.url, key);
        if (!archive) continue;
        const parentTitle = parentTitles.some(t => hasTitleTokens(group.release_name, t));
        const parentSeason = Number(group.season), from = Number(group.episode_from), to = Number(group.episode_end);
        const parentNamed = knownNames.some(v => hasTitleTokens(group.release_name, titleTokens(v)));
        const rows = [];
        for (const m of group.unpack_files) {
            if (!m) continue;
            const ext = String(m.format || '').toLowerCase();
            const name = typeof m.name === 'string' ? m.name.trim() : '', release = cleanLabel(m.release_name);
            const lang = iso(m.language);
            const where = m.url ? memberLocation(m.url, m.file_n_id, key) : { parent: new URL(archive).pathname, path: name };
            const size = Number(m.size), md5 = String(m.md5 || '').toLowerCase();
            if (!where || !lang || !['srt','ass'].includes(ext) || !name.toLowerCase().endsWith('.' + ext) ||
                !name || name.length > 500 || /[\u0000-\u001f\u007f]/.test(name) ||
                (size && (!Number.isSafeInteger(size) || size > MAX_BYTES)) || (md5 && !/^[a-f0-9]{32}$/.test(md5)) ||
                ambiguous(name) || ambiguous(release)) continue;
            const stem = name.slice(0, -ext.length - 1);
            const own = { s: Number(m.season), e: Number(m.episode) };
            const files = [stem, release];
            const titleEvidence = files.every(shortTitle ? startsNamed : f => compact(f).startsWith(title));
            const c = files.flatMap(episodes), n = files.flatMap(f => [...ordinal(f), ...adjacentOrdinal(f)]);
            if (plan.singleAirDate && plan.otherAirDates?.size) {
                const stamps = files.map(f => dateTokens(f,plan.singleAirDate));
                if (stamps[0].length === 1 && stamps[1].length === 1 && stamps[0][0] === stamps[1][0] &&
                    plan.otherAirDates.has(stamps[0][0])) continue;
            }
            const short = files.map(f => {
                const t = compact(f).slice(title.length);
                return /^(?:episode|ep|e|bolum|capitulo)?0*(\d{1,4})$/.exec(t)?.[1];
            });
            rows.push({ where, archive, size, md5, titleEvidence, name, release, lang, ext, own, c, n, short, hi: m.hi === true || group.hi === true,
                datedLabels: files.every(f => dateEvidence(f, plan.singleAirDate)),
                author: cleanLabel(typeof group.author === 'string' ? group.author : group.author?.username || group.author?.name), dateMatch: Boolean(plan.date) && new RegExp('[^0-9]' + plan.date + '(?![0-9])').test(stem) });
        }
        const compactPack = plan.offset > 0 && (parentSeason === 0 || parentSeason === plan.season) &&
            from === plan.offset + 1 && to >= from + 2 && to > plan.size && to <= plan.offset + plan.size &&
            rows.length === to - from + 1 && rows.length === group.unpack_files.length &&
            new Set(rows.map(r => r.where.parent)).size === 1 &&
            new Set(rows.map(r => r.where.path)).size === rows.length &&
            rows.every(r => r.titleEvidence && r.c.length === 0 && r.short.every(x => x && x === r.short[0]) &&
                +r.short[0] >= from && +r.short[0] <= to && [0, parentSeason].includes(r.own.s) &&
                (r.own.e === 0 || r.own.e === +r.short[0])) &&
            new Set(rows.map(r => +r.short[0])).size === rows.length;
        for (const r of rows) {
            const coordinate = r.c.length && r.c.every(([s,e]) => s === plan.season && e === plan.episode);
            const memberAgrees = r.own.s === plan.season && r.own.e === plan.episode;
            const uploadAgrees = !r.own.s && !r.own.e && parentSeason === plan.season && r.titleEvidence &&
                r.c.length >= 2 && ((from <= plan.episode && to >= plan.episode) || Number(group.episode) === plan.episode);
            const files = [r.name.slice(0,-r.ext.length-1),r.release];
            const wrongDvdSlot = coordinate && plan.order?.other?.length &&
                files.every(f => hasTitleTokens(f,plan.order.other) && !hasTitleTokens(f,plan.order.title));
            const exact = !plan.movie && !wrongDvdSlot && coordinate && (memberAgrees || uploadAgrees) &&
                (!r.n.length || r.n.every(n => n === plan.episode || (abs != null && n === abs)));
            const dual = exact && plan.offset > 0 && r.n.length && r.n.every(n => n === abs);
            const datedAbsolute = !plan.movie && abs != null && (parentSeason === 0 || parentSeason === 1) &&
                r.titleEvidence && r.own.e === abs && (r.own.s === 0 || r.own.s === 1) && !r.c.length &&
                r.n.length && r.n.every(n => n === abs) && r.dateMatch && from === abs && to === abs;
            const year = Number(plan.singleAirDate?.slice(0,4));
            const alternateBucket = [0, 1, plan.season, year].includes(parentSeason) && [0, 1, parentSeason, year].includes(r.own.s);
            const optionalRange = (group.episode_from == null && (group.episode_end == null || to === 0)) ||
                (from > 0 && to >= from && abs >= from && abs <= to);
            const datedMapping = !plan.movie && plan.season !== 0 && Boolean(plan.singleAirDate) &&
                abs != null && alternateBucket && optionalRange && r.own.e === abs && r.datedLabels && r.size > 0 && r.md5 &&
                (r.titleEvidence || parentTitle) &&
                (r.c.length > 0 || r.n.length > 0) && r.n.every(n => n === abs) &&
                r.c.every(([s,e]) => [0, 1, plan.season, year].includes(s) && e === abs) &&
                rows.filter(other => other.where.path === r.where.path || other.name === r.name).length === 1;
            const mappedNumber = plan.mapped?.number;
            const mappedRange = mappedNumber > 0 && from === mappedNumber && to === mappedNumber &&
                r.size > 0 && r.md5 && !r.c.length && r.n.every(n => n === mappedNumber) &&
                rows.filter(other => other.where.path === r.where.path || other.name === r.name).length === 1;
            const externalAbsolute = mappedRange && plan.mapped.proof === 'external-absolute' &&
                [0,1,plan.season].includes(parentSeason) && [0,parentSeason].includes(r.own.s) &&
                r.own.e === mappedNumber && [r.name.slice(0,-r.ext.length-1),r.release].every(f =>
                    hasMarkedNumber(f,parentTitles,mappedNumber));
            const broadcastMapped = mappedRange && plan.mapped.proof === 'broadcast-title-mapping' &&
                parentSeason === 0 && r.own.s === 0 && [0,mappedNumber].includes(r.own.e) &&
                group.unpack_files.length === 1 && group.full_season === false && Number(group.episode) === mappedNumber &&
                Number(first.tmdb_id) === plan.mapped.tmdb &&
                (hasMarkedNumber(group.release_name,parentTitles,mappedNumber) ||
                    new RegExp('^[\\p{L} ._’-]{4,80}\\s+(?:episode|ep|bolum|capitulo|chapter)\\s*' +
                        mappedNumber + '$','u').test(sl(String(group.release_name || '')).trim())) &&
                [r.name.slice(0,-r.ext.length-1),r.release].every(f => {
                    const nums = f.match(/\d+/g);
                    return nums?.length === 1 && Number(nums[0]) === mappedNumber;
                });
            const needsUnique = plan.named && !r.c.length && memberAgrees ||
                plan.order && r.own.s === plan.order.season && r.own.e === plan.order.episode ||
                plan.broadcast && parentSeason === 0 && from === plan.broadcast.number;
            const uniqueMember = needsUnique && r.size > 0 && r.md5 &&
                group.unpack_files.filter(m => m && (m.name === r.name || m.url && memberLocation(m.url,m.file_n_id,key)?.path === r.where.path)).length === 1;
            const namedPack = plan.named && uniqueMember && memberAgrees && parentSeason === plan.season &&
                !r.c.length && r.n.every(n => n === plan.episode) &&
                (group.episode_from == null || from > 0 && from <= plan.episode && to >= plan.episode) &&
                files.every(f => {
                    const words = titleTokens(f);
                    return /^\d+$/.test(words[0] || '') && Number(words[0]) === plan.episode &&
                        plan.named.tokens.every((word, i) => words[i+1] === word);
                });
            const dvd = plan.order;
            const dvdMapped = dvd && uniqueMember && parentSeason === dvd.season &&
                r.own.s === dvd.season && r.own.e === dvd.episode && r.c.length >= 2 &&
                r.c.every(([s,e]) => s === dvd.season && e === dvd.episode) && r.n.every(n => n === dvd.episode) &&
                files.every(f => hasTitleTokens(f,dvd.title) && parentTitles.some(t => hasTitleTokens(f,t)));
            const ordinalProof = plan.broadcast;
            const exactBroadcastBucket = ordinalProof && uniqueMember && parentSeason === 0 && from === ordinalProof.number && to === from &&
                Number(first.tmdb_id) === ordinalProof.tmdb && Number(group.episode) === from && group.full_season === false &&
                group.unpack_files.length === 1 && r.own.s === 0 && [0,from].includes(r.own.e) &&
                !r.c.length && r.n.every(n => n === from) &&
                [...files,group.release_name].every(f => compactBroadcast(f,ordinalProof.titles,from));
            const movie = plan.movie && group.unpack_files.length === 1 && r.titleEvidence && !r.c.length &&
                !r.n.length && !r.own.s && !r.own.e && !parentSeason;
            const named = readName(files[0], knownTitles), other = readName(r.release, knownTitles);
            const number = named.numbers.length === 1 ? named.numbers[0] : null;
            const readable = !plan.movie && plan.season > 0 && !plan.order && number != null && !named.unknown && !named.mixed &&
                (named.titled || parentNamed) && !other.mixed && other.numbers.every(n => n === number) &&
                (other.season == null || other.season === plan.season || other.season === 1) &&
                [...episodes(r.release)].every(([s, e]) => e === number && (s === plan.season || s === 1));
            const relativeName = readable && number === plan.episode && !r.c.length &&
                (named.season == null || named.season === plan.season) && memberAgrees &&
                (parentSeason === plan.season || !parentSeason && (!plan.offset || named.season === plan.season)) &&
                (!(from > 0 && to >= from) || from <= plan.episode && to >= plan.episode);
            const ownAbsolute = r.own.s === plan.season && r.own.e === abs;
            const ownFlat = [0, 1].includes(r.own.s) && [0, abs].includes(r.own.e) && [0, 1].includes(parentSeason);
            const seasonLabelled = named.season === plan.season && plan.season !== 1 ||
                named.season == null && parentSeason === plan.season && plan.season !== 1 || ownAbsolute;
            const absoluteName = readable && plan.offset > 0 && number === abs &&
                (named.season == null || named.season === 1 || named.season === plan.season) &&
                r.c.every(([s, e]) => e === abs && (s === 1 || s === plan.season)) &&
                (ownFlat || memberAgrees || ownAbsolute) && (plan.size < abs || memberAgrees && !seasonLabelled);
            if (shortTitle && !startsNamed(files[0])) continue;
            if (!(exact || datedAbsolute || datedMapping || externalAbsolute || broadcastMapped || namedPack || dvdMapped || exactBroadcastBucket || movie || relativeName || absoluteName || (compactPack && +r.short[0] === abs))) continue;
            matches.push({ ...r, proof: dual ? 'dual-number' : exact ? 'exact-coordinate' : movie ? 'movie-member' :
                datedAbsolute ? 'dated-absolute' : datedMapping ? 'dated-alternate-bucket' : (externalAbsolute || broadcastMapped) ? plan.mapped.proof : dvdMapped ? 'dvd-ordered-episode' : namedPack ? 'number-and-episode-title' : exactBroadcastBucket ? 'labelled-original-broadcast' : relativeName ? 'filename-number' : absoluteName ? 'filename-absolute' : 'season-boundary-pack' });
        }
    }
    const unique = new Map();
    for (const r of matches) {
        const k = [r.where.parent, r.md5 || r.where.path, r.lang, r.ext].join(':');
        if (!unique.has(k)) unique.set(k, r);
    }
    return [...unique.values()].sort((a,b) => Number(b.lang === 'ara') - Number(a.lang === 'ara') || Number(a.hi) - Number(b.hi) ||
        proofWeight(a.proof) - proofWeight(b.proof));
}

function decode(bytes, record, decoded) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES ||
        (record.size && bytes.length !== record.size) ||
        (record.md5 && crypto.createHash('md5').update(bytes).digest('hex') !== record.md5)) return null;
    let text;
    try {
        const enc = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
        text = new TextDecoder(enc, { fatal: true }).decode(bytes);
    } catch { text = legacyText(bytes, record.lang, decoded); if (!text) return null; }
    if (record.ext === 'srt') {
        if ([...text.matchAll(/^\s*\d\d:\d\d:\d\d[,.]\d{3}\s*-->\s*\d\d:\d\d:\d\d[,.]\d{3}/gm)].length < 3) return null;
    } else if (!/^\[Events\]/mi.test(text) || [...text.matchAll(/^Dialogue:\s*[^\n]+$/gmi)].length < 3) return null;
    return text;
}

function createService({ http = axios, db = require('../core/core').database, now = Date.now,
    archiveMember = (...args) => require('../ai/ai').shared.subdlArchiveMember(...args) } = {}) {
    const pending = new Map(), reads = new Map(), metaTasks = new Map(), quota = new Map(), empty = new Map();
    const queues = new Map();
    const archiveCooldown = new Map();
    const crosswalkTasks = new Map();
    const state = key => {
        const k = hash('quota', key);
        const t = now(), previous = quota.get(k);
        if (previous && previous.end > t) return previous;
        if (quota.size >= 400) {
            for (const [q, v] of quota) if (v.end <= t) quota.delete(q);
            if (quota.size >= 400) return null;
        }
        const value = { end: t + 86400000, block: previous?.block || 0, calls: 0 };
        quota.set(k, value);
        return value;
    };
    function request(url, opts, key) {
        const k = hash('quota', key);
        const next = (queues.get(k) || Promise.resolve()).then(() => send(url, opts, key));
        const tail = next.catch(() => {});
        queues.set(k, tail);
        tail.then(() => { if (queues.get(k) === tail) queues.delete(k); });
        return next;
    }
    async function send(url, opts, key) {
        const q = state(key);
        if (!q || q.block > now() || q.calls >= 240) return null;
        q.calls++;
        try {
            return await http.get(url, { timeout: 10000, maxRedirects: 0, maxContentLength: 12 * MAX_BYTES,
                headers: { 'User-Agent': 'NuvioSubtitles v1.0.0', Accept: 'application/json' }, ...opts });
        } catch (e) {
            const status = e?.response?.status;
            const raw = e?.response?.headers?.['retry-after'];
            if ([401,403,429,503].includes(status) || raw) {
                const n = raw && /^\d+$/.test(raw) ? Number(raw) * 1000 :
                    raw ? Date.parse(raw) - now() : NaN;
                q.block = now() + Math.max(status === 401 || status === 403 ? 3600000 : 60000, Number.isFinite(n) ? n : 0);
                console.log('[SubDL Extended] HTTP ' + status + '; lookup paused');
            }
            return null;
        }
    }
    function metadata(imdb, type = 'series') {
        const cacheKey = type + ':' + imdb;
        if (metaTasks.get(cacheKey)?.expires > now()) return metaTasks.get(cacheKey).task;
        if (metaTasks.size >= 100) metaTasks.delete(metaTasks.keys().next().value);
        const path = '/meta/' + type + '/' + imdb + '.json';
        const url = 'https://v3-cinemeta.strem.io' + path;
        const options = { timeout: 3200, maxRedirects: 0, maxContentLength: 6 * MAX_BYTES,
            validateStatus: status => status === 200 || status === 307 || status === 308 };
        const task = (async () => {
            let response = await http.get(url, options);
            if (response.status === 307 || response.status === 308) {
                const next = new URL(response.headers?.location || '', url);
                if (next.href !== 'https://cinemeta-live.strem.io' + path) return null;
                response = await http.get(next.href, { ...options, validateStatus: status => status === 200 });
            }
            return response.status === 200 ? response.data?.meta || null : null;
        })().catch(() => null);
        metaTasks.set(cacheKey, { task, expires: now() + 3600000 });
        task.then(m => { if (!m && metaTasks.get(cacheKey)?.task === task) metaTasks.delete(cacheKey); });
        return task;
    }
    function crosswalk(url, maxContentLength) {
        const old = crosswalkTasks.get(url);
        if (old?.expires > now()) return old.task;
        if (crosswalkTasks.size >= 50) crosswalkTasks.delete(crosswalkTasks.keys().next().value);
        const task = (async () => {
            const r = await http.get(url, { timeout: 4000, maxRedirects: 0, maxContentLength,
                headers: { Accept: 'application/json' } });
            return r.status === 200 ? r.data : null;
        })().catch(() => null);
        crosswalkTasks.set(url, {task, expires: now() + 3600000});
        task.then(v => {
            if (!v && crosswalkTasks.get(url)?.task === task) crosswalkTasks.get(url).expires = now() + 60000;
        });
        return task;
    }
    async function alternate(plan, meta) {
        const v = canonicalEpisode(plan, meta), tvdb = meta?.tvdb_id;
        if (!v?.tvdb_id || !plan.singleAirDate) return null;
        if (Array.isArray(meta.genres) && meta.genres.some(g => /^(anime|animation)$/i.test(g)) &&
            Number.isSafeInteger(tvdb) && tvdb > 0) {
            const data = await crosswalk('https://api.ani.zip/mappings?thetvdb_id=' + tvdb, 5 * MAX_BYTES);
            const anime = mappedAnimeEpisode(plan,meta,data);
            if (anime) return anime;
        }
        const n = broadcastNumber(v);
        if (!(plan.season > 1 && n > plan.episode)) return null;
        const data = await crosswalk('https://cinemeta-live.strem.io/meta/series/' + plan.imdb + '.json', 6 * MAX_BYTES);
        return mappedBroadcastEpisode(plan,meta,data?.meta);
    }
    async function dvdOrder(plan, named) {
        const show = await crosswalk('https://api.tvmaze.com/lookup/shows?imdb=' + plan.imdb, MAX_BYTES);
        if (show?.externals?.imdb !== plan.imdb || !Number.isSafeInteger(show.id) || show.id < 1) return null;
        const lists = await crosswalk('https://api.tvmaze.com/shows/' + show.id + '/alternatelists', MAX_BYTES);
        if (!Array.isArray(lists)) return null;
        const dvd = lists.filter(v => v?.dvd_release === true);
        if (dvd.length !== 1 || !Number.isSafeInteger(dvd[0].id) || dvd[0].id < 1) return null;
        const listing = await crosswalk('https://api.tvmaze.com/alternatelists/' + dvd[0].id + '/alternateepisodes?embed=episodes', 2 * MAX_BYTES);
        return coordinatesFromOrder(plan,named,show,listing);
    }
    async function read(raw, ep) {
        const ref = parseRef(raw);
        if (!ref || !sameEpisode(ref, ep)) throw new Error('SubDL Extended episode mismatch');
        if (reads.has(raw)) return reads.get(raw);
        if (reads.size >= 64) throw new Error('SubDL Extended download queue busy');
        const work = (async () => {
            const item = await db.loadDoc(RAW, raw);
            if (item?.expires > now() && typeof item.text === 'string' && item.text) return item.text;
            const receipt = await db.loadDoc(RECEIPT, raw);
            if (!(receipt?.expires > now()) || receipt.ext !== ref.ext ||
                !receipt.archive || archiveLocation(receipt.archive) !== receipt.archive) {
                throw new Error('SubDL Extended candidate expired or unavailable');
            }
            if (archiveCooldown.get(ref.scope) > now()) throw new Error('SubDL Extended download paused');
            let file;
            try { file = await archiveMember(receipt.archive, receipt.name, ref.scope, receipt.lang); }
            catch (e) {
                const status = e?.response?.status, retry = e?.response?.headers?.['retry-after'];
                if ([401,403,429,503].includes(status) || retry) {
                    const t = /^\d+$/.test(String(retry || '')) ? Number(retry) * 1000 : Date.parse(retry) - now();
                    if (archiveCooldown.size >= 400) archiveCooldown.delete(archiveCooldown.keys().next().value);
                    archiveCooldown.set(ref.scope, now() + Math.max(60000, Number.isFinite(t) ? t : 0));
                }
                throw new Error('SubDL Extended archive unavailable');
            }
            const text = decode(file?.bytes, receipt, file?.text);
            if (!text) throw new Error('SubDL Extended member failed verification');
            await db.saveDoc(RAW, raw, { text, expires: now() + TTL });
            return text;
        })().finally(() => reads.delete(raw));
        reads.set(raw, work);
        return work;
    }
    const pinKey = (scope, id, route, ext) => hash(scope, id.split(':')[0], route, ext);
    async function setPin(url, route, remove = false) {
        const ref = parseRef(url);
        if (!ref || !['ara','ai'].includes(route)) return false;
        const k = pinKey(ref.scope, ref.id, route, ref.ext);
        if (remove) {
            const prev = await db.loadDoc(PIN, k);
            return prev?.pack === ref.pack && await db.deleteDoc(PIN, k) === 1;
        }
        const row = await db.loadDoc(RECEIPT, url);
        if (!(row?.expires > now())) return false;
        return db.saveDoc(PIN, k, { pack: ref.pack });
    }
    async function preferred(rows) {
        const keys = new Map();
        const reads = new Map();
        for (const item of rows) {
            const ref = parseRef(item.url);
            if (!ref) continue;
            const route = item.lang === 'ara' ? 'ara' : 'ai';
            const k = pinKey(ref.scope, ref.id, route, ref.ext);
            if (!reads.has(k)) reads.set(k, db.loadDoc(PIN, k).catch(() => null));
            keys.set(item.url, { k, ref });
        }
        return Promise.all(rows.map(async item => {
            const p = keys.get(item.url);
            const pin = p && await reads.get(p.k);
            return { ...item, pinned: Boolean(pin?.pack && pin.pack === p.ref.pack) };
        }));
    }
    const doneKey = (scope, id, format) => hash(scope, id, format);
    async function recordCorrection(url, key, track) {
        const ref = parseRef(url);
        if (!ref || !Number.isInteger(Number(track)) || Number(track) < 21 || Number(track) > 24) return false;
        return db.saveDoc(DONE, doneKey(ref.scope, ref.id, ref.ext), {
            key, id: ref.id, ext: ref.ext, track: Number(track), url, expires: now() + TTL
        });
    }
    async function ownerScope(owner) {
        if (!/^x[A-Za-z0-9_-]{22}$/.test(String(owner || ''))) return '';
        const link = await db.loadLink(owner);
        let config;
        try { config = link?.ok && JSON.parse(link.value); } catch { return ''; }
        const key = config?.subdlExtendedKey;
        if (!config?.subdlExtendedEnabled || !key || String(config.subdlKey || '').split(',').some(k => k.trim() === key)) return '';
        return scopeOf(owner, key);
    }
    async function findCorrections(owner, ids, formats) {
        const scope = await ownerScope(owner);
        if (!scope) return [];
        const jobs = ids.filter(canonical).flatMap(id => formats.filter(e => e === 'srt' || e === 'ass')
            .map(ext => [id, ext]));
        const out = [];
        for (let i = 0; i < jobs.length; i += 12) {
            const loaded = await Promise.all(jobs.slice(i, i + 12).map(async ([id, ext]) => {
                const value = await db.loadDoc(DONE, doneKey(scope, id, ext));
                const ref = parseRef(value?.url);
                return value?.expires > now() && ref?.id === id && ref.scope === scope && ref.ext === ext ? value : null;
            }));
            out.push(...loaded.filter(Boolean));
        }
        return out;
    }
    async function search(id, owner, cfg) {
        const key = cfg?.subdlExtendedKey;
        const scope = scopeOf(owner, key);
        const match = canonical(id);
        if (!cfg?.subdlExtendedEnabled || !scope || !match || String(cfg.subdlKey || '').split(',').some(k => k.trim() === key)) return [];
        const limit = Math.max(1, Math.min(4, Number(cfg.subdlExtendedMaxTracks) || 1));
        const ck = hash('list-lazy-v1', scope, id);
        if (pending.has(ck)) return (await pending.get(ck)).slice(0, limit);
        if (pending.size >= 32) return [];
        const run = (async () => {
            if (empty.get(ck) > now()) return [];
            const cached = await db.loadDoc(LIST, ck);
            const reusable = cached?.expires > now() && Array.isArray(cached.rows) && cached.rows.every(r => {
                const ref = parseRef(r.url); return ref && ref.scope === scope && ref.id === id && ref.ext === r.format;
            });
            if (reusable && cached.rev === 2 && cached.limit >= limit && !(cached.retryAt <= now())) return cached.rows.slice(0, limit);
            const meta = match[2] != null ? await metadata(match[1]) : null;
            const plan = planFor(id, meta, now());
            if (!plan) return [];
            const rows = [], pool = [], used = new Set();
            plan.alias = typeof meta?.name === 'string' ? meta.name : '';
            plan.named = namedEpisode(plan, meta);
            const regular = canonicalEpisode(plan,meta), n = broadcastNumber(regular);
            if (plan.season > 1 && plan.absolute === n && n > plan.episode && plan.singleAirDate &&
                Number.isSafeInteger(meta?.moviedb_id) && meta.moviedb_id > 0 &&
                !(Array.isArray(meta.genres) && meta.genres.some(g => /^(animation|anime)$/i.test(g))) &&
                meta.videos.filter(v => broadcastNumber(v) === n).length === 1 &&
                !meta.videos.some(v => v?.season === 0 && (v.episode ?? v.number) === n)) {
                plan.broadcast = {number:n,tmdb:meta.moviedb_id,titles:[compact(meta.name)].filter(t => t.length >= 4)};
            }
            const prefs = await Promise.all(['ara','ai'].flatMap(route => ['srt','ass'].map(async ext => [
                route + ':' + ext, (await db.loadDoc(PIN, pinKey(scope, id, route, ext)))?.pack
            ])));
            const wanted = Object.fromEntries(prefs);
            const preferredCandidate = row => wanted[(row.lang === 'ara' ? 'ara' : 'ai') + ':' + row.ext] === hash(scope, row.where.parent);
            const direct = plan.movie ? {} : { season_number: plan.season, episode_number: plan.episode };
            const hasAbsolute = plan.absolute != null && plan.season !== 0;
            const queries = hasAbsolute ? [{ episode_number: plan.absolute }, direct,
                ...(plan.absolute !== plan.episode ? [{ season_number: plan.season, episode_number: plan.absolute }] : [])] : [direct];
            let observed = false, interrupted = false, budgetUsed = false, checkedDvd = false, notFound = false, extra = 4;
            const responses = [], paged = [];
            const lookupV1 = q => request(API, { params: { ...(plan.tmdb ? { tmdb_id: plan.tmdb } : { imdb_id: plan.imdb }),
                    type: plan.movie ? 'movie' : 'tv', subs_per_page: 30,
                    unpack: 1, client: 'custom_integration', ...q, api_key: key } }, key);
            const enough = () => pool.filter(c => c.lang === 'ara').length >= limit;
            function collect(data, candidatePlan, keep = () => true) {
                for (const candidate of matchedMembers(data, candidatePlan, key).filter(keep)) {
                    const fingerprint = [candidate.md5 || candidate.where.path,candidate.lang,candidate.ext].join(':');
                    if (used.has(fingerprint)) continue;
                    used.add(fingerprint);
                    pool.push({ ...candidate, fingerprint });
                }
            }
            async function widen(q) {
                if (interrupted || extra <= 0 || enough()) return null;
                extra--;
                const r = await lookupV1(q);
                if (!r || r.status !== 200) { interrupted = true; return null; }
                if (r.data?.status !== true) return null;
                responses.push(r.data);
                collect(r.data, plan);
                return r.data;
            }
            async function runQueries() { for (const q of queries) {
                if (enough()) break;
                const r = await lookupV1(q);
                if (!r || r.status !== 200) { interrupted = true; break; }
                if (r.data?.status !== true) {
                    if (/can'?t find movie or tv/i.test(String(r.data?.error || ''))) { notFound = true; continue; }
                    interrupted = true; break;
                }
                observed = true;
                responses.push(r.data);
                if (!checkedDvd && !pool.length && orderHint(r.data,plan,plan.named)) {
                    checkedDvd = true;
                    plan.order = await dvdOrder(plan,plan.named);
                    const ready = plan.order ? matchedMembers(r.data,plan,key) : [];
                    if (plan.order && !ready.some(c => c.lang === 'ara' &&
                        (c.proof === 'dvd-ordered-episode' || [c.name,c.release].every(f => hasTitleTokens(f,plan.order.title))))) {
                        budgetUsed = true;
                        const alt = await lookupV1({season_number:plan.order.season,episode_number:plan.order.episode,
                            ...(ready.length ? {languages:'AR'} : {})});
                        if (alt?.status === 200 && alt.data?.status === true) collect(alt.data,plan,
                            c => c.proof === 'dvd-ordered-episode');
                        else if (!alt || alt.status !== 200) interrupted = true;
                    }
                }
                collect(r.data, plan);
                if (interrupted) break;
                if (Number(r.data.total_pages) > 1) {
                    paged.push(q);
                    const arabic = await widen({ ...q, languages: 'AR' });
                    if (arabic?.subtitles?.length && Number(arabic.total_pages) > 1) await widen({ ...q, languages: 'AR', page: 2 });
                }
            } }
            await runQueries();
            if (!observed && !interrupted && notFound) {
                const info = meta || await metadata(plan.imdb, plan.movie ? 'movie' : 'series');
                if (Number.isSafeInteger(info?.moviedb_id) && info.moviedb_id > 0 && (!info.imdb_id || info.imdb_id === plan.imdb)) {
                    plan.tmdb = info.moviedb_id;
                    await runQueries();
                }
            }
            extra = Math.max(extra, 1);
            for (const q of paged) {
                if (pool.length || interrupted) break;
                await widen({ ...q, page: 2 });
            }
            if (!pool.length && !interrupted && observed && !checkedDvd) {
                const mapped = await alternate(plan, meta);
                if (mapped) {
                    const augmented = {...plan, mapped};
                    for (const data of responses) {
                        collect(data, augmented);
                        if (enough()) break;
                    }
                    if (!pool.length && !budgetUsed) {
                        budgetUsed = true;
                        const r = await lookupV1({season_number:0, episode_number:mapped.number});
                        if (r?.status === 200 && r.data?.status === true) collect(r.data, augmented);
                    }
                }
            }
            if (!budgetUsed && !interrupted && observed && !enough()) {
                const q = plan.broadcast && !pool.some(c => c.proof === 'labelled-original-broadcast') ?
                    {season_number:0,episode_number:plan.broadcast.number} : null;
                if (q && !queries.some(p => p.season_number === q.season_number && p.episode_number === q.episode_number)) {
                    const r = await lookupV1(q);
                    if (r?.status === 200 && r.data?.status === true) collect(r.data, plan);
                }
            }
            const original = originalLanguages(meta);
            const languageRank = lang => lang === 'eng' ? 0 : original.includes(lang) ? 1 : 2;
            pool.sort((a,b) => Number(b.lang === 'ara') - Number(a.lang === 'ara') ||
                Number(preferredCandidate(b)) - Number(preferredCandidate(a)) || languageRank(a.lang) - languageRank(b.lang) ||
                Number(a.hi) - Number(b.hi) || proofWeight(a.proof) - proofWeight(b.proof));
            for (const candidate of pool) {
                if (rows.length >= limit) break;
                const pack = hash(scope, candidate.where.parent), token = hash(scope, id, candidate.archive, candidate.where.path, candidate.fingerprint);
                const url = BASE + '/v1/' + scope + '/' + pack + '/' + id + '/' + token + '.' + candidate.ext;
                const expires = now() + TTL;
                if (!await db.saveDoc(RECEIPT, url, { expires, archive: candidate.archive, name: candidate.name,
                    ext: candidate.ext, lang: candidate.lang, size: candidate.size, md5: candidate.md5 })) continue;
                rows.push({ url, expires, id: token, name: cleanLabel(candidate.name), lang: candidate.lang, format: candidate.ext,
                    uploader: candidate.author, hearingImpaired: candidate.hi,
                    ...(candidate.proof === 'labelled-original-broadcast' ? {_originalBroadcast:true} : {}), _site: SITE, _source: SITE, playerSourceId: token.slice(0, 12) });
            }
            if (interrupted && reusable && cached.rows.length > rows.length) return cached.rows.slice(0, limit);
            if (rows.length) await db.saveDoc(LIST, ck, { rev: 2, limit, rows, expires: Math.min(...rows.map(r => r.expires)),
                ...(interrupted && !enough() ? { retryAt: now() + 600000 } : {}) });
            else if (observed) {
                if (empty.size >= 256) empty.delete(empty.keys().next().value);
                empty.set(ck, now() + 120000);
            }
            return rows;
        })().finally(() => pending.delete(ck));
        pending.set(ck, run);
        return run;
    }
    async function cachedTracks(owner, ids, verified = false) {
        const scope = await ownerScope(owner);
        if (!scope) return [];
        const rows = [];
        const valid = [...new Set(ids.filter(canonical))];
        for (let i = 0; i < valid.length; i += 12) {
            const lists = await Promise.all(valid.slice(i,i+12).map(id => db.loadDoc(LIST, hash('list-lazy-v1',scope,id))));
            for (const l of lists) if (l?.expires > now() && Array.isArray(l.rows)) {
                const candidates = l.rows.filter(r => parseRef(r.url)?.scope === scope);
                if (!verified) rows.push(...candidates);
                else {
                    const checked = await Promise.all(candidates.map(async r => {
                        const saved = await db.loadDoc(RAW, r.url);
                        return saved?.expires > now() && typeof saved.text === 'string' && saved.text ? r : null;
                    }));
                    rows.push(...checked.filter(Boolean));
                }
            }
        }
        return rows;
    }
    return { search, read, setPin, preferred, recordCorrection, findCorrections, ownerScope, cachedTracks };
}

let service;
const shared = () => service ??= createService();
module.exports = { SITE, parseRef, allowedRef, createService, planFor, matchedMembers, mappedAnimeEpisode, mappedBroadcastEpisode, namedEpisode, coordinatesFromOrder, decode,
    lookup: (...args) => shared().search(...args), readRef: (...args) => shared().read(...args),
    pin: (...args) => shared().setPin(...args), preferred: (...args) => shared().preferred(...args), recordCorrection: (...args) => shared().recordCorrection(...args),
    findCorrections: (...args) => shared().findCorrections(...args), ownerScope: (...args) => shared().ownerScope(...args), cachedTracks: (...args) => shared().cachedTracks(...args) };
