'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const axios = require('axios');
const db = require('../core/core').database;
const api = require('../ai/ai');
const [A, B] = require('../ai/translation-race').AI_MODELS;
const targetId = 'tt0773262:2:3';
const prefix = '[AI rejected line] ';
const accepted = 'علينا الذهاب الآن.';
const cached = 'هذا سطر مخزن.';
const wrap = text => ({ data: { candidates: [{ content: { parts: [{ text }] } }] } });
const srt = lines => lines.map((text, i) => `${i + 1}\n00:00:01,237 --> 00:00:02,496\n${text}\n\n`).join('');
const ass = lines => '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
  lines.map(text => `Dialogue: 0,0:00:03.12,0:00:04.34,Default,,0,0,0,,${text}\n`).join('');
let seq = 0;

function fixture(t, respond, seed = []) {
  const logs = [], calls = [], writes = [];
  const url = `https://example.invalid/rejected-lines-${++seq}`;
  const lineKey = `${targetId}|${url}|he|v2`;
  const store = new Map(seed);
  t.mock.method(console, 'log', msg => logs.push(String(msg)));
  t.mock.method(db, 'loadMap', async (ns, key) => ns === 'line' && key === lineKey ? new Map(store) : new Map());
  t.mock.method(db, 'saveMap', async (ns, key, rows) => {
    if (ns === 'line') {
      assert.equal(key, lineKey);
      writes.push(...rows);
      for (const [id, text] of rows) store.set(id, text);
    }
    return true;
  });
  t.mock.method(db, 'loadDoc', async () => null);
  t.mock.method(db, 'saveDoc', async () => true);
  t.mock.method(axios, 'post', async (endpoint, body) => {
    const prompt = body.contents[0].parts[0].text;
    const marker = 'Content to translate:\n';
    if (!prompt.includes(marker)) return wrap('[]');
    const items = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length));
    const model = endpoint.split('/').at(-1).split(':')[0];
    calls.push([model, items.map(it => it.id)]);
    const rows = respond(items, model, calls.length);
    return wrap(typeof rows === 'string' ? rows : JSON.stringify(rows));
  });
  return {
    logs, calls, writes,
    rejects: () => logs.filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length))),
    run: (engine, format, input, options = {}) => engine['handleTranslation' + format + 'Detailed'](
      url, [`test-key-${seq}`], A, null, targetId, null,
      { preloadedText: input, trackNum: format === 'Srt' ? 3 : 9, srcLang: 'he', ...options })
  };
}

test('SRT logs a rejected model attempt with full source, exact timestamps and raw reply, without caching the rejection', async t => {
  const source = '<i>Do we stay?</i>\nOr leave now?';
  const bad = '  <i>Still English.</i>\\NSecond line.  ';
  const f = fixture(t, (items, _model, n) => items.map(({ id }) => ({ id, text: n === 1 && id === 0 ? bad : accepted })));
  const result = await f.run(api, 'Srt', srt([source, 'Take us home.']));
  assert.equal(result.missing, 0);
  assert.deepEqual(f.calls, [[A, [0, 1]], [A, [0]]]);
  assert.deepEqual(f.writes, [[1, accepted], [0, accepted]]);
  assert.deepEqual(f.rejects(), [{
    targetId, season: '2', episode: '3', format: 'SRT', track: 3, trackInternal: 3,
    line: 1, cueId: 0, start: '00:00:01,237', end: '00:00:02,496',
    original: source.replace('\n', '\\N'), translated: bad, reason: 'foreign-dialogue', model: A
  }]);
  assert.match(result.content, /علينا الذهاب الآن/);
});

