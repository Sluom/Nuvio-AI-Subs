'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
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

const snapshot = require('./fixtures/translator-mark-reference.json');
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
    const actual = execute(require('../ai/name-book'));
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
  const nb = require('../ai/name-book');
  const book = nb.makeBook(new Map([[nb.bookKey('محمد'), {kind: 'person', ambig: false}]]));
  assert.equal(nb.joinSplitPrefixes('قال (أليس) كذلك.', 'قال أليس" كذلك.', book), 'قال أليس كذلك.');
});
