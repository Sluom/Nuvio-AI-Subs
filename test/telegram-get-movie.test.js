'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { database, externalTracks, settings } = require('../core/core');
const { notify } = require('../telegram/tgnotify');
const { downloads, packs } = require('../telegram/tglibrary');
const { _t: { parseRequest } } = require('../telegram/tgbot');

const movieId = 'tt0993846';
const seriesId = 'tt0306414';
const episodeId = seriesId + ':1:2';
const formats = ['ara-srt', 'ara-ass', 'ai-srt', 'ai-ass', 'raw-srt', 'raw-ass'];
const example = Buffer.from('اختبار');
let nextChat = 800;

function fixture(t) {
  const chat = ++nextChat;
  const messages = [], requests = [], metaCalls = [], titles = [], docs = [];
  const errors = [];
  let searches = 0;
  const getMeta = async id => {
    metaCalls.push(id);
    return id === seriesId ? { all: new Map([[1, 12]]), title: 'Lost' } : null;
  };
  t.mock.method(externalTracks, 'list', async () => []);
  t.mock.method(database, 'aiJobsByEpisode', async () => []);
  t.mock.method(database, 'savedListsForEpisodes', async () => []);
  t.mock.method(settings, 'get', () => true);
  t.mock.method(notify, 'titleOf', async (id, type) => {
    titles.push([id, type]);
    return type === 'movie' ? 'The Wolf of Wall Street' : 'Lost';
  });
  t.mock.method(notify, 'describeEpisode', async () => null);
  t.mock.method(globalThis, 'fetch', async (url, opt) => {
    assert.match(url, /\/sendDocument$/);
    const file = opt.body.get('document');
    docs.push({ name: file.name, text: await file.text() });
    return { ok: true };
  });
  t.mock.method(axios, 'get', async url => {
    const u = new URL(url);
    requests.push(u.pathname + u.search);
    if (u.pathname.startsWith('/subtitles/')) {
      return { status: 200, data: { subtitles: formats.map(key => {
        const [kind, ext] = key.split('-');
        return { id: key, site: 'subdl', ready: true, url: 'https://example.invalid/stream-' + kind + '.' + ext + '?track=' + (key === 'ai-ass' ? 7 : 1) };
      }) } };
    }
    assert.match(u.pathname, /^\/stream-(ara|ai|raw)\.(srt|ass)$/);
    return { status: 200, headers: { 'content-disposition': 'attachment; filename="Trans-Track.srt"' }, data: example };
  });
  downloads.init({
    getMeta, parseRequest, cinemetaSearch: async () => { searches++; return []; },
    getCtx: () => ({ rawConfig: '', host: 'example.invalid', proto: 'https' }),
    loadLast: async () => null, loadCtx: async () => null, idsOf: async id => [id],
    tg: async (method, body) => { messages.push({ method, ...body }); return { message_id: messages.length }; },
    answerCb: async () => {}, scrub: s => s, logErr: (...args) => errors.push(args),
  });
  const callback = data => ({ data, message: { chat: { id: chat }, message_id: messages.length } });
  return {
    messages, metaCalls, titles, requests, docs, searches: () => searches,
    async open() {
      await downloads.onGetCmd(chat, '');
      const buttons = messages.at(-1).reply_markup.inline_keyboard.flat();
      assert.deepEqual(buttons.map(b => b.text), ['📦 تحميل بكج مسلسل', '📥 تحميل حلقات/أفلام']);
      await packs.callback(callback(buttons[1].callback_data));
      assert.match(messages.at(-1).text, /tt0993846/);
      assert.match(messages.at(-1).text, /tt0306414:1:2/);
      assert.match(messages.at(-1).text, /اسم ملف الفيديو/);
    },
    send: text => packs.input(chat, text),
    tracks: () => messages.findLast(m => m.reply_markup?.inline_keyboard.flat().some(b => b.callback_data.startsWith('gt:')))
      ?.reply_markup.inline_keyboard.flat().filter(b => /:\d+$/.test(b.callback_data)),
    async download(track) {
      await downloads.onGetCallback(callback(track.callback_data));
      assert.deepEqual(errors, []);
    },
  };
}

test('Telegram /get session lists and downloads all existing track groups for a bare movie ID', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send(movieId), true);
  assert.deepEqual(f.metaCalls, [movieId]);
  assert.deepEqual(f.titles, [[movieId, 'movie']]);
  assert.deepEqual(f.requests, ['/subtitles/movie/' + movieId + '.json?bgq=1&download=1']);
  assert.equal(f.searches(), 0);
  const tracks = f.tracks();
  assert.equal(tracks.length, 6);
  for (const button of tracks) await f.download(button);
  assert.deepEqual(f.docs.map(d => d.name), formats.map(key => 'The.Wolf.of.Wall.Street.subdl.' + key.split('-')[1]));
});

test('Telegram /get session keeps the full episode ID route and downloads the selected track', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send(episodeId), true);
  assert.deepEqual(f.metaCalls, []);
  assert.deepEqual(f.titles, [[episodeId, 'series']]);
  assert.deepEqual(f.requests, ['/subtitles/series/' + episodeId + '.json?bgq=1&download=1']);
  await f.download(f.tracks()[0]);
  assert.deepEqual(f.docs, [{ name: 'Lost.S01E02.subdl.srt', text: 'اختبار' }]);
});

test('bare series ID in the download session asks for season and episode without fetching tracks', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send(seriesId), true);
  assert.match(f.messages.at(-1).text, /مع الموسم والحلقة/);
  assert.deepEqual(f.requests, []);
  assert.equal(await f.send(episodeId), true);
  assert.deepEqual(f.metaCalls, [seriesId]);
  assert.equal(f.tracks().length, 6);
});

test('a film filename is matched exactly after the user provides its IMDb ID', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send('ذئب وول ستريت.2013.mkv'), true);
  assert.match(f.messages.at(-1).text, /معرّف الفيلم/);
  assert.deepEqual(f.requests, []);
  assert.equal(f.searches(), 0);
  assert.equal(await f.send(movieId), true);
  await f.download(f.tracks()[1]);
  assert.deepEqual(f.docs, [{ name: 'ذئب وول ستريت.2013.ass', text: 'اختبار' }]);
});
