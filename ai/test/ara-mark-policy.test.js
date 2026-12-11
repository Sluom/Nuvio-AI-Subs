'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const reference = process.env.NUVIO_TRANSLATOR_REFERENCE;
const prefixes = ['و', 'ف', 'ب', 'ل', 'ك', 'أ', 'وب', 'ول', 'وك', 'فب', 'فل', 'فك'];
const cases = [];
function row(group, original, draft, expected) {
  cases.push({ group, original, draft, expected });
}
for (const [open, close] of [
  ['«', '»'],
  ['“', '”'],
  ['„', '“'],
  ['„', '”'],
  ['"', '"']
]) {
  row('whole dialogue', open + 'هذا كلام عادي' + close, open + 'هذا كلام عادي' + close, '"هذا كلام عادي"');
  for (const words of ['ساسكي', 'هذا كلام عادي']) {
    const text = 'سمعت ' + open + words + close + ' أمس.';
    row('glyph', text, text, 'سمعت "' + words + '" أمس.');
  }
}
for (const [i, pre] of prefixes.entries()) {
  const name = ['أحمد', 'سينجو', 'علي', 'خالد'][i % 4];
  const text = 'تحدثت عن ' + pre + name + ' أمس.';
  row('prefix', text, 'تحدثت عن ' + pre + (i % 2 ? 'ـ' : '') + '"' + name + '" أمس.', text);
  row('old bare gap', text, 'تحدثت عن ' + pre + (i % 2 ? 'ـ' : '') + ' ' + name + ' أمس.', text);
}
for (const [pre, name] of [
  ['ل', 'أحمد'],
  ['و', 'خالد'],
  ['ب', 'علي'],
  ['ك', 'خالد'],
  ['ف', 'سينجو'],
  ['ول', 'أحمد']
]) {
  const text = 'جاء ' + pre + name + ' أمس.';
  row('prefix', text, 'جاء ' + pre + '(' + name + ') أمس.', text);
}
row('separate', 'قال ل أحمد أمس.', 'قال ل أحمد أمس.', 'قال ل أحمد أمس.');
row('separate', 'علّمنا حرف و ثم قرأنا.', 'علّمنا حرف و ثم قرأنا.', 'علّمنا حرف و ثم قرأنا.');
for (const [left, right] of [
  ['"', '"'],
  ['(', ')']
]) {
  for (const [phrase, draft, policy] of [
    ['أحمد جاء إلى هنا', '"أحمد" جاء إلى هنا', 'ambiguous subject'],
    ['ساسكي جاء إلى هنا', '"ساسكي" جاء إلى هنا'],
    ['سأسافر إلى لندن غداً', 'سأسافر إلى (لندن) غداً'],
    ['وصل أحمد', 'وصل "أحمد"', 'ambiguous subject'],
    ['جاء أحمد زكي معنا', 'جاء "أحمد زكي" معنا', 'compound subject'],
    ['قررت أن أزور مدينة نيويورك عند الفجر', 'قررت أن أزور (مدينة نيويورك) عند الفجر']
  ]) {
    row(
      policy || 'phrase',
      'قال لي ' + left + phrase + right + ' أمس.',
      'قال لي ' + draft + ' أمس.',
      'قال لي ' + (policy === 'ambiguous subject' ? phrase : draft) + ' أمس.'
    );
  }
}

const people = ['أحمد', 'ساسكي', 'أحمد زكي', 'خالد', 'علي', 'سينجو'];
const places = ['لندن', 'مدينة نيويورك'];
function dictionary(nb, state, entriesToAdd) {
  if (state === 'absent') return null;
  const entries =
    state === 'partial'
      ? [['ساسكي', { kind: 'person' }]]
      : [...people.map((w) => [w, { kind: 'person' }]), ...places.map((w) => [w, { kind: 'entity' }])];
  const supplied = state === 'partial' ? entriesToAdd.filter((_, i) => i % 2 === 0) : entriesToAdd;
  for (const word of supplied) entries.push([word, { kind: 'person' }]);
  return Object.assign(nb.makeBook(new Map(entries.map(([w, v]) => [nb.bookKey(w), v]))), {
    complete: state === 'complete'
  });
}

