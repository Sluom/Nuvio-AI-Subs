'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const axios=require('axios');
const { runNameGuard }=require('../ai/ai-name-guard');
const [A,B]=require('../ai/translation-race').AI_MODELS;
const db=require('../core/core').database;
const ok=rows=>({status:'ok',text:JSON.stringify(rows)});
const data=rows=>({data:{candidates:[{content:{parts:[{text:JSON.stringify(rows)}]}}]}});
const cues=xs=>xs.map(text=>({text}));
const success=(r,text,source,kind='person',extra={})=>{
  const start=r.arabic.indexOf(text), sourceStart=r.source.indexOf(source);
  return {kind,text,start,end:start+text.length,source,sourceStart,sourceEnd:sourceStart+source.length,...extra};
};
const scan=xs=>JSON.parse(xs.prompt.split('\nCUES:\n').at(-1));
const run=(sources,texts,opts={})=>runNameGuard({cues:cues(sources),texts,eligible:texts.map(()=>true),
  primary:A,backup:B,log:()=>{},...opts});

test('episode-wide evidence repairs missed names only in their aligned occurrences, with zero extra calls',async()=>{
  const r=await run(['Where is Daniel?','Daniel went home.','I saw Daniel yesterday.','I saw a rose.','I met Rose.'],
    ['أين "دانيال"؟','ذهب دانيال إلى المنزل.','رأيت دانيال بالأمس.','رأيت وردة.','رأيت روز.'],
    {verify:()=>assert.fail('local evidence was enough')});
  assert.deepEqual(r.texts,['أين "دانيال"؟','ذهب "دانيال" إلى المنزل.','رأيت "دانيال" بالأمس.','رأيت وردة.','رأيت "روز".']);
  assert.equal(r.stats.local,3);
  assert.equal(r.stats.requests,0);
});

test('a one-time capitalized name, unmarked known places, entity and metadata can be locally inferred',async()=>{
  const r=await run(['I met Daniel.','I went to London.','I bought a phone Samsung.','Naruto went.','I flew to New York.','I travelled to Germany.'],
    ['التقيت دانيال.','ذهبت إلى لندن.','اشتريت هاتف سامسونغ.','ذهب ناروتو.','سافرت إلى نيويورك.','سافرت إلى ألمانيا.'],
    {cast:[{character:'Naruto'}],verify:()=>assert.fail('must settle locally')});
  assert.deepEqual(r.texts,['التقيت "دانيال".','ذهبت إلى (لندن).','اشتريت هاتف (سامسونغ).','ذهب "ناروتو".',
    'سافرت إلى (نيويورك).','سافرت إلى (ألمانيا).']);
  assert.equal(r.stats.requests,0);
});

test('sentence starters and all-caps are not independently trusted and the smart stage can validate a first-word name',async()=>{
  const r=await run(['Open the door.','I MET DANIEL.','Daniel left.'],
    ['افتح الباب.','رأيت دانيال.','ذهب دانيال.'],{verify:async x=>{
      const rows=scan(x);
      assert.deepEqual(rows.map(r=>r.id),[1,2]);
      return ok(rows.map(r=>({id:r.id,names:[success(r,'دانيال',r.id===1?'DANIEL':'Daniel')]})));
    }});
  assert.deepEqual(r.texts,['افتح الباب.','رأيت "دانيال".','ذهب "دانيال".']);
  assert.equal(r.stats.local,0);
  assert.equal(r.stats.requests,1);
});

test('Hebrew and Hindi missed names are sent together for contextual verification without requiring capitals or previous marks', async()=>{
  const r=await run(['ראיתי דניאל כאן.','मैंने राहुल को देखा।'],['رأيت دانيال هنا.','رأيت راهول.'],
    {verify:async x=>ok(scan(x).map(r=>({id:r.id,names:[r.id===0?success(r,'دانيال','דניאל'):success(r,'راهول','राहुल')]})))});
  assert.deepEqual(r.texts,['رأيت "دانيال" هنا.','رأيت "راهول".']);
  assert.equal(r.stats.requests,1);
  assert.equal(r.stats.local,0);
});

