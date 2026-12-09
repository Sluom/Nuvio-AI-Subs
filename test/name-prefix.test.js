'use strict';
// Person names written after a glued prefix (و أ ب ل ك ف وب ول وك فب فل فك):
// the prefix stays OUTSIDE the quotes and only the bare name is quoted.
// Everything here is local: no Gemini request, no database, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const nb = require('../ai/name-book');
const {
  makeBook, bookKey, splitGluedPrefixes, translatorFlags, propagateNamesT, applyNameBook,
  wrapMaddaNames, keepSplitEntity, joinSplitPrefixes, applyNameExclusions, applyReplaceRules
} = nb;

const P = { kind: 'person', ambig: false };
const A = { kind: 'person', ambig: true };
const E = { kind: 'entity', ambig: false };
const T = 'ـ';
const mk = entries => makeBook(new Map(Object.entries(entries).map(([k, v]) => [bookKey(k), v])));

// The same stage order as the names phase of correctAllCues (lines are independent, so one call = one line).
function lines(origs, fins, book, { blocked = [], kinds = new Map(), stats = null } = {}) {
  const eligible = origs.map(() => true);
  const fixed = origs.map((o, i) => splitGluedPrefixes(o, fins[i]));
  const flags = origs.map((o, i) => translatorFlags(o, fixed[i]));
  let out = applyNameBook(propagateNamesT(fixed, eligible, kinds, book, flags), eligible, book, flags, stats);
  out = out.map((t, i) => joinSplitPrefixes(origs[i], keepSplitEntity(origs[i], wrapMaddaNames(origs[i], t, stats, book), book), book, stats));
  const bl = new Set(blocked.map(bookKey));
  return out.map((t, i) => applyNameExclusions(origs[i], t, bl));
}
const one = (orig, fin, book, opt) => lines([orig], [fin], book, opt)[0];

const PREFIXES = {
  'و': 'و', 'أ': 'أ', 'ب': 'ب' + T, 'ل': 'ل' + T, 'ك': 'ك' + T, 'ف': 'ف' + T,
  'وب': 'وب' + T, 'ول': 'ول' + T, 'وك': 'وك' + T, 'فب': 'فب' + T, 'فل': 'فل' + T, 'فك': 'فك' + T
};
const book = mk({
  'ساسكي': P, 'سام': P, 'علي': A, 'قمر': A, 'ندى': A, 'بغداد': E, 'كريم': A, 'أحمد': P, 'وليد': P, 'باسم': P,
  'فارس': P, 'ليث': P, 'فريد': P, 'وسام': A, 'محمد علي': P, 'جون سميث': P, 'بروس واين': P, 'إيرين ييغر': P
});

