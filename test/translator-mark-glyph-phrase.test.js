'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const refSha = '30e0e2caf855e639d66c8f3a6cd2a032570c3a71';
const reference = process.env.NUVIO_TRANSLATOR_REFERENCE;
const recordTo = process.env.NUVIO_RECORD_REFERENCE_OUT;
const fixturePath = path.join(__dirname, 'fixtures/translator-mark-glyph-phrase-reference.json');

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
  const snapshot = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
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
