'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runNameGuard}=require('../ai/ai-name-guard');
const [primary,backup]=require('../ai/translation-race').AI_MODELS;
const run=(scenes,opts={})=>runNameGuard({cues:scenes.map(([text])=>({text})),
  texts:scenes.map(([,ar])=>ar),eligible:scenes.map(()=>true),primary,backup,log:()=>{},...opts});
const rows=prompt=>JSON.parse(prompt.split('\nCUES:\n').at(-1));
const reply=xs=>({status:'ok',text:JSON.stringify(xs)});
function mark(r,text,source,kind='person',base){
  const start=r.arabic.indexOf(text),sourceStart=r.source.indexOf(source);
  assert.notEqual(start,-1);
  assert.notEqual(sourceStart,-1);
  return {text,source,kind,start,end:start+text.length,sourceStart,sourceEnd:sourceStart+source.length,
    ...(base?{base}:{})};
}
function scripted(fixtures, calls=[]){
  return async ({prompt,model})=>{
    const batch=rows(prompt);
    calls.push({model,ids:batch.map(r=>r.id)});
    return reply(batch.filter(r=>fixtures[r.id]).map(r=>({id:r.id,names:[mark(r,...fixtures[r.id])]})));
  };
}
function assertOnlyAdded(input, output){
  let original=0;
  for (const character of output) {
    if (input[original]===character) original++;
    else assert.ok('"()ـ'.includes(character), 'Unexpected change: '+character);
  }
  assert.equal(original,input.length,'Original text must be left intact');
}

test('Cooper كوبر and Peter بيتر pair locally without any previous mark; پ spelling is preserved',async()=>{
  const r=await run([['I met Cooper.','قابلت كوبر.'],['I met Peter.','قابلت بيتر.'],
    ['I met Piper.','قابلت پايپر.']]);
  assert.deepEqual(r.texts,['قابلت "كوبر".','قابلت "بيتر".','قابلت "پايپر".']);
  assert.equal(r.stats.local,3);
  assert.equal(r.stats.requests,0);
});

test('metadata anchors first-use Cooper and also distinguishes ordinary words by context',async()=>{
  const r=await run([['Cooper is here.','كوبر هنا.'],['Open the gate.','افتح البوابة.']],
    {cast:[{character:'Cooper'}]});
  assert.deepEqual(r.texts,['"كوبر" هنا.','افتح البوابة.']);
  assert.equal(r.stats.local,1);
});

test('Gemini can confirm unmarked Cooper, Gavin, Vera and a Hindi p-to-b transliteration',async()=>{
  const calls=[];
  const r=await run([['Cooper is here.','كوبر هنا.'],['Gavin is here.','جافين هنا.'],
    ['Vera is here.','فيرا هنا.'],['पवन आया।','جاء باوان.']],
  {verify:scripted([['كوبر','Cooper'],['جافين','Gavin'],['فيرا','Vera'],['باوان','पवन']],calls)});
  assert.deepEqual(r.texts,['"كوبر" هنا.','"جافين" هنا.','"فيرا" هنا.','جاء "باوان".']);
  assert.deepEqual(calls,[{model:primary,ids:[0,1,2,3]}]);
  assert.equal(r.stats.local,0);
});

test('Cooper matches pointed and unpointed Hebrew spelling using either episode metadata or Gemini evidence',async()=>{
  const calls=[];
  const r=await run([['ראיתי קופר.','رأيت كوبر.'],['קוּפֶּר כאן.','كوبر هنا.']],
    {cast:[{character:'קופר'}],verify:scripted([],calls)});
  assert.deepEqual(r.texts,['رأيت "كوبر".','"كوبر" هنا.']);
  assert.equal(r.stats.local,2);
  // Other unmarked Hebrew words remain eligible for a single verification batch.
  assert.equal(calls.length,1);
  const smart=await run([['ראיתי קופר.','رأيت كوبر.']],{verify:scripted([['كوبر','קופר']])});
  assert.equal(smart.stats.requests,1);
  assert.deepEqual(smart.texts,['رأيت "كوبر".']);
});

