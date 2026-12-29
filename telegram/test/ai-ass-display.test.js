'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const axios = require('axios');
const { displayTrackNumber, fromPath } = require('../../core/core-support').aiJobs;
const { database: db, settings, aiSourcePins, prefetch } = require('../../core/core');

const episode = 'tt9201901:1:1';
const url = 'https://dl.subdl.com/subtitle/fiction.zip';
const route = (track, id = episode, kind = 'ai', ext = 'ass') =>
  '/stream-' + kind + '.' + ext + '?' + new URLSearchParams({ id, track, url });
const settle = () => new Promise(setImmediate);
const stripped = t => t.replace(/[\u200f\u2066\u2069]/g, '');
let bot, notify, downloads;

function harness(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-09T12:00:00Z') });
  const sent = [], requests = [], docs = new Map(), pinActions = [];
  let pins = [];
  t.mock.method(db, 'loadDoc', async (ns, key) => docs.get(ns + ':' + key) || null);
  t.mock.method(db, 'saveDoc', async (ns, key, value) => { docs.set(ns + ':' + key, value); return true; });
  t.mock.method(settings, 'get', key => key === 'show_ai_always');
  t.mock.method(aiSourcePins, 'forSeries', async () => pins);
  t.mock.method(aiSourcePins, 'allFor', async () => pins);
  t.mock.method(aiSourcePins, 'statusFor', () => ({ state: 'none' }));
  t.mock.method(aiSourcePins, 'add', async (_id, pin) => {
    pins.push(pin);
    pinActions.push(['add', pin.track]);
    return { ok: true, pin };
  });
  t.mock.method(aiSourcePins, 'remove', async (_id, _ext, n) => {
    pinActions.push(['remove', n]);
    pins = pins.filter(pin => pin.track !== n);
    return { ok: true };
  });
  t.mock.method(axios, 'post', async (endpoint, body) => {
    assert.match(endpoint, /api\.telegram\.org\/bottest-fixture\//);
    sent.push({ ...body, method: endpoint.split('/').at(-1) });
    return { data: { ok: true, result: { message_id: 5 } } };
  });
  let candidates = [];
  t.mock.method(axios, 'get', async input => {
    if (input.includes('/stream-ai.')) {
      requests.push(new URL(input));
      return { status: 200, headers: { 'content-disposition': 'attachment; filename=Trans-Track8-ASS.ass' }, data: 'fake saved subtitle' };
    }
    if (input.includes('/subtitles/')) return { status: 200, data: { subtitles: candidates } };
    return { data: { meta: { name: 'Fiction', videos: Array.from({ length: 10 }, (_, i) => ({ season: 1, episode: i + 1 })) } } };
  });
  if (!bot) {
    const oldToken = process.env.TELEGRAM_BOT_TOKEN;
    const oldChat = process.env.TELEGRAM_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = 'test-fixture';
    process.env.TELEGRAM_CHAT_ID = '123';
    try {
      notify = require('../../telegram/tgnotify').notify;
      downloads = require('../../telegram/tglibrary').downloads;
      bot = require('../../telegram/tgbot');
    } finally {
      if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = oldToken;
      if (oldChat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = oldChat;
    }
  }
  bot.noteContext({ params: { config: '{}' }, query: {}, headers: { host: 'localhost' } });
  return { sent, requests, docs, pinActions, list: subs => { candidates = subs; } };
}

const sub = (track, id = episode, kind = 'ai', ext = 'ass') =>
  ({ url: 'https://example.test' + route(track, id, kind, ext), id: 'fixture-' + track,
    sourceLang: 'eng', site: 'subdl', displayNumber: track, ready: true });

test('ASS selection and /get translate all four labels but leave routes, button indices, SRT and ARA alone', async t => {
  const h = harness(t);
  const internal = [7, 8, 9, 10];
  const fixtures = [...internal.map(n => sub(n)), sub(4, episode, 'ara'), sub(4, episode, 'ai', 'srt')];
  h.list(fixtures);
  const tracks = await bot._t.fetchTracks('series', episode, undefined, false, 'manual');
  const ass = tracks.filter(t => t.ai && t.ext === 'ass');
  assert.deepEqual(ass.map(t => t.track), internal);
  assert.deepEqual(ass.map(t => t.displayNumber), [1, 2, 3, 4]);
  assert.deepEqual(ass.map(t => fromPath(t.path).track), internal);
  const rows = bot._t.trackRows('1234abcd', { tracks, targetId: episode }).flat();
  ass.forEach((track, i) => {
    const button = rows.find(row => row.callback_data === 'go:1234abcd:' + tracks.indexOf(track));
    assert.match(button.text, new RegExp('^ASS ' + (i + 1) + ' ·'));
  });
  const items = downloads.classify(fixtures);
  assert.deepEqual(items.map(i => i.number), [1, 2, 3, 4, 4, 4]);
  assert.deepEqual(items.map(i => i.track), [7, 8, 9, 10, 4, 4]);
  bot._t.reqs.set('1234abcd', { tracks, head: ['Fiction'], targetId: episode });
  await bot._t.handleUpdate({ callback_query: {
    id: 'go-test', data: 'go:1234abcd:' + tracks.indexOf(ass[3]), message: { chat: { id: 123 }, message_id: 5 }
  } });
  assert.ok(h.sent.some(m => m.method === 'editMessageText' && m.text.includes('ASS تراك 4')));
  assert.equal(h.requests[0].searchParams.get('track'), '10');
  assert.equal(displayTrackNumber('ass', 7, false), 7);
  assert.equal(displayTrackNumber('srt', 7, true), 7);
  assert.equal(displayTrackNumber('ASS', '3', true), '3');
});

test('batch progress, fallback and final report show 4 → 2 while dispatch uses 10 → 8', async t => {
  const h = harness(t);
  const next = 'tt9201901:1:2';
  h.list([sub(8, next)]);
  await bot._t.startBatch({ chat: { id: 123 }, messageId: 5, targetId: episode, title: 'Fiction',
    head: ['Fiction'], count: 2, allMode: 'series', remainingIds: [episode, next],
    track: { ai: true, ext: 'ass', track: 10, path: route(10) } });
  for (let i = 0; i < 6; i++) {
    await settle();
    t.mock.timers.tick(4000);
  }
  await settle();
  assert.deepEqual(h.requests.map(u => u.searchParams.get('track')), ['10', '8']);
  const texts = h.sent.map(m => stripped(m.text || ''));
  assert.ok(texts.some(s => s.includes('دفعة تجهيز') && s.includes('التراك: ASS 4')));
  assert.ok(texts.some(s => s.includes('ASS 2 بدل ASS 4')));
  assert.ok(texts.some(s => s.includes('تقرير الدفعة') && s.includes('AI ASS 4')));
  assert.ok(texts.every(s => !/ASS (?:7|8|9|10)\b/.test(s)));
});

test('completion, partial, failure, both-failed and prefetch notifications render only display numbers', async t => {
  const h = harness(t);
  const saved = [];
  const off = notify.onResult(d => saved.push(d));
  t.after(off);
  const d = { ...fromPath(route(10)), site: 'subdl', name: 'Fixture', pinLang: 'eng' };
  for (const [kind, trackNum] of [['done', '10'], ['partial', 9], ['failed', 8]]) {
    const job = { ...d, ...fromPath(route(trackNum)) };
    notify.trackEvent({ kind, trackNum, aiJob: job, label: 'ASS', targetId: episode,
      url, isPrefetch: kind === 'done', total: 28, missing: 2 });
    await settle();
    t.mock.timers.tick(1201);
    await settle();
  }
  notify.modelEvent({ kind: 'both-failed', trackNum: 7, label: 'ASS', targetId: episode, model: 'm1', other: 'm2' });
  await settle();
  t.mock.timers.tick(1201);
  await settle();
  const msgs = h.sent.filter(m => m.method === 'sendMessage').map(m => stripped(m.text));
  assert.ok(msgs.some(s => s.includes('اكتمل: ترجمة AI ASS تراك 4') && s.includes('تجهيز تلقائي')));
  assert.ok(msgs.some(s => s.includes('اكتمل جزئياً: ترجمة AI ASS تراك 3')));
  assert.ok(msgs.some(s => s.includes('فشل: ترجمة AI ASS تراك 2')));
  assert.ok(msgs.some(s => s.includes('الموديلان') && s.includes('تراك 1 ASS')));
  assert.deepEqual(saved.map(d => d.trackNum), [10, 9, 8]);
  assert.deepEqual([...h.docs].filter(([k]) => k.startsWith('ai-action')).map(([,d]) => d.track), [10, 9, 8]);
});

test('Telegram download, retry, pin/unpin and clear display 1–4 while retaining original identifiers', async t => {
  const h = harness(t);
  const { _t } = notify;
  const d = { ...fromPath(route(10)), site: 'subdl', name: 'Fixture', pinLang: 'eng' };
  h.docs.set('job:' + d.key, { content: 'ASS subtitle' });
  const downloadsSent = [];
  t.mock.method(downloads, 'sendDoc', async (...args) => { downloadsSent.push(args); });
  const markup = await _t.aiNoticeMarkup({ kind: 'done', aiJob: d }, true);
  const [dl, pin] = markup.inline_keyboard.map(row => row[0]);
  assert.match(dl.text, /ASS تراك 4$/);
  assert.match(pin.text, /ASS 4$/);
  assert.match((await _t.aiNoticeMarkup({ kind: 'partial', aiJob: d }, true)).inline_keyboard[0][0].text, /ASS 4$/);
  const cq = data => ({ data, id: 'callback-1', message: { chat: { id: 123 }, message_id: 5, reply_markup: markup } });
  await bot._t.onAiAction(cq(dl.callback_data));
  assert.match(downloadsSent[0][1], /AI4\.ass$/);
  await bot._t.onAiAction(cq(pin.callback_data));
  assert.deepEqual(h.pinActions, []);
  const choices = h.sent.find(x => x.method === 'editMessageReplyMarkup').reply_markup.inline_keyboard;
  await bot._t.onAiAction(cq(choices[1][1].callback_data));
  const unpin = h.sent.filter(x => x.method === 'editMessageReplyMarkup').at(-1).reply_markup.inline_keyboard[1][0];
  assert.match(unpin.text, /ASS 4/);
  await bot._t.onAiAction(cq(unpin.callback_data));
  assert.deepEqual(h.pinActions, [['add',4], ['remove',4]]);
  const retry = (await _t.aiNoticeMarkup({ kind: 'failed', aiJob: d }, true)).inline_keyboard[0][0];
  assert.match(retry.text, /ASS 4$/);
  await bot._t.onAiAction(cq(retry.callback_data));
  assert.equal(h.requests[0].searchParams.get('track'), '10');
  bot.noteAiTrack({ targetId: episode, ext: 'ass', trackNum: '10', key: d.key });
  await bot._t.handleUpdate({ message: { chat: { id: 123 }, text: '/clear ai track', message_id: 4 } });
  const prompt = h.sent.find(m => m.text?.includes('راح أمسح نتيجة'));
  assert.match(prompt.text, /ASS 4\./);
  assert.match(prompt.reply_markup.inline_keyboard[0][0].text, /ASS 4$/);
  assert.equal(h.docs.get('adj:last-ai').d.trackNum, '10');
});

test('next episode prefetch URL still uses the internal pinned ASS slot', async t => {
  const h = harness(t);
  const next = 'tt9201901:1:2';
  h.list([{ ...sub(7, next), sourcePinned: true }, sub(10, next)]);
  await prefetch._t.runNextEpisodePrefetch({ targetId: episode, label: 'ASS', trackNum: '10', port: 7000 });
  assert.equal(h.requests[0].searchParams.get('track'), '7');
  assert.equal(h.requests[0].searchParams.get('prefetch'), '1');
});
