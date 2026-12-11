'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const nb = require('../name-book');
const { shared } = require('../ai');
const { database } = require('../../core/core');
const correction = require('../corrector');
const { external, names } = require('../../telegram/tglibrary');

const person = { kind: 'person', ambig: false };
const entity = { kind: 'entity', ambig: false };
const naruto = 'أوزوماكي ناروتو';
const city = 'نيويورك سيتي';
const book = nb.makeBook(new Map([[nb.bookKey(naruto), person], [nb.bookKey(city), entity],
  [nb.bookKey('جون مايكل سميث'), person], [nb.bookKey('ندى الصباح'), person]]));

test('ARA splits: exact compounds and original boundary characters are preserved', () => {
  for (const sep of ['\n', '\r\n', '\\N', '\\n']) {
    const from = 'وصل (\u061c<i>أوزوماكي</i>\u200f' + sep + '{\\i1}ناروتو{\\i0}\u2069) قبل الجميع.';
    const to = from.replace('(', '"').replace(')', '"');
    assert.equal(book.apply(from), to);
    assert.equal(book.apply(to), to);
    const bare = 'وصلنا إلى نيويورك' + sep + 'سيتي مساءً.';
    assert.equal(book.apply(bare), bare.replace('نيويورك', '(نيويورك').replace('سيتي', 'سيتي)'));
  }
});

test('ARA splits: no inference from prefixes, ambiguous components, missing classifications or separate dialogue', () => {
  for (const source of [
    'وصل وأوزوماكي\nناروتو قبلنا.',
    'ورد أن ندى\nالصباح يغطي العشب.',
    'ورد أن "ندى"\n"الصباح" يغطي العشب.',
    '"قال (أوزوماكي\nناروتو) إنه قادم."',
    'وصلنا إلى "نيويورك\nسيتي" مساءً.',
    'رأيت (أوزوماكي\n- ناروتو) قبلنا.',
    'وصل أوزوماكي\n\nناروتو قبلنا.',
    'وصل [أوزوماكي\nناروتو] قبل الجميع.',
    'وصل (أوزو\nماكي ناروتو) قبلنا.',
    'وصل (جيمس جون\nمايكل سميث) قبلنا.'
  ]) assert.equal(nb.markSplitNames(source, source, source, book.map), source);
  const source = 'وصل أوزوماكي\nناروتو قبلنا.';
  assert.equal(nb.markSplitNames(source, source, source, new Map()), source);
  assert.equal(nb.markSplitNames(source, source, source, book.map, new Set([nb.bookKey(naruto)])), source);
  const original = 'وصل (أوزوماكي\nناروتو) قبلنا.';
  const draft = 'وصل "أوزوماكي"\n"ناروتو" قبلنا.';
  assert.equal(book.apply(draft, nb.translatorFlags(original, draft), true, original),
    'وصل "أوزوماكي\nناروتو" قبلنا.');
  const single = 'وصل أوزوماكي ناروتو قبلنا.';
  assert.equal(book.apply(single), 'وصل "أوزوماكي ناروتو" قبلنا.');
});

const HEADER = '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
const ASS_LINE = 'Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,';
const SRT_HEAD = '1\n00:00:01,000 --> 00:00:04,000\n';
function file(ext, text, eol = '\n', split = '\\N') {
  return (ext === 'ass' ? HEADER + ASS_LINE + text.replaceAll('\n', split) + '\n'
    : SRT_HEAD + text + '\n\n').replaceAll('\n', eol);
}

const rows = [
  ['أوزوماكي\nناروتو وصل قبلنا.', 'أوزوماكي\nناروتو وصل قبلنا.', '"أوزوماكي\nناروتو" وصل قبلنا.'],
  ['قال (أوزوماكي\nناروتو) إن القطار تأخر.', 'قال أوزوماكي\nناروتو إن القطار تأخر.', 'قال "أوزوماكي\nناروتو" إن القطار تأخر.'],
  ['(جون\nمايكل\nسميث) وصل قبلنا.', '(جون\nمايكل\nسميث) وصل قبلنا.', '"جون\nمايكل\nسميث" وصل قبلنا.'],
  ['نيويورك\nسيتي وصل قبلنا.', 'نيويورك\nسيتي وصل قبلنا.', '(نيويورك\nسيتي) وصل قبلنا.'],
  ['وصلنا إلى (نيويورك\nسيتي) مساءً.', 'وصلنا إلى نيويورك\nسيتي مساءً.', 'وصلنا إلى (نيويورك\nسيتي) مساءً.'],
  ['"وصل (أوزوماكي\nناروتو) قبل الجميع."', '"وصل (أوزوماكي\nناروتو) قبل الجميع."', '"وصل (أوزوماكي\nناروتو) قبل الجميع."']
];

test('ARA splits: real SRT/ASS correction with mocked Gemini and persisted line/name maps', async t => {
  const maps = new Map();
  const calls = [];
  let reply;
  let legacy = false;
  let classify = true;
  let pins = {};
  t.mock.method(database, 'loadPins', async () => ({ ok: true, value: pins }));
  t.mock.method(database, 'loadMap', async (ns, key) => {
    if (legacy && ns === 'line') return new Map([[0, reply]]);
    if (legacy && ns === 'names' && !key.includes('_snames_')) {
      return new Map([[1, JSON.stringify([...book.map])], [2, '[]']]);
    }
    return new Map(maps.get(ns + key));
  });
  t.mock.method(database, 'saveMap', async (ns, key, pairs) => {
    const dest = maps.get(ns + key) || new Map();
    for (const [id, value] of pairs) dest.set(id, value);
    maps.set(ns + key, dest);
    return true;
  });
  t.mock.method(axios, 'post', async (_url, body) => {
    const prompt = body.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n';
    const index = prompt.lastIndexOf(marker);
    calls.push(index < 0 ? 'book' : 'punctuation');
    const value = index < 0 ? { persons: classify ? [naruto, 'جون مايكل سميث'] : [], entities: [city], ambiguous: [] }
      : JSON.parse(prompt.slice(index + marker.length)).map(row => ({ id: row.id, text: reply.replace(/<[^>]*>|\{[^}]*\}/g, '').replaceAll('\n', '\\N') }));
    return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] } };
  });
  let id = 192000000;
  for (const ext of ['srt', 'ass']) {
    const correct = ext === 'srt' ? correction.handleCorrectionSrt : correction.handleCorrectionAss;
    for (const [source, draft, expected, unclassified] of [...rows, [
      '<i>وصل هاري</i>\nبوتر قبلنا.', '<i>وصل هاري</i>\nبوتر قبلنا.', '<i>وصل "هاري</i>\nبوتر" قبلنا.'
    ], [rows[0][0], rows[0][1], rows[0][0], true]]) {
      classify = !unclassified;
      const usePin = source.includes('هاري');
      pins = usePin ? { p: ['هاري بوتر'] } : {};
      const tags = s => ext === 'ass' ? s.replace('<i>', '{\\i1}').replace('</i>', '{\\i0}') : s;
      const sourceFile = file(ext, tags(source), '\r\n', '\\n');
      const request = async movie => {
        calls.length = 0;
        shared.dropLineCaches(() => true);
        const r = await correct('https://fixture.invalid/split.' + ext, ['mock-key'],
          'gemini-3.1-flash-lite', null, 'tt' + movie + ':1:1', null, { preloadedText: sourceFile });
        assert.equal(r.missing, 0);
        assert.equal(r.rejected, 0, JSON.stringify({ ext, source, reply, legacy }));
        const content = r.content.replace(/\r\n/g, '\n').replace(/\u200f/g, '').trimEnd();
        assert.equal(content, file(ext, tags(expected)).trimEnd());
        return calls.slice();
      };
      reply = tags(draft);
      assert.deepEqual((await request(++id)).sort(), ['book', 'punctuation']);
      assert.deepEqual(await request(id), []);
      reply = tags(expected);
      assert.deepEqual((await request(++id)).sort(), ['book', 'punctuation']);
      if (!usePin && !unclassified) {
        reply = tags(draft);
        legacy = true;
        assert.deepEqual(await request(++id), []);
        legacy = false;
      }
    }
  }
});