function loadPipeline(t, checkout, cases) {
  const nb = require(path.join(checkout, 'ai/name-book'));
  const db = require(path.join(checkout, 'core/core')).database;
  const axios = require(require.resolve('axios', { paths: [checkout] }));
  let state, seed, drafts, calls, entriesToAdd;
  // Inject only dictionary acquisition/classification and I/O. The production
  // formatter, dictionary application, pins, exclusions and serializers all run.
  t.mock.method(nb, 'buildNameBook', async () => dictionary(nb, state, entriesToAdd));
  t.mock.method(nb, 'classifyNames', async () => new Map());
  const corrector = require(path.join(checkout, 'ai/corrector'));
  t.mock.method(db, 'loadPins', async () => ({ ok: true, value: null }));
  t.mock.method(db, 'loadMap', async (ns) =>
    ns === 'line' && seed ? new Map(seed.map((s, i) => [i, s])) : new Map()
  );
  t.mock.method(db, 'saveMap', async () => true);
  let runId = 0;
  return async (format, bookState, cached, previous, fixtures = cases, bookEntries = []) => {
    entriesToAdd = bookEntries;
    state = bookState;
    const asText = (s) => (format === 'ass' ? '{\\i1}' + s + '{\\i0}' : s);
    drafts = fixtures.map((c) => asText(c.draft));
    seed = previous || (cached ? drafts : null);
    calls = 0;
    const stub = t.mock.method(axios, 'post', async (url, body) => {
      const prompt = body.contents[0].parts[0].text;
      assert.ok(prompt.includes('Content to punctuate:\n') && !seed);
      calls++;
      const items = JSON.parse(prompt.split('Content to punctuate:\n').at(-1));
      return {
        data: {
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(items.map(({ id }) => ({ id, text: drafts[id] }))) }]
              }
            }
          ]
        }
      };
    });
    const time = (i) =>
      '00:' + String(Math.floor(i / 60)).padStart(2, '0') + ':' + String(i % 60).padStart(2, '0');
    const source =
      format === 'srt'
        ? fixtures
            .map((c, i) => i + 1 + '\n' + time(i) + ',000 --> ' + time(i + 1) + ',000\n' + c.original)
            .join('\n\n')
        : '[Script Info]\nScriptType: v4.00+\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
          fixtures
            .map(
              (c, i) =>
                'Dialogue: 0,' + time(i) + '.00,' + time(i + 1) + '.00,Default,,0,0,0,,' + asText(c.original)
            )
            .join('\n');
    try {
      const handle = format === 'srt' ? corrector.handleCorrectionSrt : corrector.handleCorrectionAss;
      const r = await handle(
        'https://example.invalid/fixture.' + format,
        seed ? [] : ['fixture'],
        'gemini-3.1-flash-lite',
        null,
        'tt9201' + String(++runId).padStart(4, '0'),
        null,
        { preloadedText: source }
      );
      assert.equal(r.failed, false);
      assert.equal(r.missing, 0);
      assert.equal(calls > 0, !seed);
      const rows =
        format === 'srt'
          ? r.content
              .trimEnd()
              .split(/\n\n/)
              .map((s) => s.split('\n').slice(2).join('\n'))
          : r.content
              .split('\n')
              .filter((s) => s.startsWith('Dialogue:'))
              .map((s) => s.split(',').slice(9).join(','));
      assert.equal(rows.length, fixtures.length);
      return rows.map((s) => s.replace(/[\u200e\u200f]/gu, ''));
    } finally {
      stub.mock.restore();
    }
  };
}

function nestedAmbiguousCases() {
  // The production export is the union of the ambiguity and exclusion lists.
  // Include the interrogative alef form derived by the production prefix rule.
  const words = [...new Set([...require('../../ai/name-book').EXCLUDE_RAW.split(/\s+/), 'أليس'])];
  const fixtures = [];
  for (const [open, close] of [
    ['"', '"'],
    ['(', ')']
  ]) {
    function sample(phrase, draft, expected) {
      fixtures.push({
        original: 'قال ' + open + phrase + close + ' أمس.',
        draft: 'قال ' + draft + ' أمس.',
        expected: 'قال ' + expected + ' أمس.'
      });
    }
    for (const [word, tail] of [
      ['أليس', 'هذا صحيحا'],
      ['مات', 'الرجل'],
      ['علي', 'أن أذهب'],
      ['أحمد', 'الله'],
      ['الآن', 'نذهب']
    ]) {
      sample(word + ' ' + tail, '"' + word + '" ' + tail, word + ' ' + tail);
    }
    sample('غاز سام هناك', 'غاز (سام) هناك', 'غاز سام هناك');
    sample('علي أن أذهب', '(علي) أن أذهب', 'علي أن أذهب');
    for (const word of words) {
      const expected = word === 'آلان' ? '"آلان"' : word; // existing exact madda spelling policy
      sample('ثم ' + word + ' فقط', 'ثم "' + word + '" فقط', 'ثم ' + expected + ' فقط');
    }
  }
  fixtures.push(
    {
      original: '("علي" قال علي أن أذهب)',
      draft: '"علي" قال "علي" أن أذهب',
      expected: '"علي" قال علي أن أذهب'
    },
    {
      original: '"علي أن أذهب إلى (لندن)"',
      draft: '(علي) أن أذهب إلى (لندن)',
      expected: '"علي أن أذهب إلى (لندن)"'
    },
    { original: '"علي أن أذهب"', draft: '"علي" أن أذهب', expected: '"علي أن أذهب"' },
    {
      original: 'قال "مات" ثم "مات الرجل".',
      draft: 'قال "مات" ثم "مات" الرجل.',
      expected: 'قال "مات" ثم مات الرجل.'
    }
  );
  for (const word of ['مات', 'علي']) {
    for (const [open, close] of [
      ['"', '"'],
      ['«', '»']
    ]) {
      fixtures.push({
        original: 'ذكر ' + open + word + close + ' أمس.',
        draft: 'ذكر "' + word + '" أمس.',
        expected: 'ذكر "' + word + '" أمس.'
      });
    }
  }
  return { fixtures, words };
}

