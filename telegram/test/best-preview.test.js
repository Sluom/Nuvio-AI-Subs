'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

test('two fresh /best previews follow changed slots while preserving ordinary list, order and first-slot pin', async (t) => {
  const express = require('express');
  const axios = require('axios');
  const { settings, database, sourcePins, prefetch } = require('../../core/core');
  const empty = async () => [];
  let slot = 'subdl',
    searches = 0,
    geminiCalls = 0,
    pinReads = 0;
  const pin = { kind: 'srt', track: 1, site: 'subsource', name: 'Other.Group.720p', pack: '201' };
  const ordinary = {
    v: 1,
    finalTargetId: 'tt9023456:1:1',
    subs: [{ id: 'ordinary-list', path: '/stream-ara.srt?track=1' }]
  };
  const stored = structuredClone(ordinary);
  const operations = [];
  t.mock.method(express.application, 'listen', () => ({}));
  t.mock.method(global, 'fetch', async () => ({ ok: false }));
  t.mock.method(axios, 'get', async (url) => ({
    status: 200,
    data: url.includes('rest.opensubtitles')
      ? []
      : { subtitles: [{ url: 'https://fixture.test/foreign.srt', lang: 'eng', name: 'Foreign' }] }
  }));
  t.mock.method(axios, 'post', async () => {
    geminiCalls++;
    throw Error('unexpected outbound POST');
  });
  t.mock.method(prefetch, 'alternateEpisodeListId', async () => null);
  t.mock.method(sourcePins, 'forSeries', async () => {
    pinReads++;
    return [pin];
  });
  t.mock.method(database, 'loadList', async () => {
    operations.push('loadList');
    return stored;
  });
  for (const method of ['saveList', 'saveDoc', 'loadDoc']) {
    t.mock.method(database, method, async () => {
      operations.push(method);
      return null;
    });
  }
  const defaults = settings.get.bind(settings);
  t.mock.method(settings, 'get', (k) => (k === 'srt_slots' ? slot : k === 'show_ai_always' ? true : defaults(k)));
  const items = {
    subdl: { url: 'https://dl.subdl.com/subtitle/101.zip', fileName: 'First.Group.720p', lang: 'ara' },
    subsource: { url: 'https://api.subsource.net/api/v1/subtitles/201/download', fileName: pin.name, lang: 'ara' }
  };
  for (const [site, method] of [
    ['subdl', 'getSubDL'],
    ['subsource', 'getSubSource']
  ]) {
    t.mock.method(require('../../sources/' + site), method, async ({ languages, language }) => {
      if ((site === 'subdl' && !languages?.includes('AR')) || (site === 'subsource' && language !== 'arabic'))
        return [];
      searches++;
      return [items[site]];
    });
  }
  for (const [module, method] of [
    ['oscom', 'getOsCom'],
    ['wyzie', 'getWyzieAss'],
    ['hebHindi', 'getHebHindiSubs']
  ]) {
    t.mock.method(require('../../sources/' + module), method, empty);
  }
  const { shared } = require('../../ai/ai');
  t.mock.method(shared, 'fetchAndExtractSub', async (url) => {
    const text = url === items.subdl.url ? 'عاد «علي» إلى البيت.' : 'قالت ليلى إنها هنا.';
    return Array.from(
      { length: 30 },
      (_, i) =>
        i +
        1 +
        '\n00:00:' +
        String(i).padStart(2, '0') +
        ',000 --> 00:00:' +
        String(i + 1).padStart(2, '0') +
        ',000\n' +
        text
    ).join('\n\n');
  });
  const app = require('../../index');
  const route = app._router.stack.find((s) => [s.route?.path].flat().includes('/subtitles/:type/:reqId(*)')).route
    .stack[0].handle;
  async function preview() {
    const res = {
      setHeader() {},
      set() {},
      json(value) {
        this.body = value;
      }
    };
    await route(
      {
        params: { type: 'series', reqId: ordinary.finalTargetId + '.json' },
        headers: { host: 'nuvio.test' },
        query: { bgq: '1', best: '1' }
      },
      res
    );
    return res.body.subtitles.filter((s) => s.url.includes('/stream-ara.srt'));
  }
  const original = require('../../sources/araFetch');
  const args = {
    imdbId: 'tt9023456',
    season: '1',
    episode: '1',
    type: 'series',
    isPrefetch: true,
    priorityPins: true
  };
  const normal = await original.getArabicSubsForCorrection(args);
  assert.equal(normal.correctorSrt[0].url, items.subsource.url);
  const ordinaryArgs = { ...args, priorityPins: false };
  const cachedOrder = await original.getArabicSubsForCorrection(ordinaryArgs);
  operations.length = 0;
  const initialReads = pinReads,
    initialSearches = searches;
  const first = await preview();
  assert.equal(first[0]?.source, 'subdl');
  slot = 'subsource';
  const second = await preview();
  assert.equal(second[0]?.source, 'subsource');
  assert.ok(searches >= initialSearches + 4);
  assert.equal(pinReads, initialReads);
  assert.deepEqual(operations, []);
  assert.deepEqual(stored, ordinary);
  const afterPreviews = searches;
  assert.strictEqual(await original.getArabicSubsForCorrection(args), normal);
  assert.strictEqual(await original.getArabicSubsForCorrection(ordinaryArgs), cachedOrder);
  assert.equal(searches, afterPreviews);
  assert.equal(geminiCalls, 0);
});