test('Telegram external marks and saved-track commands use the full cue without crossing its timing', async () => {
  for (const ext of ['srt', 'ass']) {
    const source = 'وصل (أوزوماكي\nناروتو) قبل الجميع.';
    const expected = 'وصل "أوزوماكي\nناروتو" قبل الجميع.';
    const parse = s => external.parse(Buffer.from(file(ext, s)), 'fixture.' + ext);
    const fix = (s, pin = { p: [naruto] }) => external.processSub(parse(s), 'marks', {}, null, 'fixture', pin);
    assert.equal(await fix(source), file(ext, expected));
    assert.equal(await fix(source, { p: [naruto], blocked: [naruto] }), file(ext, source));
    const voice = '"وصل (أوزوماكي\nناروتو) قبل الجميع."';
    assert.equal(await fix(voice), file(ext, voice));
    const [op] = names._t.compileOps([{ op: 'person', word: naruto }]);
    for (const [s, w] of [['(أوزوماكي\nناروتو) وصل.', '"أوزوماكي\nناروتو" وصل.'],
      ['رأيت أوزوماكي\nناروتو قرب المحطة.', 'رأيت "أوزوماكي\nناروتو" قرب المحطة.']]) {
      assert.equal(names._t.mapCues(file(ext, s), op.fn).content, file(ext, w));
    }
    const a = file(ext, 'وصل أوزوماكي');
    const b = file(ext, 'ناروتو قبل الجميع.').replace('00:00:01', '00:00:05').replace('0:00:01.', '0:00:05.');
    const two = a + (ext === 'ass' ? b.slice(HEADER.length) : b.replace(/^1/, '2'));
    const parsed = external.parse(Buffer.from(two), 'fixture.' + ext);
    assert.equal(await external.processSub(parsed, 'marks', {}, null, 'fixture', { p: [naruto] }), two);
  }
});

const four = 'جيمس هنري ديفيد ميلر';
const alternateFour = 'جيمس جون مايكل سميث';
const five = 'بيتر جون مايكل توماس سميث';
const six = 'روبرت جون مايكل جون توماس سميث';
const across = 'روبرت جيمس ديفيد هنري ميلر';
const institution = 'معهد علوم المحيطات في ستانفورد';

test('ARA long names: whole-name priority, exact authored marks, and the six-word bound', () => {
  const people = [four, alternateFour, five, six, across, 'جون مايكل سميث', 'جيمس هنري', 'ميلر'];
  const map = new Map(people.map(n => [nb.bookKey(n), person]));
  map.set(nb.bookKey(institution), entity);
  const longBook = nb.makeBook(map);
  const ambiguous = nb.makeBook(new Map([[nb.bookKey(four), { ...person, ambig: true }]]));
  for (const name of [four, alternateFour, five, six]) {
    for (const [a, b] of [['', ' وصل.'], ['قال ', ' إنه عاد.'], ['شاهدت ', '.']]) {
      for (const [l, r] of [['', ''], ['(', ')'], ['"', '"']]) {
        const value = a + l + name + r + b;
        assert.equal(longBook.apply(value), a + '"' + name + '"' + b);
      }
    }
    const pinned = nb.applyPins(nb.makeBook(new Map([[nb.bookKey('جون مايكل سميث'), person]])), { p: [name] });
    assert.equal(pinned.lookup(name)?.pinned, true);
    assert.equal(pinned.apply(name + ' وصل.'), '"' + name + '" وصل.');
  }
  const seven = six + ' جونيور';
  assert.equal(nb.applyPins(null, { p: [seven] }).lookup(seven), null);
  assert.equal(longBook.lookup(seven), null);
  assert.equal(nb.makeBook(new Map()).apply('قال ' + four + '.'), 'قال ' + four + '.');
  assert.equal(longBook.apply('زار ' + institution + '.'), 'زار (' + institution + ').');
  assert.equal(longBook.apply('زار "' + institution + '".'), 'زار "' + institution + '".');
  const airport = 'مطار جون إف كينيدي الدولي';
  const airportBook = nb.makeBook(new Map([[nb.bookKey(airport), entity]]));
  const airportSource = '"' + airport + '" وصل قبلنا.';
  const airportDraft = airport + ' وصل قبلنا.';
  assert.equal(airportBook.apply(airportDraft, nb.translatorFlags(airportSource, airportDraft, airportBook),
    true, airportSource), '(' + airport + ') وصل قبلنا.');
  assert.equal(ambiguous.apply('قال ' + four + '.'), 'قال ' + four + '.');
  const authored = 'قال (' + four + ').';
  const plain = 'قال ' + four + '.';
  assert.equal(ambiguous.apply(plain, nb.translatorFlags(authored, plain, ambiguous), true, authored),
    'قال "' + four + '".');
  assert.equal(nb.applyNameExclusions(authored, 'قال "' + four + '".', new Set([nb.bookKey(four)])), plain);
});

