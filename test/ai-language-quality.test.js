'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateArabicTranslation: valid } = require('../ai/translation-quality');

test('rejects copied English and wholly untranslated foreign dialogue, independently per cue', () => {
  const inputs = ['This is not possible.', 'THE SHIP IS LOST', 'Do you hear me?', 'Come with me.'];
  const rows = Array.from({length:87},(_,i) => inputs[i % inputs.length]);
  assert.equal(rows.filter(x => valid(x,`<i>${x}</i>`)).length,87);
  assert.equal(valid('Leave now.','I do not know.'),'foreign-dialogue');
  assert.equal(valid('ABANDON SHIP','ABANDON SHIP'),'foreign-dialogue');
  assert.equal(valid('DUCK!','DUCK!'),'foreign-dialogue');
  assert.equal(valid('I told them to ABANDON SHIP','أبلغتهم ABANDON SHIP'),'foreign-dialogue');
  assert.equal(valid('اتركهم.','Leave now.'),'foreign-dialogue');
  assert.equal(valid('رائع.','رائع.\nWhy is this still here?'),'foreign-dialogue');
});

test('rejects wholly Hebrew or Hindi output and Hebrew/Hindi letters leaked inside Arabic', () => {
  for (const [source, output] of [
    ['קופר אמר לא','קופר אמר לא'],['קופר','قופר'],['מארף','مארף'],
    ['קייס','كייס'],['כריסטופר','كريستופר'],
    ['हम घर जा रहे हैं','هم घर ذاهبون'],['क्या हुआ','क्या हुआ']
  ]) assert.equal(valid(source,output),'foreign-script',output);
  assert.equal(valid('Meet Cooper.','قابلت كوبر (wrong translation).'),'foreign-dialogue');
});

test('retains genuine Arabic alongside abbreviations, scientific conventions and brands', () => {
  for (const [source, output] of [
    ['I am working with NASA.','أنا أعمل مع NASA.'],
    ['They tested ANS.','اختبروا ANS.'],
    ['NASA and ESA met.','اجتمعت NASA وESA.'],
    ['I use an iPhone and a Sony radio.','أستخدم iPhone وجهاز Sony.'],
    ['They use Play Station VR.','يستخدمون جهاز (Play Station VR).'],
    ['This is alpha radiation, α.','هذا إشعاع ألفا α.'],
    ['The code is AB-12.','الرمز هو AB-12.'],
    ['The pH is 7.','قيمة pH تساوي 7.'],
    ['The pH is 7 and the speed is 5 m/s².','قيمة pH تساوي 7 والسرعة 5 m/s².'],
    ['Write x = 2 plus H₂O.','اكتب x = 2 مع H₂O.'],
    ['Send the URL to us.','هذا الرابط https://example.org/code-123'],
    ['Rate it at 35°C.','الحرارة 35°C.']
  ]) assert.equal(valid(source,output),null,output);
  assert.equal(valid('Use AB-12.','الرمز WX-43.'),'foreign-dialogue');
  assert.equal(valid('I called Peter.','اتصلت مع "Peter".'),'foreign-dialogue');
  assert.equal(valid('They said Open The Door.','قالوا (Open The Door).'),'foreign-dialogue');
  assert.equal(valid('I mentioned NASA.','قالتناسNASA.'),'mixed-script');
});

test('does not impose Arabic on pure numbers, links, formulas or source identifiers', () => {
  for (const text of ['NASA','23,400','x = 7','AB-12','pH','H₂O','https://example.org/here','contact@example.org','♪']) {
    assert.equal(valid(text,text),null,text);
  }
  assert.equal(valid('This sentence has been replaced.','123'),'no-arabic');
  assert.equal(valid('Start the engines.','NASA'),'no-arabic');
});

test('reads through existing ASS and HTML markup without altering output', () => {
  const before = '{\\an8}<i>Cooper works at NASA.</i>\\N<v קופר>One moment.</v>';
  const after = '{\\an8}<i>يعمل كوبر لدى NASA.</i>\\N<v קופר>لحظة واحدة.</v>';
  assert.equal(valid(before,after),null);
  assert.ok(after.includes('<v קופר>'));
  assert.equal(valid(before,'{\\an8}NASA.\\NThis remains English.'),'foreign-dialogue');
});

test('rejects empty, malformed and markup-only outcomes distinctly from intentional caller-side SDH removal', () => {
  for (const t of [null,undefined,{},'', '   ', '{\\i0}', '<i></i>', '---', '\\N']) {
    assert.equal(valid('Please help.',t),'empty');
  }
  assert.equal(valid('Wait.','انتظر �'),'invalid');
  assert.equal(valid('Wait.','انتظر.'),null);
});

