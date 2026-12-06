'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const express = require('express');
const { externalTracks, database, prefetch } = require('../core/core');
const { _test } = require('../meta/episodeRating');
const { shared } = require('../ai/ai');

test('the rating badge is added only to the live ASS playback copy', async t => {
  _test.reset();
  t.mock.method(express.application, 'listen', () => ({}));
  t.mock.method(prefetch, 'scheduleNextEpisodePrefetch', () => {});
  let rawBody;
  t.mock.method(require('../sources/araFetch'), 'getRawArabicSubContent', async () => rawBody);
  const app = require('../index');
  const route = path => app._router.stack.find(s => [s.route?.path].flat().includes(path)).route.stack[0].handle;
  const respond = () => ({ setHeader() {}, set() {}, type() { return this; }, send(content) { this.content = content; } });

  const seen = [];
  let rated = true;
  t.mock.method(axios, 'get', async (url, options = {}) => {
    seen.push(url);
    if (url.includes('api.themoviedb.org/3/find/tt0306414')) return { data: { tv_results: [{ id: 1438 }] } };
    if (url.includes('cinemeta')) return { data: { meta: { videos: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] } } };
    if (url.endsWith('/shows/1438/season-ratings')) return { data: [{ season_number: 1, episodes: [
      { season_number: 1, episode_number: 1, vote_average: rated ? 8.7 : 0, num_votes: 12000, air_date: '2002-06-02' },
      { season_number: 1, episode_number: 2, vote_average: 9.4, air_date: '2002-06-09' }] }] };
    throw new Error('unexpected request ' + url);
  });

  const config = JSON.stringify({ tmdbKey: 'k'.repeat(32) });
  const header = shared.ASS_DEFAULT_HEADER.replace('PlayDepth: 0', 'PlayResX: 1920\nPlayResY: 1080');
  const original = header + 'Dialogue: 0,0:01:31.00,0:03:31.00,Default,,0,0,0,,مثال على الحوار\n' +
    'Dialogue: 0,0:23:55.00,0:24:00.00,Default,,0,0,0,,النهاية\n';
  rawBody = original;
  t.mock.method(externalTracks, 'authorized', async () => true);
  let content = original, target = 'tt0306414:1:1';
  t.mock.method(externalTracks, 'get', async () => ({ target, value: { ext: 'ass', content } }));
  t.mock.method(database, 'loadDoc', async () => ({ content: original }));
  t.mock.method(database, 'loadList', async () => null);
  t.mock.method(database, 'saveList', async () => true);
  const logs = [];
  t.mock.method(console, 'log', (...a) => { logs.push(a.join(' ')); });

  const external = route('/:config/external-sub/:track');
  async function display() {
    const res = respond();
    await external({ params: { config, track: 'a'.repeat(24) + '.ass' }, shortId: 'x' }, res);
    return res.content;
  }

  const first = await display();
  assert.ok(first.startsWith(original));
  assert.equal((first.match(/,NuvioIMDb,/g) || []).length, 2, 'two windows, one plain text line each');
  assert.match(first, /0:01:00.00,0:03:00.00,Default,NuvioIMDb/);
  assert.match(first, /0:12:00.00,0:14:00.00,Default,NuvioIMDb/);
  assert.ok(first.includes('\\an7\\pos(96,54)'));
  assert.match(first, /IMDb \{\\1c&HFFFFFF&\}8\.7\{\\fs\d+\} 12k/);
  assert.ok(!first.includes('\\p1'), 'no vector drawing by default');
  assert.ok(logs.some(l => l.startsWith('[IMDb] ') && l.includes('"delivery":"badge_added"') && l.includes('"result":"ok"') && l.includes('"tmdb":1438')));

  content = first;
  assert.equal(await display(), first, 'an existing badge is never added twice');

  target = 'tt0306414:1:2';
  content = original;
  assert.match(await display(), /9\.4/);
  assert.equal(seen.filter(u => u.endsWith('/season-ratings')).length, 1, 'whole show fetched once');

  target = 'tt0306414:1:5';
  assert.equal(await display(), original, 'an episode without a rating gets no badge');
  assert.ok(logs.some(l => l.includes('"delivery":"no_rating"') && l.includes('"result":"no_rating_for_episode"')));

  target = 'tt0306414';
  assert.equal(await display(), original);

  const req = tweak => ({ method: 'GET', params: { config }, headers: {}, query: { id: 'tt0306414:1:1', url: 'https://dl.subdl.com/subtitle/fixture.zip', ...tweak } });
  const hasBadge = res => /,NuvioIMDb,/.test(res.content);

  for (const path of ['/stream-ara.ass', '/stream-ai.ass', '/stream-raw.ass']) {
    const res = respond();
    await route(path)(req(), res);
    assert.ok(hasBadge(res), path + ' live playback');
    for (const quiet of [{ prefetch: '1' }, { nopf: '1' }]) {
      const copy = respond();
      await route(path)(req(quiet), copy);
      assert.equal(copy.content, original, path + ' ' + JSON.stringify(quiet) + ' stays untouched');
    }
  }

  rawBody = '1\n00:00:05,000 --> 00:00:06,000\nمثال\n';
  const srt = respond();
  await route('/stream-raw.srt')(req(), srt);
  assert.equal(srt.content, rawBody);

  _test.reset();
  const noKey = respond();
  rawBody = original;
  await route('/stream-raw.ass')({ method: 'GET', params: {}, headers: {}, query: { id: 'tt0306414:1:1', url: 'https://dl.subdl.com/subtitle/fixture.zip' } }, noKey);
  assert.equal(noKey.content, original, 'no TMDB key in the config: untouched');
});