test('ARA long names: existing split pass keeps tags, line separators and quote protections', () => {
  const longBook = nb.makeBook(new Map([[nb.bookKey(across), person], [nb.bookKey('روبرت جيمس'), person],
    [nb.bookKey('هنري ميلر'), person], [nb.bookKey(institution), entity]]));
  for (const separator of ['\n', '\r\n', '\\N', '\\n']) {
    const name = ['روبرت جيمس', 'ديفيد', 'هنري', 'ميلر'].join(separator);
    const source = '(\u061c<i>' + name + '</i>\u2069) وصل قبلنا.';
    assert.equal(longBook.apply(source), source.replace('(', '"').replace(')', '"'));
    const phrase = 'معهد علوم' + separator + 'المحيطات في ستانفورد';
    assert.equal(longBook.apply('زار ' + phrase + '.'), 'زار (' + phrase + ').');
    assert.equal(longBook.apply('زار "' + phrase + '".'), 'زار "' + phrase + '".');
  }
  const voice = '"التقيت (' + across.replace('ديفيد ', 'ديفيد\n') + ') مساءً."';
  assert.equal(nb.markSplitNames(voice, voice, voice, longBook.map), voice);
});

test('ARA long names: real book intake, SRT and ASS, fresh, saved and legacy maps', async t => {
  const maps = new Map();
  const trace = [];
  const extracted = [four, alternateFour, five, six, across, 'جون مايكل سميث'];
  let draft, legacy = false;
  let pins = {};
  let classify = true;
  t.mock.method(database, 'loadPins', async () => ({ ok: true, value: pins }));
  t.mock.method(database, 'loadMap', async (ns, key) => {
    if (legacy && ns === 'line') return new Map([[0, draft]]);
    if (legacy && ns === 'names' && !key.includes('_snames_')) {
      return new Map([[1, JSON.stringify([...extracted.map(n => [nb.bookKey(n), person]), [nb.bookKey(institution), entity]])], [2, '[]']]);
    }
    return new Map(maps.get(ns + key));
  });
  t.mock.method(database, 'saveMap', async (ns, key, pairs) => {
    const dest = maps.get(ns + key) || new Map();
    for (const [id, value] of pairs) dest.set(id, value);
    maps.set(ns + key, dest);
    return true;
  });
  t.mock.method(axios, 'post', async (_url, body) => {
    const p = body.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n';
    const i = p.lastIndexOf(marker);
    trace.push(i < 0 ? 'book' : 'punctuation');
    if (i < 0) assert.match(p, /full name of 2-6 words/);
    const value = i < 0 ? { persons: classify ? [...extracted, six + ' جونيور'] : [], entities: classify ? [institution] : [], ambiguous: [] }
      : JSON.parse(p.slice(i + marker.length)).map(row => ({ id: row.id, text: draft.replaceAll('\n', '\\N') }));
    return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] } };
  });
  const scenarios = [
    [four + ' وصل قبلنا.', four + ' وصل قبلنا.', '"' + four + '" وصل قبلنا.'],
    ['التقيت (' + alternateFour + ') بعد المؤتمر.', 'التقيت ' + alternateFour + ' بعد المؤتمر.',
      'التقيت "' + alternateFour + '" بعد المؤتمر.'],
    ['التقيت (' + five + ') بعد المؤتمر.', 'التقيت ' + five + ' بعد المؤتمر.',
      'التقيت "بيتر جون مايكل\nتوماس سميث" بعد المؤتمر.'],
    ['التقيت (' + six + ') بعد المؤتمر.', 'التقيت ' + six + ' بعد المؤتمر.',
      'التقيت "روبرت جون مايكل جون\nتوماس سميث" بعد المؤتمر.'],
    ['(روبرت جيمس\nديفيد\nهنري\nميلر) وصل قبلنا.', 'روبرت جيمس\nديفيد\nهنري\nميلر وصل قبلنا.',
      '"روبرت جيمس\nديفيد\nهنري\nميلر" وصل قبلنا.'],
    ['زار ' + institution + '.', 'زار ' + institution + '.', 'زار (' + institution + ').'],
    ['ظهر ' + alternateFour + ' في التسجيل.', 'ظهر ' + alternateFour + ' في التسجيل.',
      'ظهر "' + alternateFour + '" في التسجيل.', [alternateFour]],
    [four + ' وصل قبلنا.', four + ' وصل قبلنا.', four + ' وصل قبلنا.', []],
  ];
  let id = 193000000;
  for (const ext of ['srt', 'ass']) {
    const correct = ext === 'srt' ? correction.handleCorrectionSrt : correction.handleCorrectionAss;
    for (const [source, plain, expected, pinned] of scenarios) {
      classify = !pinned;
      pins = { p: pinned || [] };
      const request = async (movie, want, wantCalls) => {
        trace.length = 0;
        shared.dropLineCaches(() => true);
        const r = await correct('https://fixture.invalid/long.' + ext, ['mock-key'],
          'gemini-3.1-flash-lite', null, 'tt' + movie + ':1:1', null, { preloadedText: file(ext, source) });
        assert.equal(r.missing, 0);
        assert.equal(r.content.replace(/\r\n/g, '\n').replace(/\u200f/g, '').trimEnd(), file(ext, want).trimEnd());
        assert.deepEqual(trace.slice().sort(), wantCalls);
      };
      draft = plain;
      await request(++id, expected, ['book','punctuation']);
      await request(id, expected, []);
      if (pinned) continue;
      // For historical wrapping cases, reprocess with the original input's shape.
      draft = source.includes('\n') ? expected : expected.replaceAll('\n', ' ');
      await request(++id, expected, ['book','punctuation']);
      draft = plain;
      legacy = true;
      await request(++id, expected.replaceAll('\n', source.includes('\n') ? '\n' : ' '), []);
      legacy = false;
    }
  }
});

test('Telegram names: long documented commands and pinned external SRT/ASS are applied', async () => {
  assert.deepEqual(names._t.parseRegex('نصص ' + six), [{ op: 'person', word: six }]);
  assert.deepEqual(names._t.validateOps([{ op: 'person', word: six + ' جونيور' }]), []);
  for (const ext of ['srt', 'ass']) {
    for (const name of [four, five, six]) {
      const [op] = names._t.compileOps(await names._t.parseOps('نصص ' + name));
      const source = 'ظهر ' + name + ' هنا.';
      const expected = 'ظهر "' + name + '" هنا.';
      assert.equal(names._t.mapCues(file(ext, source), op.fn).content, file(ext, expected));
      const split = name.replace(' ', '\n');
      const raw = file(ext, 'قال (' + split + ') إنه وصل.');
      const parsed = external.parse(Buffer.from(raw), 'fixture.' + ext);
      assert.equal(await external.processSub(parsed, 'marks', {}, null, 'fixture', { p: [name] }),
        file(ext, 'قال "' + split + '" إنه وصل.'));
    }
  }
});

const family = ['و','ب','ل','ك','ف','س','ت','ن','ي','أ','إ','ا','وب','ول','وك','فب','فل','فك'];
const prefixForm = pre => pre + (/^[وأإا]$/.test(pre) ? '' : 'ـ');