test('ASS logs the active rescue model, preserves source before Hebrew visual repair, and only retries the missing event', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = '{\\i1}?קופר\\N?שלום';
  const primaryBad = 'ما زال קופר هنا.';
  const backupBad = '  النص�  ';
  let backup = 0;
  const f = fixture(t, (items, model) => {
    if (model === A) {
      assert.ok(items.every(item => item.id === 1));
      assert.match(items[0].text, /קופר\?/u, 'visual-order preparation moved the source punctuation');
    }
    const text = model === A ? primaryBad : ++backup === 1 ? backupBad : accepted;
    return items.map(({ id }) => ({ id, text }));
  }, [[0, cached], [2, cached]]);
  const pending = f.run(api, 'Ass', ass(['?רגע', source, '?בוא']), { managedAi: true, resumeAi: true });
  await new Promise(setImmediate);
  assert.ok(f.calls.length > 0 && f.calls.every(([model]) => model === A));
  t.mock.timers.tick(10000);
  const result = await pending;
  assert.equal(result.missing, 0);
  assert.equal(result.lastModel, B);
  assert.equal(backup, 2);
  assert.ok(f.calls.every(([, ids]) => ids.length === 1 && ids[0] === 1));
  assert.deepEqual(f.writes, [[1, accepted]]);
  const rejects = f.rejects();
  assert.equal(rejects.length, f.calls.length - 1);
  assert.ok(rejects.slice(0, -1).every(r => r.model === A && r.reason === 'foreign-script' && r.translated === primaryBad));
  assert.deepEqual(rejects.at(-1), {
    targetId, season: '2', episode: '3', format: 'ASS', track: 3, trackInternal: 9,
    line: 2, cueId: 1, start: '0:00:03.12', end: '0:00:04.34',
    original: source, translated: backupBad, reason: 'invalid', model: B
  });
  assert.match(result.content, /هذا سطر مخزن/);
});

test('switching off diagnostics on a partial retry leaves actual output, requests and cache writes unchanged', async t => {
  const filename = require.resolve('../ai/ai');
  const originalModule = fs.readFileSync(filename, 'utf8');
  const noDiagnostics = originalModule.replace('const AI_LOG_REJECTED_LINES = true;', 'const AI_LOG_REJECTED_LINES = false;');
  assert.notEqual(originalModule, noDiagnostics);
  const configured = new Module(filename, module);
  configured.filename = filename;
  configured.paths = require.cache[filename].paths;
  configured._compile(noDiagnostics, filename);

  const rows = srt(['We are going home.', 'Stop right there.']);
  const bad = '  \tThey forgot to translate this.  ';
  const response = (items, _model, n) => {
    // A recoverable malformed envelope exercises the parser's fallback.
    if (n === 1) return '{"id":1,"text":' + JSON.stringify(bad) + '} trailing';
    return items.map(({ id }) => ({ id, text: accepted }));
  };
  const off = fixture(t, response, [[0, cached]]);
  const options = { resumeAi: true, round: 2 };
  const silent = await off.run(configured.exports, 'Srt', rows, options);
  assert.deepEqual(off.rejects(), []);
  assert.match(off.logs.join('\n'), /rejectedLanguage=1/);
  t.mock.restoreAll();
  const on = fixture(t, response, [[0, cached]]);
  const diagnosed = await on.run(api, 'Srt', rows, options);
  assert.deepEqual(diagnosed, silent);
  assert.deepEqual(on.calls, [[A, [1]], [A, [1]]]);
  assert.deepEqual(on.calls, off.calls);
  assert.deepEqual(on.writes, [[1, accepted]]);
  assert.deepEqual(on.writes, off.writes);
  assert.deepEqual(on.rejects().map(r => [r.line, r.reason, r.translated]), [[2, 'foreign-dialogue', bad]]);
});

test('long batches log the rejection and resend only that cue when the main queue drains', async t => {
  const bad = 'Still English.';
  const rejectedId = 42;
  const f = fixture(t, (items, _model, n) => items.map(({ id }) => ({
    id, text: n === 1 && id === rejectedId ? bad : accepted
  })));
  const result = await f.run(api, 'Srt', srt(Array(1601).fill('We are going home.')));
  assert.equal(result.missing, 0);
  assert.deepEqual(f.calls.map(([,ids]) => ids.length), [400, 400, 400, 400, 1, 1]);
  assert.deepEqual(f.calls.at(-1), [A, [rejectedId]]);
  assert.equal(f.writes.length, 1601);
  assert.equal(new Set(f.writes.map(([id]) => id)).size, 1601);
  assert.deepEqual(f.rejects().map(r => [r.line, r.reason, r.model, r.translated]),
    [[rejectedId + 1, 'foreign-dialogue', A, bad]]);
});
