'use strict';
// Episode ratings the way Nuvio gets them: a SeriesGraph-style service keyed by the TMDB show id,
// GET {base}/shows/{tmdbId}/season-ratings, aligned to the addon's own episode list by air date
// when the two numbering schemes differ (port of Nuvio's alignEpisodeRatings).
const axios = require('axios');
const { tmdb } = require('./metadata');

const TARGET = /^(tt\d{5,12}):(\d{1,3}):(\d{1,4})$/;
const DAY_MS = 86400000;
let waitMs = 2800;               // the longest a player request waits for a cold lookup
const TTL_OK_MS = 2 * 3600000;
const TTL_EMPTY_MS = 15 * 60000; // the service answered but has nothing usable for this show
const TTL_FAIL_MS = 90000;       // the service could not be reached
const BREAKER_AFTER = 3;
const BREAKER_MS = 3 * 60000;
const MAX_SHOWS = 200;

function normalizeBase(value) {
    const v = String(value || '').trim().replace(/\/+$/, '');
    return /^https?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(v) ? v : '';
}
const BASE = normalizeBase(process.env.EPISODE_RATINGS_BASE) || 'https://seriesgraph.com/api';
const CINEMETA = 'https://v3-cinemeta.strem.io/meta/series/';

const deps = {
    http: axios,
    findShowId: (imdb, key) => tmdb.findShowId(imdb, key),
    now: () => Date.now(),
};

const int = v => {
    if (v == null || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) return null;
    const n = Number(v);
    return Number.isInteger(n) ? n : null;
};
const key = (s, e) => s + ':' + e;

// "YYYY-MM-DD" (or a longer ISO stamp) -> whole days since 1970, or null.
function airDay(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim().slice(0, 10));
    if (!m) return null;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    const d = new Date(t);
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? Math.floor(t / DAY_MS) : null;
}

// The service answers [{season_number, episodes:[{episode_number, vote_average, air_date?, num_votes?}]}].
// Zero or absent rating means "not rated yet". Field names are read tolerantly.
function parseSeasons(data) {
    const seasons = Array.isArray(data) ? data : Array.isArray(data?.seasons) ? data.seasons : null;
    if (!seasons) return null;
    const out = [];
    for (const group of seasons) {
        for (const ep of Array.isArray(group?.episodes) ? group.episodes : []) {
            const season = int(ep?.season_number ?? group?.season_number ?? group?.season);
            const episode = int(ep?.episode_number);
            if (season == null || episode == null || season < 0 || episode < 0) continue;
            const raw = Number(ep.vote_average ?? ep.imdb_rating ?? ep.rating);
            const score = raw > 0 && raw <= 10 ? Math.round(raw * 10) / 10 : null;
            const votes = int(ep.num_votes ?? ep.imdb_votes);
            out.push({ season, episode, airDate: typeof ep.air_date === 'string' ? ep.air_date : null, score, votes: votes > 0 ? votes : null });
        }
    }
    return out;
}

function distinct(list) {
    const seen = new Set();
    return list.filter(x => { const k = key(x.season, x.episode); if (seen.has(k)) return false; seen.add(k); return true; });
}
const bySeasonEpisode = (a, b) => a.season - b.season || a.episode - b.episode;

function groupByDay(list) {
    const map = new Map();
    for (const x of list) if (x.day != null) (map.get(x.day) || map.set(x.day, []).get(x.day)).push(x);
    return map;
}