test('ARA prefixes: all approved prefixes isolate verified one-to-six-word names, including split names', () => {
  const cases = ['ساسكي', naruto, 'جون مايكل سميث', alternateFour, five, six];
  for (const pre of family) for (const name of cases) for (const separator of [' ', '\n', '\r\n', '\\N', '\\n']) {
    const shape = name.replace(' ', separator);
    for (const [l, r] of [['(', ')'], ['"', '"']]) {
      const s = 'ظهر ' + l + pre + shape + r + ' في التسجيل.';
      const expect = 'ظهر ' + prefixForm(pre) + '"' + shape + '" في التسجيل.';
      for (const candidate of [nb.applyPins(null, { p: [name] }), nb.makeBook(new Map([[nb.bookKey(name), person]]))]) {
        assert.equal(nb.isolateNamePrefixes(s, s, candidate), expect, JSON.stringify({ pre, name, separator }));
        assert.equal(nb.isolateNamePrefixes(s, expect, candidate), expect);
      }
    }
  }
});

test('ARA prefixes: entity glyph and voice-over envelope are retained; spaces need attachment evidence', () => {
  const b = nb.applyPins(null, { p: ['ساسكي'], c: ['لندن', 'باريس', city] });
  for (const prefix of family) {
    const form = prefixForm(prefix);
    const quoted = 'زار ' + prefix + '"لندن" أمس.';
    assert.equal(nb.isolateNamePrefixes(quoted, 'زار ' + prefix + ' "لندن" أمس.', b),
      'زار ' + form + '"لندن" أمس.');
    const voice = '"تحدثنا (' + prefix + 'ساسكي) قبل قليل."';
    const v = '"تحدثنا ' + form + '(ساسكي) قبل قليل."';
    assert.equal(nb.isolateNamePrefixes(voice, voice, b, new Set(), true), v);
    assert.equal(nb.isolateNamePrefixes(voice, v, b, new Set(), true), v);
    const removed = '"تحدثنا ' + prefix + 'ساسكي قبل قليل."';
    assert.equal(nb.isolateNamePrefixes(voice, removed, b, new Set(), true), removed);
  }
  const joined = 'تم الاتصال بـ(لندن)؛ انتظر هنا.';
  const spaced = 'تم الاتصال بـ (لندن)؛ انتظر هنا.';
  assert.equal(nb.isolateNamePrefixes(joined, spaced, b), joined);
  assert.equal(nb.isolateNamePrefixes(spaced, spaced, b), spaced);
  const authentic = 'قال و "ساسكي" هنا.';
  assert.equal(nb.isolateNamePrefixes(authentic, authentic, b), authentic);
  const typographic = 'قال “ساسكي” و“لندن”.';
  const historical = 'قال "ساسكي" و (لندن).';
  assert.equal(nb.isolateNamePrefixes(typographic, historical, b), historical);
});

test('ARA prefixes: tags are not moved and whole names, neutral words and absent books stay protected', () => {
  const b = nb.applyPins(null, { p: ['ساسكي', 'بسام', 'وسام', 'سام', 'علي', 'خالد', 'ندى', 'سينجو', naruto] });
  for (const [tag, end] of [['<i>', '</i>'], ['<b>', '</b>'], ['<font color="#ffee00">', '</font>'],
    ['{\\i1}', '{\\i0}'], ['{\\b1}', '{\\b0}'], ['{\\c&H00EEFF&}', '{\\c}']]) {
    const source = 'قال الشاهد إن ب\u061c' + tag + '"ساسكي"' + end + '\u2069 كان حاضرًا.';
    const expected = source.replace('ب\u061c', 'بـ\u061c');
    assert.equal(nb.isolateNamePrefixes(source, source, b), expected);
    assert.equal(nb.isolateNamePrefixes(source, expected, b), expected);
    const nested = 'قال (و' + tag + 'أوزوماكي\nناروتو' + end + ') قبل الجميع.';
    assert.equal(nb.isolateNamePrefixes(nested, nested, b),
      'قال و' + tag + '"أوزوماكي\nناروتو' + end + '" قبل الجميع.');
  }
  for (const s of ['وصل "بسام" قبل الجميع.', 'وصل "وسام" قبل الجميع.', 'هذا الشخص خالد لا يموت.',
    'غطّت ندى الصباح العشب.', 'سينجو من الموت.', 'وضع ذلك عليّ.', 'قال ب\n"ساسكي" هنا.',
    'قال (و<foo>ب</foo>ساسكي) هنا.']) {
    assert.equal(nb.isolateNamePrefixes(s, s, b), s);
  }
  const s = 'قال (وساسكي) قبل الجميع.';
  assert.equal(nb.isolateNamePrefixes(s, s, null), s);
  assert.equal(nb.isolateNamePrefixes(s, s, b, new Set([nb.bookKey('ساسكي')])), s);
  const partial = nb.makeBook(new Map([[nb.bookKey('ساسكي'), { kind:'person', ambig: true }]]));
  partial.complete = false;
  assert.equal(nb.isolateNamePrefixes(s, s, partial), 'قال و"ساسكي" قبل الجميع.');
  assert.equal(nb.isolateNamePrefixes('قال وساسكي قبل الجميع.', 'قال "وساسكي" قبل الجميع.', partial),
    'قال "وساسكي" قبل الجميع.');
});