test('uncased East Asian source can return an original span and a grounded standard reading',async()=>{
  const r=await run(['ナルトを見た'],['رأيت ناروتو.'],{verify:async x=>ok(scan(x).map(r=>({id:r.id,
    names:[success(r,'ناروتو','ナルト','person',{reading:'Naruto'})]})))});
  assert.deepEqual(r.texts,['رأيت "ناروتو".']);
});

test('only adds mark delimiters and approved prefix shaping; complete names and ambiguous adjectives are not split',async()=>{
  const r=await run(['I met Naruto.','I met Sami.','I met Bassam.','I met Wissam.','I told Khalid.','This person is immortal.',
      'I told Sam that this gas is toxic.','I met Sakura.'],
    ['وناروتو أيضاً.','التقيت بسامي.','التقيت بسام.','رأيت وسام.','تحدثت مع خالد.','هذا الشخص خالد لا يموت.',
      'هذا غاز سام.','تحدثت مع بكورا.'],
    {verify:async()=>ok([])});
  assert.deepEqual(r.texts,['و"ناروتو" أيضاً.','التقيت بـ"سامي".','التقيت "بسام".','رأيت "وسام".','تحدثت مع "خالد".',
    'هذا الشخص خالد لا يموت.','هذا غاز سام.','تحدثت مع بكورا.']);
});

test('compound spans keep line breaks, tags and existing person/entity marks; dialogue notes are protected',async()=>{
  const r=await run(['I met John Watson.','I went to London.','I met Daniel.','[On the phone] I met Daniel.',
    'I met Daniel.','I met Daniel.','[Narrator] I met Daniel.','[Radio] I saw Daniel.'],
    ['{\\i1}رأيت جون\\N<i>واتسون</i>.','ذهبت إلى (لندن).','قابلت "دانيال".','[هاتف] قابلت دانيال.',
      '"قابلت دانيال أمس"','[قابلت دانيال]','قابلت دانيال أمس.','شاهدت دانيال.'],
    {verify:async()=>ok([])});
  assert.deepEqual(r.texts,['{\\i1}رأيت "جون\\N<i>واتسون"</i>.','ذهبت إلى (لندن).','قابلت "دانيال".','[هاتف] قابلت دانيال.',
    '"قابلت دانيال أمس"','[قابلت دانيال]','قابلت دانيال أمس.','شاهدت دانيال.']);
});

test('English smart output cannot apply an invented translation to an everyday word; missing is only counted',async()=>{
  const r=await run(['Daniel left.','I met Daniel K.'],['ذهب السوق.','ذهبت إلى السوق.'],{verify:async x=>{
    const rows=scan(x);
    return ok(rows.map(r=>({id:r.id,names:[success(r,'السوق','Daniel')]})));
  }});
  assert.deepEqual(r.texts,['ذهب السوق.','ذهبت إلى السوق.']);
  assert.equal(r.stats.missing,1);
  assert.equal(r.stats.quotes,0);
});

test('rejects out-of-batch ids, invalid offsets and overlap before fallback; keeps primary/backup sequential',async()=>{
  for(const flaw of ['id','offset','text','overlap','source']) {
    const models=[];
    const r=await run(['Daniel left.'],['ذهب دانيال.'],{verify:async x=>{
      models.push(x.model);
      const [row]=scan(x), match=success(row,'دانيال','Daniel');
      if(x.model===B) return ok([{id:0,names:[match]}]);
      if(flaw==='id') return ok([{id:999,names:[match]}]);
      if(flaw==='overlap') return ok([{id:0,names:[match,match]}]);
      if(flaw==='offset') return ok([{id:0,names:[{...match,start:2}]}]);
      if(flaw==='source') return ok([{id:0,names:[{...match,source:'John'}]}]);
      return ok([{id:0,names:[{...match,text:'جون'}]}]);
    }});
    assert.deepEqual(models,[A,B]);
    assert.deepEqual(r.texts,['ذهب "دانيال".']);
    assert.equal(r.stats.rescue,1);
  }
});

