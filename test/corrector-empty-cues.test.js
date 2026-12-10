'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { database: db } = require('../core/core');
const { shared } = require('../ai/ai');
const { correctAllCues, handleCorrectionSrt, handleCorrectionAss } = require('../ai/corrector');

const model = 'gemini-3.1-flash-lite';
const keys = ['fixture-empty-correction'];
const cases = ['، ، !', '؟ ؟', '...', '!!!', '- ؟', '<i>!؟</i>\\N<b>...</b>', '{\\i1}…{\\i0}\\N؟\\h؟', 'ـ ؟'];
const spoken = ['نعم!', 'لا؟', 'تباً لك!', 'مرحباً', 'الساعة 12', 'ب!', '١٢'];
const cue = (text, i) => ({ text, start: i * 1000, end: i * 1000 + 500 });
let sequence = 0;

function fixture(t, cached = []) {
  const cacheKey = 'tt0993846|https://example.invalid/subdl/3415564-8339143/' + ++sequence;
  const stored = new Map(cached), writes = [], prompts = [], logs = [];
  const loadCounts = { line: 0 };
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  t.mock.method(db, 'loadMap', async ns => {
    if (ns === 'line') { loadCounts.line++; return new Map(stored); }
    if (ns === 'names') return new Map([[1, '[]'], [2, '[]']]);
    return new Map();
  });
  t.mock.method(db, 'saveMap', async (ns, _key, entries) => {
    if (ns === 'line') {
      writes.push(...entries);
      for (const [id, text] of entries) stored.set(id, text);
    }
    return true;
  });
  t.mock.method(axios, 'post', async (_url, body) => {
    const prompt = body.contents[0].parts[0].text;
    prompts.push(prompt);
    const items = JSON.parse(prompt.split('Content to punctuate:\n').at(-1));
    return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify(items) }] } }] } };
  });
  const clearMemory = () => shared.dropLineCaches(() => true);
  t.after(clearMemory);
  return {
    stored, writes, prompts, logs, loadCounts, clearMemory, url: cacheKey.split('|')[1],
    run: texts => correctAllCues(texts.map(cue), keys, model, cacheKey, { externalPins: {} }),
    sent: () => prompts.flatMap(p => JSON.parse(p.split('Content to punctuate:\n').at(-1))),
  };
}

test('correctAllCues caches punctuation without sending it, but still sends real words, letters and digits', async t => {
  const f = fixture(t, [[0, 'صيغة مخزنة خاطئة']]);
  const result = await f.run([...cases, ...spoken]);
  assert.equal(result.missing, 0);
  assert.equal(result.rejected, 0, JSON.stringify({sent: f.sent(), texts: result.texts}));
  assert.deepEqual(result.texts.slice(0, cases.length), cases);
  assert.deepEqual(f.sent().map(x => x.id), spoken.map((_, i) => cases.length + i));
  assert.deepEqual(cases.map((_, i) => f.stored.get(i)), cases);
  assert.ok(f.logs.some(l => l.includes('استكمال محلي لأسطر الترقيم فقط: 8 | الأسطر: 1، 2، 3، 4، 5، 6، 7، 8')));
  assert.ok(f.prompts.every(p => !p.includes('..."]')), 'pure ellipses are not useful model context');
});

test('2804 restored lines plus punctuation at 8 and 11 completes with zero requests and reuses durable line cache', async t => {
  const text = 'عاد المسافر إلى المنزل';
  const punct = '، ، !';
  const cues = Array(2806).fill(text);
  const ids = [7, 10];
  for (const id of ids) cues[id] = punct;
  const f = fixture(t, cues.flatMap((line, i) => ids.includes(i) ? [] : [[i, line]]));
  for (let run = 0; run < 2; run++) {
    const result = await f.run(cues);
    assert.equal(result.missing, 0);
    assert.equal(result.rejected, 0);
    assert.equal(result.failInfo, null);
    assert.deepEqual(result.attemptedModels, []);
    assert.deepEqual(result.texts, cues);
    assert.equal(f.prompts.length, 0);
    f.clearMemory();
  }
  assert.equal(f.loadCounts.line, 2);
  assert.deepEqual(f.writes, [[7, punct], [10, punct]]);
  assert.equal(f.logs.filter(l => l.includes('استكمال محلي لأسطر الترقيم فقط: 2 | الأسطر: 8، 11')).length, 1);
});

test('ARA SRT preserves punctuation, tags, line breaks and original millisecond timings', async t => {
  const f = fixture(t);
  const source = '1\n00:00:01,237 --> 00:00:02,489\n<i>، ، !</i>\n<b>...</b>\n\n';
  const o = await handleCorrectionSrt(f.url, keys, model, null, 'tt0993846', null, { preloadedText: source });
  assert.equal(o.missing, 0);
  assert.equal(o.total, 1);
  assert.equal(o.content, source);
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.writes, [[0, '<i>، ، !</i>\\N<b>...</b>']]);
});

test('ARA ASS preserves full original punctuation event, overrides, hard space and line break', async t => {
  const f = fixture(t);
  const event = 'Dialogue: 2,0:00:01.01,0:00:02.49,Default,Actor,0,0,0,,{\\i1}... \\h !{\\i0}\\N- ؟';
  const src = '[Script Info]\nScriptType: v4.00+\n\n[Events]\n' +
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' + event + '\n';
  const o = await handleCorrectionAss(f.url, keys, model, null, 'tt0993846', null, { preloadedText: src });
  assert.equal(o.missing, 0);
  assert.equal(o.total, 1);
  assert.equal(o.content.split('\n').find(line => line.startsWith('Dialogue:')), event);
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.writes, [[0, '{\\i1}... \\h !{\\i0}\\N- ؟']]);
});

test('ARA converts SRT punctuation-only cues to ASS without dropping text or inserting direction marks', async t => {
  const f = fixture(t);
  const source = '1\n00:00:01,230 --> 00:00:02,490\n<i>، ، !</i>\n؟\n\n2\n00:00:03,000 --> 00:00:04,000\n-\n\n';
  const o = await handleCorrectionAss(f.url, keys, model, null, 'tt0993846', null, { preloadedText: source });
  assert.equal(o.missing, 0);
  assert.equal(o.total, 2);
  assert.deepEqual(o.content.split('\n').filter(line => line.startsWith('Dialogue:')), [
    'Dialogue: 0,0:00:01.23,0:00:02.49,Default,,0,0,0,,<i>، ، !</i>\\N؟',
    'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,-',
  ]);
  assert.equal(f.prompts.length, 0);
});