test('ARA prefixes: SRT/ASS entry points isolate boundary marks on fresh and persisted results', async t => {
  const maps = new Map();
  let draft, legacy = false, requests = 0;
  const persons = ['ساسكي', naruto, alternateFour, six];
  const entities = ['لندن', 'باريس', city];
  const savedBook = [...persons.map(n => [nb.bookKey(n), person]), ...entities.map(n => [nb.bookKey(n), entity])];
  t.mock.method(database, 'loadPins', async () => ({ ok: true, value: {} }));
  t.mock.method(database, 'loadMap', async (ns, key) => {
    if (legacy && ns === 'line') return new Map([[0, draft]]);
    if (legacy && ns === 'names' && !key.includes('_snames_')) return new Map([[1, JSON.stringify(savedBook)], [2, '[]']]);
    return new Map(maps.get(ns + key));
  });
  t.mock.method(database, 'saveMap', async (ns, key, pairs) => {
    const dest = maps.get(ns + key) || new Map();
    for (const [id, value] of pairs) dest.set(id, value);
    maps.set(ns + key, dest);
    return true;
  });
  t.mock.method(axios, 'post', async (_url, body) => {
    const p = body.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n';
    const i = p.lastIndexOf(marker);
    if (i >= 0) requests++;
    const value = i < 0 ? { persons, entities, ambiguous: [] }
      : JSON.parse(p.slice(i + marker.length)).map(row => ({ id: row.id, text: draft.replace(/<[^>]*>|\{[^}]*\}/g, '').replaceAll('\n', '\\N') }));
    return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] } };
  });
  const examples = [
    ['قال الشاهد إن (وأوزوماكي ناروتو) كان حاضرًا.', 'قال الشاهد إن (وأوزوماكي ناروتو) كان حاضرًا.',
      'قال الشاهد إن و"أوزوماكي\nناروتو" كان حاضرًا.', 'قال الشاهد إن و"أوزوماكي ناروتو" كان حاضرًا.'],
    ['تحدثت مع (بأوزوماكي\nناروتو) أمس.', 'تحدثت مع (بأوزوماكي\nناروتو) أمس.', 'تحدثت مع بـ"أوزوماكي\nناروتو" أمس.'],
    ['التقيت (بجيمس جون مايكل سميث) أمس.', 'التقيت (بجيمس جون مايكل سميث) أمس.', 'التقيت بـ"جيمس جون مايكل سميث" أمس.'],
    ['(وروبرت جون مايكل\nجون توماس سميث) وصل قبلنا.', '(وروبرت جون مايكل\nجون توماس سميث) وصل قبلنا.',
      'و"روبرت جون مايكل\nجون توماس سميث" وصل قبلنا.'],
    ['أشار المراسل إلى و"لندن" في التقرير.', 'أشار المراسل إلى و"لندن" في التقرير.', 'أشار المراسل إلى و(لندن) في التقرير.'],
    ['تم الاتصال بـ(لندن)؛ انتظر هنا.', 'تم الاتصال بـلندن؛ انتظر هنا.', 'تم الاتصال بـ(لندن)؛ انتظر هنا.'],
    ['سافرنا (لنيويورك\nسيتي) صباحًا.', 'سافرنا (لنيويورك\nسيتي) صباحًا.', 'سافرنا لـ(نيويورك\nسيتي) صباحًا.'],
    ['"قال الشاهد إن (وساسكي) كان حاضرًا."', '"قال الشاهد إن (وساسكي) كان حاضرًا."', '"قال الشاهد إن و(ساسكي) كان حاضرًا."'],
    ['"تحدثنا (بساسكي) قبل قليل."', '"تحدثنا (بساسكي) قبل قليل."', '"تحدثنا بـ(ساسكي) قبل قليل."'],
    ['قال الشاهد إن ب<i>"ساسكي"</i> كان حاضرًا.', 'قال الشاهد إن ب<i>"ساسكي"</i> كان حاضرًا.',
      'قال الشاهد إن بـ<i>"ساسكي"</i> كان حاضرًا.'],
  ];
  let id = 194000000;
  for (const ext of ['srt', 'ass']) {
    const correct = ext === 'srt' ? correction.handleCorrectionSrt : correction.handleCorrectionAss;
    const tags = s => ext === 'ass' ? s.replace('<i>', '{\\i1}').replace('</i>', '{\\i0}') : s;
    for (const [source, plain, expected, legacyExpected = expected] of examples) {
      const request = async (movie, want, calls) => {
        requests = 0;
        shared.dropLineCaches(() => true);
        const r = await correct('https://fixture.invalid/prefix.' + ext, ['mock-key'],
          'gemini-3.1-flash-lite', null, 'tt' + movie + ':1:1', null, { preloadedText: file(ext, tags(source)) });
        assert.equal(r.missing, 0);
        assert.equal(r.content.replace(/\r\n/g, '\n').replace(/\u200f/g, '').trimEnd(), file(ext, tags(want)).trimEnd());
        assert.equal(requests, calls);
      };
      draft = tags(plain);
      await request(++id, expected, 1);
      await request(id, expected, 0);
      draft = tags(source.includes('\n') ? expected : expected.replaceAll('\n', ' '));
      await request(++id, expected, 1);
      draft = tags(plain);
      legacy = true;
      await request(++id, legacyExpected, 0);
      legacy = false;
    }
  }
});

function occurrence(source, draft, dictionary, kinds = new Map()) {
  const flags = [nb.translatorFlags(source, draft, dictionary)];
  const propagated = nb.propagateNamesT([draft], [true], kinds, dictionary, flags);
  const [marked] = nb.applyNameBook(propagated, [true], dictionary, flags, [{ text: source }]);
  return nb.wrapMaddaNames(source, marked);
}

test('ARA occurrence protection: bare protected tokens keep spelling and lose only unsupported marks', () => {
  const dictionary = nb.makeBook(new Map(
    ['علي','وعلي','نمنى','منى','الى','أليس','خالد','ندى','قمر','مات','سينجو','سام','آلان','ولين','لين']
      .map(s => [nb.bookKey(s), person])
  ));
  const samples = [
    ['ورد لفظ وعلي في المعجم.', 'ورد لفظ "وعلي" في المعجم.', 'ورد لفظ وعلي في المعجم.'],
    ['ورد لفظ نمنى في المعجم.', 'ورد لفظ "نمني" في المعجم.', 'ورد لفظ نمني في المعجم.'],
    ['ورد لفظ الى في المعجم.', 'ورد لفظ "إلى" في المعجم.', 'ورد لفظ إلى في المعجم.'],
    ['أليس هذا ما قلته؟', '"أليس" هذا ما قلته؟', 'أليس هذا ما قلته؟'],
    ['تحدثت مع ولين بعد الاجتماع.', 'تحدثت مع ولين بعد الاجتماع.', 'تحدثت مع "ولين" بعد الاجتماع.']
  ];
  for (const [s,d,w] of samples) {
    assert.equal(occurrence(s,d,dictionary),w);
    assert.equal(occurrence(s,w,dictionary),w);
  }
  for (const name of ['علي','خالد','ندى','قمر','أليس','مات','سينجو','سام','آلان']) {
    const authored = 'وصل "' + name + '" إلى المحطة.';
    assert.equal(occurrence(authored, 'وصل ' + name + ' إلى المحطة.', dictionary), authored);
  }
  const tagged = 'ورد لفظ <i>وعلي</i> في المعجم.';
  assert.equal(occurrence(tagged, tagged.replace('وعلي', '"وعلي"'), dictionary), tagged);
});

