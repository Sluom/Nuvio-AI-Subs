'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { database: db, settings, aiSourcePins, sourcePins } = require('../../core/core');
const ara = require('../../sources/araFetch');
const { notify } = require('../../telegram/tgnotify');
const release = 'Fixture.S01E02.Group';
const fallbackName = 'Other.S01E02.Backup';
const srt = '1\n00:00:01,000 --> 00:00:03,000\nFixture subtitle.\n';
const ass = '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Fixture subtitle.\n';
const turn = () => new Promise(setImmediate);
const aiSource = track => new URL(track.url).searchParams.get('url');

test('ARA reference identifies a pin from final usable tracks, not a bad hit in the raw list', t => {
  const get = settings.get.bind(settings);
  t.mock.method(settings, 'get', key => /^(ass|srt)_slots$/.test(key) ? '' : get(key));
  const pin = { kind: 'srt', track: 1, name: release, site: 'subdl' };
  const item = { url: 'https://dl.subdl.com/subtitle/reference.srt', _site: 'subdl', fileName: release };
  const empty = { assList: [], srtList: [] };
  const run = items => ara._t.buildFinalArabicLists({
    legacyPre: empty, osPre: empty, subdlPre: { ...empty, srtList: items }, subsourcePre: empty,
    oscomPre: empty, verifiedZipItems: [], pins: [pin], priorityPins: true, quietPins: true
  });
  assert.equal(run([item]).preferred.srt, pin);
  assert.equal(run([{ ...item, _bad: true }]).correctorSrt.length, 0);
  assert.deepEqual(run([{ ...item, _bad: true }]).pinMissing, [pin]);
  assert.deepEqual(run([]).pinMissing, [pin]);
});

