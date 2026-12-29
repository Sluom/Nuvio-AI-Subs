'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

process.env.TELEGRAM_BOT_TOKEN = 'test-fixture';
process.env.TELEGRAM_CHAT_ID = '123';
const express = require('express');
express.application.listen = () => ({});
const sent = [];
axios.post = async (endpoint, body) => {
  sent.push({ ...body, method: endpoint.split('/').at(-1) });
  return { data: { ok: true, result: { message_id: 5 } } };
};
axios.get = async () => ({ status: 200, data: { meta: { name: 'The Wire', videos: [] }, subtitles: [] } });

const { database: db, sourcePins, aiSourcePins, settings } = require('../../core/core');

// In-memory replacement of the srcpins collection.
const stored = new Map();
db.loadSrcPins = async id => ({ ok: true, value: stored.has(id) ? structuredClone(stored.get(id)) : null, at: 1 });
db.saveSrcPins = async (id, value) => { stored.set(id, structuredClone(value)); return true; };
db.deleteSrcPins = async id => { stored.delete(id); return true; };
db.listSrcPins = async () => ({ ok: true, rows: [...stored].map(([imdb, value]) => ({ imdb, value: structuredClone(value) })) });
const docs = new Map();
db.loadDoc = async (ns, key) => docs.get(ns + ':' + key) || null;
db.saveDoc = async (ns, key, value) => { docs.set(ns + ':' + key, value); return true; };

let nextImdb = 100000;
const series = () => 'tt' + (++nextImdb);
const packUrl = pack => 'https://dl.subdl.com/subtitle/' + pack + '.zip';
const pin = (pack, extra = {}) => ({ kind: 'srt', track: 1, site: 'subdl', pack, name: 'Rel.' + pack, title: 'The Wire', ...extra });
const packs = list => list.map(p => p.pack);
const rows = () => sent.at(-1).reply_markup.inline_keyboard;

test('a season pin wins in its season only and an all-season pin never removes it', async () => {
  const id = series();
  assert.equal((await sourcePins.add(id, pin('100-1', { season: 1 }), { moveToFirst: true })).ok, true);
  assert.equal((await sourcePins.add(id, pin('200-2'), { moveToFirst: true })).ok, true);
  assert.equal((await sourcePins.allFor(id)).length, 2);
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':1:5')), ['100-1']);
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':2:1')), ['200-2']);
  assert.deepEqual(packs(await sourcePins.forSeries(id, '1')), ['100-1']);
  assert.deepEqual(packs(await sourcePins.forSeries(id)), ['200-2']);
  assert.deepEqual(packs(sourcePins.peek(id + ':1:2')), ['100-1']);
});

test('each season can hold its own pack and unpinned seasons search normally', async () => {
  const id = series();
  for (const [season, pack] of [[1, '100-1'], [2, '200-2'], [3, '300-3']]) {
    assert.equal((await sourcePins.add(id, pin(pack, { season }), { moveToFirst: true })).ok, true);
  }
  for (const [season, pack] of [[1, '100-1'], [2, '200-2'], [3, '300-3']]) {
    assert.deepEqual(packs(await sourcePins.forSeries(id + ':' + season + ':1')), [pack]);
  }
  assert.deepEqual(await sourcePins.forSeries(id + ':4:1'), []);
});

test('the season override is per format and the same slot may be pinned in several scopes', async () => {
  const id = series();
  await sourcePins.add(id, pin('200-2'));
  await sourcePins.add(id, pin('900-9', { kind: 'ass' }));
  await sourcePins.add(id, pin('100-1', { season: 1 }));
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':1:1')).sort(), ['100-1', '900-9']);
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':2:1')).sort(), ['200-2', '900-9']);
});