test('both calls can fail without touching accepted local corrections, blanks or translations',async()=>{
  const r=await run(['I met Daniel.','ראיתי דניאל.','Not translated yet'],['رأيت دانيال.','رأيت دانيال.',null],
    {verify:async()=>{throw Error('stubbed upstream error');}});
  assert.deepEqual(r.texts,['رأيت "دانيال".','رأيت دانيال.',null]);
  assert.equal(r.stats.requests,2);
  assert.equal(r.stats.failed,1);
});

test('SRT resume uses cached and fresh cues, preserving timing and leaving original line cache untouched',async t=>{
  const api=require('../ai/ai');
  const writes=[],models=[];
  t.mock.method(db,'loadMap',async()=>new Map([[0,'أين "دانيال"؟']]));
  t.mock.method(db,'saveMap',async (ns,k,items)=>{writes.push([ns,items]);return true;});
  t.mock.method(axios,'post',async (url,payload)=>{
    const prompt=payload.contents[0].parts[0].text;
    const model=url.includes(B)?B:A;
    if(prompt.startsWith('AI NAME GUARD.')){
      models.push(model);
      return data(scan({prompt}).map(r=>({id:r.id,names:r.id===1?[success(r,'دانيال','דניאל')]:[]})));
    }
    const items=JSON.parse(prompt.split('Content to translate:\n').at(-1));
    assert.deepEqual(items.map(x=>x.id),[1]);
    return data([{id:1,text:'رأيت دانيال.'}]);
  });
  const srt='1\n00:00:01,000 --> 00:00:02,000\nאיפה דניאל?\n\n2\n00:00:03,000 --> 00:00:04,000\nראיתי דניאל.\n';
  const r=await api.handleTranslationSrtDetailed('https://dl.subdl.com/test-name-resume.srt',['fixture-name-guard'],B,null,null,null,
    {preloadedText:srt,srcLang:'he',managedAi:true});
  assert.equal(r.missing,0);
  assert.deepEqual(models,[B]);
  assert.deepEqual(writes,[['line',[[1,'رأيت دانيال.']]]]);
  assert.equal(r.content,'1\n00:00:01,000 --> 00:00:02,000\nأين "دانيال"؟\n\n2\n00:00:03,000 --> 00:00:04,000\nرأيت "دانيال".\n\n');
});

test('ASS handler adds only marks with real style/timing/text breaks and no calls for a resolved cached cue',async t=>{
  t.mock.method(db,'loadMap',async()=>new Map([[0,'{\\i1}رأيت جون\\Nواتسون.']]));
  t.mock.method(axios,'post',async()=>assert.fail('cached/local-only case must not call Gemini'));
  const input='[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'+
    'Dialogue: 1,0:01:01.05,0:01:03.09,Style X,Actor,0,0,0,,{\\i1}I met John\\NWatson.\n';
  const r=await require('../ai/ai').handleTranslationAssDetailed('https://dl.subdl.com/test-name-guard.ass',['fixture-local-only'],
    A,null,null,null,{preloadedText:input,srcLang:'he',managedAi:true});
  assert.equal(r.missing,0);
  assert.equal(r.content.trimEnd(),input.replace('I met John\\NWatson.','رأيت "جون\\Nواتسون".').trimEnd());
  assert.equal(axios.post.mock.callCount(),0);
});

test('interrogative hamza needs a source question and an exact existing base; no name invention',async()=>{
  const r=await run(['Naruto came?','Naruto came.'],['أناروتو أتى؟','أناروتو أتى.'],{verify:async x=>
    ok(scan(x).map(row=>({id:row.id,names:[success(row,'أناروتو','Naruto','person',{base:'ناروتو'})]})))});
  assert.deepEqual(r.texts,['أ"ناروتو" أتى؟','أناروتو أتى.']);
});