const ameliaSource = "So what do you think they'll do to Amelia?";
const ameliaTranslation = 'إذن، برأيك ماذا سيفعلون بـ"أميليا"؟';

test('accepts the exact translation of The Nice Guys cue 348 and all listed Arabic prefixes with tatweel', () => {
  assert.equal(valid(ameliaSource, ameliaTranslation), null);
  for (const spelling of ['بـ"أميليا"', 'لـ"أحمد"', 'كـ"ساسكي"', 'فـ"خالد"',
    'سـ"محمد"', 'تـ"محمد"', 'نـ"محمد"', 'يـ"محمد"', 'بــــ"أميليا"', 'الأمـــر', 'مَرْحَــباً']) {
    assert.equal(valid(ameliaSource, spelling), null, spelling);
  }
  assert.equal(valid('We work with NASA.', 'نعمل بـNASA.'), null);
});

test('tatweel alone is not Arabic content and cannot mask foreign or mixed words', () => {
  for (const [candidate, reason] of [
    ['ـ', 'empty'], ['ـــ', 'empty'], ['<i>ــ</i>\\N{\\i1}ــ', 'empty'],
    ['ــ 123 ــ', 'no-arabic'], ['NASAــ', 'no-arabic'],
    ['ـStill English.ـ', 'foreign-dialogue'], ['استـــخدم Eـnglish', 'foreign-dialogue'],
    ['أميـlia', 'mixed-script'], ['عــربيةـLatin', 'mixed-script'],
    ['قــופר', 'foreign-script'], ['قــनाम', 'foreign-script']
  ]) {
    assert.equal(valid(ameliaSource, candidate), reason, candidate);
  }
});

for (const format of ['SRT', 'ASS']) {
  test(`AI ${format} accepts tatweel on the first translation attempt and preserves the exact text in cache and output`, async t => {
    const axios = require('axios');
    const db = require('../core/core').database;
    const engine = require('../ai/ai');
    const sourceUrl = `https://example.invalid/tatweel-${format.toLowerCase()}`;
    const key = `null|${sourceUrl}`;
    const translationCalls = [];
    const cached = new Map();
    const writes = [];
    const lines = [];
    const realAss = format === 'ASS';
    const event = 'Dialogue: 0,0:22:53.24,0:22:55.79,Default,,0,0,0,,';
    const preloadedText = realAss
      ? '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' + event + ameliaSource + '\n'
      : '1\n00:22:53,248 --> 00:22:55,792\n' + ameliaSource + '\n\n';
    const run = realAss ? engine.handleTranslationAssDetailed : engine.handleTranslationSrtDetailed;
    t.mock.method(console, 'log', line => lines.push(String(line)));
    t.mock.method(db, 'loadMap', async (ns, id) => ns === 'line' && id === key ? new Map(cached) : new Map());
    t.mock.method(db, 'saveMap', async (ns, id, rows) => {
      if (ns === 'line') {
        assert.equal(id, key);
        writes.push(...rows);
        for (const [cue, value] of rows) cached.set(cue, value);
      }
      return true;
    });
    t.mock.method(db, 'loadDoc', async () => null);
    t.mock.method(db, 'saveDoc', async () => true);
    t.mock.method(axios, 'post', async (_endpoint, body) => {
      const prompt = body.contents[0].parts[0].text;
      const marker = 'Content to translate:\n';
      if (prompt.startsWith('AI NAME GUARD.')) return { data: { candidates: [{ content: { parts: [{ text: '[]' }] } }] } };
      const requests = JSON.parse(prompt.split(marker).at(-1));
      translationCalls.push(requests);
      return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify([{ id: 0, text: ameliaTranslation }]) }] } }] } };
    });
    t.after(() => engine.shared.dropLineCaches(id => id === key));
    const options = { preloadedText, resumeAi: true, managedAi: true };
    const args = [sourceUrl, [`test-tatweel-${format}`], 'gemini-3.5-flash-lite', null, null, null, options];
    const result = await run(...args);
    assert.equal(result.missing, 0);
    assert.equal(translationCalls.length, 1);
    assert.equal(translationCalls[0][0].text, ameliaSource);
    assert.deepEqual(writes, [[0, ameliaTranslation]]);
    assert.ok(result.content.split('\n').includes((realAss ? event : '') + ameliaTranslation));
    assert.ok(!lines.some(line => line.startsWith('[AI rejected line] ')));
    engine.shared.dropLineCaches(id => id === key);
    const restored = await run(...args);
    assert.equal(restored.missing, 0);
    assert.equal(restored.content, result.content);
    assert.equal(translationCalls.length, 1);
    assert.deepEqual(writes, [[0, ameliaTranslation]]);
  });
}