test('ARA mark policy through production SRT/ASS handlers and correctAllCues', async (t) => {
  t.mock.method(console, 'log', () => {});
  const run = loadPipeline(t, root, cases);
  const { fixtures, words } = nestedAmbiguousCases();
  if (reference)
    assert.equal(
      execFileSync('git', ['-C', reference, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      '30e0e2caf855e639d66c8f3a6cd2a032570c3a71'
    );
  const ref = reference && loadPipeline(t, reference, cases);
  for (const format of ['srt', 'ass'])
    for (const state of ['complete', 'partial', 'absent'])
      for (const cached of [false, true]) {
        await t.test([format, state, cached ? 'cached' : 'fresh'].join(' '), async () => {
          const rows = await run(format, state, cached);
          const expected = (s) => (format === 'srt' ? s : '{\\i1}' + s + '{\\i0}');
          const historical = ref && (await ref(format, state, cached));
          for (const [i, c] of cases.entries()) {
            if (historical && (c.group === 'phrase' || (!cached && c.group === 'glyph')))
              assert.equal(rows[i], historical[i], 'reference: ' + c.original);
            // The later policy removes the arrival-verb exception. A known
            // compound may still be authorized by an exact dictionary entry.
            const wanted = c.group === 'compound subject' && state !== 'complete'
              ? c.expected.replace(/"/g, '') : c.expected;
            assert.equal(rows[i].replace(/\n/g, ' '), expected(wanted), c.group + ': ' + c.original);
          }
          assert.deepEqual(
            await run(format, state, true, rows),
            rows,
            'reading finalized lines must be idempotent'
          );
        });
      }
  for (const format of ['srt', 'ass']) {
    for (const state of ['complete', 'partial', 'absent']) {
      for (const cached of [false, true]) {
        await t.test(['nested ambiguity', format, state, cached ? 'cached' : 'fresh'].join(' '), async () => {
          const check = (previous) => run(format, state, cached, previous, fixtures, words);
          const rows = await check();
          for (const [i, c] of fixtures.entries()) {
            // The fresh spelling pass also corrects the preposition الى.
            const text = cached ? c.expected : c.expected.replace(' الى ', ' إلى ');
            const expected = format === 'srt' ? text : '{\\i1}' + text + '{\\i0}';
            assert.equal(rows[i], expected, c.original);
          }
          assert.deepEqual(await check(rows), rows, 'a second cache read must preserve each local decision');
        });
      }
    }
  }
  const dialogue = [
    ['"قال "علي" لي ذلك."', '"علي"'],
    ['"أخبرني "أحمد" بذلك الآن."', '"أحمد"'],
    ['قال «سأذهب مع "محمد علي" إلى هناك» أمس.', '"محمد علي"'],
    ['قال (سأذهب مع "علي" إلى هناك) أمس.', '"علي"'],
    ['قال "سأسافر إلى (لندن) معك" أمس.', '(لندن)'],
    ['قال «""علي""» هنا.', 'قال "علي" هنا.'],
    ['قال ""علي"" هنا.', 'قال "علي" هنا.'],
    ['«صوت من خارج الصورة هنا».', '"صوت من خارج الصورة هنا".'],
    ['«صوت من خارج الصورة هنا.»', '"صوت من خارج الصورة هنا."']
  ];
  const samples = dialogue.map(([original]) => ({ original, draft: original }));
  for (const format of ['srt', 'ass']) {
    for (const state of ['complete', 'partial', 'absent']) {
      for (const cached of [false, true]) {
        await t.test(['explicit nested marks', format, state, cached ? 'cached' : 'fresh'].join(' '), async () => {
          const first = await run(format, state, cached, null, samples);
          for (const [i, [source, mark]] of dialogue.entries()) {
            assert.ok(first[i].includes(mark), source + ' -> ' + first[i]);
            assert.ok(!first[i].includes('""'), 'stacked delimiters in ' + first[i]);
          }
          let previous = first;
          for (let pass = 1; pass <= 4; pass++) {
            previous = await run(format, state, true, previous, samples);
            assert.deepEqual(previous, first, 'cache pass ' + pass);
          }
        });
      }
    }
  }
});