test('all twelve prefixes: prefix outside the quotes, tatweel only where required, whatever the input mark', () => {
  for (const [pre, shaped] of Object.entries(PREFIXES)) {
    const word = pre + 'ساسكي';
    const want = shaped + '"ساسكي"';
    // أ is only separated when the translator marked that very word (a bare/Gemini أ stays as it was).
    const forms = pre === 'أ' ? [['"' + word + '"', '"' + word + '"']] : [[word, word], [word, '"' + word + '"'], ['"' + word + '"', '"' + word + '"']];
    for (const [orig, fin] of forms) assert.equal(one(orig, fin, book), want, `${orig} <- ${fin}`);
    assert.equal(one(shaped + '"ساسكي"', shaped + '"ساسكي"', book), want, 'already right: ' + want);
    assert.ok(!want.includes(T + T) && !/\s"/.test(want));
    if (pre === 'و' || pre === 'أ') assert.ok(!want.includes(T), 'no tatweel after a lone و or أ');
  }
});

test('أ is separated only where the translator marked that very word', () => {
  assert.equal(one('"أساسكي"', '"أساسكي"', book), 'أ"ساسكي"');
  assert.equal(one('أساسكي', 'أساسكي', book), 'أساسكي', 'bare: left as written');
  assert.equal(one('أساسكي', '"أساسكي"', book), 'أساسكي', 'Gemini marks give no permission');
  assert.equal(one('أ"ساسكي"', 'أ"ساسكي"', book), 'أ"ساسكي"');
  // a bare alef or alef-madda is never taken for the question hamza
  assert.equal(one('"اساسكي"', '"اساسكي"', book), '"اساسكي"');
  assert.equal(one('"آساسكي"', '"آساسكي"', book), '"آساسكي"');
});

test('incomplete, doubled, spaced or unwanted tatweel and quote shapes all give the one shape', () => {
  const cases = {
    'بـساسكي': 'بـ"ساسكي"', 'ب"ساسكي"': 'بـ"ساسكي"', 'بـــ"ساسكي"': 'بـ"ساسكي"', 'بـ"ساسكي"': 'بـ"ساسكي"',
    '"وساسكي"': 'و"ساسكي"', 'وـ"ساسكي"': 'و"ساسكي"', 'و"ساسكي"': 'و"ساسكي"',
    '"وبساسكي"': 'وبـ"ساسكي"', 'وب"ساسكي"': 'وبـ"ساسكي"', 'وبـ"ساسكي"': 'وبـ"ساسكي"',
    'ب "ساسكي"': 'بـ"ساسكي"', 'ب(ساسكي)': 'بـ"ساسكي"'
  };
  for (const [input, want] of Object.entries(cases)) {
    assert.equal(one(input, input, book), want.replace(/ـ/g, T), JSON.stringify(input));
  }
  // The gap between a prefix and a quoted name is closed only when it clearly came from a wrong split.
  assert.equal(one('ب "ساسكي"', 'ب "ساسكي"', book), 'بـ"ساسكي"');
  assert.equal(one('ثم "ساسكي"', 'ثم "ساسكي"', book), 'ثم "ساسكي"', 'ordinary words keep their space');
});

test('bare names that the corrector already quotes automatically get the same shape', () => {
  assert.equal(one('وساسكي قال', 'وساسكي قال', book), 'و"ساسكي" قال');
  assert.equal(one('قال لساسكي', 'قال لساسكي', book), 'قال لـ"ساسكي"');
  assert.equal(one('ساسكي قال', 'ساسكي قال', book), '"ساسكي" قال');
  assert.equal(one('- وساسكي قال\\Nلساسكي', '- وساسكي قال\\Nلساسكي', book), '- و"ساسكي" قال\\Nلـ"ساسكي"');
});

test('compound names keep together; a prefix is split off the whole name only', () => {
  assert.equal(one('وجون سميث', '"وجون سميث"', book), 'و"جون سميث"');
  assert.equal(one('لبروس واين', '"لبروس واين"', book), 'لـ"بروس واين"');
  assert.equal(one('وبمحمد علي', '"وبمحمد علي"', book), 'وبـ"محمد علي"');
  assert.equal(one('فكإيرين ييغر', '"فكإيرين ييغر"', book), 'فكـ"إيرين ييغر"');
  // علي inside محمد علي does not open the independent علي
  assert.equal(one('محمد علي وعلي', 'محمد علي وعلي', book), '"محمد علي" وعلي');
});

test('names that begin with a prefix letter are never cut: full approved name has priority', () => {
  for (const n of ['فارس', 'وليد', 'باسم', 'ليث', 'فريد', 'أحمد']) {
    assert.equal(one(n, n, book), n, n + ": now on the approved protected list");
    assert.equal(one('"' + n + '"', '"' + n + '"', book), '"' + n + '"', 'translator quote kept: ' + n);
  }
  assert.equal(one('"وفريد"', '"وفريد"', book), 'و"فريد"');
  assert.equal(one('"وأحمد"', '"وأحمد"', book), 'و"أحمد"');
  assert.equal(one('"وباسم"', '"وباسم"', book), 'و"باسم"');
  assert.equal(one('وليد', 'وليد', mk({ 'وليد': P })), 'وليد', 'the full protected name stays intact');
  assert.equal(one('وليد وفارس', 'وليد وفارس', mk({ 'وليد': P, 'فارس': P })), 'وليد وفارس');
});

test('بسام / سام / وسام: the full name wins, a split needs real evidence, doubt leaves the text alone', () => {
  const both = mk({ 'سام': P, 'بسام': P });
  const onlySam = mk({ 'سام': P });
  const wasam = mk({ 'وسام': A, 'سام': P });
  const plainWasam = mk({ 'وسام': A });
  // بسام is an approved name of its own, even though سام exists too
  assert.equal(one('بسام قال', 'بسام قال', both), '"بسام" قال');
  assert.equal(one('"بسام" قال', '"بسام" قال', both), '"بسام" قال');
  // سام is a name of its own
  assert.equal(one('سام قال', 'سام قال', both), 'سام قال');
  assert.equal(one('"سام" قال', '"سام" قال', both), '"سام" قال');
  // بسام / وبسام with only سام approved: never turned into ب + سام without evidence
  assert.equal(one('بسام قال', 'بسام قال', onlySam), 'بسام قال', 'no evidence: left exactly as written');
  assert.ok(!/بـ"سام"/.test(one('بسام قال', '"بسام" قال', onlySam)));
  assert.ok(!/بـ"سام"/.test(one('وبسام قال', 'وبسام قال', onlySam)));
  // both approved in the work: the full name بسام wins, and وبسام is the prefix و + the full name بسام
  assert.equal(one('وبسام قال', 'وبسام قال', both), 'و"بسام" قال');
  // وسام with the person ambiguous and nothing marked: untouched
  assert.equal(one('وسام قال', 'وسام قال', plainWasam), 'وسام قال');
  assert.equal(one('وسام قال', '"وسام" قال', plainWasam), 'وسام قال', 'Gemini marks give no permission');
  // وسام as the translator-marked person
  assert.equal(one('"وسام" قال', '"وسام" قال', plainWasam), '"وسام" قال');
  // medal sense: the word is a plain word, nobody quotes it
  assert.equal(one('نال وساماً رفيعاً', 'نال وساماً رفيعاً', wasam), 'نال وساماً رفيعاً');
  assert.equal(one('وسام الشرف', 'وسام الشرف', wasam), 'وسام الشرف');
  // و + سام, translator wrote the واو outside the quote, or marked a person known as سام
  assert.equal(one('و"سام"', 'و"سام"', onlySam), 'و"سام"');
  assert.equal(one('"وسام"', '"وسام"', onlySam), '"وسام"', 'ambiguous with a known وسام is not cut');
  // an adjective: سام (poisonous) with nothing marking it stays as written
  assert.equal(one('هذا شيء سام', 'هذا شيء سام', mk({})), 'هذا شيء سام');
});

test('علي / قمر / ندى: no change without the translator mark, in any prefix, whatever Gemini or the cache say', () => {
  for (const name of ['علي', 'قمر', 'ندى']) {
    for (const pre of Object.keys(PREFIXES)) {
      const word = pre + name;
      assert.equal(one(word, word, book), word, 'bare ' + word);
      assert.equal(one(word, '"' + word + '"', book), word, 'Gemini marked ' + word);
      assert.equal(one(word, pre + '"' + name + '"', book), word, 'Gemini marked inside ' + word);
      assert.equal(one(word, pre + '(' + name + ')', book), word, 'Gemini parentheses ' + word);
    }
    // translator marked this exact position: prefix out, name in
    assert.equal(one('"و' + name + '"', '"و' + name + '"', book), 'و"' + name + '"');
    assert.equal(one('"ب' + name + '"', '"ب' + name + '"', book), 'ب' + T + '"' + name + '"');
    assert.equal(one('وب' + T + '"' + name + '"', 'وب' + T + '"' + name + '"', book), 'وب' + T + '"' + name + '"');
    assert.equal(one('(' + name + ')', '(' + name + ')', mk({ [name]: A })), '"' + name + '"'.replace(/^/, ''), 'translator parentheses on a known person');
  }
});

test('an ambiguous name marked in one place and bare in another is touched only where it was marked', () => {
  const o = '"ولعلي" قال\\Nوعلي ذهب\\Nولعلي رجع';
  const out = one(o, o, book);
  assert.equal(out, 'ول' + T + '"علي" قال\\Nوعلي ذهب\\Nولعلي رجع'.replace('ول' + T, 'ول' + T));
  const second = lines(['وعلي ذهب', '"وعلي" رجع'], ['"وعلي" ذهب', '"وعلي" رجع'], book);
  assert.equal(second[0], 'وعلي ذهب');
  assert.equal(second[1], 'و"علي" رجع');
  // a name Gemini detected and the translator never marked: not even through the series memory
  const memory = mk({ 'علي': { kind: 'person', ambig: true, mem: true } });
  assert.equal(one('وعلي ذهب', 'وعلي ذهب', memory), 'وعلي ذهب');
  assert.equal(one('ولندى', '"ولندى"', mk({ 'ندى': { kind: 'person', ambig: true, mem: true } })), 'ولندى');
});

test('entities and places keep the parentheses rules', () => {
  assert.equal(one('ببغداد', '(ببغداد)', book), '(ببغداد)');
  assert.equal(one('وببغداد', 'و(بغداد)', book), 'و(بغداد)');
  assert.equal(one('(بغداد)', '(بغداد)', book), '(بغداد)');
  assert.equal(one('(شركة سامسونغ)', '(شركة سامسونغ)', book), '(شركة سامسونغ)');
  assert.ok(!/بـ"بغداد"/.test(one('ببغداد', '"ببغداد"', book)));
});

test('late-confirmed name helps earlier lines of the same file', () => {
  const origs = ['قال وساسكي', 'ثم قال لساسكي', 'ساسكي هنا', 'وساسكي ايضا'];
  const result = lines(origs, origs, book);
  assert.deepEqual(result, ['قال و"ساسكي"', 'ثم قال لـ"ساسكي"'.replace('لـ', 'ل' + T), '"ساسكي" هنا', 'و"ساسكي" ايضا']);
});

test('reprocessing never changes a correct result: no doubled tatweel, quotes or prefixes', () => {
  const inputs = ['وساسكي', 'بساسكي', 'ولساسكي', 'فبساسكي', '"وساسكي" و"علي" ولعلي', 'وجون سميث', '- لساسكي\\Nوعلي', '<i>وساسكي</i>', '{\\an8}بساسكي'];
  for (const input of inputs) {
    const first = one(input, input, book);
    const second = one(input, first, book);
    const third = one(first, second, book);
    assert.equal(second, first, 'run 2: ' + input);
    assert.equal(third, first, 'run 3: ' + input);
    assert.ok(!(T + T).includes('x') && !first.includes(T + T) && !first.includes('""'));
  }
});

test('ASS and HTML tags, diacritics, line breaks and dashes are left alone', () => {
  assert.equal(one('<i>وساسكي</i>', '<i>وساسكي</i>', book), '<i>و"ساسكي"</i>');
  assert.equal(one('{\\an8}بساسكي', '{\\an8}بساسكي', book), '{\\an8}ب' + T + '"ساسكي"');
  assert.equal(one('<font color="#ff0">لساسكي</font>', '<font color="#ff0">لساسكي</font>', book), '<font color="#ff0">ل' + T + '"ساسكي"</font>');
  assert.equal(one('وسَاسكي', 'وسَاسكي', book), 'و"سَاسكي"');
  assert.equal(one('- وساسكي\\N- ولساسكي', '- وساسكي\\N- ولساسكي', book), '- و"ساسكي"\\N- ول' + T + '"ساسكي"');
});

test('user exclusions, replace rules and the previous behaviour for quoting decisions still apply', () => {
  assert.equal(one('وساسكي', 'وساسكي', book, { blocked: ['ساسكي'] }), 'وساسكي');
  assert.equal(one('بساسكي', 'بساسكي', book, { blocked: ['ساسكي'] }), 'بساسكي', 'no stray tatweel after a removed quote');
  const shaped = one('وبساسكي', 'وبساسكي', book);
  assert.equal(applyReplaceRules(shaped, [['ساسكي', 'ساسكو']]), 'وب' + T + '"ساسكو"');
  // words that were not names are not turned into names by the prefix logic
  assert.equal(one('وقال', 'وقال', book), 'وقال');
  assert.equal(one('وحده', 'وحده', book), 'وحده');
  assert.equal(one('كريم جداً', 'كريم جداً', book), 'كريم جداً', 'ambiguous كريم, nothing marked');
  assert.equal(one('وكريم', '"وكريم"', book), 'وكريم');
  assert.equal(one('"وكريم"', '"وكريم"', book), 'و"كريم"');
});

test('quoted dialogue is not treated as a name', () => {
  const dialogue = '"وساسكي ذهب إلى البيت"';
  assert.equal(one(dialogue, dialogue, book), dialogue);
});

test('the pipeline logs counts through the stats object only, and counts real fixes', () => {
  const stats = { split: 0 };
  lines(['وساسكي', 'بساسكي', 'علي', 'ساسكي'], ['وساسكي', 'بساسكي', 'علي', 'ساسكي'], book, { stats });
  assert.equal(stats.split, 2);
  const again = { split: 0 };
  lines(['و"ساسكي"', 'ب' + T + '"ساسكي"'], ['و"ساسكي"', 'ب' + T + '"ساسكي"'], book, { stats: again });
  assert.equal(again.split, 0, 'a correct line is not counted');
});

// -------- end to end through correctAllCues with every line cached: no Gemini request at all --------
test('correctAllCues repairs lines already stored in the line cache without any model call', async t => {
  const axios = require('axios');
  const { database } = require('../core/core');
  const corrector = require('../ai/corrector');
  const calls = [];
  for (const m of ['post', 'get', 'request']) {
    if (typeof axios[m] === 'function') t.mock.method(axios, m, async (...a) => { calls.push([m, a[0]]); throw new Error('no network in this test'); });
  }
  const logs = [];
  t.mock.method(console, 'log', (...a) => { logs.push(a.join(' ')); });

  const origs = ['وساسكي هنا', 'بساسكي ثقة', '"وعلي" قال', 'وعلي ذهب', 'وببغداد', 'ثم ساسكي', '"أعلي" هنا', 'وعلي ثانية', '"اتصل وبساسكي للرد"', '"وبساسكي هنا', 'نعم وصل ساسكي"'];
  // what the previous version stored: prefix inside the quotes
  const stored = ['"وساسكي" هنا', '"بساسكي" ثقة', '"وعلي" قال', 'وعلي ذهب', 'و(بغداد)', 'ثم "ساسكي"', '"أعلي" هنا', 'وـ"علي" ثانية', '"اتصل وبساسكي للرد"', '"وبساسكي هنا', 'نعم وصل ساسكي"'];
  const cacheKey = 'tt0000001:1:1|https://example.invalid/fixture';
  const lineKey = 'ARB2_' + corrector.CORRECTOR_REV + '_' + cacheKey;
  const nameKey = 'ARB2_names_' + cacheKey;
  const names = [['ساسكي', P], ['علي', A], ['بغداد', E]].map(([k, v]) => [bookKey(k), v]);
  const saved = [];
  t.mock.method(database, 'loadMap', async (ns, key) => {
    if (ns === 'line' && key === lineKey) return new Map(stored.map((s, i) => [i, s]));
    if (ns === 'names' && key === nameKey) return new Map([[1, JSON.stringify(names)], [2, '[]']]);
    return new Map();
  });
  t.mock.method(database, 'saveMap', async (ns, key, rows) => { saved.push([ns, key, rows]); return true; });
  t.mock.method(database, 'loadPins', async () => ({ ok: true, value: { blocked: [], r: [] } }));

  const cues = origs.map((text, i) => ({ text, start: i * 2000, end: i * 2000 + 1500 }));
  const run = () => corrector.correctAllCues(cues, ['k'], 'gemini-2.5-flash', cacheKey, { externalPins: { blocked: [], r: [] } });
  const first = await run();
  assert.equal(calls.length, 0, 'no request left the process');
  assert.equal(first.missing, 0);
  assert.deepEqual(first.texts, [
    'و"ساسكي" هنا', 'ب' + T + '"ساسكي" ثقة', 'و"علي" قال', 'وعلي ذهب', 'و(بغداد)', 'ثم "ساسكي"',
    'أ"علي" هنا', 'وعلي ثانية', '"اتصل وبساسكي للرد"', '"وبساسكي هنا', 'نعم وصل ساسكي"'
  ]);
  assert.ok(logs.some(l => /\[الأسماء ✂\].*5 موضع/.test(l)), 'one short log line with the number of repairs (3 lines changed): ' + logs.filter(l => l.includes('✂')).join('|'));
  assert.equal(logs.filter(l => l.includes('✂')).length, 1);
  // the repaired lines go back to the line cache so the next run starts from the new shape
  const rows = new Map(saved.filter(s => s[0] === 'line').flatMap(s => s[2]));
  assert.equal(rows.get(0), 'و"ساسكي" هنا');
  assert.equal(rows.get(1), 'ب' + T + '"ساسكي" ثقة');
  assert.equal(rows.get(2), 'و"علي" قال');
  assert.equal(rows.get(6), 'أ"علي" هنا');
  assert.equal(rows.get(7), 'وعلي ثانية');
  assert.ok(!rows.has(3) && !rows.has(5) && !rows.has(8) && !rows.has(9) && !rows.has(10), 'untouched lines are not rewritten');
  // running again over the repaired cache: same output, nothing to repair, nothing rewritten
  stored.splice(0, stored.length, ...first.texts);
  saved.length = 0; logs.length = 0;
  const second = await run();
  assert.deepEqual(second.texts, first.texts);
  assert.equal(logs.filter(l => l.includes('✂')).length, 0);
  assert.equal(saved.filter(s => s[0] === 'line').length, 0);
  assert.equal(calls.length, 0);
});

test('the cache revision is not changed by this feature, and the prompt keeps the prefix outside the quotes', () => {
  const corrector = require('../ai/corrector');
  assert.equal(corrector.CORRECTOR_REV, process.env.CORRECTOR_REV || 'r2');
  const src = require('node:fs').readFileSync(require.resolve('../ai/corrector'), 'utf8');
  const rule = src.split('\n').find(l => l.startsWith('5. PERSON NAMES'));
  assert.ok(rule && rule.includes('OUTSIDE the quotes') && rule.includes('no tatweel') && rule.includes('NEVER use parentheses () for people'));
});

test('all twelve marked spellings also work for known ambiguous names, including interrogative أ', () => {
  for (const name of ['علي', 'قمر', 'ندى', 'نور', 'أمل']) {
    const b = mk({ [name]: { ...A, mem: true } });
    for (const [prefix, shaped] of Object.entries(PREFIXES)) {
      const word = prefix + name;
      const want = word === 'أنور' ? '"أنور"' : shaped + '"' + name + '"';
      for (const marked of ['"' + word + '"', '(' + word + ')']) {
        assert.equal(one(marked, marked, b), word === 'أنور' ? marked : want, marked);
      }
      assert.equal(one(word, '"' + word + '"', b), word, 'generated whole quote ' + word);
      assert.equal(one(word, shaped + '"' + name + '"', b), word, 'generated split quote ' + word);
      assert.equal(one(word, word, b), word, 'memory alone ' + word);
    }
  }
});

test('the space in a model/cache split is repaired only if the original supports joining', () => {
  for (const [orig, fin, want] of [
    ['بساسكي', '"ب ساسكي"', 'بـ"ساسكي"'],
    ['وساسكي', 'و "ساسكي"', 'و"ساسكي"'],
    ['"أساسكي"', '"أ ساسكي"', 'أ"ساسكي"'],
    ['أساسكي', 'أ"ساسكي"', 'أساسكي'],
    ['"اساسكي"', '"اساسكي"', '"اساسكي"'],
    ['"آساسكي"', '"آساسكي"', '"آساسكي"'],
    ['"اساسكي"', '"أساسكي"', '"أساسكي"'],
    ['"آساسكي"', '"أساسكي"', '"أساسكي"'],
    ['ب ساسكي', 'ب "ساسكي"', 'ب "ساسكي"'],
    ['قال ب "ساسكي"', 'قال ب "ساسكي"', 'قال بـ"ساسكي"'],
    ['"بلـيث"', '"بلـيث"', 'بـ"لـيث"'],
    ['{\\i1}"فبِسَاسكي"<b>!</b>', '{\\i1}"فبِسَاسكي"<b>!</b>', '{\\i1}فبِـ"سَاسكي"<b>!</b>']
  ]) assert.equal(one(orig, fin, book), want, orig + ' / ' + fin);
});

test('a split may use explicit source evidence when a full name also exists; common meanings stay bare', () => {
  const b = mk({ بسام: P, سام: P, وسام: A });
  for (const [orig, fin, want] of [
    ['بسام', 'بسام', '"بسام"'],
    ['"وبسام"', '"وبسام"', 'و"بسام"'],
    ['(وبسام)', '"وبسام"', 'و"بسام"'],
    ['"وببسام"', '"وببسام"', 'وبـ"بسام"'],
    ['ب"سام"', '"بسام"', 'بـ"سام"'],
    ['و"سام"', '"وسام"', 'و"سام"'],
    ['بسام قال', 'بسام قال', '"بسام" قال'],
    ['"وسام" قال', '"وسام" قال', '"وسام" قال'],
    ['وسام الشرف', 'وسام الشرف', 'وسام الشرف'],
    ['هذا غاز سام.', 'هذا غاز "سام".', 'هذا غاز سام.'],
    ['هذا سائل سام.', 'هذا سائل سام.', 'هذا سائل سام.'],
    ['سام قال', 'سام قال', 'سام قال'],
  ]) assert.equal(one(orig, fin, b), want, orig + ' / ' + fin);
  assert.equal(one('بسام', 'بسام', mk({ سام: P })), 'بسام', 'do not guess a parse from memory alone');
  assert.equal(one('"أحمد"', '"أحمد"', mk({ حمد: P })), '"أحمد"', 'short uncertain full name stays intact');
  assert.equal(one('"أعلى"', '"أعلى"', b), '"أعلى"');
  assert.equal(one('"أعلى"', '"أعلى"', mk({ علي: A })), '"أعلى"', 'على is not the same raw spelling as علي');
});

test('only confirmed, marked ambiguous names can be joined, even with incomplete flags', () => {
  const stats = { split: 0 };
  assert.equal(joinSplitPrefixes('بعلي هنا', 'ب "علي" هنا', book, stats), 'بعلي هنا');
  assert.equal(joinSplitPrefixes('قال بَ"مجهول"', 'قال بَ"مجهول"', book), 'قال بَـ"مجهول"');
  assert.equal(joinSplitPrefixes('ولساسكي', 'ول "ساسكي"', null), 'ول "ساسكي"');
  assert.equal(joinSplitPrefixes('لم أرَ وعلي', 'لقد قلت و"علي"', book), 'لقد قلت وعلي');
  assert.equal(stats.split, 1);
});

test('an author-marked whole بسام or وسام is never reinterpreted as a prefix plus سام', () => {
  for (const b of [mk({ سام: P }), mk({ سام: P, بسام: P, وسام: A })]) {
    for (const [whole, prefix] of [['بسام', 'ب'], ['وسام', 'و']]) {
      for (const altered of [prefix + '"سام"', prefix + ' "سام"', '"' + prefix + ' سام"', prefix + ' سام', prefix + '(سام)']) {
        assert.equal(one('قال "' + whole + '" اليوم', 'قال ' + altered + ' اليوم', b), 'قال "' + whole + '" اليوم', altered);
      }
      assert.equal(one('قال ' + prefix + '"سام"', 'قال "' + whole + '"', b), 'قال ' + PREFIXES[prefix] + '"سام"');
    }
  }
});

test('a source-split quoted name is shaped even with an empty or unavailable name book', () => {
  for (const b of [null, mk({})]) {
    for (const [prefix, shape] of Object.entries(PREFIXES)) {
      const orig = 'قال ' + prefix + 'ـــ"مجهول" هنا';
      const want = 'قال ' + shape + '"مجهول" هنا';
      assert.equal(one(orig, orig, b), want);
      assert.equal(one(orig, 'قال ' + prefix + 'مجهول هنا', b), want);
    }
    assert.equal(one('قال ب(مجهول)', 'قال ب(مجهول)', b), 'قال ب(مجهول)', 'unknown parentheses are not a person classification');
    assert.equal(one('قال و«مجهول»', 'قال و«مجهول»', b), 'قال و«مجهول»');
  }
});

test('the author’s internal tatweel survives while only the prefix is normalized', () => {
  const b = mk({ ليث: P, 'ليث سامي': P });
  for (const [orig, fin, want] of [
    ['"بلـيــث"', '"بلـيــث"', 'بـ"لـيــث"'],
    ['بـــ"لـيث"', 'ب"ليث"', 'بـ"لـيث"'],
    ['"بلـيث سـامي"', 'ب"ليث سامي"', 'بـ"لـيث سـامي"'],
    ['{\\i1}"ولـيث"', '{\\i1}"ولـيث"', '{\\i1}و"لـيث"'],
  ]) {
    assert.equal(one(orig, fin, b), want, orig);
    assert.equal(one(orig, want, b), want, 'idempotent: ' + orig);
  }
});

test('missing and partial translator flag alignment cannot erase the original marks', () => {
  const b = mk({ علي: A, وسام: A, سام: P });
  for (const [orig, fin, want] of [
    ['ذهب "علي" للبيت', 'المساء ذهب علي للبيت!', 'المساء ذهب "علي" للبيت!'],
    ['قال "وسام" الآن', 'تحدث و"سام" الآن!', 'تحدث "وسام" الآن!'],
    ['قال (علي) اليوم', 'قال علي غدا!', 'قال "علي" غدا!'],
  ]) assert.equal(one(orig, fin, b), want);
  assert.equal(one('جملة عادية هنا', 'هذه جملة عادية', b), 'هذه جملة عادية', 'unrelated cue is unchanged by the guard');
});

test('only exact Madda exceptions bypass list protection; normalized aliases do not', () => {
  const b = mk({ آلان: P, آني: A });
  assert.equal(one('هذا نظام آلي.', 'هذا نظام آلي.', b), 'هذا نظام "آلي".');
  assert.equal(one('هذا جهاز وآلي أيضاً.', 'هذا جهاز وآلي أيضاً.', b), 'هذا جهاز و"آلي" أيضاً.');
  assert.equal(one('الآن نذهب.', '"الآن" نذهب.', b), 'الآن نذهب.');
  assert.equal(one('وصل آلان.', 'وصل آلان.', b), 'وصل "آلان".');
  assert.equal(one('آني هنا.', 'آني هنا.', b), 'آني هنا.');
  assert.equal(one('وصل "آني".', 'وصل "آني".', b), 'وصل "آني".');
  assert.equal(one('جاء آدم.', 'جاء آدم.', mk({})), 'جاء "آدم".');
});

test('propagateNamesT cannot spread a marked prefixed ambiguous word to unmarked occurrences', () => {
  const orig = ['أين "وعلي"؟', 'ذهب وعلي معاً.', 'عاد "بوعلي" اليوم.'];
  const corrected = [orig[0], 'ذهب "وعلي" معاً.', orig[2]];
  const b = mk({});
  const fs = orig.map((s, i) => translatorFlags(s, corrected[i]));
  const kinds = new Map([[nb.nameKey('وعلي'), 'person']]);
  const out = propagateNamesT(corrected, [true, true, true], kinds, b, fs);
  assert.equal(out[0], orig[0]);
  assert.equal(out[1], orig[1]);
  assert.equal(out[2], orig[2]);
  assert.equal(one('حضرت وعلي', 'حضرت "وعلي"', null), 'حضرت وعلي');
});

test('correctAllCues also applies the six safeguards to already cached lines', async t => {
  const axios = require('axios');
  const { database } = require('../core/core');
  const corrector = require('../ai/corrector');
  const calls = [];
  for (const method of ['post', 'get', 'request']) {
    t.mock.method(axios, method, async () => { calls.push(method); throw new Error('offline fixture'); });
  }
  t.mock.method(console, 'log', () => {});
  const cacheKey = 'tt0000851:1:1|https://example.invalid/guard-fixture';
  const origs = ['رأيت "بسام" هنا', 'بــ"مجهول" هنا', 'وهذا "بلـيث"', 'هذا نظام آلي', 'الآن نذهب', 'وصل آلان', 'ذهب "علي" للبيت'];
  const stored = ['رأيت ب"سام" هنا', 'بمجهول هنا', 'وهذا ب"ليث"', 'هذا نظام "آلي"', '"الآن" نذهب', 'وصل آلان', 'ثم ذهب علي للبيت'];
  const last = new Map(stored.map((s, i) => [i, s]));
  const learned = [...mk({ سام: P, ليث: P, آلان: P, علي: A }).map.entries()];
  const kinds = ['بسام', 'مجهول'].map(k => [nb.nameKey(k), 'none']);
  t.mock.method(database, 'loadMap', async (ns, key) => {
    if (ns === 'line') return new Map(last);
    if (ns === 'names' && key === 'ARB2_names_' + cacheKey) {
      return new Map([[1, JSON.stringify(learned)], [2, JSON.stringify(kinds)]]);
    }
    return new Map();
  });
  t.mock.method(database, 'saveMap', async (ns, _key, rows) => {
    if (ns === 'line') for (const [i, s] of rows) last.set(i, s);
    return true;
  });
  const cues = origs.map((text, i) => ({ text, start: i * 2000, end: i * 2000 + 1500 }));
  const run = () => corrector.correctAllCues(cues, ['fixture'], 'gemini-2.5-flash', cacheKey, { externalPins: { blocked: [], r: [] } });
  const want = ['رأيت "بسام" هنا', 'بـ"مجهول" هنا', 'وهذا بـ"لـيث"', 'هذا نظام "آلي"', 'الآن نذهب', 'وصل "آلان"', 'ثم ذهب "علي" للبيت'];
  assert.deepEqual((await run()).texts, want);
  assert.deepEqual((await run()).texts, want, 'the repaired line cache is stable');
  assert.deepEqual(calls, []);
});

test('Gemini keeps 120-line batches, two groups of eight keys, and a 3000ms launch delay', () => {
  const src = require('node:fs').readFileSync(require.resolve('../ai/corrector'), 'utf8');
  assert.match(src, /^const CORRECTOR_CHUNK = 120;$/m);
  assert.match(src, /^const CORRECTOR_MAX_WORKERS = 16;$/m);
  assert.match(src, /^const CORRECTOR_LAUNCH_GROUP = 8;$/m);
  assert.match(src, /^const CORRECTOR_LAUNCH_DELAY_MS = 3000;$/m);
});
