'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const db = require('../core/core').database;
const { shared, handleTranslationSrtDetailed, handleTranslationAssDetailed } = require('../ai/ai');

const model = 'gemini-3.1-flash-lite';
const translation = 'عاد المسافر إلى المنزل.';
const original = 'The traveler returned home.';
const srt = rows => rows.map((text, i) => `${i + 1}\n00:00:01,230 --> 00:00:02,490\n${text}\n\n`).join('');
const assHeader = '[Script Info]\nScriptType: v4.00+\n\n[Events]\n' +
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
const event = 'Dialogue: 2,0:00:01.01,0:00:02.49,Custom,Actor,01,02,03,,';
const ass = rows => assHeader + rows.map(text => event + text + '\n').join('');
const reply = rows => ({ data: { candidates: [{ content: { parts: [{ text: JSON.stringify(rows) }] } }] } });
let sequence = 0;

function fixture(t, cached = [], respond = items => items.map(({ id }) => ({ id, text: translation }))) {
  const seq = ++sequence;
  const url = `https://example.invalid/subsource/fixture-${seq}`;
  const keys = [`fixture-ai-empty-${seq}`];
  const lineKey = `null|${url}|he|v2`;
  const calls = [], writes = [], stored = new Map(cached);
  const loads = [];
  t.mock.method(db, 'loadMap', async (ns, key) => {
    if (ns !== 'line' || key !== lineKey) return new Map();
    loads.push(key);
    return new Map(stored);
  });
  t.mock.method(db, 'saveMap', async (ns, key, rows) => {
    if (ns !== 'line' || key !== lineKey) return false;
    writes.push(...rows);
    for (const [id, text] of rows) stored.set(id, text);
    return true;
  });
  t.mock.method(db, 'loadDoc', async () => null);
  t.mock.method(db, 'saveDoc', async () => true);
  t.mock.method(axios, 'post', async (endpoint, body) => {
    const prompt = body.contents[0].parts[0].text;
    const marker = 'Content to translate:\n';
    if (!prompt.includes(marker)) {
      calls.push({ other: prompt.split('\n')[0] });
      return reply([]);
    }
    const items = JSON.parse(prompt.split(marker).at(-1));
    calls.push({ items, model: endpoint.split('/').at(-1).split(':')[0] });
    return reply(respond(items));
  });
  const restart = () => shared.dropLineCaches(key => key === lineKey);
  t.after(restart);
  return {
    calls, writes, loads, restart,
    run: (handler, preloadedText) =>
      handler(url, keys, model, null, null, null, { preloadedText, srcLang: 'he', resumeAi: true })
  };
}

test('AI eligibility requires visible letters in the supported source range, not punctuation in that range', () => {
  const noText = ['، ، !', '؟ ؟', '・', 'ーー', '…', '!!!', '- ؟', 'ـ ؟', '־ ׀ ׃', '। ॥', '× ±', '♪',
    '１２３', '١٢', '१२', '<i>؟</i>\\N<b>...</b>', '{\\i1}…{\\i0}\\N-\\h؟',
    '&rlm;&amp;&#x30fb;&#1567;', '\u064e\u05b0', '{\\p1}m 0 0 l 20 20'];
  for (const text of noText) assert.equal(shared.needsTranslation(text), false, text);
  for (const text of ['Go!', 'I', 'あ', 'ーあー', '猫', '한', 'أ!', 'الساعة 12', 'ש', 'न', '<i>ك</i>\\N؟', '&#x732B;', '&#65;']) {
    assert.equal(shared.needsTranslation(text), true, text);
  }
  assert.equal(shared.needsTranslation('ภาษาไทย', true), true);
  assert.equal(shared.needsTranslation('ภาษาไทย'), false);
});

test('AI SRT with 289 restored dialogue cues plus one punctuation cue completes without a model request, also after restart', async t => {
  const local = 137;
  const text = '<i>・</i>\n<b>، ، !</b>';
  const rows = Array.from({ length: 290 }, (_, i) => i === local ? text : original);
  const f = fixture(t, rows.flatMap((_, i) => i === local ? [] : [[i, translation]]));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.run(handleTranslationSrtDetailed, srt(rows));
    assert.equal(result.failed, false);
    assert.equal(result.total, 290);
    assert.equal(result.translatable, 289);
    assert.equal(result.missing, 0, 'markup and punctuation must not be sent to Gemini');
    assert.deepEqual(result.attemptedModels, []);
    assert.equal((result.content.match(/ --> /g) || []).length, 290);
    assert.ok(result.content.includes('00:00:01,230 --> 00:00:02,490\n' + text));
    f.restart();
  }
  assert.equal(f.loads.length, 2);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('AI ASS retains the unmodified symbol event and ignores any old cached rendition for that cue', async t => {
  const untranslatable = '{\\i1}... \\h !{\\i0}\\N- ؟';
  const rows = [untranslatable, original];
  const f = fixture(t, [[0, 'نص قديم غير مطابق'], [1, translation]]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.run(handleTranslationAssDetailed, ass(rows));
    assert.equal(result.missing, 0);
    assert.equal(result.total, 2);
    assert.equal(result.translatable, 1);
    const events = result.content.split('\n').filter(line => line.startsWith('Dialogue:'));
    assert.deepEqual(events, [event + untranslatable, event + translation]);
    f.restart();
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('AI ASS conversion from SRT keeps punctuation and multiline markup without requesting translation', async t => {
  const f = fixture(t);
  const result = await f.run(handleTranslationAssDetailed, srt(['<i>، ، !</i>\n？']));
  assert.equal(result.failed, false);
  assert.equal(result.missing, 0);
  assert.equal(result.translatable, 0);
  assert.match(result.content, /Dialogue: 0,0:00:01\.23,0:00:02\.49,Default,,0,0,0,,<i>، ، !<\/i>\\N？/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('AI sends a one-letter cue and a line containing words and digits, caching only valid translations', async t => {
  const f = fixture(t, [], items => items.map(({ id }) =>
    ({ id, text: id === 1 ? 'أنا.' : 'الساعة 12.' })));
  const result = await f.run(handleTranslationSrtDetailed, srt(['، ؟', 'I', '12 o’clock']));
  assert.equal(result.missing, 0);
  assert.equal(result.translatable, 2);
  const batches = f.calls.filter(call => call.items);
  assert.deepEqual(batches.flatMap(call => call.items.map(x => x.id)), [1, 2]);
  assert.deepEqual(f.writes, [[1, 'أنا.'], [2, 'الساعة 12.']]);
  assert.match(result.content, /أنا\./);
  assert.match(result.content, /الساعة 12\./);
});

test('a genuine dialogue cue stays missing when both models return only punctuation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, [], items => items.map(({ id }) => ({ id, text: '، ؟' })));
  const pending = f.run(handleTranslationAssDetailed, ass(['؟ ؟', 'Go now!']));
  await new Promise(setImmediate);
  t.mock.timers.tick(10000);
  const result = await pending;
  assert.equal(result.missing, 1);
  assert.equal(result.translatable, 1);
  assert.equal(result.attemptedModels.length, 2);
  assert.ok(f.calls.every(c => c.items?.length === 1 && c.items[0].id === 1));
  assert.deepEqual(f.writes, []);
  assert.match(result.content, /Go now!/);
});
