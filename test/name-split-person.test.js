'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  makeBook, bookKey, keepSplitPerson, keepSplitEntity, applyNameBook, translatorFlags, joinSplitPrefixes,
} = require('../ai/name-book');

const full = 'أوزوماكي ناروتو';
const source = 'أوزوماكي ناروتو، أوزوماكي\\Nناروتو الذي يعرفه الجميع، صحيح؟';
const bare = source.replace('\\N', '\n');
const separate = '"أوزوماكي ناروتو"، "أوزوماكي"\n"ناروتو" الذي يعرفه الجميع، صحيح؟';
const fixed = '"أوزوماكي ناروتو"، "أوزوماكي\nناروتو" الذي يعرفه الجميع، صحيح؟';
const person = { kind: 'person', ambig: false };
const map = (names, entry = person) => new Map(names.map(w => [bookKey(w), entry]));
function run(original, draft, names, blocked = []) {
  const book = makeBook(names);
  const flags = translatorFlags(original, draft);
  const named = applyNameBook([draft], [true], book, [flags])[0];
  const reconciled = joinSplitPrefixes(original, keepSplitEntity(original, named, book), book);
  return keepSplitPerson(original, reconciled, book, new Set(blocked.map(bookKey)));
}

test('confirmed full person takes priority on the same cue, with or without single-word entries', () => {
  for (const names of [[full], [full, 'أوزوماكي', 'ناروتو']]) {
    for (const draft of [bare, separate, fixed]) {
      assert.equal(run(source, draft, map(names)), fixed);
    }
    assert.equal(run(fixed.replace('\n', '\\N'), fixed, map(names)), fixed);
  }
});

test('split three-part person retains the same break, formatting tags and its already-correct glyphs', () => {
  const book = map(['إدوارد جون سميث', 'إدوارد جون', 'جون سميث', 'إدوارد', 'جون', 'سميث']);
  const a = 'زار {\\i1}إدوارد جون{\\i0}\\N<i>سميث</i> هنا.';
  for (const sep of ['\n', '\r\n', '\\N', '\\n']) {
    const draft = 'زار {\\i1}"إدوارد جون"{\\i0}' + sep + '<i>"سميث"</i> هنا.';
    const want = 'زار {\\i1}"إدوارد جون{\\i0}' + sep + '<i>سميث"</i> هنا.';
    assert.equal(keepSplitPerson(a, draft, makeBook(book), new Set()), want);
    const already = want.replace('"إدوارد','«إدوارد').replace('سميث"','سميث»');
    assert.equal(keepSplitPerson(a, already, makeBook(book), new Set()), already);
  }
  assert.equal(run('زار إدوارد جون سميث هنا.', 'زار إدوارد\nجون سميث هنا.', book),
    'زار "إدوارد\nجون سميث" هنا.');
});

test('no combining independent people, source marks, ambiguous components, dashes, punctuation or separate breaks', () => {
  const names = map([full, 'أوزوماكي', 'ناروتو', 'أوزوماكي ناروتو ساسكي', 'أوزوماكي علي']);
  const book = makeBook(names);
  const authorize = (s, d = s, b = book, blocked = []) => keepSplitPerson(s, d, b, new Set(blocked.map(bookKey)));
  for (const line of [
    'أوزوماكي\n- ناروتو', 'أوزوماكي\n— ناروتو', 'أوزوماكي،\nناروتو', 'أوزوماكي!\nناروتو',
    'أوزوماكي\n\nناروتو', 'أوزوماكي\nناروتو\nساسكي', 'أوزوماكي\nعلي',
    '(أوزوماكي\nناروتو)', '"أوزوماكي"\n"ناروتو"', '"قال أوزوماكي\nناروتو اليوم"',
  ]) {
    const got = authorize(line);
    if (line === 'أوزوماكي\nناروتو\nساسكي') assert.equal(got, '"أوزوماكي\nناروتو"\nساسكي'); // only the independently confirmed two-part entry
    else assert.equal(got, line);
  }
  const plain = 'أوزوماكي\nناروتو';
  assert.equal(authorize(plain, plain, makeBook(map(['أوزوماكي', 'ناروتو']))), plain);
  assert.equal(authorize(plain, plain, makeBook(map([full], { ...person, ambig: true }))), plain);
  assert.equal(authorize(plain, plain, makeBook(map([full], { kind: 'entity', ambig: false }))), plain);
  assert.equal(authorize(plain, plain, book, [full]), plain);
  assert.equal(authorize('قال "أوزوماكي"\nناروتو', 'قال "أوزوماكي"\nناروتو'), 'قال "أوزوماكي"\nناروتو');
  assert.equal(authorize(plain, '«أوزوماكي\nناروتو»'), '«أوزوماكي\nناروتو»');
  assert.equal(authorize('أوزوماكي، ناروتو', plain), plain);
  assert.equal(authorize('أوزوماكي\n- ناروتو', plain), plain);
  assert.equal(authorize('زار (بغداد) أوزوماكي\nناروتو', 'زار (بغداد) أوزوماكي\nناروتو'),
    'زار (بغداد) "أوزوماكي\nناروتو"');
  assert.equal(run('زار (لوس\\Nأنجلوس) أمس.', 'زار (لوس)\n(أنجلوس) أمس.', map(['لوس','أنجلوس'], {kind:'entity', pinned:true})),
    'زار (لوس\nأنجلوس) أمس.');
});

