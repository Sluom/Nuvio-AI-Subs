'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const express = require('express');
const { externalTracks, database, prefetch } = require('../../core/core');
const { _test } = require('../metadata').episodeRating;
const { shared } = require('../../ai/ai');

test('the rating badge is added only to the live playback copy of ASS and SRT tracks', async t => {
  _test.reset();
  t.mock.method(express.application, 'listen', () => ({}));
  t.mock.method(prefetch, 'scheduleNextEpisodePrefetch', () => {});
  let rawBody;
  t.mock.method(require('../../sources/araFetch'), 'getRawArabicSubContent', async () => rawBody);
  const app = require('../../index');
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
  let srtOriginal = '1\n00:00:05,000 --> 00:00:06,000\nمثال\n\n2\n00:01:31,000 --> 00:01:33,500\nسطر ثان\nبسطرين\n\n3\n00:23:55,000 --> 00:24:00,000\nالنهاية\n';
  rawBody = original;
  t.mock.method(externalTracks, 'authorized', async () => true);
  let content = original, target = 'tt0306414:1:1', kind = 'ass';
  t.mock.method(externalTracks, 'get', async () => ({ target, value: { ext: kind, content } }));
  t.mock.method(database, 'loadDoc', async (ns, key) => ({ content: /SRT/.test(String(key)) ? srtOriginal : original }));
  t.mock.method(database, 'loadList', async () => null);
  t.mock.method(database, 'saveList', async () => true);
  const logs = [];
  t.mock.method(console, 'log', (...a) => { logs.push(a.join(' ')); });

  const external = route('/:config/external-sub/:track');
  async function display() {
    const res = respond();
    await external({ params: { config, track: 'a'.repeat(24) + '.' + kind }, shortId: 'x' }, res);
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

  target = 'tt0306414:1:1'; kind = 'srt'; content = srtOriginal;
  assert.match(await display(), /00:01:00,000 --> 00:03:00,000\n\{\\an7\}\{\\fscx67\\fscy67\}<font color="#F5C818"><b>IMDb<\/b><\/font> /);
  kind = 'vtt'; content = 'WEBVTT\n\n00:00:05.000 --> 00:00:06.000\nمثال\n';
  assert.equal(await display(), content, 'WebVTT is not touched');
  kind = 'ass'; content = original;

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

  // An existing saved track must benefit at playback without rewriting the cache.
  const saved = srtOriginal;
  const sample = '1\r\n00:00:05,000 --> 00:00:06,000\r\nوأريد أيضاً مساحة\r\nالـ162 000 متر مربع القابع عليها.\r\n\r\n' +
    '2\r\n00:00:07,000 --> 00:00:08,000\r\n{\\pos(123 456)}<font title="123 456">ثمنها 1 234 567</font> أو 2 000.\r\n' +
    'English 123 456\r\nعام 2024 123 ورقم 12 34 و0 000 و123 4567\r\n';
  const fixed = sample.replace('162 000', '162\u00a0000').replace('1 234 567', '1\u00a0234\u00a0567').replace('2 000.', '2\u00a0000.');
  target = 'tt0306414';
  kind = 'srt';
  content = sample;
  assert.equal(await display(), fixed);
  content = fixed;
  assert.equal(await display(), fixed);
  rawBody = srtOriginal = sample;
  for (const path of ['/stream-ara.srt', '/stream-ai.srt', '/stream-raw.srt']) {
    for (const flags of [{}, { prefetch: '1' }, { nopf: '1' }]) {
      const copy = respond();
      await route(path)(req({ id: target, ...flags }), copy);
      assert.equal(copy.content, flags.prefetch || flags.nopf ? sample : fixed, path + JSON.stringify(flags));
    }
  }
  target = 'tt0306414:1:1';
  kind = 'ass'; content = original;
  srtOriginal = saved;

  rawBody = srtOriginal;
  for (const path of ['/stream-ara.srt', '/stream-ai.srt', '/stream-raw.srt']) {
    const res = respond();
    await route(path)(req(), res);
    assert.ok(res.content.includes('{\\an7}{\\fscx67\\fscy67}<font color="#F5C818"><b>IMDb</b></font>'), path + ' live playback');
    for (const quiet of [{ prefetch: '1' }, { nopf: '1' }]) {
      const copy = respond();
      await route(path)(req(quiet), copy);
      assert.ok(!copy.content.includes('IMDb'), path + ' ' + JSON.stringify(quiet) + ' stays untouched');
    }
  }
  const srt = respond();
  await route('/stream-raw.srt')(req(), srt);
  const tail = '<font color="#F5C818"><b>IMDb</b></font> <font color="#FFFFFF"><b>8.7</b></font> <font color="#FFFFFF">12k</font>';
  const expected = badge => [
    '1\n00:00:05,000 --> 00:00:06,000\nمثال',
    '2\n00:01:00,000 --> 00:03:00,000\n' + badge,
    '3\n00:01:31,000 --> 00:01:33,500\nسطر ثان\nبسطرين',
    '4\n00:12:00,000 --> 00:14:00,000\n' + badge,
    '5\n00:23:55,000 --> 00:24:00,000\nالنهاية'
  ].join('\n\n') + '\n\n';
  const badge = '{\\an7}{\\fscx67\\fscy67}' + tail;
  assert.equal(srt.content, expected(badge));
  // The scale tag stays in its own group: merged with {\an7} it would break the top-left position.
  assert.ok(!/\{\\an7\\/.test(srt.content));
  // Players with their own renderer drop every {\...} group and keep {\an7} for the position (Media3 behaviour).
  const dropped = srt.content.replace(/\{\\an7\}/, '').replace(/\{\\.*?\}/g, '');
  assert.ok(!dropped.includes('fsc') && dropped.includes('IMDb</b></font> <font color="#FFFFFF"><b>8.7'));
  assert.ok(logs.some(l => l.startsWith('[IMDb] ') && l.includes('"format":"srt"') && l.includes('"scale":67')));
  // One switch gives back exactly the previous badge: off, 100, empty-invalid values, or out of range.
  for (const value of ['100', 'off', '0', 'abc', '10']) {
    process.env.EPISODE_RATING_SRT_SCALE = value;
    const plain = respond();
    await route('/stream-raw.srt')(req(), plain);
    assert.equal(plain.content, expected('{\\an7}' + tail), 'EPISODE_RATING_SRT_SCALE=' + value);
  }
  process.env.EPISODE_RATING_SRT_SCALE = '50';
  const half = respond();
  await route('/stream-raw.srt')(req(), half);
  assert.equal(half.content, expected('{\\an7}{\\fscx50\\fscy50}' + tail));
  delete process.env.EPISODE_RATING_SRT_SCALE;
  // A badge from the previous format is recognised too and never doubled.
  rawBody = expected('{\\an7}' + tail);
  const old = respond();
  await route('/stream-raw.srt')(req(), old);
  assert.equal(old.content, rawBody);
  rawBody = srtOriginal;
  // Windows-style files keep their line endings and byte order mark; a badge is never added twice.
  rawBody = '\uFEFF' + srtOriginal.replace(/\n/g, '\r\n');
  const crlf = respond();
  await route('/stream-raw.srt')(req(), crlf);
  assert.ok(crlf.content.startsWith('\uFEFF1\r\n00:00:05,000'));
  assert.ok(!/[^\r]\n/.test(crlf.content.slice(1)), 'only CRLF line breaks');
  assert.equal((crlf.content.match(/IMDb<\/b>/g) || []).length, 2);
  rawBody = crlf.content;
  const twice = respond();
  await route('/stream-raw.srt')(req(), twice);
  assert.equal(twice.content, crlf.content);
  // Not recognisable as SRT: left exactly as it is.
  rawBody = 'WEBVTT\n\n00:00:05.000 --> 00:00:06.000\nمثال\n';
  const vtt = respond();
  await route('/stream-raw.srt')(req(), vtt);
  assert.equal(vtt.content, rawBody);
  rawBody = original;

  // The log line names the player that fetched the track (trimmed), and has no ua key when there is no header.
  const tvUa = 'Mozilla/5.0 (Linux; Android 13; Android TV)   AppleWebKit/537.36 ' + 'x'.repeat(200);
  const before = logs.length;
  await route('/stream-raw.ass')({ ...req(), headers: { 'user-agent': tvUa } }, respond());
  const withUa = logs.slice(before).find(l => l.startsWith('[IMDb] '));
  const uaValue = JSON.parse(withUa.slice(7)).ua;
  assert.equal(uaValue.length, 120);
  assert.ok(uaValue.startsWith('Mozilla/5.0 (Linux; Android 13; Android TV) AppleWebKit/537.36 xxx'), 'spaces are collapsed');
  const mark = logs.length;
  await route('/stream-raw.ass')(req(), respond());
  assert.ok(!('ua' in JSON.parse(logs.slice(mark).find(l => l.startsWith('[IMDb] ')).slice(7))));
  const markExternal = logs.length;
  await external({ params: { config, track: 'a'.repeat(24) + '.ass' }, headers: { 'user-agent': 'Nuvio/1.2 test' }, shortId: 'x' }, respond());
  assert.equal(JSON.parse(logs.slice(markExternal).find(l => l.startsWith('[IMDb] ')).slice(7)).ua, 'Nuvio/1.2 test');

  // The TV player (desktop Chrome User-Agent) gets 4-minute windows at minute 1, the middle and 80%; the phone app and
  // any unknown player keep the default two 2-minute windows. Same rules for ASS and SRT.
  const TV_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const asWindows = text => [...text.matchAll(/,(\d+:\d\d:\d\d)\.00,(\d+:\d\d:\d\d)\.00,Default,NuvioIMDb,/g)].map(m => m[1] + '-' + m[2]);
  const srtWindows = text => [...text.matchAll(/(\d\d:\d\d:\d\d),000 --> (\d\d:\d\d:\d\d),000\n\{\\an7\}/g)].map(m => m[1] + '-' + m[2]);
  const twoWindows = ['0:01:00-0:03:00', '0:12:00-0:14:00'];
  const fourMinutes = ['0:01:00-0:05:00', '0:12:00-0:16:00', '0:19:12-0:23:12'];
  const as = async (ua, path, body) => {
    rawBody = body;
    const res = respond();
    await route(path)({ ...req(), headers: ua ? { 'user-agent': ua } : {} }, res);
    return res.content;
  };
  const padSrt = list => list.map(w => w.replace(/(^|-)(\d):/g, '$10$2:'));
  assert.deepEqual(asWindows(await as(TV_UA, '/stream-raw.ass', original)), fourMinutes);
  assert.deepEqual(srtWindows(await as(TV_UA, '/stream-raw.srt', srtOriginal)), padSrt(fourMinutes));
  for (const ua of ['Nuvio/1.1.0-beta.6', 'okhttp/5.3.2', 'Mozilla/5.0 (Linux; Android 13) Chrome/120.0.0.0 Mobile', '']) {
    assert.deepEqual(asWindows(await as(ua, '/stream-raw.ass', original)), twoWindows, 'ASS ' + ua);
    assert.deepEqual(srtWindows(await as(ua, '/stream-raw.srt', srtOriginal)), padSrt(twoWindows), 'SRT ' + ua);
  }
  assert.ok(logs.some(l => l.startsWith('[IMDb] ') && l.includes('"plan":"tv"') && l.includes('"0:19:12.00–0:23:12.00"')));
  assert.ok(!logs.filter(l => l.includes('"ua":"Nuvio/1.1.0-beta.6"')).some(l => l.includes('"plan":"tv"')));
  // Prefetch and no-prefetch copies stay untouched for the TV too, and the stored badge is never doubled.
  assert.equal(await as(TV_UA, '/stream-raw.ass', original).then(c => asWindows(c).length), 3);
  const tvCopy = await as(TV_UA, '/stream-raw.ass', original);
  assert.equal(await as(TV_UA, '/stream-raw.ass', tvCopy), tvCopy);
  rawBody = original;
  const quietTv = respond();
  await route('/stream-raw.ass')({ ...req({ nopf: '1' }), headers: { 'user-agent': TV_UA } }, quietTv);
  assert.equal(quietTv.content, original);
  // Short files: only the windows that fit completely and do not run into the next one are shown.
  const short = shared.ASS_DEFAULT_HEADER.replace('PlayDepth: 0', 'PlayResX: 1920\nPlayResY: 1080') + 'Dialogue: 0,0:00:05.00,0:12:00.00,Default,,0,0,0,,قصير\n';
  assert.deepEqual(asWindows(await as(TV_UA, '/stream-raw.ass', short)), ['0:01:00-0:05:00', '0:06:00-0:10:00']);
  assert.deepEqual(asWindows(await as('Nuvio/1.1.0-beta.6', '/stream-raw.ass', short)), ['0:01:00-0:03:00', '0:06:00-0:08:00']);
  // EPISODE_RATING_TV_UA: "off" gives the TV the default schedule; another pattern selects another player; Nuvio is never a TV.
  process.env.EPISODE_RATING_TV_UA = 'off';
  assert.deepEqual(asWindows(await as(TV_UA, '/stream-raw.ass', original)), twoWindows);
  process.env.EPISODE_RATING_TV_UA = 'MyTV/\\d';
  assert.deepEqual(asWindows(await as('MyTV/2.0', '/stream-raw.ass', original)), fourMinutes);
  assert.deepEqual(asWindows(await as(TV_UA, '/stream-raw.ass', original)), twoWindows);
  assert.deepEqual(asWindows(await as('Nuvio/1.1.0 MyTV/2', '/stream-raw.ass', original)), twoWindows);
  process.env.EPISODE_RATING_TV_UA = '(broken';
  assert.deepEqual(asWindows(await as(TV_UA, '/stream-raw.ass', original)), twoWindows, 'an invalid pattern never breaks playback');
  delete process.env.EPISODE_RATING_TV_UA;
  assert.deepEqual(asWindows(await as(TV_UA, '/stream-raw.ass', original)), fourMinutes);
  rawBody = original;

  _test.reset();
  const noKey = respond();
  rawBody = original;
  await route('/stream-raw.ass')({ method: 'GET', params: {}, headers: {}, query: { id: 'tt0306414:1:1', url: 'https://dl.subdl.com/subtitle/fixture.zip' } }, noKey);
  assert.equal(noKey.content, original, 'no TMDB key in the config: untouched');
});