test('ARA occurrence protection: authored whole names win and madda does not transfer an occurrence mark', () => {
  for (const [name, fragment] of [['وسام','سام'],['بسام','سام'],['بشير','شير'],['بلال','لال'],
    ['بنان','نان'],['فادي','ادي'],['وليد','ليد']]) {
    const dictionary = nb.makeBook(new Map([[nb.bookKey(fragment), person]]));
    const bare = 'تحدثت مع ' + name + ' بعد الاجتماع.';
    const marked = 'تحدثت مع "' + name + '" بعد الاجتماع.';
    assert.equal(occurrence(bare,bare,dictionary),bare);
    assert.equal(occurrence(marked,bare,dictionary),marked);
    assert.equal(occurrence(marked.replace('"'+name+'"','('+name+')'),bare,dictionary),marked);
    assert.equal(occurrence(marked,marked,dictionary),marked);
  }
  const dictionary = nb.makeBook(new Map([[nb.bookKey('آلان'), person],[nb.bookKey('نيكولاس'), person]]));
  for (const source of ['قال "آلان" إن لفظ آلان وارد في المعجم.',
    'ورد لفظ آلان في المعجم\nثم وصل "آلان" إلى المحطة.',
    '"آلان" حضر في الصباح\nولفظ آلان معروف ثم غادر "آلان".']) {
    // Simulate the punctuation model moving the marks to the single bare occurrence.
    const draft = source.replaceAll('"آلان"', 'آلان').replace('لفظ آلان', 'لفظ "آلان"');
    assert.equal(occurrence(source,draft,dictionary),source);
    assert.equal(occurrence(source,source,dictionary),source);
  }
  const oldMadda = 'قال آلان إن القطار تأخر.';
  assert.equal(nb.wrapMaddaNames(oldMadda,oldMadda),'قال "آلان" إن القطار تأخر.');
  const clear = 'وصل نيكولاس بعد الاجتماع.';
  assert.equal(occurrence(clear,clear,dictionary),'وصل "نيكولاس" بعد الاجتماع.');
});

test('ARA occurrence protection: a partial empty book checks the existing diacritic rule, not other quotes', () => {
  const partial = nb.makeBook(new Map());
  partial.complete = false;
  const s = 'ظهر عليّ أن الأمر صعب.';
  const d = 'ظهر "عليّ" أن الأمر صعب.';
  assert.equal(occurrence(s,d,partial),s);
  assert.equal(occurrence(d,d,partial),d);
  const noEvidence = 'تحدثنا مع "فلان" عند الباب.';
  assert.equal(occurrence(noEvidence.replaceAll('"',''),noEvidence,partial),noEvidence);
  assert.equal(nb.applyNameBook([d],[true],null,[nb.translatorFlags(s,d)],[{text:s}])[0],d);
  const noisy = 'التقيت أوزوماكي\u00a0ناروتو عند الباب.';
  const source = noisy.replace('أوزوماكي\u00a0ناروتو','(أوزوماكي\u00a0ناروتو)');
  const exact = nb.makeBook(new Map([[nb.bookKey(naruto),person]]));
  assert.equal(occurrence(source,noisy,exact),source.replace('(', '"').replace(')', '"'));
  assert.equal(occurrence(source,noisy,nb.makeBook(new Map())),noisy);
});

test('ARA occurrence protection: SRT and ASS remain stable on fresh, written-cache and old-cache reads', async t => {
  const people = ['علي','وعلي','منى','نمنى','الى','آلان','سام','أليس',naruto];
  const entries = people.map(n=>[nb.bookKey(n),person]);
  const maps = new Map();
  let reply, legacy = false, punctuate = 0;
  t.mock.method(database,'loadPins',async()=>({ok:true,value:{}}));
  t.mock.method(database,'loadMap',async(ns,key)=>{
    if (legacy && ns==='line') return new Map([[0,reply]]);
    if (legacy && ns==='names' && !key.includes('_snames_')) return new Map([[1,JSON.stringify(entries)],[2,'[]']]);
    return new Map(maps.get(ns+key));
  });
  t.mock.method(database,'saveMap',async(ns,key,pairs)=>{
    const data=maps.get(ns+key)||new Map();
    for(const [id,value] of pairs)data.set(id,value);
    maps.set(ns+key,data);
    return true;
  });
  t.mock.method(axios,'post',async(_url,body)=>{
    const p=body.contents[0].parts[0].text, marker='Content to punctuate:\n', i=p.lastIndexOf(marker);
    if(i>=0)punctuate++;
    const j=p.lastIndexOf('Words:\n');
    const out=i>=0?JSON.parse(p.slice(i+marker.length)).map(({id})=>({id,text:reply})):
      j>=0?JSON.parse(p.slice(j+7)).map(({w})=>({w,k:'none'})):{persons:people,entities:[],ambiguous:[]};
    return {data:{candidates:[{content:{parts:[{text:JSON.stringify(out)}]}}]}};
  });
  const rows = [
    ['ورد لفظ وعلي في المعجم.','ورد لفظ "وعلي" في المعجم.','ورد لفظ وعلي في المعجم.'],
    ['ورد لفظ نمنى في المعجم.','ورد لفظ "نمنى" في المعجم.','ورد لفظ نمني في المعجم.','ورد لفظ نمنى في المعجم.'],
    ['ورد لفظ الى في المعجم.','ورد لفظ "الى" في المعجم.','ورد لفظ إلى في المعجم.','ورد لفظ الى في المعجم.'],
    ['قال "آلان" إن لفظ آلان وارد في المعجم.','قال آلان إن لفظ "آلان" وارد في المعجم.','قال "آلان" إن لفظ آلان وارد في المعجم.'],
    ['تحدثت مع (وسام) بعد الاجتماع.','تحدثت مع وسام بعد الاجتماع.','تحدثت مع "وسام" بعد الاجتماع.'],
    ['تحدثت مع "وسام" بعد الاجتماع.','تحدثت مع وسام بعد الاجتماع.','تحدثت مع "وسام" بعد الاجتماع.'],
    ['أليس هذا ما قلته؟','"أليس" هذا ما قلته؟','أليس هذا ما قلته؟'],
    ['التقيت (أوزوماكي\u00a0ناروتو) عند الباب.','التقيت أوزوماكي\u00a0ناروتو عند الباب.','التقيت "أوزوماكي\u00a0ناروتو" عند الباب.'],
  ];
  let id=195000000;
  for(const ext of ['srt','ass']){
    const correct=ext==='srt'?correction.handleCorrectionSrt:correction.handleCorrectionAss;
    for(const [s,d,w,wOld=w] of rows){
      const run=async (n,expected,calls)=>{
        punctuate=0; shared.dropLineCaches(()=>true);
        const r=await correct('https://fixture.invalid/occurrence.'+ext,['mock-key'],'gemini-3.1-flash-lite',null,
          'tt'+n+':1:1',null,{preloadedText:file(ext,s)});
        assert.equal(r.missing,0);
        assert.equal(r.content.replace(/\r\n/g,'\n').replace(/\u200f/g,'').trimEnd(),file(ext,expected).trimEnd());
        assert.equal(punctuate,calls);
      };
      reply=d; await run(++id,w,1); await run(id,w,0);
      reply=w; await run(++id,w,1);
      reply=d; legacy=true; await run(++id,wOld,0); legacy=false;
    }
  }
});