test('real subtitle route checks pinned files and final slots before bounded AI retries and alerts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const express = require('express');
  t.mock.method(express.application, 'listen', () => ({}));
  t.mock.method(global, 'fetch', async () => ({ ok: false }));
  const get = settings.get.bind(settings);
  let enabled = true;
  const cases = new Map();
  const persisted = new Map();
  const writes = [], events = [], verified = [];
  t.mock.method(settings, 'get', key => key === 'show_ai_always' ? enabled : get(key));
  t.mock.method(ara, 'getArabicSubsForCorrection', async () => ({ srt: [], ass: [], correctorSrt: [] }));
  t.mock.method(require('../../sources/subdl'), 'getSubDL', async ({ imdbId, season, episode }) => {
    const f = cases.get([imdbId, season, episode].join(':'));
    if (!f) return [];
    f.searches++;
    return f.sources(f.searches);
  });
  t.mock.method(require('../../sources/subsource'), 'getSubSource', async () => []);
  t.mock.method(require('../../sources/hebHindi'), 'getHebHindiSubs', async () => []);
  t.mock.method(require('../../core/core').prefetch, 'alternateEpisodeListId', async () => null);
  t.mock.method(aiSourcePins, 'forSeries', async id => cases.get(id)?.pins || []);
  t.mock.method(aiSourcePins, 'changedSince', async () => false);
  t.mock.method(aiSourcePins, 'remove', async () => assert.fail('a missing AI pin was removed'));
  t.mock.method(sourcePins, 'remove', async () => assert.fail('ARA pin was changed'));
  t.mock.method(notify, 'aiMissingPin', async event => { events.push(event); });
  t.mock.method(db, 'loadDoc', async () => null);
  t.mock.method(db, 'saveDoc', async () => true);
  t.mock.method(db, 'loadList', async (key, hash) => {
    if (hash === 'ai-slots') {
      const f = cases.get(key.split(':').slice(1,4).join(':'));
      return persisted.get(key) || (f?.rejected
        ? { pool: [], slots: [], rejected: [f.url], repairs: [] } : null);
    }
    if (cases.get(key)?.stale) return cases.get(key).stale;
    return null;
  });
  t.mock.method(db, 'saveList', async (key, hash, _id, value) => {
    if (hash === 'ai-slots') persisted.set(key, structuredClone(value));
    else writes.push([key, value]);
    return true;
  });
  const englishFallbacks = f => Array.from({ length: 8 }, (_, i) =>
    ({ url: 'https://dl.subdl.com/subtitle/' + f.id.split(':')[0] + '-fallback-' + i + '.srt',
       lang: 'eng', name: fallbackName + ' ' + i, _site: 'subdl' }));
  t.mock.method(axios, 'get', async (url, options) => {
    const f = [...cases.values()].find(x => url.includes(x.id) || url.includes(x.id.split(':')[0] + '-pin'));
    if (options?.responseType === 'arraybuffer') {
      assert.ok(f, 'only the matched pinned files should be downloaded for validation: ' + url);
      f.downloads++;
      verified.push(url);
      if (f.httpError) throw Error('fixture: broken download');
      return { status: 200, data: Buffer.from(f.payload(f.downloads)) };
    }
    if (/opensubtitles-v3/.test(url)) return { data: { subtitles: f?.fallback || [] } };
    return { data: {} };
  });

  const app = require('../../index');
  const route = app._router.stack.find(s => [s.route?.path].flat().includes('/subtitles/:type/:reqId(*)')).route.stack[0].handle;
  let number = 0;
  function fixture({ ext = 'srt', initially = true, payload = () => ext === 'ass' ? ass : srt,
    recoveredAt = Infinity, rejected = false, httpError = false, stale = false, pinned = true } = {}) {
    const imdb = 'tt8234' + String(++number).padStart(3, '0');
    const id = imdb + ':1:2';
    const url = 'https://dl.subdl.com/subtitle/' + imdb + '-pin.' + ext;
    const item = { url, name: release, lang: 'eng', _site: 'subdl', format: ext };
    const f = { id, url, item, payload, rejected, httpError, downloads: 0, searches: 0,
      pins: pinned ? [{ kind: ext, track: 1, site: 'subdl', lang: 'eng', name: release, revision: imdb }] : [],
      sources: n => (initially || n >= recoveredAt) ? [item] : [] };
    cases.set(id, f);
    // Keep the initial SubDL lookup in the same path as a real short English pool.
    f.fallback = englishFallbacks(f);
    if (stale) f.stale = { v: 1, aiAlways: true, aiPinMeta: true, savedAt: Date.now(), finalTargetId: id, subs: [
      { id: 'nuvio-ai-srt-1', source: 'subdl', rel: release, player: {sourceLang:'eng'}, lang: 'ara',
        path: '/stream-ai.srt?' + new URLSearchParams({ id, url, track: '1' }) }
    ] };
    return f;
  }
  async function request(f, query = { bgq: '1', manual: '1' }) {
    const res = { set(){}, setHeader(){}, json(value){this.body=value;return value;} };
    await route({ params: { type: 'series', reqId: f.id + '.json' }, headers:{host:'nuvio.test'}, query }, res);
    assert.ok(res.body?.subtitles, 'route returned a subtitle list');
    return res.body.subtitles;
  }
  async function start(f, query) {
    const result = request(f, query);
    // Legacy OpenSubtitles spaces its two agents by one second on each lookup.
    await turn();
    t.mock.timers.tick(1000); await turn();
    t.mock.timers.tick(1000); await turn();
    return { result };
  }
  const missingFor = f => events.filter(event => event.id === f.id);

  const available = fixture();
  const good = await (await start(available)).result;
  assert.ok(good.some(x => x.sourcePinned && aiSource(x) === available.url));
  assert.equal(available.searches, 1);
  assert.equal(available.downloads, 1);
  assert.equal(missingFor(available).length, 0);

  for (const f of [fixture({ initially: false }), fixture({ httpError: true }), fixture({rejected: true, stale: true})]) {
    const { result: pending } = await start(f);
    assert.equal(f.searches, 1);
    t.mock.timers.tick(9999); await turn();
    assert.equal(f.searches, 1);
    assert.equal(missingFor(f).length, 0);
    t.mock.timers.tick(1); await turn();
    assert.equal(f.searches, 2);
    assert.equal(missingFor(f).length, 0);
    t.mock.timers.tick(19999); await turn();
    assert.equal(f.searches, 2);
    t.mock.timers.tick(1);
    const tracks = await pending;
    assert.equal(f.searches, 3);
    assert.ok(tracks.some(x => x.id.startsWith('nuvio-ai-srt')));
    assert.ok(!tracks.some(x => aiSource(x) === f.url || x.sourcePinned));
    assert.equal(missingFor(f).length, 1);
    assert.equal(missingFor(f)[0].pin.name, release);
    assert.ok(!writes.some(([id]) => id === f.id), 'a list without its pin must not become a saved hit');
    if (f.rejected) assert.equal(f.downloads, 0, 'do not fetch a previously rejected URL');
    if (f.httpError) assert.equal(f.downloads, 3, 'validate even when the provider keeps returning a broken link');
    assert.equal(f.pins.length, 1);
  }

  const recovered = fixture({ ext:'ass', initially:false, recoveredAt:2 });
  const { result: recoveredRequest } = await start(recovered, { bgq:'1', batch:'1' });
  t.mock.timers.tick(10000);
  const recoveredTracks = await recoveredRequest;
  const pinnedAss = recoveredTracks.find(x => x.sourcePinned && aiSource(x) === recovered.url);
  assert.ok(pinnedAss);
  assert.equal(new URL(pinnedAss.url).searchParams.get('track'), '7');
  assert.equal(recovered.searches, 2);
  assert.equal(missingFor(recovered).length, 0);

  const sameLink = fixture({ payload: n => n === 1 ? '<html>broken</html>' : srt });
  const { result: sameLinkRequest } = await start(sameLink, { prefetch:'1' });
  t.mock.timers.tick(10000);
  assert.ok((await sameLinkRequest).some(x => x.sourcePinned && aiSource(x) === sameLink.url));
  assert.equal(sameLink.downloads, 2, 'check the new payload rather than cached invalid bytes');
  assert.equal(missingFor(sameLink).length, 0);

  const disabled = fixture({ initially:false });
  enabled = false;
  const off = await (await start(disabled)).result;
  assert.ok(off.some(x => x.id.startsWith('nuvio-ai-srt')), 'the native no-Arabic fallback is unchanged');
  assert.ok(!off.some(x => x.sourcePinned));
  assert.equal(disabled.searches, 1);
  assert.equal(disabled.downloads, 0);
  assert.equal(missingFor(disabled).length, 0);
  assert.ok(verified.includes(available.url));
});

