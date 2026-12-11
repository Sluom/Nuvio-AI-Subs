'use strict';

const { describe } = require('node:test');

describe('episode-rating.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getEpisodeRating, warm, _test } = require('../metadata').episodeRating;

const ep = (season, episode, score, airDate, votes) => ({ season, episode, score, airDate: airDate || null, votes: votes || null });
const day = s => _test.airDay(s);
const nets = (...codes) => Object.assign(new Error(codes[0] || 'net'), { code: codes[0] || 'ECONNRESET' });

function fixture() {
    return [
        { season_number: 1, episodes: [
            { season_number: 1, episode_number: 1, vote_average: 9.1, tconst: 'tt1', air_date: '2002-06-02', num_votes: 12000 },
            { season_number: 1, episode_number: 2, vote_average: 8.46, tconst: 'tt2', air_date: '2002-06-09' },
            { season_number: 1, episode_number: 3, vote_average: 0, tconst: 'tt3', air_date: '2002-06-16' }
        ] },
        { season_number: 2, episodes: [
            { season_number: 2, episode_number: 1, vote_average: '7.9', tconst: 'tt4', air_date: '2003-06-01' }
        ] }
    ];
}

test.beforeEach(() => {
    _test.reset();
    _test.deps.now = () => Date.now();
});

test('payload is read tolerantly: zero means unrated, one decimal, optional votes', () => {
    const rows = _test.parseSeasons(fixture());
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[0], { season: 1, episode: 1, airDate: '2002-06-02', score: 9.1, votes: 12000 });
    assert.equal(rows[1].score, 8.5);
    assert.equal(rows[1].votes, null);
    assert.equal(rows[2].score, null);
    assert.equal(rows[3].score, 7.9);
    const alt = _test.parseSeasons([{ season_number: 3, episodes: [{ episode_number: 4, imdb_rating: 6.6 }, { episode_number: 5, vote_average: 11 }, { vote_average: 8 }] }]);
    assert.deepEqual(alt.map(r => [r.season, r.episode, r.score]), [[3, 4, 6.6], [3, 5, null]]);
    assert.equal(_test.parseSeasons({ nope: true }), null);
    assert.equal(_test.parseSeasons(null), null);
});

test('same seasons on both sides: ratings are matched by season and episode number', () => {
    const external = _test.parseSeasons(fixture());
    const addon = [1, 2, 3].map(e => ({ season: 1, episode: e })).concat([{ season: 2, episode: 1 }]);
    const { map, mode } = _test.align(addon, external, day('2026-01-01'));
    assert.equal(mode, 'numbers');
    assert.equal(map.get('1:1').score, 9.1);
    assert.equal(map.get('2:1').score, 7.9);
    assert.equal(map.has('1:3'), false);
});

test('different season layouts are aligned by order of aired episodes, like Nuvio', () => {
    // The addon splits the show in two seasons; the rating service keeps one long season.
    const external = [1, 2, 3, 4].map(e => ep(1, e, 5 + e, '2020-01-0' + e));
    const addon = [{ season: 1, episode: 1, released: '2020-01-01T00:00:00.000Z' }, { season: 1, episode: 2, released: '2020-01-02T00:00:00.000Z' },
        { season: 2, episode: 1, released: '2020-01-03T00:00:00.000Z' }, { season: 2, episode: 2, released: '2020-01-04T00:00:00.000Z' }];
    const { map, mode } = _test.align(addon, external, day('2026-01-01'));
    assert.equal(mode, 'order');
    assert.equal(map.get('2:1').score, 8);
    assert.equal(map.get('2:2').score, 9);
    assert.equal(map.has('1:3'), false, 'numbers that only exist on the other side must not leak through');
});

test('when aired counts differ the air date decides, and unmatched days stay unrated', () => {
    const external = [ep(1, 1, 7, '2020-01-01'), ep(1, 2, 8, '2020-01-08'), ep(1, 3, 9, '2020-01-15'), ep(1, 4, 6, '2020-01-22')];
    const addon = [{ season: 2, episode: 1, released: '2020-01-02' }, { season: 2, episode: 2, released: '2020-01-08' },
        { season: 2, episode: 3, released: '2020-03-30' }, { season: 2, episode: 9, released: '2020-02-20' }];
    const { map, mode } = _test.align(addon, external, day('2020-02-01'));
    assert.equal(mode, 'air_date');
    assert.equal(map.get('2:1').score, 7, 'one day apart still matches');
    assert.equal(map.get('2:2').score, 8);
    assert.equal(map.has('2:3'), false);
    assert.equal(map.has('2:9'), false);
});