test('ARA voice: restore a confirmed outer envelope and reconcile only evidenced inner marks', () => {
  const book = nb.makeBook(new Map([['بسام',person],['ساسكي',person],[nb.bookKey(naruto),person]]));
  const s = '"وصل بسام في الصباح."';
  const marked = '"وصل (بسام) في الصباح."';
  for (const names of [null, nb.makeBook(new Map()), book]) {
    assert.equal(nb.restoreWholeVoice(s,'وصل بسام في الصباح.',names),s);
    assert.equal(nb.restoreWholeVoice(marked,'وصل بسام في الصباح.',names),marked);
    assert.equal(nb.restoreWholeVoice(marked,'"وصل بسام في الصباح."',names),marked);
    assert.equal(nb.restoreWholeVoice(marked,'"وصل "بسام" في الصباح."',names),marked);
    assert.equal(nb.restoreWholeVoice(marked,marked,names),marked);
  }
  assert.equal(nb.restoreWholeVoice(s,marked,book),s);
  assert.equal(nb.restoreWholeVoice(s,marked,null),marked); // don't guess that an unknown parenthesis is a name
  assert.equal(nb.restoreWholeVoice(s,'"وصل (بسام في الصباح)."',book),'"وصل (بسام في الصباح)."');
  assert.equal(nb.restoreWholeVoice('"وصل بسام [من بعيد] في الصباح."',
    '"وصل بسام [من بعيد] في الصباح."',book),'"وصل بسام [من بعيد] في الصباح."');
  assert.equal(nb.restoreWholeVoice(marked,'"وصل خالد في الصباح."',book),'"وصل خالد في الصباح."');
  const uncertain = '"وصل "بسام" في الصباح."';
  assert.equal(nb.restoreWholeVoice(uncertain,'وصل بسام في الصباح.',book),'وصل بسام في الصباح.');
  const cityBook=nb.applyPins(null,{c:['جامعة جنوب كاليفورنيا']});
  assert.equal(nb.restoreWholeVoice('"جامعة جنوب كاليفورنيا"','(جامعة جنوب كاليفورنيا)',cityBook),'(جامعة جنوب كاليفورنيا)');
  assert.equal(nb.restoreWholeVoice('"عاد (ساسكي!) قبل قليل."','"عاد ساسكي! قبل قليل."',book),'"عاد ساسكي! قبل قليل."');
});

test('ARA voice: compound caps, separators and historical prefixed forms survive replay', () => {
  const names = ['أوزوماكي ناروتو','جون مايكل سميث',alternateFour,five,six];
  const b = nb.applyPins(null,{p:[...names,'ساسكي']});
  for (const sep of [' ', '\n', '\r\n', '\\N']) {
    for (const name of names) {
      const rendered = name.replace(' ',sep);
      const original = '"وصل ('+rendered+') قبل الجميع."';
      const bare = original.replace(/[()]/g,'');
      assert.equal(nb.restoreWholeVoice(original,bare,b),original);
      assert.equal(nb.restoreWholeVoice(original,original,b),original);
    }
  }
  for (const [tag, close] of [['<i>','</i>'],['{\\b1}','{\\b0}']]) {
    const s = '"عاد '+tag+'(ساسكي)'+close+' قبل قليل!"';
    const draft = s.replace(/[()]/g,'');
    assert.equal(nb.restoreWholeVoice(s,draft,b),s);
  }
  for (const pre of family) {
    const authored = '"تحدثنا ('+pre+'ساسكي) قبل قليل."';
    const expected = '"تحدثنا '+prefixForm(pre)+'(ساسكي) قبل قليل."';
    assert.equal(nb.isolateNamePrefixes(authored, nb.restoreWholeVoice(authored,authored,b),b,new Set(),true),expected);
    assert.equal(nb.restoreWholeVoice(authored,expected,b),expected);
  }
});

