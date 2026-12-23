'use strict';

// Drops OpenSubtitles v3 entries whose file name clearly belongs to another episode or work.
// The response's own season/episode fields only echo the query, so they are not used.
const axios = require('axios');

const CINEMETA = 'https://v3-cinemeta.strem.io/meta/series/';
const META_WAIT = 1500, META_TTL = 3600000, META_MAX = 200;
const metaCache = new Map();

const fold = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i').replace(/['’`]/g, '');
const tokens = value => fold(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const indexOfRun = (list, run) => {
    if (!run.length) return -1;
    for (let i = 0; i + run.length <= list.length; i++) if (run.every((word, n) => list[i + n] === word)) return i;
    return -1;
};
const parseTarget = target => {
    const m = /^(tt\d{6,12}):(\d{1,4}):(\d{1,5})$/.exec(String(target || ''));
    return m ? { imdb: m[1], season: Number(m[2]), episode: Number(m[3]) } : null;
};

function loadMeta(imdb) {
    const hit = metaCache.get(imdb);
    if (hit && hit.expires > Date.now()) return hit.task;
    if (metaCache.size >= META_MAX) metaCache.delete(metaCache.keys().next().value);
    const task = Promise.resolve()
        .then(() => axios.get(CINEMETA + imdb + '.json', { timeout: 5000 }))
        .then(r => (Array.isArray(r?.data?.meta?.videos) && r.data.meta.videos.length ? r.data.meta : null))
        .catch(() => null);
    metaCache.set(imdb, { task, expires: Date.now() + META_TTL });
    task.then(meta => { if (!meta && metaCache.get(imdb)?.task === task) metaCache.delete(imdb); });
    return task;
}

// Every numbering that names the requested episode: season/episode, and the absolute form of either one.
function describe(target, meta) {
    const t = parseTarget(target);
    if (!t || !meta || t.season < 1) return null;
    const rows = meta.videos.map(v => ({ s: Number(v?.season), e: Number(v?.episode ?? v?.number), title: v?.name || v?.title || '' }))
        .filter(v => v.s > 0 && v.e > 0).sort((a, b) => a.s - b.s || a.e - b.e);
    if (!rows.length) return null;
    let index = rows.findIndex(v => v.s === t.season && v.e === t.episode);
    if (index < 0 && t.season === 1 && t.episode <= rows.length) index = t.episode - 1;
    const pairs = new Set([t.season + ':' + t.episode]);
    const numbers = new Set([t.episode, t.season * 100 + t.episode]);
    let row = null;
    if (index >= 0) {
        row = rows[index];
        pairs.add(row.s + ':' + row.e);
        pairs.add('1:' + (index + 1));
        numbers.add(row.e).add(index + 1).add(row.s * 100 + row.e);
    }
    const known = new Set(rows.map(v => v.s + ':' + v.e));
    const show = tokens(meta.name);
    const showText = show.join(' ');
    const wanted = row ? tokens(row.title) : [];
    const generic = list => /^(episode|chapter|part|bolum|capitulo) \d+$/.test(list.join(' '));
    const significant = list => list.length >= 2 && list.join('').length >= 8 && !generic(list) &&
        !(' ' + showText + ' ').includes(' ' + list.join(' ') + ' ') &&
        !(' ' + wanted.join(' ') + ' ').includes(' ' + list.join(' ') + ' ');
    const otherTitles = rows.filter(v => v !== row).map(v => tokens(v.title)).filter(significant);
    return { pairs, numbers, known, show, wanted: !generic(wanted) && (significant(wanted) || wanted.join('').length >= 5) ? wanted : [], otherTitles };
}

function coordinates(text) {
    const found = [];
    for (const m of text.matchAll(/(?<![a-z0-9])s0*(\d{1,2})[ ._-]*(?:episode|ep|e)[ ._-]*0*(\d{1,4})((?:(?:[ ._]*-?[ ._]*e|-)0*\d{1,3}(?![0-9a-z]))*)/g)) {
        const season = Number(m[1]), first = Number(m[2]);
        const extra = (m[3].match(/\d+/g) || []).map(Number);
        const last = Math.max(first, ...extra);
        if (last - first <= 5) for (let e = first; e <= last; e++) found.push(season + ':' + e);
        else found.push(season + ':' + first);
    }
    for (const m of text.matchAll(/(?<![a-z0-9])([1-9]\d?)x(\d{2,3})(?![0-9a-z])/g)) found.push(Number(m[1]) + ':' + Number(m[2]));
    for (const m of text.matchAll(/(?<![a-z0-9])0*(\d{1,2})e(\d{2})(?![0-9a-z])/g)) found.push(Number(m[1]) + ':' + Number(m[2]));
    for (const m of text.matchAll(/(?<![a-z])season[ ._]*0*(\d{1,2})[ ._-]*(?:episode|ep)[ ._]*0*(\d{1,4})(?!\d)/g)) found.push(Number(m[1]) + ':' + Number(m[2]));
    return found;
}

// 'ok': names the requested episode. 'wrong': names something else. 'unknown': cannot tell.
function judge(name, info) {
    const raw = fold(String(name || '').replace(/\.(srt|ass|ssa|sub|txt|vtt)$/i, ''));
    if (!raw) return 'unknown';
    const text = raw
        .replace(/(?<![a-z])(?:360|480|540|576|720|1080|1440|2160)[pi](?![a-z0-9])|(?:360|480|540|576|720|1080|1440|2160)[pi](?![a-z0-9])/g, ' ')
        .replace(/(?<![a-z0-9])(?:\d{3,4}x\d{3,4}|[hx][ ._-]?26[45]|(?:8|10)[ ._-]?bits?|4k|v\d)(?![a-z0-9])/g, ' ')
        .replace(/(?<![a-z])(?:ddp|dd\+|dd|eac3|ac3|aac|dts)[ ._+-]*[2567][ .][01](?![0-9])/g, ' ');
    const found = coordinates(text);
    const list = tokens(text);
    const showAt = indexOfRun(list, info.show);
    const short = showAt >= 0 && /^([1-9]\d?)x(\d)$/.exec(list[showAt + info.show.length] || '');
    if (short) found.push(Number(short[1]) + ':' + Number(short[2]));
    if (found.length) {
        if (found.some(pair => info.pairs.has(pair))) return 'ok';
        return found.some(pair => info.known.has(pair)) ? 'wrong' : 'unknown';
    }
    const hasWanted = info.wanted.length > 0 && indexOfRun(list, info.wanted) >= 0;
    if (!hasWanted && info.otherTitles.some(title => indexOfRun(list, title) >= 0)) return 'wrong';
    if (!/(?:19|20)\d\d[ ._-]\d\d[ ._-]\d\d/.test(text)) {
        const numbers = [];
        for (const m of text.matchAll(/(?<![a-z])(?:episode|ep|bolum|capitulo|chapter|الحلقة)[ ._#-]*0*(\d{1,4})(?!\d)/gu)) numbers.push(Number(m[1]));
        for (const m of text.matchAll(/(?<![a-z0-9])0*(\d{1,4})[ ._]*bolum/g)) numbers.push(Number(m[1]));
        const after = showAt >= 0 ? list[showAt + info.show.length] : '';
        if (/^\d{1,4}$/.test(after || '') && !/^(19|20)\d\d$/.test(after)) {
            const next = list[showAt + info.show.length + 1] || '';
            if (/^\d{1,2}$/.test(after) && /^\d\d$/.test(next)) {
                const pair = Number(after) + ':' + Number(next);
                if (info.pairs.has(pair)) return 'ok';
                if (info.known.has(pair)) return 'wrong';
            } else numbers.push(Number(after));
        }
        if (showAt !== 0 && list.length > 1 && /^\d{1,3}$/.test(list[0])) numbers.push(Number(list[0]));
        if (numbers.length) return numbers.some(n => info.numbers.has(n)) ? 'ok' : 'wrong';
    }
    if (hasWanted) return 'ok';
    const movie = /^(.*?)[ ._([]+(?:19|20)\d\d[)\]]?[ ._[(-].*?(?:2160p|1080p|720p|480p|bluray|brrip|bdrip|web-?dl|webrip|dvdrip|hdtv)/.exec(raw);
    if (movie && showAt < 0 && tokens(movie[1]).join('').length >= 6) return 'wrong';
    return 'unknown';
}

function isWrongEntry(entry, info) {
    const file = judge(entry?.subtitleFileName || entry?.SubFileName, info);
    const release = judge(entry?.movieReleaseName, info);
    return (file === 'wrong' && release !== 'ok') || (file === 'unknown' && release === 'wrong');
}

function filterList(list, target, meta) {
    const info = describe(target, meta);
    return info ? list.filter(entry => !isWrongEntry(entry, info)) : list;
}

// Wraps an OSv3 request. Without series data in time, the response is returned unchanged.
async function filterOsv3(request, target) {
    const t = parseTarget(target);
    if (!t) return request;
    let timer;
    const meta = Promise.race([loadMeta(t.imdb), new Promise(resolve => { timer = setTimeout(resolve, META_WAIT, null); })])
        .finally(() => clearTimeout(timer));
    const response = await request;
    const list = response?.data?.subtitles;
    if (!Array.isArray(list)) return response;
    const kept = filterList(list, target, await meta);
    if (kept.length === list.length) return response;
    console.log('[OSv3 فلتر] ' + target + ': استبعد ' + (list.length - kept.length) + ' من ' + list.length + ' (اسمها لحلقة أو عمل ثاني)');
    return { ...response, data: { ...response.data, subtitles: kept } };
}

module.exports = { filterOsv3, filterList, judge, describe };