test('remove takes the exact scope named by its token', async () => {
  const id = series();
  await sourcePins.add(id, pin('200-2'));
  await sourcePins.add(id, pin('100-1', { season: 1 }));
  const [seasonPin] = await sourcePins.forSeries(id + ':1:1');
  assert.equal((await sourcePins.remove(id, 's', 1, sourcePins.tokenOf(seasonPin))).ok, true);
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':1:1')), ['200-2']);
  assert.equal((await sourcePins.remove(id, 's', 1, sourcePins.tokenOf(seasonPin))).reason, 'changed');
});

test('the limit of eight pins counts each scope on its own', async () => {
  const id = series();
  for (const season of [undefined, 1, 2]) {
    for (const kind of ['srt', 'ass']) for (let track = 1; track <= 4; track++) {
      const r = await sourcePins.add(id, pin((season ?? 0) + kind.length + '0' + track + '-' + track + (kind === 'ass' ? 1 : 2),
        { kind, track, ...(season === undefined ? {} : { season }) }));
      assert.equal(r.ok, true, season + ' ' + kind + ' ' + track + ' ' + r.reason);
    }
  }
  assert.equal((await sourcePins.allFor(id)).length, 24);
});

test('a pin saved before season pins still covers every season', async () => {
  const id = series();
  stored.set(id, { pins: [{ kind: 'srt', track: 1, site: 'subdl', pack: '555-5', name: 'Old', title: '', at: '2026-01-01T00:00:00.000Z', revision: 'aa' }] });
  for (const season of [1, 7]) assert.deepEqual(packs(await sourcePins.forSeries(id + ':' + season + ':1')), ['555-5']);
  assert.equal(await sourcePins.hasSeasonPins(id), false);
});

test('AI pins use the same season rules', async () => {
  const id = series();
  await aiSourcePins.add(id, pin('200-2', { lang: 'eng' }));
  await aiSourcePins.add(id, pin('100-1', { lang: 'eng', season: 1 }));
  assert.deepEqual(packs(await aiSourcePins.forSeries(id + ':1:1')), ['100-1']);
  assert.deepEqual(packs(await aiSourcePins.forSeries(id + ':2:1')), ['200-2']);
});

test('search and background place each season pin first, with nothing left missing', async t => {
  const id = series();
  // Every season search returns the three packs, in the site's own order.
  const all = ['300-3', '200-2', '100-1'];
  const items = all.map(pack => ({ url: packUrl(pack), fileName: 'Rel.' + pack, lang: 'ara' }));
  t.mock.method(require('../../sources/subdl'), 'getSubDL', async () => items.map(x => ({ ...x })));
  for (const [module, method] of [['subsource', 'getSubSource'], ['oscom', 'getOsCom'], ['wyzie', 'getWyzieAss']]) {
    t.mock.method(require('../../sources/' + module), method, async () => []);
  }
  t.mock.method(require('../../ai/ai').shared, 'fetchAndExtractSub', async url => Array.from({ length: 30 }, (_, i) =>
    (i + 1) + '\n00:00:' + String(i).padStart(2, '0') + ',000 --> 00:00:' + String(i + 1).padStart(2, '0') + ',000\n' +
    'قالت ليلى إنها هنا ' + 'ثم '.repeat(all.findIndex(p => url.includes(p)) + 1) + 'رحلت.').join('\n\n'));
  const { getArabicSubsForCorrection } = require('../../sources/araFetch');
  // The same steps the user takes: season 1 first, then one pack for every other season.
  await sourcePins.add(id, pin('100-1', { season: 1 }), { moveToFirst: true });
  await sourcePins.add(id, pin('200-2'), { moveToFirst: true });
  const first = async (season, episode, priorityPins) => {
    const v = await getArabicSubsForCorrection({ imdbId: id, season: String(season), episode: String(episode), type: 'series',
      subdlKey: 'fixture', isPrefetch: priorityPins, priorityPins, noCache: true });
    assert.deepEqual(v.pinMissing, [], 'season ' + season);
    return sourcePins.packOf(v.correctorSrt[0].url);
  };
  for (const priorityPins of [false, true]) {
    assert.equal(await first(1, 1, priorityPins), '100-1');
    assert.equal(await first(1, 9, priorityPins), '100-1');
    assert.equal(await first(2, 1, priorityPins), '200-2');
    assert.equal(await first(5, 3, priorityPins), '200-2');
  }
  // Separate packs for separate seasons.
  await sourcePins.add(id, pin('300-3', { season: 3 }), { moveToFirst: true });
  assert.equal(await first(3, 2, true), '300-3');
  assert.equal(await first(4, 2, true), '200-2');
  assert.equal(await first(1, 2, true), '100-1');
});