test('ARA voice: actual SRT and ASS use the same evidence on fresh, saved and injected old lines', async t => {
  const persons=['بسام','ساسكي',naruto,alternateFour,five,six];
  const saved=persons.map(n=>[nb.bookKey(n),person]);
  const maps=new Map();
  let draft, legacy=false, calls=0;
  t.mock.method(database,'loadPins',async()=>({ok:true,value:{}}));
  t.mock.method(database,'loadMap',async(ns,key)=>{
    if(legacy&&ns==='line')return new Map([[0,draft]]);
    if(legacy&&ns==='names'&&!key.includes('_snames_'))return new Map([[1,JSON.stringify(saved)],[2,'[]']]);
    return new Map(maps.get(ns+key));
  });
  t.mock.method(database,'saveMap',async(ns,key,values)=>{
    const rows=maps.get(ns+key)||new Map();
    for(const [id,value] of values)rows.set(id,value);
    maps.set(ns+key,rows); return true;
  });
  t.mock.method(axios,'post',async(_url,body)=>{
    const p=body.contents[0].parts[0].text, marker='Content to punctuate:\n', i=p.lastIndexOf(marker);
    if(i>=0)calls++;
    const v=i<0?{persons,entities:[],ambiguous:[]}:
      JSON.parse(p.slice(i+marker.length)).map(({id})=>({id,text:draft.replaceAll('\n','\\N')}));
    return {data:{candidates:[{content:{parts:[{text:JSON.stringify(v)}]}}]}};
  });
  const bare='وصل بسام في الصباح.';
  const outer='"'+bare+'"';
  const internal='"وصل (بسام) في الصباح."';
  const wrong='"وصل "بسام" في الصباح."';
  const fixtures=[
    [outer,bare,outer], [outer,internal,outer], [outer,wrong,outer],
    [internal,outer,internal], [internal,internal.slice(1,-1),internal],
    [internal,bare,internal], [internal,wrong,internal],
    ['"عاد (ساسكي) قبل قليل".','عاد ساسكي قبل قليل.','"عاد (ساسكي) قبل قليل."'],
    ['"وصل (أوزوماكي\nناروتو) قبل الجميع."','وصل أوزوماكي\nناروتو قبل الجميع.','"وصل (أوزوماكي\nناروتو) قبل الجميع."'],
    ['- "وصل (ساسكي) قبل قليل."\n- رأيت ساسكي قرب المحطة.',
     '- وصل ساسكي قبل قليل.\n- رأيت ساسكي قرب المحطة.',
     '- "وصل (ساسكي) قبل قليل."\n- رأيت "ساسكي" قرب المحطة.'],
    ['- رأيت ساسكي قرب المحطة.\n- "وصل (ساسكي) قبل قليل."',
     '- رأيت ساسكي قرب المحطة.\n- وصل ساسكي قبل قليل.',
     '- رأيت "ساسكي" قرب المحطة.\n- "وصل (ساسكي) قبل قليل."'],
    ['- رأيت ساسكي قرب المحطة.\n- "وصل (ساسكي) قبل قليل."\n- ذهب ساسكي إلى السوق.',
     '- رأيت ساسكي قرب المحطة.\n- وصل ساسكي قبل قليل.\n- ذهب ساسكي إلى السوق.',
     '- رأيت "ساسكي" قرب المحطة.\n- "وصل (ساسكي) قبل قليل."\n- ذهب "ساسكي" إلى السوق.'],
    ['"عاد (وساسكي) قبل قليل!"','عاد وساسكي قبل قليل!','"عاد و(ساسكي) قبل قليل!"'],
    ['"تحدثنا (بساسكي) قبل قليل."', 'تحدثنا بساسكي قبل قليل.','"تحدثنا بـ(ساسكي) قبل قليل."']
  ];
  for (const name of [alternateFour, five, six]) {
    const split = name.replace(' ', '\n');
    const cue = '"وصل (' + split + ') قبل الجميع."';
    fixtures.push([cue, cue.replace(/[()"]/g, ''), cue]);
  }
  let id=196000000;
  for(const ext of ['srt','ass']){
    const correct=ext==='srt'?correction.handleCorrectionSrt:correction.handleCorrectionAss;
    for(const [source,input,want] of fixtures){
      const run=async (work, expectedCalls)=>{
        calls=0;shared.dropLineCaches(()=>true);
        const r=await correct('https://fixture.invalid/voice.'+ext,['mock-key'],'gemini-3.1-flash-lite',null,
          'tt'+work+':1:1',null,{preloadedText:file(ext,source,'\r\n','\\n')});
        assert.equal(r.missing,0);
        assert.equal(r.content.replace(/\r\n/g,'\n').replace(/\u200f/g,'').trimEnd(),file(ext,want).trimEnd());
        assert.equal(calls,expectedCalls);
      };
      draft=input;await run(++id,1);await run(id,0);
      draft=want;await run(++id,1);
      draft=input;legacy=true;await run(++id,0);legacy=false;
    }
  }
});

test('ARA spacing: repair does not swallow the separator after a name on SRT or ASS', async t => {
  const persons = ['ساسكي', 'نيكولاس'];
  const saved = persons.map(n => [nb.bookKey(n), person]);
  const maps = new Map();
  let draft, injected = null, calls = 0;
  t.mock.method(database, 'loadPins', async () => ({ ok: true, value: {} }));
  t.mock.method(database, 'loadMap', async (ns, key) => {
    if (injected !== null && ns === 'line') return new Map([[0, injected]]);
    if (injected !== null && ns === 'names' && !key.includes('_snames_')) {
      return new Map([[1, JSON.stringify(saved)], [2, '[]']]);
    }
    return new Map(maps.get(ns + key));
  });
  t.mock.method(database, 'saveMap', async (ns, key, pairs) => {
    const rows = maps.get(ns + key) || new Map();
    for (const [id, value] of pairs) rows.set(id, value);
    maps.set(ns + key, rows);
    return true;
  });
  t.mock.method(axios, 'post', async (_url, body) => {
    const prompt = body.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n', index = prompt.lastIndexOf(marker);
    if (index >= 0) calls++;
    const data = index < 0 ? { persons, entities: [], ambiguous: [] }
      : JSON.parse(prompt.slice(index + marker.length)).map(({ id }) => ({ id, text: draft }));
    return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }] } };
  });
  let id = 197000000;
  for (const ext of ['srt', 'ass']) {
    const correct = ext === 'srt' ? correction.handleCorrectionSrt : correction.handleCorrectionAss;
    for (const [source, damaged, expected, old] of [
      ['ظهر ساسكي في المشهد.', 'ظهر (ساسكي( في المشهد.', 'ظهر "ساسكي" في المشهد.', 'ظهر ("ساسكي"( في المشهد.'],
      ['ظهر (ساسكي( في المشهد.', 'ظهر (ساسكي( في المشهد.', 'ظهر "ساسكي" في المشهد.', 'ظهر ("ساسكي"( في المشهد.'],
      ['ظهر نيكولاس في المشهد.', 'ظهر (نيكولاس( في المشهد.', 'ظهر "نيكولاس" في المشهد.', 'ظهر ("نيكولاس"( في المشهد.']
    ]) {
      const run = async (work, want, wantedCalls) => {
        calls = 0;
        shared.dropLineCaches(() => true);
        const r = await correct('https://fixture.invalid/spacing.' + ext, ['mock-key'],
          'gemini-3.1-flash-lite', null, 'tt' + work + ':1:1', null, { preloadedText: file(ext,source,'\r\n') });
        assert.equal(r.missing, 0);
        assert.equal(r.rejected, 0);
        assert.equal(r.content.replace(/\r\n/g, '\n').replace(/\u200f/g, '').trimEnd(), file(ext,want).trimEnd());
        assert.equal(calls, wantedCalls);
        return r.content;
      };
      draft = damaged;
      const initial = await run(++id, expected, 1);
      assert.equal(await run(id, expected, 0), initial);
      assert.equal(await run(id, expected, 0), initial);
      for (let n = 0; n < 2; n++) {
        draft = expected;
        assert.equal(await run(++id, expected, 1), initial);
      }
      injected = damaged;
      await run(++id, old, 0); // Legacy raw cues keep their original space; repair of their glyphs is out of scope.
      injected = null;
    }
  }
});

test('Telegram external marks preserve proven voice envelopes across formatting fragments', async () => {
  const pins = { p: ['ساسكي', naruto], c: ['لندن'] };
  for (const ext of ['srt', 'ass']) {
    const marks = (raw, rules = pins) => external.processSub(
      external.parse(Buffer.from(raw), 'fixture.' + ext), 'marks', {}, null, 'fixture', rules);
    const [open, close] = ext === 'ass' ? ['{\\i1}', '{\\i0}'] : ['<i>', '</i>'];
    const tagged = text => open + text + close;
    for (const voice of [
      '"وصل ' + tagged('(ساسكي)') + ' قبل قليل."',
      '"وصل ' + tagged('ساسكي') + ' قبل قليل."',
      '"وصلنا إلى \u200f' + tagged('لندن') + ' صباحًا."',
      '"وصل ' + tagged('(أوزوماكي\nناروتو)') + ' قبل الجميع."'
    ]) {
      for (const split of ext === 'ass' ? ['\\N', '\\n'] : ['\n']) {
        const raw = file(ext, voice, '\n', split);
        assert.equal(await marks(raw), raw);
        assert.equal(await marks(await marks(raw)), raw);
      }
    }
    assert.equal(await marks(file(ext, 'قال ' + tagged('(ساسكي)') + ' إنه سيعود.')),
      file(ext, 'قال ' + tagged('"ساسكي"') + ' إنه سيعود.'));
    const blocked = file(ext, '"وصل ' + tagged('(ساسكي)') + ' قبل قليل."');
    assert.equal(await marks(blocked, { ...pins, blocked: ['ساسكي'] }),
      file(ext, '"وصل ' + tagged('ساسكي') + ' قبل قليل."'));
  }
});