// addonEpisodes: [{season, episode, released}] from the addon's own episode list (Cinemeta, what Nuvio shows).
// externalEpisodes: parseSeasons() output. Returns { map: "s:e" -> {score, votes}, mode }.
function align(addonEpisodes, externalEpisodes, today) {
    const byNumber = new Map();
    for (const ep of externalEpisodes) if (ep.score != null) byNumber.set(key(ep.season, ep.episode), { score: ep.score, votes: ep.votes });

    const addon = distinct(addonEpisodes
        .filter(a => Number.isInteger(a.season) && a.season > 0 && Number.isInteger(a.episode))
        .map(a => ({ season: a.season, episode: a.episode, day: airDay(a.released) })))
        .sort(bySeasonEpisode);
    const external = distinct(externalEpisodes.filter(e => e.season > 0))
        .sort(bySeasonEpisode)
        .map(e => ({ season: e.season, episode: e.episode, day: airDay(e.airDate), score: e.score, votes: e.votes }));

    if (!addon.length || !external.length) return { map: byNumber, mode: 'numbers' };
    const seasonsA = new Set(addon.map(x => x.season)), seasonsE = new Set(external.map(x => x.season));
    if (seasonsA.size === seasonsE.size && [...seasonsA].every(s => seasonsE.has(s))) return { map: byNumber, mode: 'numbers' };

    const build = (pairs, mode) => {
        const map = new Map();
        for (const [k, v] of byNumber) if (k.startsWith('0:')) map.set(k, v);
        for (const [a, e] of pairs) if (e.score != null) map.set(key(a.season, a.episode), { score: e.score, votes: e.votes });
        return { map, mode };
    };
    const zip = (xs, ys) => xs.slice(0, Math.min(xs.length, ys.length)).map((x, i) => [x, ys[i]]);

    const addonAired = addon.filter(x => x.day == null || x.day <= today);
    const externalAired = external.filter(x => x.day == null || x.day <= today);
    if (addonAired.length === externalAired.length) return build(zip(addonAired, externalAired), 'order');

    const addonByDay = groupByDay(addon), externalByDay = groupByDay(external);
    if (!addonByDay.size || !externalByDay.size) return { map: byNumber, mode: 'numbers' };
    const pairs = [];
    for (const [day, same] of addonByDay) {
        const other = externalByDay.get(day) ?? externalByDay.get(day - 1) ?? externalByDay.get(day + 1);
        if (other && other.length === same.length) pairs.push(...zip(same, other));
    }
    return build(pairs, 'air_date');
}

// Season -> { count, eps } from the addon's own episode list.
function layoutOf(addon) {
    const layout = new Map();
    for (const a of addon || []) {
        if (!Number.isInteger(a.season) || a.season < 1 || !Number.isInteger(a.episode)) continue;
        const item = layout.get(a.season) || layout.set(a.season, { count: 0, eps: new Set() }).get(a.season);
        item.count++; item.eps.add(a.episode);
    }
    return layout;
}

// Anime requests arrive as "tt:1:N" with N counted across all seasons. This is the exact inverse of the
// addon's own season -> absolute conversion (episodes of earlier seasons + episode), back to Nuvio's numbering.
function fromAbsolute(n, layout) {
    let before = 0;
    for (const season of [...layout.keys()].sort((a, b) => a - b)) {
        const info = layout.get(season);
        const episode = n - before;
        if (season >= 2 && episode >= 1 && info.eps.has(episode)) return { season, episode };
        before += info.count;
    }
    return null;
}

async function cinemetaEpisodes(imdb) {
    const { data } = await deps.http.get(CINEMETA + imdb + '.json', { timeout: 3500, maxContentLength: 12 * 1024 * 1024 });
    const videos = data?.meta?.videos;
    if (!Array.isArray(videos)) return null;
    return videos.map(v => ({ season: int(v?.season), episode: int(v?.episode ?? v?.number), released: v?.released }));
}

const retryable = e => !e.response || e.response.status >= 500 || e.response.status === 429;

async function fetchSeasonRatings(tmdbId) {
    const url = BASE + '/shows/' + tmdbId + '/season-ratings';
    const options = { timeout: 5000, maxContentLength: 4 * 1024 * 1024, headers: { Accept: 'application/json', 'User-Agent': 'NuvioAISubs/1.0' } };
    try { return (await deps.http.get(url, options)).data; }
    catch (e) {
        if (!retryable(e)) throw e;
        await new Promise(r => setTimeout(r, 350));
        return (await deps.http.get(url, options)).data;
    }
}

const shows = new Map();
let failures = 0, breakerUntil = 0;

function failure(trace, e) {
    trace.error = e?.response?.status || e?.code || (e?.message ? String(e.message).slice(0, 60) : 'request_failed');
    trace.result = 'fetch_failed';
    if (!e?.response || e.response.status >= 500) { if (++failures >= BREAKER_AFTER) breakerUntil = deps.now() + BREAKER_MS; }
}