test('NASA, TARS and other mixed-cue acronyms reach Gemini; person/brand/entity kind is retained',async()=>{
  const input=[['I work for NASA.','أعمل لصالح ناسا.'],['TARS is here.','تارس هنا.'],
    ['I work for FIFA.','أعمل لصالح فيفا.'],['I watched the BBC.','شاهدت بي بي سي.'],
    ['I use eBay.','أستخدم إيباي.']];
  const calls=[];
  const r=await run(input,{verify:scripted([['ناسا','NASA','entity'],['تارس','TARS'],
    ['فيفا','FIFA','entity'],['بي بي سي','BBC','entity'],['إيباي','eBay','entity']],calls)});
  assert.deepEqual(r.texts,['أعمل لصالح (ناسا).','"تارس" هنا.','أعمل لصالح (فيفا).',
    'شاهدت (بي بي سي).','أستخدم (إيباي).']);
  assert.deepEqual(calls,[{model:primary,ids:[0,1,2,3,4]}]);
});

test('metadata covers uppercase characters while shouted common words do not become entities',async()=>{
  const r=await run([['TARS is here.','تارس هنا.'],['EXIT only.','إكزيت فقط.'],['OPEN MENU','أوبن منيو.']],
    {cast:[{character:'TARS'}],verify:scripted([null,['إكزيت','EXIT','entity'],['منيو','MENU','entity']])});
  assert.deepEqual(r.texts,['"تارس" هنا.','إكزيت فقط.','أوبن منيو.']);
  assert.equal(r.stats.local,1);
  assert.equal(r.stats.requests,0);
});

test('single and stacked Hebrew clitics infer the approved Arabic forms without touching either source cue',async()=>{
  const input=[['אמרתי לדניאל.','قلت لدانيال.'],['ודניאל בא.','ودانيال أتى.'],['בחרתי בדניאל.','اخترت بدانيال.'],
    ['שאלתי לקופר.','سألت لكوبر.'],['וקופר בא.','وكوبر أتى.'],['דיברתי ובדניאל.','وبدانيال تحدثت.'],
    ['אמרתי ולפיטר.','قلت ولبيتر.']];
  const r=await run(input,{cast:['דניאל','קופר','פיטר']});
  assert.deepEqual(r.texts,['قلت لـ"دانيال".','و"دانيال" أتى.','اخترت بـ"دانيال".',
    'سألت لـ"كوبر".','و"كوبر" أتى.','وبـ"دانيال" تحدثت.','قلت ولـ"بيتر".']);
  assert.equal(r.stats.requests,0);
  input.forEach(([,ar],i)=>assertOnlyAdded(ar,r.texts[i]));
});

test('an entity with a Hebrew clitic gets parentheses around its Arabic stem, or after a separated Arabic preposition',async()=>{
  const r=await run([['טסתי ללונדון.','سافرت إلى لندن.'],['בלונדון גשם.','بلندن أمطار.'],['ובפריז גשם.','وبباريس أمطار.']]);
  assert.deepEqual(r.texts,['سافرت إلى (لندن).','بـ(لندن) أمطار.','وبـ(باريس) أمطار.']);
});

test('verified whole names take priority even when the first Hebrew or Arabic letter looks like a prefix',async()=>{
  const r=await run([['וולט הגיע.','وولت وصل.'],['ליאם כאן.','ليام هنا.'],
    ['פגשתי את בסאם.','قابلت بسام.']],{cast:['וולט','ליאם','בסאם']});
  assert.deepEqual(r.texts,['"وولت" وصل.','"ليام" هنا.','قابلت "بسام".']);
});

test('a Hebrew smart decision must use the full original word and cannot inject a new Arabic base or mismatched clitic',async()=>{
  const fixtures=[['قلت لدانيال.','אמרתי לדניאל.','لدانيال','לדניאל','دانيال'],
    ['قلت لدانيال.','אמרתי לדניאל.','لدانيال','דניאל','دانيال'],
    ['قلت لدانيال.','אמרתי לדניאל.','لدانيال','לדניאל','دانيَ'],
    ['وبدانيال.','ולדניאל.','وبدانيال','ולדניאל','دانيال']];
  for(let i=0;i<fixtures.length;i++){
    const [ar,source,text,from,base]=fixtures[i];
    const r=await run([[source,ar]],{verify:scripted([[text,from,'person',base]])});
    assert.deepEqual(r.texts,[i===0?'قلت لـ"دانيال".':ar]);
  }
});