test('the notification button asks for the scope, then /pin lists and cancels each one', async () => {
  const id = series(), episode = id + ':1:1', next = id + ':2:1';
  stored.clear();
  const bot = require('../../telegram/tgbot');
  const { TRACKS_TAG } = require('../../ai/corrector');
  for (const [target, pack] of [[episode, '100-1'], [next, '200-2']]) {
    docs.set('job:corr_pins_' + target + TRACKS_TAG, { srt: [{ url: packUrl(pack), _site: 'subdl', name: 'Rel.' + pack }], ass: [] });
  }
  let markup = { inline_keyboard: [[{ text: 'dl', callback_data: 'dl:s:1:' + episode }], [{ text: 'pin', callback_data: 'pn:s:1:' + episode }]] };
  const press = async data => {
    sent.length = 0;
    await bot._t.handleUpdate({ callback_query: { id: 'c', data, message: { chat: { id: 123 }, message_id: 5, reply_markup: markup } } });
    const edit = sent.filter(m => m.method === 'editMessageReplyMarkup').at(-1);
    if (edit) markup = edit.reply_markup;
    return markup.inline_keyboard.map(r => r.map(b => b.callback_data));
  };
  assert.deepEqual(await press('pn:s:1:' + episode), [['dl:s:1:' + episode], ['ps:s:1:' + episode, 'pe:s:1:' + episode], ['pb:s:1:' + episode]]);
  assert.equal(stored.has(id), false, 'nothing is pinned before the choice');
  assert.deepEqual(await press('pb:s:1:' + episode), [['dl:s:1:' + episode], ['pn:s:1:' + episode]]);
  await press('pn:s:1:' + episode);
  const after = await press('ps:s:1:' + episode);
  assert.equal(after.length, 2);
  assert.match(after[1][0], /^pu:s:1:/);
  assert.equal(stored.get(id).pins[0].season, 1);
  assert.match(markup.inline_keyboard[1][0].text, /موسم 1/);

  markup = { inline_keyboard: [[{ text: 'pin', callback_data: 'pn:s:1:' + next }]] };
  await press('pn:s:1:' + next);
  await press('pe:s:1:' + next);
  assert.deepEqual(stored.get(id).pins.map(p => [p.pack, p.season]), [['200-2', undefined], ['100-1', 1]]);

  sent.length = 0;
  await bot._t.handleUpdate({ message: { chat: { id: 123 }, text: '/pin', message_id: 9 } });
  const list = sent.find(m => m.method === 'sendMessage' && m.reply_markup);
  const mine = list.reply_markup.inline_keyboard.flat().filter(b => b.callback_data.startsWith('pd:' + id));
  assert.equal(mine.length, 2);
  assert.match(list.text, /كل المواسم/);
  assert.match(list.text, /الموسم 1/);
  assert.ok(mine.every(b => Buffer.byteLength(b.callback_data) <= 64));
  const seasonButton = mine.find(b => /م1\)/.test(b.text));
  await bot._t.handleUpdate({ callback_query: { id: 'd', data: seasonButton.callback_data, message: { chat: { id: 123 }, message_id: 6 } } });
  assert.deepEqual(stored.get(id).pins.map(p => p.pack), ['200-2']);
});