// Loads one show once: TMDB id, the whole season-ratings list and the addon's episode list.
async function loadShow(imdb, tmdbKey, trace) {
    const started = deps.now();
    const done = (map, ttl, extra) => { trace.ms = deps.now() - started; return { map, ttl, ...extra }; };
    try {
        trace.stage = 'tmdb';
        const id = await deps.findShowId(imdb, tmdbKey);
        trace.tmdb = id || null;
        if (!id) { trace.result = 'tmdb_show_not_found'; return done(null, TTL_EMPTY_MS); }
        trace.stage = 'ratings';
        const [data, addon] = await Promise.all([fetchSeasonRatings(id), cinemetaEpisodes(imdb).catch(() => null)]);
        failures = 0;
        const episodes = parseSeasons(data);
        if (!episodes) { trace.result = 'unexpected_response'; return done(null, TTL_EMPTY_MS); }
        const rated = episodes.filter(e => e.score != null).length;
        trace.episodes = episodes.length; trace.rated = rated; trace.addonEpisodes = addon ? addon.length : 0;
        if (!rated) { trace.result = 'no_ratings_for_show'; return done(null, TTL_EMPTY_MS); }
        const { map, mode } = align(addon || [], episodes, Math.floor(deps.now() / DAY_MS));
        trace.align = mode;
        trace.result = 'ok';
        return done(map, TTL_OK_MS, { layout: layoutOf(addon) });
    } catch (e) {
        if (e?.response?.status === 404) { trace.result = 'no_ratings_for_show'; return done(null, TTL_EMPTY_MS); }
        failure(trace, e);
        return done(null, TTL_FAIL_MS);
    }
}

function start(imdb, tmdbKey) {
    if (shows.size >= MAX_SHOWS) shows.delete(shows.keys().next().value);
    const entry = { until: deps.now() + 60000, trace: { imdb } };
    entry.promise = loadShow(imdb, tmdbKey, entry.trace).then(v => { entry.until = deps.now() + v.ttl; return v; });
    shows.set(imdb, entry);
    return entry;
}

function fresh(imdb) {
    const entry = shows.get(imdb);
    return entry && entry.until > deps.now() ? entry : null;
}

// Start (or reuse) the lookup without waiting, so it is ready by the time a track is opened.
function warm(target, tmdbKey) {
    try {
        const m = typeof target === 'string' && TARGET.exec(target);
        if (!m || fresh(m[1]) || !String(tmdbKey || '').trim() || deps.now() < breakerUntil) return;
        start(m[1], tmdbKey).promise.catch(() => {});
    } catch { /* best effort */ }
}

// -> { score, votes } or null; `diagnostic` receives a plain object for the log line.
async function getEpisodeRating(target, tmdbKey, diagnostic) {
    const m = typeof target === 'string' && TARGET.exec(target);
    if (!m) return null;
    const [, imdb, season, episode] = m;
    const trace = diagnostic || {};
    trace.target = target;
    let entry = fresh(imdb);
    const cacheHit = !!entry;
    if (!entry) {
        if (!String(tmdbKey || '').trim()) { trace.result = 'no_tmdb_key'; return null; }
        if (deps.now() < breakerUntil) { trace.result = 'fetch_failed'; trace.error = 'paused_after_repeated_failures'; return null; }
        entry = start(imdb, tmdbKey);
    }
    let timer;
    const late = Symbol('late');
    const value = await Promise.race([entry.promise, new Promise(r => { timer = setTimeout(r, waitMs, late); })]);
    clearTimeout(timer);
    if (value === late) { Object.assign(trace, entry.trace, { cacheHit, result: 'still_loading' }); return null; }
    Object.assign(trace, entry.trace, { cacheHit });
    if (!value.map) return null;
    let hit = value.map.get(key(+season, +episode));
    if (!hit && +season === 1 && +episode > 1 && value.layout && !value.layout.get(1)?.eps.has(+episode)) {
        const real = fromAbsolute(+episode, value.layout);
        if (real) { trace.absolute = key(real.season, real.episode); hit = value.map.get(trace.absolute); }
    }
    if (!hit) { trace.result = 'no_rating_for_episode'; return null; }
    trace.score = hit.score; trace.votes = hit.votes;
    return { score: hit.score, votes: hit.votes };
}

module.exports = {
    getEpisodeRating, warm,
    _test: { align, parseSeasons, airDay, normalizeBase, layoutOf, fromAbsolute, deps, TARGET, base: BASE, setWait(ms) { waitMs = ms; },
        reset() { shows.clear(); failures = 0; breakerUntil = 0; waitMs = 2800; } }
};