async function integrate(t, cached, fixture = null) {
  const axios = require('axios');
  const { database: db } = require('../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../ai/corrector');
  t.mock.method(console, 'log', () => {});
  const withoutSingle = 'ظهر إدوارد\\Nجون سميث أمس.';
  const data = fixture?.data ?? [
    [source, separate, fixed],
    [source, fixed, fixed],
    [source, bare, fixed],
    [withoutSingle, 'ظهر "إدوارد"\n"جون سميث" أمس.', 'ظهر "إدوارد\nجون سميث" أمس.'],
    [withoutSingle, 'ظهر إدوارد\nجون سميث أمس.', 'ظهر "إدوارد\nجون سميث" أمس.'],
    ['أوزوماكي', 'أوزوماكي', '"أوزوماكي"'],
    ['ناروتو هنا.', 'ناروتو هنا.', '"ناروتو" هنا.'],
  ];
  const names = fixture?.names ?? map([full, 'أوزوماكي', 'ناروتو', 'إدوارد جون سميث']);
  const cues = data.map(([text], i) => ({ text, start: i*2500, end: i*2500 + 2000 }));
  const key = 'compound-fixture|' + (fixture ? 'prefix-' + fixture.names.size + '|' : '') + (cached ? 'legacy' : 'cold');
  const post = [];
  const saved = [];
  t.mock.method(db, 'loadMap', async (ns, k) => {
    if (ns === 'line' && k === 'ARB2_' + CORRECTOR_REV + '_' + key && cached) return new Map(data.map(([, draft], i) => [i, draft]));
    if (ns === 'names' && k === 'ARB2_names_' + key) return new Map([[1, JSON.stringify([...names])],[2, '[]']]);
    return new Map();
  });
  t.mock.method(db, 'saveMap', (...args) => { saved.push(args); });
  t.mock.method(axios, 'post', async (_url, payload) => {
    const prompt = payload.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n';
    post.push(prompt.includes(marker) ? 'punctuate' : 'unexpected');
    const items = prompt.includes(marker) ? JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) : [];
    const parts = [{text: JSON.stringify(items.map(({id}) => ({id, text: data[id][1]})))}];
    return {data:{candidates:[{content:{parts}}]}};
  });
  const result = await correctAllCues(cues, cached ? [] : ['split-person-dummy'], 'gemini-3.1-flash-lite', key,
    { externalPins: {} });
  assert.equal(result.missing, 0);
  assert.deepEqual(result.texts, data.map(([, ,wanted]) => wanted));
  assert.deepEqual(post, cached ? [] : ['punctuate']);
  assert.ok(saved.every(([ns, k]) => ns === 'line' && k === 'ARB2_' + CORRECTOR_REV + '_' + key));
}

test('correctAllCues fixes split compound persons in fresh formatting without new provider calls', t => integrate(t, false));
test('correctAllCues fixes old line cache without provider calls or merging separate events', t => integrate(t, true));