test('completed SRT and ASS from the actual stream routes bypass the guard',async t=>{
  const express=require('express');
  t.mock.method(express.application,'listen',()=>({}));
  const url='https://dl.subdl.com/test-legacy-cache-ng.srt';
  const id='tt9827114:1:3';
  const jobs=require('../core/ai-jobs');
  const savedSrt='1\n00:00:01,000 --> 00:00:02,000\nرأيت دانيال.\n\n';
  const savedAss='[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,رأيت دانيال.\n';
  const map=new Map([[jobs.keyOf('srt',id,url,''),savedSrt],[jobs.keyOf('ass',id,url,''),savedAss]]);
  t.mock.method(db,'loadList',async()=>null);
  t.mock.method(db,'saveDoc',async()=>true);
  t.mock.method(db,'loadDoc',async(ns,key)=>ns==='job'&&map.has(key)?{content:map.get(key)}:null);
  t.mock.method(axios,'post',async()=>assert.fail('completed jobs must not call Gemini'));
  const app=require('../index');
  for(const [ext,track,expected] of [['srt',1,savedSrt],['ass',7,savedAss]]){
    const route=app._router.stack.find(s=>[s.route?.path].flat().includes('/stream-ai.'+ext)).route.stack[0].handle;
    const res={setHeader(){},set(){},type(){return this;},send(body){this.body=body;return this;}};
    await route({method:'GET',query:{url,id,track:String(track),nopf:'1'},headers:{},params:{}},res);
    assert.equal(Buffer.isBuffer(res.body)?res.body.toString():res.body,expected);
  }
  assert.equal(axios.post.mock.callCount(),0);
});

test('a sighting is weak type evidence: Gemini can distinguish Rose from a brand and not a lowercase rose', async()=>{
  const r=await run(['I saw Rose.','I saw Amazon.','I saw a rose.'],['رأيت روز.','رأيت أمازون.','رأيت وردة.'],
    {verify:async x=>{
      const rows=scan(x);
      assert.deepEqual(rows.map(r=>r.id),[0,1]);
      return ok(rows.map(r=>({id:r.id,names:r.id===0?[success(r,'روز','Rose')]:[success(r,'أمازون','Amazon','entity')]})));
    }});
  assert.deepEqual(r.texts,['رأيت "روز".','رأيت (أمازون).','رأيت وردة.']);
  assert.equal(r.stats.local,0);
  assert.equal(r.stats.requests,1);
});

test('one source person cannot grant permission at two ambiguous Arabic positions in the same cue', async()=>{
  const r=await run(['I told Khalid.'],['تحدثت إلى خالد عن خالد.'],{verify:async()=>ok([])});
  assert.deepEqual(r.texts,['تحدثت إلى خالد عن خالد.']);
  assert.equal(r.stats.ambiguous,2);
});

test('actual guard HTTP path starts with batch model then tries the other model once; translation state is retained',async t=>{
  const models=[];
  t.mock.method(db,'loadMap',async()=>new Map([[0,'رأيت دانيال.']]));
  t.mock.method(db,'saveMap',async()=>assert.fail('guard must not write line cache'));
  t.mock.method(axios,'post',async(url,payload)=>{
    const prompt=payload.contents[0].parts[0].text;
    assert.match(prompt,/^AI NAME GUARD\./);
    const model=url.includes(B)?B:A;
    models.push(model);
    if(model===B) return {data:{candidates:[]}};
    return data(scan({prompt}).map(r=>({id:r.id,names:[success(r,'دانيال','דניאל')]})));
  });
  const srt='1\n00:00:01,000 --> 00:00:02,000\nראיתי דניאל.\n';
  const r=await require('../ai/ai').handleTranslationSrtDetailed('https://dl.subdl.com/test-guard-model-rescue.srt',
    ['fixture-for-guard-fallback'],B,null,null,null,{preloadedText:srt,srcLang:'he',managedAi:true});
  assert.deepEqual(models,[B,A]);
  assert.deepEqual(r.attemptedModels,[]);
  assert.equal(r.missing,0);
  assert.match(r.content,/رأيت "دانيال"/);
});

test('500 candidate cues never become per-cue requests: the verifier batches at 80 rows or lower', async()=>{
  const sources=Array.from({length:500},()=> 'ראיתי דניאל.');
  const texts=sources.map(()=> 'رأيت دانيال.');
  const sizes=[];
  const r=await run(sources,texts,{verify:async x=>{sizes.push(scan(x).length);return ok([]);}});
  assert.deepEqual(r.texts,texts);
  assert.equal(r.stats.requests,7);
  assert.equal(sizes.reduce((a,b)=>a+b,0),500);
  assert.equal(Math.max(...sizes),80);
});