test('/pin pages through more than twenty pins', () => {
  const { pins } = require('../../telegram/tgnotify');
  const list = [{ imdb: 'tt1', pins: Array.from({ length: 45 }, (_, i) => ({ ...pin(i + 1 + '-1'), season: i, at: 'x', revision: String(i) })) }];
  const first = pins.listView(list), last = pins.listView(list, 2);
  const data = view => view.markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(data(first).includes('pl:1'));
  assert.ok(data(last).includes('pl:1') && !data(last).includes('pl:3'));
  assert.equal(data(last).filter(d => d.startsWith('pd:')).length, 5);
  assert.ok(first.text.length <= 4096, String(first.text.length));
});

test('/pin pages stay under the message limit with long names', () => {
  const { pins } = require('../../telegram/tgnotify');
  const list = [{ imdb: 'tt1234567', pins: Array.from({ length: 30 }, (_, i) => ({ ...pin(i + 1 + '-1'),
    title: 'T'.repeat(80), name: 'N'.repeat(200), season: i, at: 'x', revision: String(i) })) }];
  let cancel = 0, page = 0;
  for (;;) {
    const view = pins.listView(list, page);
    const data = view.markup.inline_keyboard.flat().map(b => b.callback_data);
    assert.ok(view.text.length <= 4096, String(view.text.length));
    cancel += data.filter(d => d.startsWith('pd:')).length;
    if (!data.includes('pl:' + (page + 1))) break;
    page++;
  }
  assert.equal(cancel, 30);
});

test('the purge buttons still reach their own handler', async () => {
  const bot = require('../../telegram/tgbot');
  sent.length = 0;
  await bot._t.handleUpdate({ callback_query: { id: 'x', data: 'pg:n', message: { chat: { id: 123 }, message_id: 5 } } });
  assert.ok(sent.length > 0, 'the purge cancel button must be answered');
});

test('a remapped episode keeps the pins of its original season', async () => {
  const id = series();
  await sourcePins.add(id, pin('100-1', { season: 1 }));
  await sourcePins.add(id, pin('300-3', { season: 3 }));
  sourcePins.noteRemap(id + ':1:53', id + ':3:5');
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':1:53')), ['300-3']);
  assert.equal(aiSourcePins.seasonOf(id + ':1:53'), 3);
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':1:2')), ['100-1']);
  // After a restart the season is read back from the database.
  docs.set('job:pin_season_' + id + ':1:54', { season: 3 });
  assert.deepEqual(packs(await sourcePins.forSeries(id + ':1:54')), ['300-3']);
});