test('season zero keeps its own numbers in aligned mode', () => {
    const external = [ep(0, 1, 6.5, '2019-12-01'), ep(1, 1, 7, '2020-01-01'), ep(1, 2, 8, '2020-01-02')];
    const addon = [{ season: 1, episode: 1, released: '2020-01-01' }, { season: 2, episode: 1, released: '2020-01-02' }];
    const { map } = _test.align(addon, external, day('2026-01-01'));
    assert.equal(map.get('0:1').score, 6.5);
    assert.equal(map.get('2:1').score, 8);
});

function mockHttp({ ratings = fixture(), addon, tmdbId = 1396, failRatings } = {}) {
    const calls = [];
    _test.deps.findShowId = async (imdb, key) => { calls.push('find:' + imdb + ':' + key); return tmdbId; };
    _test.deps.http = { get: async url => {
        calls.push(url);
        if (url.includes('cinemeta')) {
            if (!addon) throw nets('ECONNRESET');
            return { data: { meta: { videos: addon } } };
        }
        if (failRatings) throw failRatings();
        return { data: ratings };
    } };
    return calls;
}
const ratingCalls = calls => calls.filter(c => c.includes('season-ratings'));

test('one lookup serves every episode of a show and later requests come from the cache', async () => {
    const calls = mockHttp({ addon: [{ season: 1, episode: 1, released: '2002-06-02' }, { season: 1, episode: 2 }, { season: 1, episode: 3 }, { season: 2, episode: 1 }] });
    const t1 = {};
    assert.deepEqual(await getEpisodeRating('tt0306414:1:1', 'k'.repeat(32), t1), { score: 9.1, votes: 12000 });
    assert.equal(t1.cacheHit, false);
    assert.equal(t1.result, 'ok');
    assert.equal(t1.tmdb, 1396);
    assert.equal(t1.align, 'numbers');
    assert.match(calls.find(c => c.includes('season-ratings')), /\/shows\/1396\/season-ratings$/);
    const t2 = {};
    assert.deepEqual(await getEpisodeRating('tt0306414:2:1', 'k'.repeat(32), t2), { score: 7.9, votes: null });
    assert.equal(t2.cacheHit, true);
    assert.equal(ratingCalls(calls).length, 1);
    assert.equal(calls.filter(c => c.startsWith('find:')).length, 1);
    const t3 = {};
    assert.equal(await getEpisodeRating('tt0306414:1:3', 'k'.repeat(32), t3), null);
    assert.equal(t3.result, 'no_rating_for_episode');
    const t4 = {};
    assert.equal(await getEpisodeRating('tt0306414:9:9', 'k'.repeat(32), t4), null);
    assert.equal(t4.result, 'no_rating_for_episode');
});

test('only series episode ids are looked up, and a missing TMDB key costs nothing', async () => {
    const calls = mockHttp();
    const trace = {};
    assert.equal(await getEpisodeRating('tt0306414', 'k', trace), null);
    assert.equal(trace.target, undefined);
    assert.equal(await getEpisodeRating('kitsu:1:1', 'k', {}), null);
    const noKey = {};
    assert.equal(await getEpisodeRating('tt0306414:1:1', '', noKey), null);
    assert.equal(noKey.result, 'no_tmdb_key');
    assert.equal(calls.length, 0);
});

test('an unreachable service is reported, retried once, remembered briefly and then paused', async () => {
    let now = 1e12;
    _test.deps.now = () => now;
    const calls = mockHttp({ failRatings: () => nets('ENOTFOUND') });
    const first = {};
    assert.equal(await getEpisodeRating('tt0000001:1:1', 'k', first), null);
    assert.equal(first.error, 'ENOTFOUND');
    assert.equal(first.result, 'fetch_failed');
    assert.equal(ratingCalls(calls).length, 2, 'one retry');
    assert.equal(await getEpisodeRating('tt0000001:1:2', 'k', {}), null);
    assert.equal(ratingCalls(calls).length, 2, 'failure is remembered for the same show');
    await getEpisodeRating('tt0000002:1:1', 'k', {});
    await getEpisodeRating('tt0000003:1:1', 'k', {});
    const before = ratingCalls(calls).length;
    const paused = {};
    assert.equal(await getEpisodeRating('tt0000004:1:1', 'k', paused), null);
    assert.equal(paused.error, 'paused_after_repeated_failures');
    assert.equal(ratingCalls(calls).length, before, 'no request while paused');
    now += 4 * 60000;
    mockHttp();
    assert.deepEqual(await getEpisodeRating('tt0000004:1:1', 'k', {}), { score: 9.1, votes: 12000 });
});

