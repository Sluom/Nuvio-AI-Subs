'use strict';

const { describe } = require('node:test');

describe('name-protection.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const nb = require('../../ai/name-book');
const { bookKey, nameKey, makeBook, mergeSeriesMemory, mergeSeriesNames, applyPins, translatorFlags } = nb;
const P = { kind: 'person', ambig: false };
const mark = w => '"' + w + '"';
const all = words => makeBook(new Map(words.map(w => [bookKey(w), P])));
function stage(orig, draft, book, kinds = new Map(), rules = {}) {
  const guessed = orig.map((s, i) => nb.splitGluedPrefixes(s, draft[i]));
  const flags = orig.map((s, i) => translatorFlags(s, guessed[i]));
  const eligible = orig.map(() => true);
  book = applyPins(book, rules);
  const texts = nb.applyNameBook(nb.propagateNamesT(guessed, eligible, kinds, book, flags), eligible, book, flags);
  const blocked = new Set((rules.blocked || []).map(bookKey));
  return orig.map((s, i) => {
    const formatted = nb.joinSplitPrefixes(s, nb.keepSplitEntity(s, nb.wrapMaddaNames(s, texts[i]), book), book, null, kinds);
    return nb.applyReplaceRules(nb.applyNameExclusions(s, formatted, blocked), rules.r || []);
  });
}
const one = (s, d, b, kinds, rules) => stage([s], [d], b, kinds, rules)[0];
const source = fs.readFileSync(require.resolve('../../ai/name-book'), 'utf8');
const raw = key => [...source.matchAll(new RegExp("const " + key + " = (?:new Set\\(\\s*)?'([^']+)'", 'g'))][0][1].split(/\s+/);
const previousAmbig = 'علي نور امل سعيد جميل كريم رحمة حياة سلام امين صالح طيبة حسن جمال بدر زهرة ورد عزيز حبيب سيف غالي رائد قمر نجم وسام فرح خير'.split(' ');
const previousExtra = 'بين انا انت انتي انتم انتن نحن هو هي هم هن لي له لك لنا لها لهم إلي الي كيف ماذا لماذا اين أين هل بات مات الله الرب على إلى الى حتى متى لدى سوى عدا'.split(' ');
const addedDeny = 'باري لارا ليان وليد بلال بشير بنان فادي لارين'.split(' ');
const madda = 'آنا آمي آبي آلي آدم آليس آلان آشر آيا آري آدي آرن آلف آلا'.split(' ');

test('the merged raw lists retain the previous entries and intentionally overlap on four new words', () => {
  const amb = raw('ALWAYS_AMBIG_RAW'), extra = raw('EXCLUDE_EXTRA_RAW'), deny = raw('DENY_COMBINED');
  assert.deepEqual(amb.slice(0, previousAmbig.length), previousAmbig);
  assert.deepEqual(extra.slice(0, previousExtra.length), previousExtra);
  const oldDeny = 'وسام بسام بديل بريد فريد وريد بعيد وعيد بخير بفضل بحمد'.split(' ');
  assert.deepEqual(deny, [...oldDeny, ...addedDeny]);
  assert.deepEqual([amb.length - previousAmbig.length, extra.length - previousExtra.length, deny.length - oldDeny.length], [277, 144, 9]);
  assert.deepEqual(addedDeny.filter(w => amb.slice(previousAmbig.length).includes(w)), ['وليد','بشير','بنان','فادي']);
  for (const words of [amb.slice(previousAmbig.length), extra.slice(previousExtra.length), addedDeny]) {
    const keys = words.map(w => `${bookKey(w)}|${nameKey(w)}`);
    assert.equal(new Set(keys).size, keys.length);
  }
});

test('every accepted ambiguous and general raw entry is protected with stale, incomplete, empty and absent dictionaries', () => {
  for (const key of ['ALWAYS_AMBIG_RAW', 'EXCLUDE_EXTRA_RAW']) {
    for (const w of raw(key)) {
      if (madda.includes(w)) continue; // only the exact spellings explicitly authorized by MADDA_NAMES
      const stale = all([w]);
      for (const b of [stale, Object.assign(all([w]), { complete: false }), all([]), null]) {
        assert.equal(one('مررت ثم ' + w + '.', 'مررت، ثم "' + w + '".', b), 'مررت، ثم ' + w + '.', key + ': ' + w);
      }
      // An inserted unrelated token must not break the protection or revert the rest of the cue.
      assert.equal(one('مررت ثم ' + w + '.', 'مررت، ثم على الأغلب "' + w + '".', null), 'مررت، ثم على الأغلب ' + w + '.', w);
    }
  }
});

test('Ali, Sakon, Sam, Senju, Khaled, Nada and Huda retain only their own source marks', () => {
  const b = all(['علي','ساكون','سام','سينجو','خالد','ندى','هدى']);
  const cases = [
    ['"علي" جاء.', '"علي" جاء.', '"علي" جاء.'], ['اعتمد عليّ.', 'اعتمد "عليّ".', 'اعتمد عليّ.'],
    ['لا تخف عليّ.', 'لا تخف "عليّ".', 'لا تخف عليّ.'], ['وعلي ذهب.', 'و"علي" ذهب.', 'وعلي ذهب.'],
    ['"وعلي" جاء.', '"وعلي" جاء.', 'و"علي" جاء.'], ['(وعلي) جاء.', '(وعلي) جاء.', 'و"علي" جاء.'],
    ['"ساكون" قال.', '"ساكون" قال.', '"ساكون" قال.'], ['سأكون نداً له.', '"سأكون" نداً له.', 'سأكون نداً له.'],
    ['سأكون هناك.', '"سأكون" هناك.', 'سأكون هناك.'], ['وسأكون هناك.', 'و"سأكون" هناك.', 'وسأكون هناك.'],
    ['فسأكون هناك.', 'فـ"سأكون" هناك.', 'فسأكون هناك.'], ['ساكون هناك.', '"ساكون" هناك.', 'ساكون هناك.'],
    ['هذا غاز سام.', 'هذا غاز "سام".', 'هذا غاز سام.'], ['تحدثت مع "سام".', 'تحدثت مع سام.', 'تحدثت مع "سام".'],
    ['سينجو من الموت.', '"سينجو" من الموت.', 'سينجو من الموت.'], ['عشيرة "سينجو".', 'عشيرة سينجو.', 'عشيرة "سينجو".'],
    ['هذا خالد لا يموت.', 'هذا "خالد" لا يموت.', 'هذا خالد لا يموت.'], ['تحدثت مع "خالد".', 'تحدثت مع خالد.', 'تحدثت مع "خالد".'],
    ['قطرات ندى الصباح.', 'قطرات "ندى" الصباح.', 'قطرات ندى الصباح.'],
    ['جاءت "ندى".', 'جاءت ندى.', 'جاءت "ندى".'], ['ندى وندي.', '"ندى" و"ندي".', 'ندى وندي.'],
    ['هدى وهدي.', '"هدى" و"هدي".', 'هدى وهدي.'], ['على الرفّ.', '"على" الرفّ.', 'على الرفّ.']
  ];
  assert.deepEqual(stage(cases.map(x => x[0]), cases.map(x => x[1]), b), cases.map(x => x[2]));
  assert.equal(one('"علي" ثم علي ثم "علي" ثم علي.', '"علي" ثم "علي" ثم علي ثم "علي".', b), '"علي" ثم علي ثم "علي" ثم علي.');
});

test('local evidence outranks badCtx, and changed words or punctuation in the rest of the cue survive', () => {
  const b = all(['خالد','سام','علي','ندى','محمد علي','هنا']);
  for (const text of ['رجل "خالد".', 'رجل "علي".', '"خالد" اليوم.', '"سام" أيضاً.', '"علي" جداً.']) {
    assert.equal(one(text, text.replaceAll('"',''), b), text);
    assert.equal(one(text, text.replaceAll('"',''), null), text.replaceAll('"',''));
  }
  // The populated book's existing not-name pass filters tanween even after a
  // synthetic person decision; boundary repair must not undo that removal.
  assert.equal(one('قال (أيضاً) اليوم.', 'قال "أيضاً" صباحاً!', all(['أيضاً'])), 'قال أيضاً صباحاً!');
  assert.equal(one('قال (أيضاً) اليوم.', 'قال "أيضاً" صباحاً!', all([])), 'قال (أيضاً) صباحاً!');
  assert.equal(one('قال (مكان بعيد) أمس.', 'قال (مكان بعيد) أمس!', all(['مكان']), undefined), 'قال (مكان بعيد) أمس!');
  assert.equal(one('قال "علي" اليوم.', 'وعندها، قال علي غدًا!', b), 'وعندها، قال "علي" غدًا!');
  assert.equal(one('سأذهب أيضاً.', 'سأذهب، "أيضاً"!', null), 'سأذهب، أيضاً!');
  assert.equal(one('ذكر خالد ساسكي', 'ذكر "خالد ساسكي"', null), 'ذكر خالد ساسكي');
  assert.equal(one('جاء سام هنا.', 'جاء (سام) هنا.', null), 'جاء سام هنا.');
  assert.equal(one('"سام هنا"', '"سام" "هنا"!', b), 'سام هنا!');
  assert.equal(one('"محمد علي"', 'محمد عليّ!', b), '"محمد عليّ"!');
  assert.equal(one('قريباً', '"الآن"!', null), 'الآن!');
  assert.deepEqual(translatorFlags('قريباً', 'الآن'), [-1]);
  assert.equal(translatorFlags('قريباً', 'هذا الآن'), null);
});

test('each new DENY_COMBINED protects the whole spelling without blocking explicit source boundaries', () => {
  const rawProtected = new Set(raw('ALWAYS_AMBIG_RAW').map(bookKey));
  for (const whole of addedDeny) {
    const p = whole[0], root = whole.slice(1);
    const glyph = p === 'و' || p === 'أ' ? p : p + 'ـ';
    const short = all([root]), both = all([whole, root]);
    assert.equal(one('قال ' + whole, 'قال ' + p + '"' + root + '"', short), 'قال ' + whole, whole);
    assert.equal(one('قال "' + whole + '"', 'قال ' + p + '"' + root + '"', short), 'قال "' + whole + '"', whole);
    assert.equal(one('قال "' + whole + '"', 'قال ' + p + '"' + root + '"', both), 'قال "' + whole + '"', whole);
    assert.equal(one('قال ' + whole, 'قال ' + whole, both), 'قال ' + (rawProtected.has(bookKey(whole)) ? whole : mark(whole)), whole);
    assert.equal(one('قال ' + p + mark(root), 'قال ' + mark(whole), both), 'قال ' + glyph + mark(root), whole);
  }
  assert.equal(one('كريم قال. ريم ردّت.', '"كريم" قال. ريم ردّت.', all(['كريم','ريم'])), 'كريم قال. ريم ردّت.');
  assert.equal(one('تحدث كريم.', 'تحدث كـ"ريم".', all(['ريم','كريم'])), 'تحدث كريم.'); // non-matching generated prefix has no authorship
});

test('legacy series memory and /names confirm identity without authorizing protected occurrences', () => {
  const key = bookKey('ساكون'), a = bookKey('علي');
  const mem = { v: 1, order: ['1:1','1:2'], names: { [key]: { '1:1': 1, '1:2': 1 }, [a]: { '1:1': 1, '1:2': 1 } } };
  const old = new Map([[key, P], [a, P]]);
  mergeSeriesMemory(old, mem, '1:3');
  assert.equal(old.get(key).ambig, true);
  const b = all([]);
  mergeSeriesNames(b, mem, 'tt0749321:1:3', false);
  assert.equal(b.map.get(key)?.ambig, true);
  assert.deepEqual(stage(['"ساكون" قال', 'سأكون هنا', 'وعلي رحل'], ['"ساكون" قال', '"سأكون" هنا', 'و"علي" رحل'], b), ['"ساكون" قال', 'سأكون هنا', 'وعلي رحل']);
  assert.equal(one('وعلي ذهب', 'وعلي ذهب', all([]), new Map(), { p: ['علي'] }), 'وعلي ذهب');
  assert.equal(one('"وعلي" ذهب', '"وعلي" ذهب', all([]), new Map(), { p: ['علي'], blocked: ['علي'] }), 'وعلي ذهب');
  assert.equal(one('قال "علي"', 'قال "علي"', b, new Map(), { r: [['علي','علاء']] }), 'قال "علاء"');
});

test('the Madda exception applies only to the exact retained raw spellings and eligible prefixes', () => {
  const configured = [...source.matchAll(/const MADDA_NAMES = new Set\('([^']+)'/g)][0][1].split(' ');
  assert.deepEqual(configured, madda);
  for (const w of madda) {
    assert.equal(one('أقبل ' + w + '.', 'أقبل ' + w + '.', null), 'أقبل ' + mark(w) + '.', w);
    assert.equal(one('أقبل و' + w + '.', 'أقبل و' + w + '.', null), 'أقبل و' + mark(w) + '.', w);
    assert.equal(one('مرّ ب' + w + '.', 'مرّ ب' + w + '.', null), 'مرّ بـ' + mark(w) + '.', w);
  }
  const b = all(['آلان']);
  for (const phrase of ['الآن', 'والآن', 'فالآن', 'آني']) {
    assert.equal(one(phrase + ' نتحرك.', phrase + ' نتحرك.', b), phrase + ' نتحرك.');
  }
  assert.equal(one('تحرك "آني".', 'تحرك آني.', null), 'تحرك آني.');
  assert.equal(one('تحرك آلان.', 'تحرك آلان.', all([])), 'تحرك "آلان".');
});

test('local restoration is idempotent and keeps tags, punctuation, short dialogue, a compound and entity brackets', () => {
  const b = all(['سام','هنا','علي','محمد علي','ندى','ساسكي']);
  b.map.set(bookKey('جامعة القاهرة'), { kind:'entity', ambig:false });
  const orig = '<i>رجل "علي"</i> قال\\N- "سام هنا"\\N- "محمد علي" في (جامعة القاهرة).';
  const corrected = '<i>رجل علي</i> قال!\\N- "سام" "هنا"\\N- محمد علي في (جامعة القاهرة).';
  const want = '<i>رجل "علي"</i> قال!\\N- سام هنا\\N- "محمد علي" في (جامعة القاهرة).';
  const first = one(orig, corrected, b);
  assert.equal(first, want);
  assert.equal(one(orig, first, b), want);
  assert.equal(one(orig, one(orig, first, b), b), want);
});

test('the cached classifier cannot propagate protected roots or glued spellings', () => {
  const orig = ['"(وعلي)" قام', 'وعلي ذهب', '"فبندى" ردّت', 'فبندى ردّت أيضا', 'هدي ترجو', 'قريباً'];
  const kinds = new Map(['وعلي','فبندى','هدي','أيضا'].map(w => [nameKey(w), 'person']));
  const b = Object.assign(all([]), { complete: false });
  const got = stage(orig, ['"(وعلي)" قام', '"وعلي" ذهب', '"فبندى" ردّت', '"فبندى" ردّت "أيضا"', '"هدي" ترجو', 'حقاً "آني"'], b, kinds);
  assert.equal(got[0], orig[0]);
  assert.equal(got[1], orig[1]);
  assert.equal(got[2], orig[2]);
  assert.equal(got[3], orig[3]);
  assert.equal(got[4], orig[4]);
  // آني is no longer an automatic Madda name. A genuinely unrelated unprotected word is outside the added lists.
  assert.equal(nb.wrapMaddaNames('قريباً', 'حقاً آني'), 'حقاً آني');
  assert.equal(got[5], 'حقاً "آني"');
});

test('correctAllCues protects cached cues with both old names and a failed dictionary, using only existing storage operations', async t => {
  const axios = require('axios');
  const { database: db } = require('../../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../../ai/corrector');
  const attempts = [];
  t.mock.method(console, 'log', () => {});
  for (const m of ['get','post','request']) t.mock.method(axios, m, async () => {
    attempts.push(m);
    throw Error('offline fixture');
  });
  const stale = [
    [bookKey('علي'), P], [bookKey('سام'), P], [bookKey('ساكون'), P],
    [bookKey('آلان'), P], [bookKey('صادق'), P], [bookKey('ساسكي'), P]
  ];
  const storedKinds = [[nameKey('وبندى'), 'person']];
  const data = [
    ['رجل "علي" قال.', 'رجل علي قال!', 'رجل "علي" قال!'],
    ['رجل (علي) قال.', 'رجل علي قال!', 'رجل "علي" قال!'],
    ['فبندى ذهبت.', 'فبـ"ندى" ذهبت!', 'فبندى ذهبت!'],
    ['سأكون هناك.', '"سأكون" هناك!', 'سأكون هناك!'],
    ['قال "ساكون" ذلك.', 'حينها، قال ساكون ذلك!', 'حينها، قال "ساكون" ذلك!'],
    ['سأذهب أيضاً.', 'سأذهب، "أيضاً"!', 'سأذهب، أيضاً!'],
    ['والآن، آلان هنا.', 'والآن، آلان هنا!', 'والآن، "آلان" هنا!'],
    ['سيرى ساسكي.', 'سيرى ساسكي!', 'سيرى "ساسكي"!']
  ];
  const makeKey = (ep, tail) => 'tt8001152:1:' + ep + '|https://example.invalid/' + tail;
  const keys = [makeKey(3,'old'), makeKey(4,'no-book')];
  const createRows = () => new Map(data.map(([,cached], i) => [i,cached]));
  const cache = new Map(keys.map(k => ['ARB2_' + CORRECTOR_REV + '_' + k, createRows()]));
  const reads = [], writes = [];
  t.mock.method(db, 'loadMap', async (space, key) => {
    reads.push([space, key]);
    if (space === 'line') return new Map(cache.get(key));
    if (key === 'ARB2_names_' + keys[0]) return new Map([[1, JSON.stringify(stale)], [2, JSON.stringify(storedKinds)]]);
    if (key === 'ARB2_snames_tt8001152') return new Map();
    return new Map();
  });
  t.mock.method(db, 'saveMap', (space, key, rows) => {
    writes.push([space,key]);
    if (space === 'line') for (const [i,value] of rows) cache.get(key).set(i,value);
  });
  const cues = data.map(([text], i) => ({ text, start: i * 2000, end: i * 2000 + 1500 }));
  const run = (n, apiKeys) => correctAllCues(cues, apiKeys, 'gemini-3.1-flash-lite', keys[n], { externalPins: {} });
  assert.deepEqual((await run(0, ['fake-key'])).texts, data.map(([, ,want]) => want));
  assert.equal(writes.filter(([ns]) => ns === 'line').length, 1);
  assert.deepEqual((await run(0, ['fake-key'])).texts, data.map(([, ,want]) => want));
  assert.equal(writes.filter(([ns]) => ns === 'line').length, 1, 'already repaired lines are not written again');
  const noBook = data.map(([, ,want]) => want);
  noBook[0] = noBook[1] = 'رجل علي قال!';
  noBook[4] = 'حينها، قال ساكون ذلك!';
  noBook[7] = 'سيرى ساسكي!';
  assert.deepEqual((await run(1, [])).texts, noBook);
  assert.equal(writes.filter(([ns]) => ns === 'line').length, 1, 'existing incomplete-book save policy stays unchanged');
  assert.deepEqual(attempts, []);
  const line = key => ['line', 'ARB2_' + CORRECTOR_REV + '_' + key];
  const names = key => ['names', 'ARB2_names_' + key];
  const series = ['names', 'ARB2_snames_tt8001152'];
  assert.deepEqual(reads, [line(keys[0]), names(keys[0]), series, names(keys[0]), series,
    line(keys[1]), names(keys[1]), series], 'the second run reuses the hydrated line cache');
  assert.ok(writes.every(([space,key]) => (space === 'line' && key === line(keys[0])[1]) ||
    (space === 'names' && key === series[1])));
});

test('the ordinary name-book request cannot vote a protected name clear, including SaoKon aliases', async t => {
  t.mock.method(console, 'log', () => {});
  let calls = 0;
  const deps = {
    normalizeGeminiModelId: m => m,
    acquireKey: async () => 'fixture-not-a-real-key',
    DEFAULT_GEMINI_API_URL: 'https://example.invalid',
    axios: { post: async () => {
      calls++;
      const text = JSON.stringify({ persons: ['علي','ساكون','ندى','ساسكي'], entities: [], ambiguous: [] });
      return { data: { candidates: [{ content: { parts: [{ text }] } }] } };
    } }
  };
  const b = await nb.buildNameBook(['قال علي وساكون وندى وساسكي'], ['fixture-not-a-real-key'], 'offline', deps);
  assert.equal(calls, 1);
  assert.equal(b.complete, true);
  for (const variant of ['علي','سأكون','ندي']) assert.equal(b.map.get(bookKey(variant)).ambig, true);
  assert.equal(b.map.get(bookKey('ساسكي')).ambig, false);
  assert.equal(one('كان ساسكي هناك.', 'كان ساسكي هناك.', b), 'كان "ساسكي" هناك.');
  assert.equal(one('سأكون هناك.', '"سأكون" هناك.', b), 'سأكون هناك.');
});

test('a changed neighbouring token preserves only the locally verified protected occurrence', () => {
  const b = all(['علي','ندى','ساكون','سام']);
  assert.equal(one('قال "علي" ثم علي اليوم.', 'حينها، قال علي ثم "علي" غدًا!', b), 'حينها، قال "علي" ثم علي غدًا!');
  assert.equal(one('قال "وسام" اليوم.', 'تحدث، و"سام" غداً!', all(['سام'])), 'تحدث، "وسام" غداً!');
  assert.equal(one('ذهب وبندى إلى البيت.', 'عاد، وبـ"ندى" إلى البيت!', b), 'عاد، وبندى إلى البيت!');
  assert.equal(one('أجاب و"اسماء" بالصوت.', 'أجاب، واسـماء بالصوت!', null), 'أجاب، و"اسـماء" بالصوت!');
});

test('authored protected spelling, punctuation, and prefix shapes still pass the unchanged word guard', () => {
  const corrector = fs.readFileSync(require.resolve('../../ai/corrector'), 'utf8');
  const start = corrector.indexOf('function skeleton('), end = corrector.indexOf('const LEAK_SCRIPTS', start);
  assert.ok(start >= 0 && end > start);
  const sameWords = Function(corrector.slice(start, end) + '\nreturn sameWords;')();
  assert.equal(sameWords('<i>بساسكي</i>\\N- "وعلي" قال', '<i>بـ"ساسكي"</i>\\N- و"علي" قال!'), true);
  assert.equal(sameWords('رجعت ندى اليوم.', 'غادر الجميع قبل الاجتماع.'), false);
});

const REVIEW_PREFIXES = ['و', 'أ', 'ب', 'ل', 'ك', 'ف', 'وب', 'ول', 'وك', 'فب', 'فل', 'فك'];

test('stale direct entries cannot authorize the protected root but actual full names keep priority', () => {
  const names = ['علي', ...REVIEW_PREFIXES.map(p => p + 'علي'), 'بسام', 'سام', 'ساسكي', 'بروس واين', 'بغداد'];
  const b = all(names);
  for (const form of names) if (form !== 'علي' && form !== 'سام') b.map.set(bookKey(form), P);
  b.map.set(bookKey('بغداد'), { kind: 'entity', ambig: false });
  for (const p of REVIEW_PREFIXES) for (const draft of [p + 'علي', mark(p + 'علي'), p + 'ــ' + mark('علي'), mark(p + 'ــعلي')]) {
    assert.equal(one('قال ' + p + 'علي هنا.', 'قال ' + draft + ' هنا!', b), 'قال ' + p + 'علي هنا!', draft);
  }
  assert.equal(one('رأيت وبسام.', 'رأيت وبسام.', b), 'رأيت و"بسام".');
  assert.equal(one('قال بسام وبروس واين.', 'قال بسام وبروس واين.', b), 'قال "بسام" و"بروس واين".');
  assert.equal(one('زار بغداد مع ساسكي.', 'زار بغداد مع ساسكي.', b), 'زار (بغداد) مع "ساسكي".');
});

test('an overlapping model span is replaced with the exact authored span', () => {
  for (const b of [all(['علي','ندى','خالد','سام']), Object.assign(all(['علي']), { complete: false }), null]) {
    for (const [orig, draft, want] of [
      ['قال "علي" اليوم', 'قال "علي اليوم"', 'قال "علي" اليوم'],
      ['قال "علي" ثم ندى', 'قال "علي ثم ندى"', 'قال "علي" ثم ندى'],
      ['قال "علي" ثم "ندى".', 'قال، "علي ثم ندى"!', 'قال، "علي" ثم "ندى"!'],
      ['سمعت قال "علي" اليوم.', 'سمعت، "قال علي اليوم"!', 'سمعت، قال "علي" اليوم!'],
      // Repair the span regardless of kind; only the known person gets quotes.
      ['حدثنا (خالد) اليوم.', 'حدثنا، «خالد اليوم»!', b?.map.has(bookKey('خالد'))
        ? 'حدثنا، "خالد" اليوم!' : 'حدثنا، (خالد) اليوم!'],
    ]) assert.equal(one(orig, draft, b), b ? want : want.replace(/["()]/g, ''), draft);
  }
});

test('long generated spans cannot bypass protected names or replace authored dialogue', () => {
  const b = all(['علي','ندى','خالد','ساسكي','محمد علي']);
  for (const dictionary of [b, all([]), null]) {
    assert.equal(one('قال علي ثم ندى ثم خالد', 'قال "علي ثم ندى ثم خالد"', dictionary), 'قال علي ثم ندى ثم خالد');
    assert.equal(one('قال "علي ثم ندى ثم خالد".', 'قال «علي ثم ندى ثم خالد»!', dictionary), 'قال "علي ثم ندى ثم خالد"!');
  }
  assert.equal(one('أخبر ساسكي محمد علي.', 'أخبر ساسكي "محمد علي".', b), 'أخبر "ساسكي" "محمد علي".');
  assert.equal(one('قال (جامعة بغداد الوطنية).', 'قال (جامعة بغداد الوطنية)!', all([])), 'قال (جامعة بغداد الوطنية)!');
});

test('every source or output quote glyph is written as one straight quote', () => {
  const b = all(['علي','ندى','ليث','ساسكي']);
  for (const [l,r] of [['"','"'],['«','»'],['“','”'],['„','”']]) {
    for (const draft of ['«علي»', '“علي”', '«""علي""»', '""علي""', 'علي']) {
      const orig = 'قال ' + l + 'علي' + r + '.';
      const want = 'قال، "علي"!';
      const once = one(orig, 'قال، ' + draft + '!', b);
      assert.equal(once, want, draft + ' / ' + orig);
      assert.equal(one(orig, once, b), want, 'second pass ' + draft);
    }
  }
  assert.equal(one('ردّ ب"لـيث".', 'ردّ بــ«""لـيث""»!', b), 'ردّ بـ"لـيث"!');
  assert.equal(one('قال علي.', 'قال «""علي""»!', b), 'قال علي!');
  assert.equal(one('قال ب„علي”.', 'قال ب„علي”!', b), 'قال بـ"علي"!');
  assert.equal(one('قال «بعلي».', 'قال "بعلي"!', b), 'قال بـ"علي"!');
});

test('all protected raw list words with all twelve prefixes in stale dual-entry books', () => {
  const protectedWords = [...new Set(nb.EXCLUDE_RAW.split(/\s+/).filter(Boolean))];
  const denied = new Set(raw('DENY_COMBINED').map(bookKey));
  const directProtected = new Set(protectedWords.map(bookKey));
  let tried = 0, explicitWhole = 0, maddaSource = 0;
  for (const w of protectedWords) for (const p of REVIEW_PREFIXES) {
    const whole = p + w, b = all([w, whole]);
    b.map.set(bookKey(whole), P);
    const origin = 'سمعنا ' + whole + ' اليوم.';
    tried++;
    if (madda.includes(w) && p !== 'أ') {
      maddaSource++;
      const expected = 'سمعنا ' + p + (p === 'و' ? '' : 'ـ') + mark(w) + ' اليوم!';
      assert.equal(one(origin, 'سمعنا ' + whole + ' اليوم!', b), expected, 'raw Madda exception ' + whole);
      continue;
    }
    if (denied.has(bookKey(whole)) && !directProtected.has(bookKey(whole))) {
      explicitWhole++;
      assert.equal(one(origin, 'سمعنا ' + p + 'ـ' + mark(w) + ' اليوم!', b), 'سمعنا ' + mark(whole) + ' اليوم!', 'independently listed full name ' + whole);
      continue;
    }
    for (const draft of [mark(whole), p + 'ــ' + mark(w), mark(p + 'ــ' + w)]) {
      assert.equal(one(origin, 'سمعنا ' + draft + ' اليوم!', b), 'سمعنا ' + whole + ' اليوم!', whole + ' / ' + draft);
    }
  }
  assert.equal(tried, protectedWords.length * 12);
  assert.ok(tried > 5000);
  assert.ok(explicitWhole > 0 && maddaSource > 0);
});

test('the reviewed regressions are repaired in correctAllCues using old dictionary and line cache entries', async t => {
  const axios = require('axios');
  const { database: db } = require('../../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../../ai/corrector');
  const calls = [], writes = [];
  t.mock.method(console, 'log', () => {});
  for (const method of ['get','post','request']) t.mock.method(axios, method, async () => {
    calls.push(method); throw Error('offline fixture');
  });
  const data = [
    ['قال "علي" اليوم', 'قال "علي اليوم"', 'قال "علي" اليوم'],
    ['قال "علي" ثم ندى', 'قال "علي ثم ندى"', 'قال "علي" ثم ندى'],
    ['قال علي ثم ندى ثم خالد', 'قال "علي ثم ندى ثم خالد"', 'قال علي ثم ندى ثم خالد'],
    ['قال "علي".', 'قال «""علي""».', 'قال "علي".'],
    ['قال وبعلي اليوم.', 'قال وبـ"علي" اليوم!', 'قال وبعلي اليوم!'],
    ['قال أعلي اليوم.', 'قال "أعلي" اليوم!', 'قال أعلي اليوم!'],
    ['"اتصل علي وندى هذا اليوم"', '"اتصل علي وندى هذا اليوم"', '"اتصل علي وندى هذا اليوم"'],
  ];
  const key = 'tt8001153:1:1|https://example.invalid/independent-review';
  const lineKey = 'ARB2_' + CORRECTOR_REV + '_' + key;
  const storedK = 'ARB2_names_' + key;
  const stale = ['علي','وعلي','بعلي','وبعلي','أعلي','ندى','خالد'].map(w => [bookKey(w), P]);
  const cache = new Map(data.map(([,s], i) => [i,s]));
  t.mock.method(db, 'loadMap', async (ns, k) => {
    if (ns === 'line' && k === lineKey) return new Map(cache);
    if (ns === 'names' && k === storedK) return new Map([[1, JSON.stringify(stale)], [2, '[]']]);
    return new Map();
  });
  t.mock.method(db, 'saveMap', (ns, k, rows) => {
    if (ns === 'line' && k === lineKey) {
      writes.push(rows.length);
      for (const [i,value] of rows) cache.set(i,value);
    }
  });
  const cues = data.map(([text], i) => ({ text, start: i * 2000, end: i * 2000 + 1500 }));
  const run = () => correctAllCues(cues, ['fixture'], 'gemini-3.1-flash-lite', key, { externalPins: {} });
  const want = data.map(([, ,s]) => s);
  assert.deepEqual((await run()).texts, want);
  assert.deepEqual((await run()).texts, want);
  assert.deepEqual(calls, []);
  assert.deepEqual(writes, [6]);
});

const BOUNDARY_CASES = [
  ['قال "علي" رقم 7', 'قال "علي رقم 7"', 'قال "علي" رقم 7', 'قال علي رقم 7'],
  ['قال علي 123 اليوم', 'قال "علي 123" اليوم', 'قال علي 123 اليوم'],
  ['قال "علي" مع NASA', 'قال "علي مع NASA"', 'قال "علي" مع NASA', 'قال علي مع NASA'],
  ['قال "علي" ثم "ندى"', 'قال "علي"" ثم ندى"', 'قال "علي" ثم "ندى"', 'قال "علي" ثم ندى'],
  ['قال "علي" اليوم', 'قال (علي) اليوم', 'قال "علي" اليوم', 'قال (علي) اليوم'],
];

const ORPHAN_CASES = [
  ['قال "علي" اليوم', 'قال "علي اليوم', 'قال "علي" اليوم', 'قال علي اليوم'],
  ['قال علي اليوم', 'قال "علي اليوم', 'قال علي اليوم'],
  ['قال "علي" ثم "ندى"', 'قال "علي" ثم ندى"', 'قال "علي" ثم "ندى"', 'قال "علي" ثم ندى'],
  ['قال "علي" ثم "ندى" ثم "خالد"', 'قال "علي"" ثم ندى"" ثم خالد"', 'قال "علي" ثم "ندى" ثم "خالد"', 'قال "علي" ثم ندى ثم خالد'],
];

test('orphan quotes cannot authorize an unmarked name or duplicate an authored mark', () => {
  for (const book of [null, all([]), all(['علي', 'ندى', 'خالد'])]) {
    for (const [orig, draft, want, noBook = want] of ORPHAN_CASES) {
      const expected = book ? want : noBook;
      assert.equal(one(orig, draft, book), expected);
      assert.equal(one(orig, expected, book), expected);
    }
    const open = '"قال علي إنه ذاهب';
    const close = 'ولم يجد علي معي"';
    assert.equal(one(open, open + '!', book), open + '!');
    assert.equal(one(close, close + '!', book), close + '!');
    assert.equal(one(open + '\n' + close, open + '\n' + close + '!', book), open + '\n' + close + '!');
    assert.equal(one('قال <i>"علي"</i> اليوم.', 'قال <i>"علي</i> اليوم!', book),
      book ? 'قال <i>"علي"</i> اليوم!' : 'قال <i>علي</i> اليوم!');
  }
});

test('quote bounds include numbers, mixed scripts and adjacent quote boundaries, without changing words', () => {
  for (const b of [null, all([]), all(['علي','ندى'])]) {
    for (const [orig, draft, want, noBook = want] of BOUNDARY_CASES) {
      const expected = b ? want : noBook;
      assert.equal(one(orig, draft, b), expected, draft);
      assert.equal(one(orig, expected, b), expected, 'stable: ' + expected);
    }
    assert.equal(one('قال "علي" رقم ٧ مع NASA.', 'قال «علي رقم ٧ مع NASA»!', b), b ? 'قال "علي" رقم ٧ مع NASA!' : 'قال علي رقم ٧ مع NASA!');
    assert.equal(one('قال "علي" ثم "ندى".', 'قال «علي»« ثم ندى»!', b), b ? 'قال "علي" ثم "ندى"!' : 'قال "علي" ثم ندى!');
    assert.equal(one('"في NASA رأيت علي رقم ٧"', '«في NASA رأيت علي رقم ٧»', b), '"في NASA رأيت علي رقم ٧"');
    assert.equal(one('زار (NASA-7) اليوم.', 'زار (NASA-7) اليوم!', b), 'زار (NASA-7) اليوم!');
    assert.equal(one('قال "علي".', 'قال «""علي""»!', b), 'قال "علي"!');
  }
});

test('classification can change mark type; without a book, keep the surviving draft type', () => {
  const b = all([]);
  b.map.set(bookKey('بغداد'), { kind:'entity', ambig:false });
  assert.equal(one('زار "بغداد" اليوم', 'زار (بغداد) اليوم', b), 'زار (بغداد) اليوم');
  assert.equal(one('قال "علي" اليوم', 'قال (علي) اليوم', null), 'قال (علي) اليوم');
  assert.equal(one('قال (علي) اليوم', 'قال "علي" اليوم', null), 'قال "علي" اليوم');
});

async function exerciseBoundaryCues(t, cached, cases = BOUNDARY_CASES) {
  const axios = require('axios');
  const { database: db } = require('../../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../../ai/corrector');
  t.mock.method(console, 'log', () => {});
  const attempts = [];
  const key = 'tt8001191:1:' + (cases === BOUNDARY_CASES ? '1:' : '2:') + (cached ? '1|legacy' : '2|fresh');
  const lineKey = 'ARB2_' + CORRECTOR_REV + '_' + key;
  const data = [...cases,
    ['"في ناسا رأيت علي اليوم"', '"في ناسا رأيت علي اليوم"', '"في ناسا رأيت علي اليوم"'],
    ['زار (NASA-7) اليوم', 'زار (NASA-7) اليوم', 'زار (NASA-7) اليوم'],
  ];
  const cues = data.map(([text], i) => ({ text, start: i*2500, end: i*2500+2000 }));
  t.mock.method(db, 'loadMap', async (ns,k) => ns === 'line' && k === lineKey && cached
    ? new Map(data.map(([,draft], i) => [i,draft])) : new Map());
  t.mock.method(db, 'saveMap', () => {});
  for (const m of ['get','request']) t.mock.method(axios, m, async () => { throw Error('unexpected fixture method ' + m); });
  t.mock.method(axios, 'post', async (_url, dataIn) => {
    const p = dataIn.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n';
    let result = {};
    if (p.includes(marker)) {
      attempts.push('punctuate');
      const items = JSON.parse(p.slice(p.lastIndexOf(marker) + marker.length));
      result = items.map(({id}) => ({id, text: data[id][1]}));
    } else {
      attempts.push('existing-name-book');
    }
    return { data: { candidates: [{ content: { parts: [{text: JSON.stringify(result)}] } }] } };
  });
  const apiKeys = cached ? [] : ['cold-fixture-not-a-key'];
  const result = await correctAllCues(cues, apiKeys, 'gemini-3.1-flash-lite', key, { externalPins: {} });
  assert.equal(result.missing, 0);
  // This fixture deliberately provides no usable dictionary. Do not insert
  // missing marks; the fresh formatter may discard a damaged quote altogether.
  const expected = data.map(([, ,want,noBook = want])=>noBook);
  if (cases !== BOUNDARY_CASES && !cached) expected[2] = 'قال علي ثم ندى';
  assert.deepEqual(result.texts, expected);
  assert.deepEqual(attempts.sort(), cached ? [] : ['existing-name-book','punctuate']);
}

test('fresh correctAllCues handles all five quote boundary cases with the model stubbed', async t => {
  await exerciseBoundaryCues(t, false);
});
test('correctAllCues fixes the same five cases from old cached lines without a provider request', async t => {
  await exerciseBoundaryCues(t, true);
});


const ORPHAN_INTEGRATION_CASES = [...ORPHAN_CASES,
  ['"قال علي إنه ذاهب', 'قال علي إنه ذاهب', '"قال علي إنه ذاهب'],
  ['ولم يجد علي معي"', 'ولم يجد علي معي', 'ولم يجد علي معي"'],
  ['"قال علي إنه ذاهب\nثم لم يجد ندى"', 'قال علي إنه ذاهب\nثم لم يجد ندى', '"قال علي إنه ذاهب\nثم لم يجد ندى"'],
];

test('fresh correctAllCues repairs orphan quote marks and preserves spanning dialogue', async t => {
  await exerciseBoundaryCues(t, false, ORPHAN_INTEGRATION_CASES);
});
test('correctAllCues reconciles orphan quotes in old line cache rows without provider calls', async t => {
  const cached = ORPHAN_INTEGRATION_CASES.map((row, i) => i < ORPHAN_CASES.length ? row : [row[0], row[2], row[2]]);
  await exerciseBoundaryCues(t, true, cached);
});
});

describe('name-prefix.test.js', () => {
'use strict';
// Person names written after a glued prefix (و أ ب ل ك ف وب ول وك فب فل فك):
// the prefix stays OUTSIDE the quotes and only the bare name is quoted.
// Everything here is local: no Gemini request, no database, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const nb = require('../../ai/name-book');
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
  const { database } = require('../../core/core');
  const corrector = require('../../ai/corrector');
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
  const corrector = require('../../ai/corrector');
  assert.equal(corrector.CORRECTOR_REV, process.env.CORRECTOR_REV || 'r2');
  const src = require('node:fs').readFileSync(require.resolve('../../ai/corrector'), 'utf8');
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
    assert.equal(one('قال و«مجهول»', 'قال و«مجهول»', b), 'قال و"مجهول"');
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
  const { database } = require('../../core/core');
  const corrector = require('../../ai/corrector');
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
  const src = require('node:fs').readFileSync(require.resolve('../../ai/corrector'), 'utf8');
  assert.match(src, /^const CORRECTOR_CHUNK = 120;$/m);
  assert.match(src, /^const CORRECTOR_MAX_WORKERS = 16;$/m);
  assert.match(src, /^const CORRECTOR_LAUNCH_GROUP = 8;$/m);
  assert.match(src, /^const CORRECTOR_LAUNCH_DELAY_MS = 3000;$/m);
});
});

describe('name-split-person.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  makeBook, bookKey, keepSplitPerson, keepSplitEntity, applyNameBook, translatorFlags, joinSplitPrefixes,
} = require('../../ai/name-book');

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
  const { database: db } = require('../../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../../ai/corrector');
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
  const { database: db } = require('../../core/core');
  const { handleCorrectionAss } = require('../../ai/corrector');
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
});