test('/best asks for the scope and keeps the other scope when pinning', async () => {
  const id = series();
  const { createBestMenu } = require('../../telegram/tgnotify');
  const edits = [], answers = [];
  const track = (n, pack) => ({ ext: 'srt', track: n, site: 'subdl', source: 'subdl', name: 'Rel.' + pack, url: packUrl(pack) });
  let season = 1;
  const menu = createBestMenu({
    tg: async () => ({ message_id: 7 }), rtl: t => t, latin: t => t, loadCtx: async () => {}, getCtx: () => ({ rawConfig: '{}' }),
    withTimeout: p => p, fetchTracks: async () => [track(1, season + '00-1'), track(2, season + '00-2')], MAX_TRACK: 4,
    editMsg: async (_msg, text, markup) => edits.push({ text, markup }), logErr: (label, e) => { throw e || new Error(label); },
    answerCb: async (_cq, text) => answers.push(text || ''),
    search: { BEST_DURATION_MS: 1000, evaluateBestTracks: async session =>
      [{ ext: 'srt', entries: session.tracks.map(t => ({ track: t, score: 90, base: 90, additional: [] })) }] }
  });
  const open = async () => {
    await menu.askBest(123);
    const session = menu.current();
    await menu.showBestTracks(session, { imdb: id, season, episode: 1, targetId: id + ':' + season + ':1' }, 'The Wire', 'series');
    return session;
  };
  const press = (session, op, arg) => menu.onBestCallback({ data: [op, session.token, arg].join(':'), message: { chat: { id: 123 }, message_id: 7 } });
  const settle = () => new Promise(setImmediate);
  let session = await open();
  await press(session, 'br'); await settle(); await settle();
  await press(session, 'bp', 'srt-1');
  assert.equal(stored.has(id), false);
  const buttons = edits.at(-1).markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.deepEqual(buttons.map(d => d.split(':')[0]), ['bps', 'bpg', 'bpx']);
  assert.ok(buttons.every(d => Buffer.byteLength(d) <= 64));
  await press(session, 'bpx', 'srt-1');
  assert.equal(stored.has(id), false);
  await press(session, 'bp', 'srt-1');
  await press(session, 'bps', 'srt-1');
  assert.deepEqual(stored.get(id).pins.map(p => [p.pack, p.season]), [['100-1', 1]]);

  season = 2;
  session = await open();
  await press(session, 'br'); await settle(); await settle();
  await press(session, 'bp', 'srt-2');
  await press(session, 'bpg', 'srt-2');
  assert.deepEqual(stored.get(id).pins.map(p => [p.pack, p.season]), [['200-2', undefined], ['100-1', 1]]);

  // Replacing the season pin asks first and stays in the same scope.
  season = 1;
  session = await open();
  await press(session, 'br'); await settle(); await settle();
  await press(session, 'bp', 'srt-2');
  await press(session, 'bps', 'srt-2');
  assert.match(edits.at(-1).text, /للموسم 1/);
  await press(session, 'bc', session.confirm.token);
  assert.deepEqual(stored.get(id).pins.map(p => [p.pack, p.season]), [['200-2', undefined], ['100-2', 1]]);

  // Pinning for all seasons while this season has its own pin says which one wins.
  answers.length = 0;
  await press(session, 'bp', 'srt-1');
  await press(session, 'bpg', 'srt-1');
  if (session.confirm) await press(session, 'bc', session.confirm.token);
  assert.ok(answers.some(a => /يبقى هو الغالب/.test(a)), answers.join(' | '));
});

test('a batch follows the pin of each season it reaches', async () => {
  const bot = require('../../telegram/tgbot');
  const id = series();
  await sourcePins.add(id, pin('100-1', { season: 1 }));
  await sourcePins.add(id, pin('200-2'));
  const track = (n, pack, pinned) => ({ ext: 'srt', track: n, ai: false, source: 'subdl', name: 'Rel.' + pack, url: packUrl(pack), pinned });
  // Season 2: the pinned pack is not on the batch's track number.
  const list = [track(1, '900-9', false), track(2, '200-2', true)];
  const started = { site: 'subdl', pack: '100-1', name: 'Rel.100-1', strictPack: true };
  const effective = sourcePins.firstSlots(await sourcePins.forSeries(id + ':2:1'));
  assert.equal(bot._t.pickBatchTrack(list, 'srt', 1, effective, false).t.track, 2);
  // Starting from the second all-season pin keeps following it.
  const two = series();
  await sourcePins.add(two, pin('100-1'));
  await sourcePins.add(two, pin('200-2', { track: 2 }));
  await sourcePins.add(two, pin('900-9', { season: 9 }));
  const h = [];
  const own = { site: 'subdl', pack: '200-2', name: 'Rel.200-2', strictPack: true };
  h.push(await bot._t.batchPinFor({ pin: own, ai: false, ext: 'srt' }, two + ':1:2'));
  assert.equal(bot._t.pickBatchTrack([track(1, '100-1', true), track(2, '200-2', true)], 'srt', 2, h[0], false).t.track, 2);
  const extended = { site: 'subdl-extended', pack: 'x', name: 'x', strictPack: true };
  assert.equal(await bot._t.batchPinFor({ pin: extended, ai: false, ext: 'srt' }, two + ':1:2'), extended);
  // Without season pins the batch keeps the earlier rule: the same track number.
  assert.equal(bot._t.pickBatchTrack(list, 'srt', 1, started, false).t.track, 1);
});