test('ASS export keeps the original break, tags, event timing and style around a repaired cached name', async t => {
  const { database: db } = require('../core/core');
  const { handleCorrectionAss } = require('../ai/corrector');
  t.mock.method(console, 'log', () => {});
  const domain = 'ass-split-compound';
  const native = 'زار {\\i1}إدوارد جون{\\i0}\\Nسميث هناك.';
  const cached = 'زار {\\i1}"إدوارد جون"{\\i0}\n"سميث" هناك.';
  const expected = 'زار {\\i1}"إدوارد جون{\\i0}\\Nسميث" هناك.';
  const names = map(['إدوارد جون سميث', 'إدوارد جون', 'سميث']);
  t.mock.method(db, 'loadMap', async (ns, key) => {
    if (!key.endsWith('|' + domain)) return new Map();
    if (ns === 'line') return new Map([[0, cached]]);
    if (ns === 'names') return new Map([[1, JSON.stringify([...names])], [2, '[]']]);
    return new Map();
  });
  t.mock.method(db, 'saveMap', () => {});
  const header = [
    '[Script Info]', 'PlayResY: 720', '[V4+ Styles]',
    'Format: Name, Fontsize, Alignment, MarginV', 'Style: Main,36,2,72',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');
  const event = 'Dialogue: 0,0:04:21.54,0:04:24.61,Main,,0,0,0,,';
  const result = await handleCorrectionAss(domain, [], 'gemini-3.1-flash-lite', null, null, null,
    { preloadedText: header + '\n' + event + native });
  assert.equal(result.failed, false);
  assert.equal(result.missing, 0);
  assert.equal(result.content.replace(/\u200f/g, '').trimEnd(), header + '\n' + event + expected);
});

const STANDARD_PREFIXES = new Map([
  ['و', 'و'], ['ب', 'بـ'], ['ل', 'لـ'], ['ك', 'كـ'], ['ف', 'فـ'], ['وب', 'وبـ'],
  ['ول', 'ولـ'], ['وك', 'وكـ'], ['فب', 'فبـ'], ['فل', 'فلـ'], ['فك', 'فكـ']
]);

function prefixFixture(prefix, shape) {
  const orig = 'قال ' + prefix + 'أوزوماكي\\Nناروتو هنا';
  const want = 'قال ' + shape + '"أوزوماكي\nناروتو" هنا';
  return [
    [orig, want, want],
    [orig, 'قال ' + prefix + '"أوزوماكي"\n"ناروتو" هنا', want],
    [orig, orig.replace('\\N', '\n'), want],
    [orig, 'قال "' + prefix + 'أوزوماكي\nناروتو" هنا', want],
  ];
}

test('split person prefixes use the existing shapes and do not re-quote correct names', () => {
  for (const names of [[full], [full, 'أوزوماكي', 'ناروتو']]) {
    for (const [prefix, shape] of STANDARD_PREFIXES) {
      for (const [orig, draft, expected] of prefixFixture(prefix, shape)) {
        assert.equal(run(orig, draft, map(names)), expected);
      }
    }
  }
  const authored = 'قال أ"أوزوماكي\nناروتو" هنا';
  assert.equal(run(authored.replace('\n', '\\N'), authored, map([full])), authored);
  for (const letter of ['أ', 'ا', 'آ']) {
    const bare = 'قال ' + letter + 'أوزوماكي\nناروتو هنا';
    assert.equal(run(bare, bare, map([full])), bare, 'no invented interrogative prefix');
  }
});

test('a prefixed split person cannot bypass source marks, blocked and ambiguous names, or a better whole entry', () => {
  const compound = 'قال لـ"أوزوماكي"\n"ناروتو" هنا';
  const orig = 'قال لأوزوماكي\\Nناروتو هنا';
  const personBook = makeBook(map([full, 'أوزوماكي', 'ناروتو']));
  assert.equal(keepSplitPerson(orig, compound, personBook, new Set([bookKey(full)])), compound);
  const authored = 'قال ل"أوزوماكي"\n"ناروتو" هنا';
  assert.equal(keepSplitPerson(authored.replace('\n', '\\N'), authored, personBook, new Set()), authored);
  const separatePrefix = 'قال ل أوزوماكي\nناروتو هنا';
  assert.equal(keepSplitPerson(separatePrefix, separatePrefix, personBook, new Set()), 'قال ل "أوزوماكي\nناروتو" هنا');
  const lostQuote = 'قال لـأوزوماكي\nناروتو هنا';
  assert.equal(keepSplitPerson(orig, lostQuote, personBook, new Set()), 'قال لـ"أوزوماكي\nناروتو" هنا');
  const ambiguous = 'قال لأوزوماكي\nعلي هنا';
  assert.equal(keepSplitPerson(ambiguous, ambiguous, makeBook(map(['أوزوماكي علي'])), new Set()), ambiguous);
  const wholeBook = map([full, 'لأوزوماكي ناروتو']);
  assert.equal(run(orig, orig.replace('\\N', '\n'), wholeBook), 'قال "لأوزوماكي\nناروتو" هنا');
  const title = 'قال لأوزوماكي\n- ناروتو هنا';
  assert.equal(keepSplitPerson(title, title, personBook, new Set()), title);
  const tagged = 'قال {\\i1}ل{\\i0}"أوزوماكي"\n"ناروتو" هنا';
  assert.equal(keepSplitPerson(orig, tagged, personBook, new Set()),
    'قال {\\i1}لـ{\\i0}"أوزوماكي\nناروتو" هنا');
});

const prefixedRows = prefixFixture('و', 'و').concat(prefixFixture('ل', 'لـ'));
for (const names of [[full], [full, 'أوزوماكي', 'ناروتو']]) {
  for (const cached of [false, true]) {
    const mode = cached ? 'old cache' : 'fresh formatting';
    test('correctAllCues keeps prefixed split names in ' + mode + ' with ' +
          (names.length === 1 ? 'only a full entry' : 'the full entry and its parts'),
    t => integrate(t, cached, {data: prefixedRows, names: map(names)}));
  }
}
