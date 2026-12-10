'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const nb = require('../ai/name-book');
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
const source = fs.readFileSync(require.resolve('../ai/name-book'), 'utf8');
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
  const { database: db } = require('../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../ai/corrector');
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
  const corrector = fs.readFileSync(require.resolve('../ai/corrector'), 'utf8');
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

test('source quote glyphs win over mixed or stacked output quote glyphs', () => {
  const b = all(['علي','ندى','ليث','ساسكي']);
  for (const [l,r] of [['"','"'],['«','»'],['“','”'],['„','”']]) {
    for (const draft of ['«علي»', '“علي”', '«""علي""»', '""علي""', 'علي']) {
      const orig = 'قال ' + l + 'علي' + r + '.';
      const want = 'قال، ' + l + 'علي' + r + '!';
      const once = one(orig, 'قال، ' + draft + '!', b);
      assert.equal(once, want, draft + ' / ' + orig);
      assert.equal(one(orig, once, b), want, 'second pass ' + draft);
    }
  }
  assert.equal(one('ردّ ب"لـيث".', 'ردّ بــ«""لـيث""»!', b), 'ردّ بـ"لـيث"!');
  assert.equal(one('قال علي.', 'قال «""علي""»!', b), 'قال علي!');
  assert.equal(one('قال ب„علي”.', 'قال ب„علي”!', b), 'قال بـ„علي”!');
  assert.equal(one('قال «بعلي».', 'قال "بعلي"!', b), 'قال بـ«علي»!');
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
  const { database: db } = require('../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../ai/corrector');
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
  const { database: db } = require('../core/core');
  const { correctAllCues, CORRECTOR_REV } = require('../ai/corrector');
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