describe('translator-mark-policy.test.js', () => {
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const refSha = '30e0e2caf855e639d66c8f3a6cd2a032570c3a71';
const reference = process.env.NUVIO_TRANSLATOR_REFERENCE;

// Exact same source, mocked punctuator output and person/entity decisions on
// both revisions. The reference run can be repeated without fetching in CI.
const cases = [
  ['مات الرجل.', '(مات) الرجل.'],
  ['جاء (مات).', 'جاء (مات).'],
  ['قال "مات".', 'قال مات.'],
  ['جاء (خالد).', 'جاء (خالد).'],
  ['جاء "خالد".', 'جاء (خالد).'],
  ['سيبقى هذا الشخص خالد.', 'سيبقى هذا الشخص (خالد).'],
  ['جاء (سينجو).', 'جاء (سينجو).'],
  ['سينجو من الموت.', '"سينجو" من الموت.'],
  ['قال (علي) ثم علي.', 'قال (علي) ثم (علي).'],
  ['قال (ندى).', 'قال (ندى).'],
  ['قال "سام".', 'قال سام.'],
  ['هذا غاز سام.', 'هذا غاز "سام".'],
  ['ذهب إلى "لندن".', 'ذهب إلى لندن.'],
  ['زار "شركة سامسونغ".', 'زار "شركة سامسونغ".'],
  ['أتى (أحمد زكي).', 'أتى (أحمد زكي).'],
  ['جاء (وساسكي).', 'جاء (وساسكي).'],
  ['مررت بـ"ساسكي".', 'مررت بـ"ساسكي".'],
  ['"- ألو، هل تسمعني الآن؟"', '"- ألو، هل تسمعني الآن؟"'],
  ['"صوت من خارج الصورة هنا".', '"صوت من خارج الصورة هنا".'],
  ['"انظر إلى ذلك الرجل', '"انظر إلى ذلك الرجل'],
  ['الذي ينتظر عند الباب".', 'الذي ينتظر عند الباب".'],
  ['قال "لين" هنا.', 'قال (لين) هنا.'],
  ['قال (وفاء).', 'قال (وفاء).'],
  ['قال "أنت وحدك" اليوم.', 'قال أنت وحدك اليوم.'],
  ['قال "أنا البطل" اليوم.', 'قال أنا البطل اليوم.'],
  ['قال (أيضاً) اليوم.', 'قال أيضاً اليوم.'],
  ['قال (أليس) كذلك.', 'قال أليس كذلك.'],
  ['قال (اليس) كذلك.', 'قال (اليس) كذلك.'],
  ['قال (أليس) هنا.', 'قال أليس هنا.'],
];

const decisions = {
  persons: ['علي', 'خالد', 'سينجو', 'ندى', 'سام', 'أحمد زكي', 'ساسكي'],
  entities: ['لندن', 'شركة سامسونغ'],
  ambiguous: ['علي','خالد','سينجو','ندى','سام']
};
const single = { لين: 'entity', وفاء: 'person' };
const cuesFor = (kind, rows) => kind === 'srt'
  ? rows.map((s,i) => (i+1)+'\n00:00:'+String(i+1).padStart(2,'0')+',000 --> 00:00:'+String(i+2).padStart(2,'0')+',000\n'+s+'\n\n').join('')
  : '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
    + rows.map((s,i)=>'Dialogue: 0,0:00:'+String(i+1).padStart(2,'0')+'.00,0:00:'+String(i+2).padStart(2,'0')+'.00,Default,,0,0,0,,{\\i1}'+s+'{\\i0}\n').join('');

async function run(t, checkout, kind, cache) {
  const corrector = require(path.join(checkout,'ai/corrector.js'));
  const {bookKey,nameKey} = require(path.join(checkout,'ai/name-book.js'));
  const db = require(path.join(checkout,'core/core.js')).database;
  const axios = require(require.resolve('axios',{paths:[checkout]}));
  const mode = (kind === 'srt' ? 1 : 2) + (cache ? 10 : 0) + (checkout === root ? 0 : 20);
  const id='tt8838111:1:'+mode;
  const subUrl='https://dl.subdl.com/translator-name-policy.'+kind;
  const key=id+'|'+subUrl;
  const calls=[];
  const book = [...decisions.persons.map(w=>[bookKey(w),{kind:'person',ambig:decisions.ambiguous.includes(w)}]),
    ...decisions.entities.map(w=>[bookKey(w),{kind:'entity',ambig:false}])];
  const mocks=t.mock;
  const patches=[
    mocks.method(db,'loadMap',async(ns,k)=>{
      if (cache && ns==='line' && k==='ARB2_'+corrector.CORRECTOR_REV+'_'+key) return new Map(cases.map((c,i)=>[i,kind==='ass'?'{\\i1}'+c[1]+'{\\i0}':c[1]]));
      if (cache && ns==='names' && k==='ARB2_names_'+key) return new Map([[1,JSON.stringify(book)],[2,JSON.stringify(Object.entries(single).map(([k,v])=>[nameKey(k),v]))]]);
      return new Map();
    }),
    mocks.method(db,'saveMap',async()=>true),
    mocks.method(db,'loadPins',async()=>({ok:true,value:null})),
    mocks.method(axios,'post',async (_u,body)=>{
      assert.equal(cache,false,'a restored cache must not call the provider');
      const prompt=body.contents[0].parts[0].text;
      let reply;
      if(prompt.includes('Content to punctuate:\n')) {
        calls.push('correct');
        reply=JSON.parse(prompt.split('Content to punctuate:\n').at(-1)).map(({id})=>({id,text:kind==='ass'?'{\\i1}'+cases[id][1]+'{\\i0}':cases[id][1]}));
      } else if(prompt.includes('Words:\n')) {
        calls.push('classify');
        reply=JSON.parse(prompt.split('Words:\n').at(-1)).map(x=>({w:x.w,k:single[x.w]||'none'}));
      } else {
        calls.push('book');
        reply=decisions;
      }
      return {data:{candidates:[{content:{parts:[{text:JSON.stringify(reply)}]}}]}};
    })
  ];
  try {
    const f=kind==='srt' ? corrector.handleCorrectionSrt : corrector.handleCorrectionAss;
    const r=await f(subUrl,cache?[]:['translator-test-not-a-key'],'gemini-3.1-flash-lite',null,id,null,{preloadedText:cuesFor(kind,cases.map(c=>c[0]))});
    assert.equal(r.failed,false);
    assert.equal(r.missing,0);
    assert.equal(r.total,cases.length);
    if(cache) assert.deepEqual(calls,[]);
    else { assert.ok(calls.includes('correct')); assert.ok(calls.includes('book')); assert.ok(calls.includes('classify')); }
    const lines = kind==='ass' ? r.content.split('\n').filter(s=>s.startsWith('Dialogue:')).map(s=>s.split(',').slice(9).join(','))
      : r.content.trimEnd().split('\n\n').map(s=>s.split('\n').slice(2).join('\n'));
    assert.equal(lines.length,cases.length);
    return lines.map(s=>s.replace(/[\u200e\u200f]/gu,''));
  } finally { patches.reverse().forEach(p=>p.mock.restore()); }
}

const snapshot = require('./names-reference.json').translatorMarks;
for (const format of ['srt','ass']) for(const cache of [false,true]) {
  const label=format+(cache?'-cached':'-fresh');
  test('translator name-mark policy matches 30e0e2c in '+label,async t=>{
    const actual=await run(t,root,format,cache);
    if(reference) {
      const sha=execFileSync('git',['-C',reference,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
      assert.equal(sha,refSha);
      const live=await run(t,reference,format,cache);
      assert.deepEqual(live,snapshot[label],'recorded results must come from the requested commit');
    }
    assert.deepEqual(actual,snapshot[label]);
  });
}

// Isolate the final name stages to inject complete, incomplete, empty and
// absent books, independently of the timing of the model calls.
const edgeCases = [
 ['قال "أنت وحدك" اليوم','قال أنت وحدك اليوم'],
 ['قال "أنا البطل" اليوم','قال أنا البطل اليوم'],
 ['قال (أيضاً) اليوم','قال أيضاً اليوم'],
 ['قال (أيضاً) اليوم','قال (أيضاً) اليوم'],
 ['قال "أنت" اليوم','قال أنت اليوم'],
 ['قال (مات) اليوم','قال (مات) اليوم'],
 ['قال "لين" اليوم','قال لين اليوم'],
 ['قال (وفاء) اليوم','قال وفاء اليوم'],
 ['قال (خالد) اليوم','قال خالد اليوم'],
 ['قال "خالد" اليوم','قال خالد اليوم'],
 ['قال "شركة سامسونغ" اليوم','قال شركة سامسونغ اليوم'],
 ['قال "علي" ثم علي','قال علي ثم "علي"'],
 ['قال "أنت وحدك" اليوم','قال "أنت وحدك" اليوم'],
 ['قال "أنا البطل" اليوم','قال "أنا البطل" اليوم'],
 ['قال (صباحاً) اليوم','قال صباحاً اليوم'],
 ['قال "ربما غداً" اليوم','قال ربما غداً اليوم'],
 ['قال (أنت وحدك) اليوم','قال أنت وحدك اليوم'],
 ['قال (ندى) اليوم','قال ندى اليوم'],
 ['قال "وفاء" اليوم','قال (وفاء) اليوم'],
 ['قال (مات) اليوم','قال مات اليوم'],
 ['قال "لين" اليوم','قال (لين) اليوم'],
 ['جاء (وبساسكي).','جاء (وبساسكي).'],
 ['قال "وبعلي".','قال "وبعلي".'],
 ['قال "محمد علي" اليوم','قال محمد علي اليوم'],
 ['قال "علي خالد" اليوم','قال علي خالد اليوم'],
 ['قال (أليس) كذلك.','قال أليس كذلك.'],
 ['قال (اليس) كذلك.','قال اليس كذلك.'],
 ['قال "أَلَيْسَ" كذلك.','قال أَلَيْسَ كذلك.'],
 ['قال (أليس) هنا.','قال أليس هنا.'],
 ['قال (أليس)، كذلك.','قال أليس، كذلك.'],
 ['قال (أليس) هنا.','قال، أليس كذلك!'],
 ['قال (أليس) كذلك.','قال، أليس هنا!'],
];
const stored=['خالد','علي','ندى','ساسكي'].map(w=>[w,'person',true]).concat([['شركة سامسونغ','entity',false]]);
function runEdge(nb,a,b,state,classify){
 const book=state==='absent'?null:nb.makeBook(new Map((state==='empty'?[]:stored).map(([w,kind,ambig])=>[nb.bookKey(w),{kind,ambig}])));
 if(state==='partial')book.complete=false;
 const k=new Map(classify?[['لين','entity'],['وفاء','person'],['أنت','none'],['أيضاً','none']].map(([w,k])=>[nb.nameKey(w),k]):[]);
 b=nb.splitGluedPrefixes(a,b);
 const flags=nb.translatorFlags(a,b);
 let x=nb.applyNameBook(nb.propagateNamesT([b],[true],k,book,[flags]),[true],book,[flags])[0];
 x=nb.joinSplitPrefixes(a,nb.keepSplitEntity(a,nb.wrapMaddaNames(a,x),book),book,null,k);
 return nb.keepSplitPerson?nb.keepSplitPerson(a,x,book,new Set()):x;
}

for (const state of ['complete', 'partial', 'empty', 'absent']) for (const classify of [false, true]) {
  const label = state + (classify ? '-with-kind' : '-without-kind');
  test('translator mark decisions with a ' + label + ' dictionary', () => {
    const execute = nb => edgeCases.map(([orig, draft]) => runEdge(nb, orig, draft, state, classify));
    const recorded = snapshot.dictionaryStates[label];
    if (reference) {
      const sha = execFileSync('git', ['-C', reference, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
      assert.equal(sha, refSha);
      assert.deepEqual(execute(require(path.join(reference, 'ai/name-book.js'))), recorded);
    }
    const actual = execute(require('../../ai/name-book'));
    const expected = recorded.slice();
    // Explicit exception: retain today's protection of the SECOND, unmarked
    // Ali even if the old code accepted the model's spurious quote there.
    if (state === 'partial') expected[11] = 'قال "علي" ثم علي';
    if (state === 'absent') expected[11] = 'قال علي ثم علي';
    // A partial dictionary match must not split an authored compound.
    if (state === 'complete' || state === 'partial') {
      expected[23] = 'قال محمد علي اليوم';
      expected[24] = 'قال علي خالد اليوم';
    }
    assert.deepEqual(actual, expected);
  });
}

test('a removed orphan quote does not hide the corrected right-hand context from stripNotNames', () => {
  const nb = require('../../ai/name-book');
  const book = nb.makeBook(new Map([[nb.bookKey('محمد'), {kind: 'person', ambig: false}]]));
  assert.equal(nb.joinSplitPrefixes('قال (أليس) كذلك.', 'قال أليس" كذلك.', book), 'قال أليس كذلك.');
});
});

describe('translator-mark-glyph-phrase.test.js', () => {
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const refSha = '30e0e2caf855e639d66c8f3a6cd2a032570c3a71';
const reference = process.env.NUVIO_TRANSLATOR_REFERENCE;
const recordTo = process.env.NUVIO_RECORD_REFERENCE_OUT;
const fixturePath = path.join(__dirname, 'names-reference.json');

// Source text and mocked punctuator output, identical on both revisions. They cover
// (1) every quote glyph a translator may use, for names and for ordinary words, and
// (2) names inside quoted or parenthesized phrases, where the model re-marks only the name.
const cases = [
  // 1. glyph unification: all marked text, not only names
  ['قال «ساسكي» ذلك.', 'قال «ساسكي» ذلك.'],
  ['قال “ساسكي” ذلك.', 'قال “ساسكي” ذلك.'],
  ['قال „ساسكي“ ذلك.', 'قال „ساسكي“ ذلك.'],
  ['قال „ساسكي” ذلك.', 'قال ساسكي ذلك.'],
  ['قال «ساسكي» ذلك.', 'قال "ساسكي" ذلك.'],
  ['قال «ساسكي»، ثم ذهب.', 'قال «ساسكي»، ثم ذهب!'],
  ['قال “ساسكي” و“لندن”.', 'قال “ساسكي” و“لندن”.'],
  ['ذهب إلى «لندن».', 'ذهب إلى لندن.'],
  ['ذهب إلى “لندن”.', 'ذهب إلى (لندن).'],
  ['زار «شركة سامسونغ».', 'زار «شركة سامسونغ».'],
  ['قال «أحمد زكي» هنا.', 'قال «أحمد زكي» هنا.'],
  ['قال «علي» هنا.', 'قال علي هنا.'],
  ['قال “خالد” هنا.', 'قال خالد هنا.'],
  ['قال «أنت وحدك» اليوم.', 'قال أنت وحدك اليوم.'],
  ['قال «مات» اليوم.', 'قال (مات) اليوم.'],
  ['قال “أنا البطل” اليوم.', 'قال “أنا البطل” اليوم.'],
  ['«صوت من خارج الصورة هنا».', '«صوت من خارج الصورة هنا».'],
  // 3. names inside quoted or parenthesized phrases
  ['قال لي "ساسكي جاء إلى هنا" أمس.', 'قال لي "ساسكي" جاء إلى هنا أمس.'],
  ['قال لي "سأسافر إلى لندن غداً" أمس.', 'قال لي سأسافر إلى (لندن) غداً أمس.'],
  ['قال لي "ساسكي جاء إلى هنا" أمس.', 'قال لي ساسكي جاء إلى هنا أمس.'],
  ['قال لي "سأسافر إلى لندن غداً" أمس.', 'قال لي سأسافر إلى لندن غداً أمس.'],
  ['قال لي (ساسكي جاء إلى هنا) أمس.', 'قال لي "ساسكي" جاء إلى هنا أمس.'],
  ['قال لي (سأسافر إلى لندن غداً) أمس.', 'قال لي سأسافر إلى (لندن) غداً أمس.'],
  ['قال لي «ساسكي جاء إلى هنا» أمس.', 'قال لي «ساسكي» جاء إلى هنا أمس.'],
  ['قال لي “سأسافر إلى لندن غداً” أمس.', 'قال لي سأسافر إلى (لندن) غداً أمس.'],
  ['قال "هو مع ساسكي" أمس.', 'قال هو مع "ساسكي" أمس.'],
  ['قال "ساسكي هناك" أمس.', 'قال "ساسكي" هناك أمس.'],
  ['قال "ساسكي، جاء إلى هنا!" ثم ذهب.', 'قال "ساسكي"، جاء إلى هنا! ثم ذهب.'],
  ['قال "زيد جاء إلى هنا" أمس.', 'قال "زيد" جاء إلى هنا أمس.'],
  ['قال "أحمد زكي جاء إلى هنا" أمس.', 'قال "أحمد زكي" جاء إلى هنا أمس.'],
  ['قال "شركة سامسونغ جاء إلى هنا" أمس.', 'قال (شركة سامسونغ) جاء إلى هنا أمس.'],
  ['قال "لندن" ثم "جاء إلى هنا الآن".', 'قال (لندن) ثم "جاء إلى هنا الآن".'],
  ['"قال "علي" لي ذلك."', '"قال "علي" لي ذلك."'],
  ['"أخبرني "علي" بذلك الآن."', '"أخبرني "علي" بذلك الآن."'],
  ['قال "سأذهب مع "علي" إلى هناك" أمس.', 'قال "سأذهب مع "علي" إلى هناك" أمس.'],
  ['"قال "ساسكي" لي ذلك."', '"قال "ساسكي" لي ذلك."'],
  ['"قال (لندن) لي ذلك."', '"قال (لندن) لي ذلك."'],
];

const decisions = {
  persons: ['علي', 'خالد', 'ساسكي', 'أحمد زكي'],
  entities: ['لندن', 'شركة سامسونغ'],
  ambiguous: ['علي', 'خالد']
};
const clock = n => String(Math.floor(n / 60)).padStart(2,'0') + ':' + String(n % 60).padStart(2,'0');
const cuesFor = (kind, rows) => kind === 'srt'
  ? rows.map((s,i) => (i+1)+'\n00:'+clock(i+1)+',000 --> 00:'+clock(i+2)+',000\n'+s+'\n\n').join('')
  : '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
    + rows.map((s,i)=>'Dialogue: 0,0:'+clock(i+1)+'.00,0:'+clock(i+2)+'.00,Default,,0,0,0,,{\\i1}'+s+'{\\i0}\n').join('');

let runs = 0;
// stored: lines restored from the line cache instead of a fresh model answer.
async function run(t, checkout, kind, rows, stored) {
  const corrector = require(path.join(checkout,'ai/corrector.js'));
  const {bookKey} = require(path.join(checkout,'ai/name-book.js'));
  const db = require(path.join(checkout,'core/core.js')).database;
  const axios = require(require.resolve('axios',{paths:[checkout]}));
  const cache = Boolean(stored);
  // A fresh id per run keeps the in-process result memo of one run from answering the next.
  const id='tt8838112:1:'+(++runs);
  const subUrl='https://dl.subdl.com/translator-glyph-phrase.'+kind;
  const key=id+'|'+subUrl;
  const calls=[];
  const book = [...decisions.persons.map(w=>[bookKey(w),{kind:'person',ambig:decisions.ambiguous.includes(w)}]),
    ...decisions.entities.map(w=>[bookKey(w),{kind:'entity',ambig:false}])];
  const wrap = s => kind==='ass' ? '{\\i1}'+s+'{\\i0}' : s;
  const mocks=t.mock;
  const patches=[
    mocks.method(db,'loadMap',async(ns,k)=>{
      if (cache && ns==='line' && k==='ARB2_'+corrector.CORRECTOR_REV+'_'+key) return new Map(stored.map((s,i)=>[i,wrap(s)]));
      if (cache && ns==='names' && k==='ARB2_names_'+key) return new Map([[1,JSON.stringify(book)],[2,JSON.stringify([])]]);
      return new Map();
    }),
    mocks.method(db,'saveMap',async()=>true),
    mocks.method(db,'loadPins',async()=>({ok:true,value:null})),
    mocks.method(axios,'post',async (_u,body)=>{
      assert.equal(cache,false,'a restored cache must not call the provider');
      const prompt=body.contents[0].parts[0].text;
      let reply;
      if(prompt.includes('Content to punctuate:\n')) {
        calls.push('correct');
        reply=JSON.parse(prompt.split('Content to punctuate:\n').at(-1)).map(({id})=>({id,text:wrap(rows[id][1])}));
      } else if(prompt.includes('Words:\n')) {
        calls.push('classify');
        reply=JSON.parse(prompt.split('Words:\n').at(-1)).map(x=>({w:x.w,k:'none'}));
      } else {
        calls.push('book');
        reply=decisions;
      }
      return {data:{candidates:[{content:{parts:[{text:JSON.stringify(reply)}]}}]}};
    })
  ];
  try {
    const f=kind==='srt' ? corrector.handleCorrectionSrt : corrector.handleCorrectionAss;
    const r=await f(subUrl,cache?[]:['translator-test-not-a-key'],'gemini-3.1-flash-lite',null,id,null,{preloadedText:cuesFor(kind,rows.map(c=>c[0]))});
    assert.equal(r.failed,false);
    assert.equal(r.missing,0);
    assert.equal(r.total,rows.length);
    if(cache) assert.deepEqual(calls,[]);
    else { assert.ok(calls.includes('correct')); assert.ok(calls.includes('book')); }
    const lines = kind==='ass' ? r.content.split('\n').filter(s=>s.startsWith('Dialogue:')).map(s=>s.split(',').slice(9).join(','))
      : r.content.trimEnd().split('\n\n').map(s=>s.split('\n').slice(2).join('\n'));
    assert.equal(lines.length,rows.length);
    return lines.map(s=>s.replace(/[‎‏]/gu,'').replace(/^\{\\i1\}|\{\\i0\}$/g,''));
  } finally { patches.reverse().forEach(p=>p.mock.restore()); }
}

const labels = ['srt','ass'].flatMap(format => [false,true].map(cache => ({ format, cache, label: format+(cache?'-cached':'-fresh') })));
const verifyReference = () => {
  const sha=execFileSync('git',['-C',reference,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  assert.equal(sha,refSha);
};

// One-off recording from the reference checkout: the fixture is real 30e0e2c output.
//   NUVIO_TRANSLATOR_REFERENCE=<30e0e2c checkout> NUVIO_RECORD_REFERENCE_OUT=<fixture path> node --test test/translator-mark-glyph-phrase.test.js
if (recordTo) {
  test('record translator glyph and phrase reference', async t => {
    assert.ok(reference, 'NUVIO_TRANSLATOR_REFERENCE is required to record');
    verifyReference();
    const out = {};
    for (const { format, cache, label } of labels) {
      out[label] = await run(t, reference, format, cases, cache ? out[format + '-fresh'] : null);
    }
    fs.writeFileSync(recordTo, JSON.stringify(out, null, 1) + '\n');
  });
} else {
  const snapshot = JSON.parse(fs.readFileSync(fixturePath, 'utf8')).glyphPhrase;
  for (const { format, cache, label } of labels) {
    test('glyph and phrase name marks match 30e0e2c in ' + label, async t => {
      // A cached run restores the lines the reference itself stored after a fresh run.
      const stored = cache ? snapshot[format + '-fresh'] : null;
      const actual = await run(t, root, format, cases, stored);
      if (reference) {
        verifyReference();
        const live = await run(t, reference, format, cases, stored);
        assert.deepEqual(live, snapshot[label], 'recorded results must come from the requested commit');
      }
      assert.deepEqual(actual, snapshot[label]);
    });
  }

  test('no corrected line keeps a curly or guillemet quote', async t => {
    const names = ['ساسكي', 'لندن', 'علي', 'زيد'];
    const prefixes = ['', 'و', 'ل', 'بـ'];
    const styles = [['«','»'], ['“','”'], ['„','“'], ['„','”'], ['"','"']];
    const rows = [];
    // A running letter code keeps every source line unique, so no cue is merged with another.
    const letters = 'ابتثجحخدذرزسشصضط';
    const code = k => letters[k >> 8 & 15] + letters[k >> 4 & 15] + letters[k & 15];
    const add = (from, to) => { const w = ' ذلك ' + code(rows.length); rows.push([from.replace(' ذلك', w), to.replace(' ذلك', w)]); };
    for (const n of names) for (const p of prefixes) for (const [l,r] of styles) {
      add('قال ' + p + l + n + r + ' ذلك.', 'قال ' + p + l + n + r + ' ذلك.');
      add('قال ' + p + l + n + r + ' ذلك.', 'قال ' + p + '"' + n + '" ذلك.');
      add('قال ' + p + n + ' ذلك.', 'قال ' + p + '«' + n + '» ذلك.');
    }
    for (const format of ['srt','ass']) {
      const fresh = await run(t, root, format, rows, null);
      const cached = await run(t, root, format, rows, rows.map(c => c[1]));
      for (const lines of [fresh, cached]) for (const [i, line] of lines.entries()) {
        assert.ok(!/[“”„«»]/u.test(line), format + ' row ' + i + ': ' + rows[i][0] + ' -> ' + line);
      }
    }
  });

  test('reprocessing stored corrected lines changes nothing', async t => {
    for (const format of ['srt','ass']) {
      const first = await run(t, root, format, cases, null);
      const again = await run(t, root, format, cases, first);
      assert.deepEqual(again, first, format);
    }
  });
}
});