test('priority AI retry uses ARA wait policy even when the ordinary budget has run out', async () => {
  const { createPinRetry } = require('../../core/core-support').aiPinRetry;
  const waits = [];
  const find = createPinRetry({ waits:[10000,20000], cooldown:1800000, budget:60000,
    now: () => 65000, sleep: async ms => waits.push(ms) });
  const pin = { kind: 'ass' };
  let calls = 0;
  const search = async () => { calls++; throw Error('provider failed'); };
  await find('ordinary', [pin], search, () => false, { start: 0 });
  assert.equal(calls, 0);
  await find('priority', [pin], search, () => false, { start: 0, priority: true });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [10000,20000]);
});

test('Hebrew and Hindi pin retries search the exact provider, not the cached general list', async t => {
  const { getHebHindiPinSources } = require('../../sources/hebHindi');
  const calls = [];
  const args = { type: 'series', targetId: 'tt8234100:1:2' };
  t.mock.method(axios, 'get', async url => {
    calls.push(url);
    return { data: { subtitles: [
      { url: 'https://dl.subdl.com/subtitle/heb.srt', lang: 'heb', name: 'Hebrew release' },
      { url: 'https://dl.subdl.com/subtitle/hin.srt', lang: 'hin', name: 'Hindi release' }
    ] } };
  });
  const readOs = async () => assert.fail('unrelated OpenSubtitles search');
  const hits = await getHebHindiPinSources(args, 'wizdom', 'heb', readOs);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /wizdom/);
  assert.deepEqual(hits.map(({lang,_source,fileName}) => [lang,_source,fileName]), [['heb','wizdom','Hebrew release']]);
  const hindi = await getHebHindiPinSources(args, 'opensubtitles', 'hin', async () =>
    [{ url: 'https://dl.subdl.com/subtitle/hin.srt', lang: 'hin', name: 'Hindi release' }]);
  assert.equal(calls.length, 1);
  assert.equal(hindi[0]._source, 'opensubtitles');
  assert.equal(hindi[0].lang, 'hin');
});