test('a show the service does not know, or answers badly for, is not an error', async () => {
    mockHttp({ failRatings: () => Object.assign(new Error('nf'), { response: { status: 404 } }) });
    const t = {};
    assert.equal(await getEpisodeRating('tt0000010:1:1', 'k', t), null);
    assert.equal(t.result, 'no_ratings_for_show');
    assert.equal(t.error, undefined);
    mockHttp({ ratings: { message: 'oops' } });
    const u = {};
    assert.equal(await getEpisodeRating('tt0000011:1:1', 'k', u), null);
    assert.equal(u.result, 'unexpected_response');
    mockHttp({ tmdbId: null });
    const v = {};
    assert.equal(await getEpisodeRating('tt0000012:1:1', 'k', v), null);
    assert.equal(v.result, 'tmdb_show_not_found');
});

test('a slow cold lookup does not hold the player, and finishes into the cache', async () => {
    _test.setWait(20);
    const calls = mockHttp();
    const get = _test.deps.http.get;
    _test.deps.http = { get: async (...a) => { if (String(a[0]).includes('season-ratings')) await new Promise(r => setTimeout(r, 120)); return get(...a); } };
    const t = {};
    assert.equal(await getEpisodeRating('tt0000020:1:1', 'k', t), null);
    assert.equal(t.result, 'still_loading');
    await new Promise(r => setTimeout(r, 200));
    const again = {};
    assert.deepEqual(await getEpisodeRating('tt0000020:1:1', 'k', again), { score: 9.1, votes: 12000 });
    assert.equal(again.cacheHit, true);
    assert.equal(ratingCalls(calls).length, 1);
});

test('warm() starts the lookup in the background and never throws', async () => {
    const calls = mockHttp();
    warm('tt0000030:1:1', 'k');
    warm('tt0000030:1:2', 'k');
    warm('tt0000030', 'k');
    warm(undefined, 'k');
    warm('tt0000031:1:1', '');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(ratingCalls(calls).length, 1);
    const t = {};
    assert.ok(await getEpisodeRating('tt0000030:1:2', 'k', t));
    assert.equal(t.cacheHit, true);
});

test('the service address can be overridden but must be a web address', () => {
    assert.equal(_test.normalizeBase('https://example.org/api/'), 'https://example.org/api');
    assert.equal(_test.normalizeBase('javascript:alert(1)'), '');
    assert.equal(_test.normalizeBase(''), '');
    assert.equal(_test.base, 'https://seriesgraph.com/api');
});

test('anime asked by absolute number is mapped back to the numbering Nuvio shows', async () => {
    // Nuvio shows 3 seasons (3 + 3 + 2 episodes); the addon asks "tt:1:N" with N counted over all seasons.
    const addon = [];
    for (const [s, n] of [[1, 3], [2, 3], [3, 2]]) for (let e = 1; e <= n; e++) addon.push({ season: s, episode: e, released: '2020-0' + s + '-0' + e });
    const layout = _test.layoutOf(addon);
    assert.deepEqual(_test.fromAbsolute(5, layout), { season: 2, episode: 2 });
    assert.deepEqual(_test.fromAbsolute(7, layout), { season: 3, episode: 1 });
    assert.deepEqual(_test.fromAbsolute(8, layout), { season: 3, episode: 2 });
    assert.equal(_test.fromAbsolute(9, layout), null);
    assert.equal(_test.fromAbsolute(2, layout), null, 'a real season-one number is never remapped');

    // The rating service keeps one long season of 8 episodes, rated 1..8 in order.
    const ratings = [{ season_number: 1, episodes: Array.from({ length: 8 }, (_, i) => ({ season_number: 1, episode_number: i + 1, vote_average: 6 + i / 10, air_date: '2020-01-0' + (i + 1) })) }];
    mockHttp({ ratings, addon });
    const nuvio = {};
    assert.deepEqual(await getEpisodeRating('tt0000040:2:2', 'k', nuvio), { score: 6.4, votes: null });
    assert.equal(nuvio.align, 'order');
    const abs = {};
    assert.deepEqual(await getEpisodeRating('tt0000040:1:5', 'k', abs), { score: 6.4, votes: null }, 'absolute 5 is the same episode as S2E2');
    assert.equal(abs.absolute, '2:2');
    assert.deepEqual(await getEpisodeRating('tt0000040:1:8', 'k', {}), { score: 6.7, votes: null });
    assert.deepEqual(await getEpisodeRating('tt0000040:1:2', 'k', {}), { score: 6.1, votes: null }, 'a real S1E2 stays S1E2');
    const none = {};
    assert.equal(await getEpisodeRating('tt0000040:1:30', 'k', none), null);
    assert.equal(none.result, 'no_rating_for_episode');
});
});