test('valid bounds and close sounds cannot override common Arabic terms or invent a translated name',async()=>{
  const input=[['I met Pete.','دخلت بيت.'],['Cooper is here.','رأيت كوب.'],['I met Peter.','دخلت السوق.'],
    ['NASA arrived.','ظهر شخص.'],['I saw Will.','كان سيذهب.']];
  const r=await run(input,{verify:scripted([['بيت','Pete'],['كوب','Cooper'],['السوق','Peter'],
    ['شخص','NASA','entity'],['سيذهب','Will']])});
  assert.deepEqual(r.texts,input.map(x=>x[1]));
});

test('full episode evidence links Hebrew starts and spellings to actor names without modifying marked forms',async()=>{
  const input=[['וקופר בא.','وكوبر أتى.'],['אמרתי לקוּפֶּר.','قلت لكوبر.'],
    ['I saw Coóper.','رأيت "كوبر".'],['ראיתי דניאל.','رأيت "دانيال".'],['ובדניאל.','وبدانيال.']];
  const r=await run(input);
  assert.deepEqual(r.texts,['و"كوبر" أتى.','قلت لـ"كوبر".','رأيت "كوبر".','رأيت "دانيال".','وبـ"دانيال".']);
  assert.equal(r.stats.local,3);
});

test('ASS handler preserves timing, style, escapes and original words while correcting two review regressions',async t=>{
  const db=require('../core/core').database;
  const axios=require('axios');
  const start='[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  const event='Dialogue: 1,0:01:01.05,0:01:03.09,Style X,Actor,0,0,0,,{\\i1}';
  const input=start+event+'I met Cooper.\\NI met Peter.\n';
  const ar='{\\i1}قابلت كوبر.\\Nقابلت بيتر.';
  t.mock.method(db,'loadMap',async()=>new Map([[0,ar]]));
  t.mock.method(db,'saveMap',async()=>assert.fail('The guard may not write the line cache'));
  const req=t.mock.method(axios,'post',async()=>assert.fail('Names with local proof need no request'));
  const r=await require('../ai/ai').handleTranslationAssDetailed('https://dl.subdl.com/ai-ng-review-fixture.ass',
    ['mock-offline-only'],primary,null,null,null,{preloadedText:input,srcLang:'he',managedAi:true});
  assert.equal(r.missing,0);
  assert.equal(r.content.trimEnd(),(start+event+'قابلت "كوبر".\\Nقابلت "بيتر".').trimEnd());
  assert.equal(req.mock.callCount(),0);
  assertOnlyAdded(ar,r.content.trimEnd().slice((start+event).length-5));
});

test('all-caps captions need contextual proof rather than an automatic acronym classification',async()=>{
  const scenes=[['I WORK FOR NASA.','أعمل لصالح ناسا.'],['FOLLOW FORMAT.','اتبع فورمات.']];
  const r=await run(scenes,{verify:scripted([['ناسا','NASA','entity'],['فورمات','FORMAT','entity']])});
  assert.deepEqual(r.texts,['أعمل لصالح (ناسا).','اتبع فورمات.']);
  assert.equal(r.stats.local,0);
  assert.equal(r.stats.requests,1);
});

test('supported voicing and script alternatives preserve Arabic spelling as entered by the translator',async()=>{
  const scenes=[['I met Vera.','قابلت ڤيرا.'],['I met Gary.','قابلت غاري.'],
    ['I met Gary.','قابلت جاري.'],['I met Gary.','قابلت گاري.']];
  const r=await run(scenes);
  assert.deepEqual(r.texts,['قابلت "ڤيرا".','قابلت "غاري".','قابلت "جاري".','قابلت "گاري".']);
  for(let i=0;i<scenes.length;i++) assertOnlyAdded(scenes[i][1],r.texts[i]);
});
