'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const express = require('express');
const { externalTracks, database, prefetch } = require('../core/core');
const { getEpisodeRating } = require('../meta/metadata');
const { shared } = require('../ai/ai');

test('ASS playback decorates only the delivery copy, using the exact episode and cached opening', async t => {
  t.mock.method(express.application, 'listen', () => ({}));
  t.mock.method(prefetch, 'scheduleNextEpisodePrefetch', () => {});
  let rawBody;
  t.mock.method(require('../sources/araFetch'), 'getRawArabicSubContent', async () => rawBody);
  const app = require('../index');
  const route = prefix => app._router.stack.find(s => [s.route?.path].flat().includes(prefix)).route.stack[0].handle;
  const respond = () => ({ setHeader() {}, set() {}, type() { return this; }, send(content) { this.content = content; } });
  let target = 'tt0306414:1:1', duration = 1440, intro = { start_sec: 0, end_sec: 90 }, votes = 12000;
  let requests = 0;
  t.mock.method(axios, 'get', async (url, { params }) => {
    requests++;
    if (url.includes('introdb.app')) return { data: { intro } };
    if (url.endsWith('/seasons')) return { data:{ seasons:[{season:'1',episodeCount:12},{season:'2',episodeCount:20}] } };
    if (target.endsWith(':1:30')) return { data: { episodes: params.season === '2' ?
      [{season:'2',episodeNumber:18,rating:{aggregateRating:9.1,voteCount:2900}}] : [] } };
    assert.match(url, /\/titles\/tt0306414\/episodes$/);
    if (!params.pageToken) return { data: { episodes: [], nextPageToken: 'page2' } };
    return { data: { episodes: [{ season:'1', episodeNumber:Number(target.split(':')[2]), runtimeSeconds:duration,
      rating:{ aggregateRating:8.7, voteCount:votes } }] } };
  });
  const header = shared.ASS_DEFAULT_HEADER.replace('PlayDepth: 0','PlayResX: 1920\nPlayResY: 1080');
  const original = header + 'Dialogue: 0,0:01:31.00,0:03:31.00,Default,,0,0,0,,مثال على الحوار\n' +
    'Dialogue: 0,0:23:55.00,0:24:00.00,Default,,0,0,0,,النهاية\n';
  rawBody = original;
  let content = original;
  t.mock.method(externalTracks, 'authorized', async () => true);
  t.mock.method(externalTracks, 'get', async () => ({ target, value:{ ext:'ass', content } }));
  const external = route('/:config/external-sub/:track');
  async function display() {
    const res = respond();
    await external({ params:{ track:'a'.repeat(24)+'.ass' } },res);
    return res.content;
  }
  const first = await display();
  assert.ok(first.startsWith(original));
  assert.equal((first.match(/,NuvioIMDb,/g)||[]).length,6);
  assert.match(first,/0:01:31.00,0:03:31.00,Default,NuvioIMDb/);
  assert.match(first,/0:12:00.00,0:14:00.00,Default,NuvioIMDb/);
  assert.ok(first.includes('\\pos(96,54)'));
  assert.ok(first.includes('12k'));
  assert.ok(first.includes('8.7'));
  content = first;
  assert.equal(await display(),first);
  assert.equal(requests,3);
  content = original;
  target = 'tt0306414:1:2'; intro = {start_sec:240,end_sec:330}; duration = 3180; votes = 1000000;
  const second = await display();
  assert.match(second,/0:01:00.00,0:03:00.00,Default,NuvioIMDb/);
  assert.match(second,/0:26:30.00,0:28:30.00,Default,NuvioIMDb/);
  assert.ok(second.includes('1m'));
  target = 'tt0306414:1:3'; intro = null; duration = 0; votes = 585;
  const third = await display();
  assert.match(third,/0:12:00.00,0:14:00.00,Default,NuvioIMDb/);
  assert.ok(third.includes('585'));
  target = 'tt0306414:1:4'; votes = 0;
  assert.equal(await display(),original);
  target = 'tt0306414:1:30';
  assert.match(await display(), /9\.1/);
  target = 'tt0306414';
  assert.equal(await display(),original);
  assert.equal(getEpisodeRating(target),null);
  t.mock.method(database,'loadDoc', async () => ({content:original}));
  const corrected = route('/stream-ara.ass');
  const req = { method:'GET', params:{}, headers:{}, query:{id:'tt0306414:1:1',url:'https://dl.subdl.com/subtitle/fixture.zip'} };
  const res = respond();
  await corrected(req,res);
  assert.match(res.content,/,NuvioIMDb,/);
  await route('/stream-ai.ass')(req,res);
  assert.match(res.content,/,NuvioIMDb,/);
  await route('/stream-raw.ass')(req,res);
  assert.match(res.content,/,NuvioIMDb,/);
  rawBody = '1\n00:00:05,000 --> 00:00:06,000\nمثال\n';
  await route('/stream-raw.srt')(req,res);
  assert.equal(res.content,rawBody);
  req.query.prefetch = '1';
  await corrected(req,res);
  assert.equal(res.content,original);
});
