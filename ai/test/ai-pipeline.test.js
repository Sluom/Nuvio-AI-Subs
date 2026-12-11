'use strict';

const { describe } = require('node:test');

describe('ai-stability.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const db = require('../../core/core').database;
const {keyOf} = require('../../core/core-support').aiJobs;
const [A,B] = require('../translation-engine').race.AI_MODELS;
const wrap = x => ({data:{candidates:[{content:{parts:[{text:typeof x==='string'?x:JSON.stringify(x)}]}}]}});
const srt = lines => lines.map((text,i)=>`${i+1}\n00:00:01,000 --> 00:00:02,000\n${text}\n\n`).join('');
const ass = lines => '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
  lines.map(text=>`Dialogue: 0,0:00:01.00,0:00:02.00,Custom,Actor,0,0,0,,${text}\n`).join('');
const options = (preloadedText,opts={})=>({preloadedText,srcLang:'he',managedAi:false,...opts});
const getCues = payload => {
  const prompt=payload.contents[0].parts[0].text;
  if (prompt.startsWith('AI NAME GUARD.')) return {guard:JSON.parse(prompt.split('\nCUES:\n').at(-1)),prompt};
  return {translation:JSON.parse(prompt.split('Content to translate:\n').at(-1)),prompt};
};
function restart(){
  for (const mod of ['../../ai/ai','../../ai/ai-name-guard']) delete require.cache[require.resolve(mod)];
  return require('../../ai/ai');
}
function store(t,initial=[]){
  const lines=new Map(initial),docs=new Map(),writes=[];
  t.mock.method(db,'loadMap',async(ns)=>ns==='line'?new Map(lines):new Map());
  t.mock.method(db,'saveMap',async(ns,_key,items)=>{
    writes.push({ns,items:structuredClone(items)});
    if(ns==='line') for(const [i,x] of items) lines.set(i,x);
    return true;
  });
  t.mock.method(db,'loadDoc',async(ns,key)=>docs.get(ns+':'+key) || null);
  t.mock.method(db,'saveDoc',async(ns,key,value)=>{
    docs.set(ns+':'+key,structuredClone(value));
    writes.push({ns});
    return true;
  });
  return {lines,docs,writes};
}
function edit(row,ar,en,kind='person'){
  const start=row.arabic.indexOf(ar), sourceStart=row.source.indexOf(en);
  return {kind,text:ar,start,end:start+ar.length,source:en,sourceStart,sourceEnd:sourceStart+en.length};
}

test('The Martian: 18 intentionally removed cues out of 1623 complete on resume and restart with zero Gemini calls',async t=>{
  const ordinary=Array(1605).fill('We should leave now.');
  const input=srt([...ordinary,...Array(18).fill('[DOOR SLAMS]')]);
  const dbState=store(t,ordinary.map((_,id)=>[id,'علينا المغادرة الآن.']));
  const post=t.mock.method(axios,'post',async()=>assert.fail('no remaining dialogue'));
  const url='https://dl.subdl.com/stability-1623.srt';
  for(let i=0;i<2;i++){
    const r=await restart().handleTranslationSrtDetailed(url,['fixture-sdh-no-work'],A,null,null,null,
      options(input,{srcLang:'',resumeAi:true}));
    assert.equal(r.total,1623);
    assert.equal(r.translatable,1605);
    assert.equal(r.missing,0);
    assert.equal(r.failed,false);
    assert.equal((r.content.match(/ --> /g)||[]).length,1605);
    assert.doesNotMatch(r.content,/SLAMS/);
  }
  assert.equal(post.mock.callCount(),0);
  // A first-time guard needs one local checkpoint even without fresh translation.
  assert.deepEqual(dbState.writes.map(w=>w.ns),['ai-guard']);
  assert.equal(Object.keys(dbState.docs.get('ai-guard:'+keyOf('srt',null,url,'')).rows).length,1605);
});

test('ASS removes SDH events while preserving the unmodified ASS event and missing translation state',async t=>{
  store(t,[[0,'أنا هنا.'],[1,'هذه نتيجة قديمة يجب حذفها.']]);
  const post=t.mock.method(axios,'post',async()=>assert.fail('no fixture keys'));
  const result=await restart().handleTranslationAssDetailed('https://dl.subdl.com/stability-ass.ssa',[],A,null,null,null,
    options(ass(['{\\i1}I am here.','[DOOR SLAMS]','We have to go.'])));
  assert.equal(result.total,3);
  assert.equal(result.translatable,2);
  assert.equal(result.missing,1);
  assert.equal((result.content.match(/^Dialogue:/gm)||[]).length,2);
  assert.match(result.content,/0:00:01\.00,0:00:02\.00,Custom,Actor,0,0,0,,أنا هنا\./u);
  assert.match(result.content,/We have to go/);
  assert.doesNotMatch(result.content,/نتيجة قديمة|SLAMS/);
  assert.equal(post.mock.callCount(),0);
});

test('real recovery rejects copies, Hebrew and Hindi inside Arabic, empty results and retries only those IDs',async t=>{
  const dbState=store(t);
  const calls=[];
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {translation}=getCues(payload);
    assert.ok(translation);
    calls.push(translation.map(x=>x.id));
    if(calls.length===1) return wrap([
      {id:0,text:'We should leave now.'},{id:1,text:'ناديت كريستופר.'},{id:2,text:'قلت नाम.'},
      {id:3,text:'  '},{id:4,text:'رصدت NASA سرعة 20 km/h.'}
    ]);
    return wrap(translation.map(x=>({id:x.id,text:'يمكننا المغادرة الآن.'})));
  });
  const input=srt(['We should leave now.','קראתי לכריסטופר.','मैंने नाम बताया।','That is not possible.','NASA tracked 20 km/h.']);
  const result=await restart().handleTranslationSrtDetailed('https://dl.subdl.com/stability-filter.srt',['fixture-valid'],
    'gemini-3.6-flash',null,null,null,options(input));
  assert.equal(result.missing,0);
  assert.deepEqual(calls,[[0,1,2,3,4],[0,1,2,3]]);
  assert.equal(dbState.lines.size,5);
  assert.deepEqual(dbState.writes.filter(x=>x.ns==='line').flatMap(x=>x.items).sort((a,b)=>a[0]-b[0]),
    [[0,'يمكننا المغادرة الآن.'],[1,'يمكننا المغادرة الآن.'],[2,'يمكننا المغادرة الآن.'],[3,'يمكننا المغادرة الآن.'],[4,'رصدت NASA سرعة 20 km/h.']]);
});

test('legacy run of 87 English cache rows is rejected as a group; a valid scientific cue is reused',async t=>{
  const dbState=store(t,[[0,'رصدت NASA سرعة 20 km/h.'],...Array.from({length:87},(_,i)=>[i+1,'We should leave now.'])]);
  const calls=[];
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {translation}=getCues(payload);calls.push(translation.map(x=>x.id));
    return wrap(translation.map(x=>({id:x.id,text:'يجب أن نغادر الآن.'})));
  });
  const input=srt(['NASA observed 20 km/h.',...Array(87).fill('We should leave now.')]);
  const result=await restart().handleTranslationSrtDetailed('https://dl.subdl.com/stability-cache-87.srt',['fixture-legacy-filter'],
    'gemini-3.6-flash',null,null,null,options(input,{resumeAi:true}));
  assert.deepEqual(calls,[Array.from({length:87},(_,i)=>i+1)]);
  assert.equal(result.missing,0);
  assert.equal(dbState.lines.get(0),'رصدت NASA سرعة 20 km/h.');
  assert.equal(dbState.lines.get(87),'يجب أن نغادر الآن.');
  assert.doesNotMatch(result.content,/We should leave now/);
});

test('partial ASS deploy: restores old marks, sends only fresh ids and reuses the full-film names as evidence',async t=>{
  const dbState=store(t);
  let api=restart(), cut=true;
  const guardIds=[],translateIds=[];
  const key='fixture-guard-deploy';
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {translation,guard,prompt}=getCues(payload);
    if(guard){
      guardIds.push(guard.map(r=>r.id));
      assert.ok(!guard.some(r=>r.id===0));
      assert.ok(!prompt.includes('I met Cooper'));
      return wrap(guard.map(r=>({id:r.id,names:[edit(r,'ناسا','NASA','entity')]})));
    }
    translateIds.push(translation.map(x=>x.id));
    if(cut){
      api.shared.deadKeys.add(key);
      return wrap([{id:0,text:'قابلت كوبر.'}]);
    }
    return wrap(translation.map(x=>({id:x.id,text:x.id===1?'رأيت كوبر.':'أعمل لصالح ناسا.'})));
  });
  const input=ass(['I met Cooper.','I saw Cooper.','I work for NASA.']);
  const url='https://dl.subdl.com/stability-deploy.ass';
  const first=await api.handleTranslationAssDetailed(url,[key],A,null,null,null,options(input));
  assert.equal(first.missing,2);
  assert.match(first.content,/قابلت "كوبر"/);
  assert.equal(dbState.lines.get(0),'قابلت كوبر.');
  cut=false;api=restart();
  const result=await api.handleTranslationAssDetailed(url,[key],A,null,null,null,options(input,{resumeAi:true}));
  assert.equal(result.missing,0);
  assert.match(result.content,/قابلت "كوبر"/);
  assert.match(result.content,/رأيت "كوبر"/);
  assert.match(result.content,/أعمل لصالح \(ناسا\)/);
  assert.deepEqual(guardIds,[[2]]);
  assert.deepEqual(translateIds,[[0,1,2],[1,2]]);
  assert.equal(dbState.lines.get(2),'أعمل لصالح ناسا.');
  api=restart();
  const recovered=await api.handleTranslationAssDetailed(url,[key],A,null,null,null,options(input,{resumeAi:true}));
  assert.equal(recovered.content,result.content);
  assert.deepEqual(guardIds,[[2]]);
  assert.deepEqual(translateIds,[[0,1,2],[1,2]]);
});

test('a failed smart verification is fail-open, then skipped on zero-work resume until an intentional clear',async t=>{
  const mem=store(t,[[0,'أعمل لصالح ناسا.']]);
  let requests=[];
  t.mock.method(axios,'post',async(url,payload)=>{
    const {guard}=getCues(payload);
    assert.deepEqual(guard.map(r=>r.id),[0]);
    requests.push(url.includes(B)?B:A);
    return wrap('{malformed');
  });
  const id=null, url='https://dl.subdl.com/stability-fail-open.srt';
  const input=srt(['I work for NASA.']);
  const get=(resumeAi=false)=>restart().handleTranslationSrtDetailed(url,['fixture-guard-failure'],A,null,id,null,options(input,{resumeAi}));
  const first=await get();
  assert.equal(first.missing,0);
  assert.equal(first.failed,false);
  assert.match(first.content,/أعمل لصالح ناسا/);
  assert.deepEqual(requests,[A,B]);
  assert.equal(mem.docs.get('ai-guard:'+keyOf('srt',id,url,'he')).rows[0].status,'smart-failed');
  assert.equal((await get(true)).content,first.content);
  assert.deepEqual(requests,[A,B]);
  await require('../ai-name-guard').progress.resetGuardProgress(db,keyOf('srt',id,url,'he'));
  const rebuilt=await get();
  assert.equal(rebuilt.content,first.content);
  assert.deepEqual(requests,[A,B,A,B]);
  assert.equal(mem.writes.filter(x=>x.ns==='line').length,0);
});

test('guard state rejects stale cue fingerprints and is isolated by format and source key',async t=>{
  store(t);
  const {openGuardProgress,sourceFingerprint}=require('../ai-name-guard').progress;
  const key=keyOf('ass','tt9781008', 'https://dl.subdl.com/a.ass','he');
  const f=sourceFingerprint([{start:'1',end:'2',text:'Daniel left.'}]);
  const state=await openGuardProgress(db,key,f);
  await state.checkpoint([[0,'ذهب "دانيال".']],['ذهب دانيال.']);
  assert.equal((await openGuardProgress(db,key,f)).restore(0,'ذهب دانيال.'),'ذهب "دانيال".');
  assert.equal((await openGuardProgress(db,key,f)).restore(0,'جاء دانيال.'),null);
  assert.equal((await openGuardProgress(db,key,sourceFingerprint([{start:'2',end:'3',text:'Daniel left.'}]))).restore(0,'ذهب دانيال.'),null);
  for (const other of [keyOf('srt','tt9781008','https://dl.subdl.com/a.ass','he'),
    keyOf('ass','tt9781008','https://dl.subdl.com/b.ass','he'),keyOf('ass','tt9781009','https://dl.subdl.com/a.ass','he')]){
    assert.equal((await openGuardProgress(db,other,f)).restore(0,'ذهب دانيال.'),null);
  }
});

test('normal HTTP job completion after SDH-only remainder emits done and is exposed as ready, including prefetch',async t=>{
  restart();
  const express=require('express');
  t.mock.method(express.application,'listen',()=>({}));
  const {notify}=require('../../telegram/tgnotify');
  const bot=require('../../telegram/tgbot');
  const id='tt9819623';
  const url='https://dl.subdl.com/stability-sdh-route.srt';
  const input=srt(['We should leave now.','[DOOR SLAMS]']);
  const mem=store(t,[[0,'علينا المغادرة الآن.']]);
  t.mock.method(db,'loadList',async()=>null);
  for (const [mod,name] of [[require('../../meta/metadata').anilist,'getAnilistCast'],[require('../../meta/metadata').tmdb,'getTmdbCast']]){
    t.mock.method(mod,name,async()=>({ok:false,cast:[]}));
  }
  const post=t.mock.method(axios,'post',async()=>assert.fail('no Gemini requests expected'));
  t.mock.method(axios,'get',async u=>u===url?{status:200,data:Buffer.from(input),headers:{}}:{status:200,data:{}});
  let signal;
  const finished=new Promise(resolve=>{signal=resolve;});
  const events=[];
  t.mock.method(notify,'trackEvent',event=>{events.push(event);signal();});
  const app=require('../../index');
  const route=app._router.stack.find(s=>[s.route?.path].flat().includes('/stream-ai.srt')).route.stack[0].handle;
  const exec=async knobs=>{
    const res={headers:{},setHeader(k,v){this.headers[k]=v;},send(v){this.body=v;return this;}};
    await route({method:'GET',query:{id,url,track:'1',src:'he',...knobs},params:{config:JSON.stringify({model:A,keys:['fixture-sdh-route']})},
      headers:{host:'fixture.local'}},res);
    return res;
  };
  assert.match((await exec({prefetch:'1'})).headers['Content-Disposition'],/Trans-Wait/);
  await finished;
  assert.deepEqual(events.map(e=>[e.kind,e.total,e.missing,e.isPrefetch]),[['done',2,0,true]]);
  assert.ok(mem.docs.get('job:'+keyOf('srt',id,url,'he')).content);
  const download=await exec({nopf:'1',airetry:'1'});
  assert.match(download.headers['Content-Disposition'],/Trans-Track1-SRT/);
  assert.doesNotMatch(download.body,/SLAMS/);
  const rows=bot._t.trackRows('x',{targetId:id,tracks:[{kind:'ai',ai:true,ext:'srt',track:1,ready:true,sourceLang:'heb'}]});
  assert.ok(rows.flat().some(b=>b.text.includes('✅')));
  assert.equal(post.mock.callCount(),0);
  assert.equal(events.length,1);
});

test('an entirely SDH SRT is a durable completed file with no synthetic cue and no Gemini requests',async t=>{
  store(t);
  const post=t.mock.method(axios,'post',async()=>assert.fail('no dialogue'));
  const r=await restart().handleTranslationSrtDetailed('https://dl.subdl.com/stability-sdh-whole.srt',['fixture-no-work'],A,null,null,null,
    options(srt(['[DOOR SLAMS]','[LAUGHTER]']),{srcLang:''}));
  assert.equal(r.missing,0);
  assert.equal(r.total,2);
  assert.equal(r.content,'\n');
  assert.equal(post.mock.callCount(),0);
});

test('deliberate AI clear resets only that AI guard scope and preserves raw line map, gender and ARA result',async t=>{
  const mem=store(t,[[0,'رأيت ناسا.']]);
  const id='tt109873:2:4';
  const key=keyOf('srt',id,'https://dl.subdl.com/stability-clear.srt','he');
  const other=keyOf('ass',id,'https://dl.subdl.com/stability-clear.srt','he');
  const savedAra='ARA-SRT_'+id+'_track1';
  const {openGuardProgress}=require('../ai-name-guard').progress;
  await (await openGuardProgress(db,key,'a')).checkpoint([[0,'رأيت (ناسا).']],['رأيت ناسا.']);
  await (await openGuardProgress(db,other,'b')).checkpoint([[0,'رأيت (ناسا).']],['رأيت ناسا.']);
  mem.docs.set('job:'+key,{content:'AI SRT'});
  mem.docs.set('job:'+savedAra,{content:'ARA SRT'});
  mem.docs.set('gender-progress:fixture',{v:1,phase:'partial'});
  t.mock.method(db,'deleteDoc',async(ns,k)=>+mem.docs.delete(ns+':'+k));
  t.mock.method(db,'deleteMap',async()=>assert.fail('line cache must not be cleared'));
  t.mock.method(db,'aiJobsByEpisode',async()=>[]);
  t.mock.method(db,'savedListsForEpisodes',async()=>[]);
  const app=require('../../index');
  assert.deepEqual(await app._aiTest.clearAiJobs([id],key),{deleted:1,failed:0});
  restart();
  const readAfterRestart=require('../ai-name-guard').progress.openGuardProgress;
  assert.equal((await readAfterRestart(db,key,'a')).rebuild,true);
  assert.equal((await readAfterRestart(db,other,'b')).restore(0,'رأيت ناسا.'),'رأيت (ناسا).');
  assert.equal(mem.docs.get('job:'+savedAra).content,'ARA SRT');
  assert.equal(mem.docs.get('gender-progress:fixture').phase,'partial');
  assert.equal(mem.lines.get(0),'رأيت ناسا.');
});

test('unrecoverable foreign output keeps the original fallback and remains missing, never stored as success',async t=>{
  const mem=store(t,[[1,'أنا هنا.']]);
  const api=restart(), key='fixture-language-exhausted';
  let calls=0;
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {translation}=getCues(payload);
    assert.deepEqual(translation.map(i=>i.id),[0]);
    calls++;
    api.shared.deadKeys.add(key);
    return wrap([{id:0,text:'We should leave now.'}]);
  });
  const r=await api.handleTranslationSrtDetailed('https://dl.subdl.com/stability-linguistic-exhaustion.srt',[key],A,null,null,null,
    options(srt(['We should leave now.','I am here.'])));
  assert.equal(calls,1);
  assert.equal(r.failed,false);
  assert.equal(r.missing,1);
  assert.match(r.content,/We should leave now/);
  assert.match(r.content,/أنا هنا/);
  assert.equal(mem.lines.has(0),false);
  assert.equal(mem.writes.filter(x=>x.ns==='line').length,0);
});

test('deploy before the first guard: 1300 cached + 200 fresh cues are all checked',async t=>{
  const input=srt(['I work for NASA.',...Array(1499).fill('We should leave now.')]);
  const mem=store(t,Array.from({length:1300},(_,id)=>[id,id===0?'أعمل لصالح ناسا.':'علينا المغادرة الآن.']));
  const translated=[], checked=[];
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {guard,translation}=getCues(payload);
    if(guard){
      checked.push(guard.map(r=>r.id));
      return wrap(guard.map(r=>({id:r.id,names:[edit(r,'ناسا','NASA','entity')]})));
    }
    translated.push(translation.map(r=>r.id));
    return wrap(translation.map(r=>({id:r.id,text:'علينا المغادرة الآن.'})));
  });
  const url='https://dl.subdl.com/recovery-before-first.srt';
  const r=await restart().handleTranslationSrtDetailed(url,['fixture-before-first'],A,null,null,null,options(input,{resumeAi:true}));
  assert.equal(r.missing,0);
  assert.match(r.content.split('\n')[2],/أعمل لصالح \(ناسا\)/);
  assert.deepEqual(translated.flat().sort((a,b)=>a-b),Array.from({length:200},(_,i)=>i+1300));
  assert.deepEqual(checked,[[0]]);
  assert.equal(translated.length,2);
  assert.equal(Object.keys(mem.docs.get('ai-guard:'+keyOf('srt',null,url,'he')).rows).length,1500);
});

test('fully cached ASS is guarded once without translation, then zero requests; changed Arabic is rechecked',async t=>{
  const url='https://dl.subdl.com/recovery-only-cache.ass';
  const input=ass(['I work for NASA.','We should leave now.','[DOOR SLAMS]',
    '"I heard a voice.']);
  const mem=store(t,[[0,'أعمل لصالح ناسا.'],[1,'علينا المغادرة الآن.'],[3,'"سمعت صوتاً.']]);
  const docKey='ai-guard:'+keyOf('ass',null,url,'he');
  const requests=[];
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {guard}=getCues(payload);
    assert.ok(guard);
    requests.push(guard.map(r=>r.id));
    return wrap(guard.map(r=>({id:r.id,names:[edit(r,'ناسا','NASA','entity')]})));
  });
  const run=()=>restart().handleTranslationAssDetailed(url,['fixture-only-cache'],A,null,null,null,options(input,{resumeAi:true}));
  const first=await run();
  assert.equal(first.missing,0);
  assert.match(first.content,/أعمل لصالح \(ناسا\)/);
  assert.deepEqual(requests,[[0]]);
  assert.deepEqual(Object.values(mem.docs.get(docKey).rows).map(x=>x.status),['smart','checked','protected']);
  assert.equal(mem.docs.get(docKey).rows[2],undefined);
  assert.equal((await run()).content,first.content);
  assert.deepEqual(requests,[[0]]);
  mem.lines.set(0,'أشتغل لصالح ناسا.');
  assert.match((await run()).content,/أشتغل لصالح \(ناسا\)/);
  assert.deepEqual(requests,[[0],[0]]);
  assert.equal(mem.writes.filter(x=>x.ns==='line').length,0);
});

test('1300 checked cues are reference only after deploy, and only the pending 200 translations are guard targets',async t=>{
  const first1300=['I met Cooper.',...Array(1299).fill('We should leave now.')];
  const input=srt([...first1300,'I saw Cooper.',...Array(199).fill('We should leave now.')]);
  const mem=store(t,first1300.map((_,id)=>[id,id===0?'قابلت كوبر.':'علينا المغادرة الآن.']));
  const url='https://dl.subdl.com/recovery-checked.srt';
  const docKey='ai-guard:'+keyOf('srt',null,url,'he');
  const run=(keys)=>restart().handleTranslationSrtDetailed(url,keys,A,null,null,null,options(input,{resumeAi:true}));
  const translated=[], checkpoints=[], targets=[];
  const log=console.log;
  t.mock.method(console,'log',(...args)=>{
    const found=String(args[0]).match(/\[AI Name Guard\] recovery \| newTargets=(\d+) referenceOnly=(\d+)/);
    if(found) targets.push(found.slice(1).map(Number));
    log(...args);
  });
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {translation}=getCues(payload);
    assert.ok(translation);
    translated.push(translation.map(r=>r.id));
    return wrap(translation.map(r=>({id:r.id,text:r.id===1300?'رأيت كوبر.':'علينا المغادرة الآن.'})));
  });
  const save=db.saveDoc;
  db.saveDoc=async(ns,key,value)=>{
    if(ns==='ai-guard') checkpoints.push(Object.keys(value.rows).length);
    return save(ns,key,value);
  };
  try {
    const first=await run([]);
    assert.equal(first.missing,200);
    assert.equal(mem.docs.get(docKey).rows[0].status,'local');
    const firstRows=structuredClone(mem.docs.get(docKey).rows);
    const second=await run(['fixture-already-checked']);
    assert.equal(second.missing,0);
    assert.match(second.content,/رأيت "كوبر"/);
    assert.deepEqual([0,1,1299].map(id=>mem.docs.get(docKey).rows[id]),[0,1,1299].map(id=>firstRows[id]));
    assert.deepEqual(checkpoints,[1300,1500]);
    assert.deepEqual(targets,[[1300,0],[200,1300]]);
    assert.equal(translated.length,2);
    assert.deepEqual(translated.flat().sort((a,b)=>a-b),Array.from({length:200},(_,i)=>i+1300));
  } finally { db.saveDoc=save; }
});

test('deploy mid-guard restores a completed smart batch and local marks; requests only the uncheckpointed batch',async t=>{
  // NASA needs smart verification, while Cooper also receives a local edit.
  // Different acronyms prevent the completed batch from resolving the other locally.
  const url='https://dl.subdl.com/recovery-mid-guard.srt';
  const docKey='ai-guard:'+keyOf('srt',null,url,'he');
  const input=srt([...Array(80).fill('I work for NASA.'),'I met Cooper at FIFA.']);
  const mem=store(t,Array.from({length:81},(_,id)=>[id,id<80?'أعمل لصالح ناسا.':'قابلت كوبر في فيفا.']));
  let snapshot,release;
  const savedFirst=new Promise(resolve=>{release=resolve;});
  const original=db.saveDoc;
  db.saveDoc=async(ns,k,value)=>{
    const result=await original(ns,k,value);
    if(ns==='ai-guard' && value.rows[0].status==='smart' && value.rows[80].status==='pending' && !snapshot){
      snapshot=structuredClone(value);
      release();
    }
    return result;
  };
  const requests=[];
  let restarted=false;
  t.mock.method(axios,'post',async(_url,payload)=>{
    const {guard}=getCues(payload);
    assert.ok(guard);
    requests.push(guard.map(r=>r.id));
    if(guard[0].id===80 && !restarted) await savedFirst;
    return wrap(guard.map(r=>({id:r.id,names:[r.id<80?edit(r,'ناسا','NASA','entity'):edit(r,'فيفا','FIFA','entity')]})));
  });
  try {
    const run=()=>restart().handleTranslationSrtDetailed(url,['fixture-mid-guard'],A,null,null,null,options(input,{resumeAi:true}));
    const full=await run();
    assert.ok(snapshot,'checkpoint captured while the second batch was unfinished');
    assert.equal(snapshot.rows[0].after,'أعمل لصالح (ناسا).');
    assert.equal(snapshot.rows[80].after,'قابلت "كوبر" في فيفا.');
    assert.equal(snapshot.rows[80].status,'pending');
    mem.docs.set(docKey,snapshot);
    restarted=true;
    const recovered=await run();
    assert.equal(recovered.missing,0);
    assert.equal(recovered.content,full.content);
    assert.match(recovered.content,/قابلت "كوبر" في \(فيفا\)/);
    assert.deepEqual(requests,[Array.from({length:80},(_,i)=>i),[80],[80]]);
  } finally { db.saveDoc=original; }
});
});

describe('ai-name-guard.test.js', () => {
'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const axios=require('axios');
const { runNameGuard }=require('../../ai/ai-name-guard');
const [A,B]=require('../translation-engine').race.AI_MODELS;
const db=require('../../core/core').database;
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
  const api=require('../../ai/ai');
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
  const r=await require('../../ai/ai').handleTranslationAssDetailed('https://dl.subdl.com/test-name-guard.ass',['fixture-local-only'],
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
  const jobs=require('../../core/core-support').aiJobs;
  const savedSrt='1\n00:00:01,000 --> 00:00:02,000\nرأيت دانيال.\n\n';
  const savedAss='[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,رأيت دانيال.\n';
  const map=new Map([[jobs.keyOf('srt',id,url,''),savedSrt],[jobs.keyOf('ass',id,url,''),savedAss]]);
  t.mock.method(db,'loadList',async()=>null);
  t.mock.method(db,'saveDoc',async()=>true);
  t.mock.method(db,'loadDoc',async(ns,key)=>ns==='job'&&map.has(key)?{content:map.get(key)}:null);
  t.mock.method(axios,'post',async()=>assert.fail('completed jobs must not call Gemini'));
  const app=require('../../index');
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
  const r=await require('../../ai/ai').handleTranslationSrtDetailed('https://dl.subdl.com/test-guard-model-rescue.srt',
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
});

describe('ai-name-guard-review.test.js', () => {
'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runNameGuard}=require('../../ai/ai-name-guard');
const [primary,backup]=require('../translation-engine').race.AI_MODELS;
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
  const db=require('../../core/core').database;
  const axios=require('axios');
  const start='[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  const event='Dialogue: 1,0:01:01.05,0:01:03.09,Style X,Actor,0,0,0,,{\\i1}';
  const input=start+event+'I met Cooper.\\NI met Peter.\n';
  const ar='{\\i1}قابلت كوبر.\\Nقابلت بيتر.';
  t.mock.method(db,'loadMap',async()=>new Map([[0,ar]]));
  t.mock.method(db,'saveMap',async()=>assert.fail('The guard may not write the line cache'));
  const req=t.mock.method(axios,'post',async()=>assert.fail('Names with local proof need no request'));
  const r=await require('../../ai/ai').handleTranslationAssDetailed('https://dl.subdl.com/ai-ng-review-fixture.ass',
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
});

describe('ai-language-quality.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateArabicTranslation: valid } = require('../translation-engine').quality;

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
    const db = require('../../core/core').database;
    const engine = require('../../ai/ai');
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
});

describe('ai-guard-coverage.test.js', () => {
'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runNameGuard}=require('../../ai/ai-name-guard');
const run=(lines,opts={})=>runNameGuard({
  cues:lines.map(([text, ,meta])=>({text,...meta})),texts:lines.map(([,t])=>t),
  eligible:lines.map(()=>true),primary:'gemini-3.1-flash-lite',log:()=>{},...opts
});
const eng='I met Cooper.';
const ara='قابلت كوبر.';
const marked='قابلت "كوبر".';

test('one malformed Arabic edge quote halfway through a film does not carry to the end',async()=>{
  const exact='""أعتقد أنهم "هم"."';
  const stray='"افتتاح لا قفلة';
  const film=Array.from({length:1200},()=>[eng,ara]);
  film[685]=['I think it is them.',exact];
  film[800]=['I think so.',stray];
  const r=await run(film);
  assert.equal(r.stats.eligible,1200);
  assert.equal(r.stats.scanned,1198);
  assert.equal(r.stats.quoteSkipped,2);
  assert.equal(r.texts[685],exact);
  assert.equal(r.texts[800],stray);
  for(const id of [0,684,686,801,1199]) assert.equal(r.texts[id],marked);
});

test('an isolated source orphan does not leak quote state into following cues',async()=>{
  const rows=Array.from({length:25},()=>[eng,ara]);
  rows[2]=['He said a name."',ara];
  rows[5]=['"Something unfinished',ara];
  const r=await run(rows);
  assert.equal(r.stats.quoteSkipped,2);
  assert.equal(r.texts[3],marked);
  assert.equal(r.texts[6],marked);
  assert.equal(r.texts[24],marked);
});

test('source and translated quotes with nearby explicit close protect all their cues',async()=>{
  for (const both of [false,true]) {
    const rows=[
      ['“The letter says',both?'«الرسالة تقول':ara],
      [eng,ara],
      ['until the end.”',both?'إلى النهاية»':ara],
      [eng,ara],
      [eng,'«قال الراوي'],
      [eng,ara],
      [eng,'ونهاية النص»'],
      [eng,ara]
    ];
    const r=await run(rows);
    assert.equal(r.stats.quoteSkipped,6);
    assert.deepEqual(r.texts,rows.map(([,t],i)=>[3,7].includes(i)?marked:t));
  }
});

test('quote continuation stops at speaker change, long gap, or beyond the nearby cue limit',async()=>{
  for(const boundary of [
    [{actor:'announcer'},{actor:'someone else'}],
    [{end:'0:00:02.00'},{start:'0:00:19.00'}],
  ]) {
    const r=await run([['“He begins',ara,boundary[0]],[eng,ara,boundary[1]],['The end.”',ara]]);
    assert.equal(r.texts[1],marked);
  }
  const r=await run([['“He begins',ara],...Array.from({length:9},()=>[eng,ara]),['The end.”',ara]]);
  assert.ok(r.texts.slice(1,-1).every(t=>t===marked));
  assert.equal(r.stats.quoteSkipped,2);
});

test('coverage logs account for removals, untranslated cues, quote protection and protected channels separately',async()=>{
  const logs=[];
  const r=await run([[eng,ara],[eng,null],[eng,eng],[eng,'""أعتقد أنهم "هم"."'],[eng,ara,{actor:'Narrator'}],
    [eng,ara,{actor:'Phone voice'}],[eng,ara,{actor:'Radio voice'}],[eng,'قابلت "كوبر".']],
    {eligible:[true,false,false,true,true,true,true,true],removedIds:new Set([1]),untranslatedIds:new Set([2]),log:s=>logs.push(s)});
  assert.equal(r.stats.total,8);
  assert.equal(r.stats.eligible,6);
  assert.equal(r.stats.removed,1);
  assert.equal(r.stats.untranslated,1);
  assert.equal(r.stats.quoteSkipped,1);
  assert.equal(r.stats.protectedSkipped,3);
  assert.equal(r.stats.scanned,2);
  assert.deepEqual(r.texts.slice(4),[ara,ara,ara,marked]);
  assert.match(logs.at(-1),/localMs=\d+ verifyMs=\d+/);
});

test('resume uses old marked cues as evidence without rewriting or transmitting them to Gemini',async()=>{
  const requests=[];
  const oldForeign='I told Cooper an OLD_REFERENCE_ONLY message.';
  const r=await run([[oldForeign,'قلت لـ"كوبر" رسالة.'],['Cooper came.','أتى كوبر.'],['Vera is here.','فيرا هنا.']],
    {targets:[false,true,true],verify:async({prompt})=>{
      requests.push(prompt);
      return {status:'ok',text:'[]'};
    }});
  assert.equal(r.texts[0],'قلت لـ"كوبر" رسالة.');
  assert.equal(r.texts[1],'أتى "كوبر".');
  assert.equal(r.stats.referenceOnly,1);
  assert.equal(r.stats.targets,2);
  assert.equal(r.stats.requests,1);
  const batch=JSON.parse(requests[0].split('\nCUES:\n').at(-1));
  assert.deepEqual(batch.map(c=>c.id),[2]);
  assert.ok(!requests[0].includes('OLD_REFERENCE_ONLY'));
});

test('guard checkpoints safe skips, local edits, then approved smart edits; persistence is fail-open',async()=>{
  const malformed='""أعتقد أنهم "هم"."';
  const saved=[];
  const r=await run([['I learned the answer.',malformed],[eng,ara],['Vera is here.','فيرا هنا.'],[eng,ara]],
    {targets:[true,true,true,false],onCheckpoint:async entries=>{
      saved.push(entries);
      if(saved.length===2) throw Error('storage unavailable');
    },verify:async({prompt})=>{
      assert.deepEqual(saved,[[[0,malformed,'protected'],[1,marked,'local'],[2,'فيرا هنا.','pending']]]);
      assert.deepEqual(JSON.parse(prompt.split('\nCUES:\n').at(-1)).map(c=>c.id),[2]);
      return {status:'ok',text:JSON.stringify([{id:2,names:[{kind:'person',text:'فيرا',start:0,end:4,
        source:'Vera',sourceStart:0,sourceEnd:4}]}])};
    }});
  assert.deepEqual(saved[1],[[2,'"فيرا" هنا.','smart']]);
  assert.deepEqual(r.texts,[malformed,marked,'"فيرا" هنا.',ara]);
});
});

describe('ai-gender-progress.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const modulePath = require.resolve('../../ai/genderRules');
const resOK = value => ({ status: 'ok', text: JSON.stringify(value) });
const throttled = { status: 'rate_limited', text: '' };

function reloaded() {
  delete require.cache[modulePath];
  return require(modulePath).analyzeSubtitlesGender;
}
function waitFor() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function fixture(n = 24) {
  return Array.from({ length: n }, (_, i) => ({
    text: 'A neutral line number ' + i + '.',
    start: '0:00:01.00',
    end: '0:00:01.05',
    actor: i === 1 ? 'Dana' : ''
  }));
}
function fakeDB() {
  const docs = new Map(), maps = new Map();
  return {
    docs, maps,
    async loadDoc(ns, key) { return docs.get(ns+':'+key) ?? null; },
    async saveDoc(ns, key, value) { docs.set(ns+':'+key, structuredClone(value)); return true; },
    async loadMap(ns, key) { return new Map(maps.get(ns+':'+key)); },
    async saveMap(ns, key, entries) {
      const data = maps.get(ns+':'+key) || new Map();
      for (const [id, code] of entries) data.set(id, code);
      maps.set(ns+':'+key, data);
      return true;
    }
  };
}
const registry = [{ name: 'Dana', gender: 'F', aliases: ['Dee'] }, { name: 'Chris', gender: 'M', aliases: [] }];
function parseRows(prompt) {
  return JSON.parse(prompt.slice(prompt.lastIndexOf('Lines:\n') + 'Lines:\n'.length));
}
function roster(rows) {
  return resOK({
    people: [{ id:'P1', name:'Chris', gender:'M' },{ id:'P2', name:'Dana', gender:'F' }],
    lines: rows.filter(r=>!r.ctx).map(r=>r.id+':P1>P2')
  });
}
function harness(cues, db, cacheKey, callGeminiText) {
  const calls = [];
  const deps = {
    db, needsTranslation: text => /[A-Za-z]/.test(text),
    runConcurrentPool: async fns => { for (const fn of fns) await fn(); },
    normalizeGeminiModelId: s => s, isGemini3Model: () => false, aliveKeyCount: () => 1,
    secs: n => n+'ms',
    async callGeminiText(o) { calls.push(o.prompt); return callGeminiText(o); }
  };
  return { calls, analyze: async (analyze, ids, extra = {}) => {
    const toDo = ids.map(id => ({ id, text:cues[id].text }));
    const result = await analyze({ cues, toDo, cacheKey, keysArray:['fake-test-key'], modelName:'gemini-3.1-flash-lite',
      deps, ...extra });
    return { toDo, ...result };
  } };
}

test('first-run gender persists started before Gemini and complete after both existing stages', async () => {
  const cues = fixture();
  const db = fakeDB(), key = 'gender-first-run';
  const h = harness(cues, db, key, ({prompt}) => {
    assert.deepEqual(db.docs.get('gender-progress:'+key), { v:1, phase:'started' });
    if (prompt.includes('Build a list of the CHARACTERS')) return resOK({characters:registry});
    return roster(parseRows(prompt));
  });
  const r = await h.analyze(reloaded(), cues.map((_,i)=>i));
  assert.equal(h.calls.length, 2, 'normal registry and initial annotation run');
  assert.deepEqual(db.docs.get('gender-progress:'+key), { v:1, phase:'complete' });
  assert.deepEqual(db.docs.get('registry:'+key), registry);
  assert.equal(db.maps.get('annot:'+key).size, cues.length);
  assert.equal(r.toDo[0].g, 'MF');
});

test('resuming a partial gender run after reloading modules does not replay failed slices or registry', async () => {
  const cues = fixture();
  const db = fakeDB(), key = 'gender-partial-deploy';
  const h = harness(cues, db, key, ({prompt}) => {
    if (prompt.includes('Build a list of the CHARACTERS')) return resOK({characters:registry});
    if (prompt.includes('only a valid roster') || prompt.includes('"people"')) return roster([{id:0}]);
    return throttled;
  });
  const first = await h.analyze(reloaded(), cues.map((_,i)=>i));
  assert.ok(h.calls.length > 2, 'first request still attempts its usual fallback');
  assert.equal(first.toDo[0].g, 'MF');
  assert.equal(db.docs.get('gender-progress:'+key).phase, 'partial');
  const before = h.calls.length;
  const r = await h.analyze(reloaded(), [0,1,4], {resume:true});
  assert.equal(h.calls.length, before);
  assert.equal(r.toDo[0].g, 'MF');
  assert.match(r.toDo[1].g, /^F/, 'resume can use cached registry/local ASS actor evidence even with no cached code');
  assert.equal(r.toDo[2].g, undefined);
  assert.match(r.enhancedCastPrompt, /Dana/);
  assert.match(r.annotationSummary,/استعادة/);
});

test('in-flight analysis persists completed slice before the next API request ends and survives a simulated Deploy', async () => {
  // Keep the fixture long enough for two annotation slices (including the merged tail).
  const db = fakeDB(), cues = fixture(700), key = 'gender-active-deploy';
  const last = cues.length - 1;
  const blocked = waitFor(), entered = waitFor();
  let rosterCalls = 0;
  const h = harness(cues, db, key, async ({prompt}) => {
    if (prompt.includes('Build a list of the CHARACTERS')) return resOK({characters:registry});
    const rows = parseRows(prompt);
    if (++rosterCalls === 1) return roster(rows);
    entered.resolve();
    await blocked.promise;
    return roster(rows);
  });
  const first = h.analyze(reloaded(), cues.map((_,i)=>i));
  await entered.promise;
  try {
    assert.equal(db.docs.get('gender-progress:'+key).phase,'started');
    assert.equal(db.maps.get('annot:'+key).get(0),'MF');
    assert.equal(db.maps.get('annot:'+key).has(last),false);
    const replacement = harness(cues,db,key,()=>assert.fail('replacement instance must not replay gender'));
    const r = await replacement.analyze(reloaded(),[0,last]);
    assert.equal(r.toDo[0].g,'MF');
    assert.equal(r.toDo[1].g,undefined);
    assert.equal(replacement.calls.length,0);
  } finally {
    blocked.resolve();
    await first;
  }
});

test('legacy saved annotations are reused; explicit resume with no cache trusts no fabricated hints', async () => {
  const cues = fixture(4), db = fakeDB();
  db.maps.set('annot:gender-legacy', new Map([[2,'FG']]));
  const h = harness(cues, db, 'gender-legacy', () => assert.fail('unexpected analysis'));
  assert.equal((await h.analyze(reloaded(), [2])).toDo[0].g, 'FG');
  assert.equal(h.calls.length,0);
  const cold = harness(cues, db, 'gender-no-cached-evidence', () => assert.fail('unexpected analysis'));
  assert.equal((await cold.analyze(reloaded(), [2], {resume:true})).toDo[0].g, undefined);
  assert.equal(cold.calls.length,0);
  assert.equal(db.docs.has('gender-progress:gender-no-cached-evidence'), false);
});

test('disabled Hebrew/Hindi-style analysis does not access gender DB or invoke Gemini', async () => {
  const calls=[];
  const db={ loadDoc:()=>calls.push('doc'), loadMap:()=>calls.push('map'), saveDoc:()=>calls.push('write') };
  const h = harness(fixture(4), db, 'gender-disabled', () => assert.fail('unexpected analysis'));
  const r = await h.analyze(reloaded(), [2], {enableGender:false,resume:true});
  assert.equal(r.annotationSummary,'موقوف');
  assert.deepEqual(calls,[]);
  assert.equal(h.calls.length,0);
});

test('a failed first analysis with zero saved hints still records partial and does not replay', async () => {
  const db = fakeDB(), key = 'gender-zero-partial';
  const cues = fixture();
  const first = harness(cues, db, key, () => throttled);
  const r = await first.analyze(reloaded(), cues.map((_,i)=>i));
  assert.ok(first.calls.length > 0);
  assert.ok(r.toDo.every(row => row.g === undefined));
  assert.equal(db.docs.get('gender-progress:'+key).phase,'partial');
  assert.equal(db.maps.has('annot:'+key),false);

  const after = harness(cues,db,key,()=>assert.fail('empty prior progress is not a new request'));
  await after.analyze(reloaded(), [0, 7]);
  assert.equal(after.calls.length,0);
});
});

describe('ai-rejected-lines.test.js', () => {
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const axios = require('axios');
const db = require('../../core/core').database;
const api = require('../../ai/ai');
const [A, B] = require('../translation-engine').race.AI_MODELS;
const targetId = 'tt0773262:2:3';
const prefix = '[AI rejected line] ';
const accepted = 'علينا الذهاب الآن.';
const cached = 'هذا سطر مخزن.';
const wrap = text => ({ data: { candidates: [{ content: { parts: [{ text }] } }] } });
const srt = lines => lines.map((text, i) => `${i + 1}\n00:00:01,237 --> 00:00:02,496\n${text}\n\n`).join('');
const ass = lines => '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
  lines.map(text => `Dialogue: 0,0:00:03.12,0:00:04.34,Default,,0,0,0,,${text}\n`).join('');
let seq = 0;

function fixture(t, respond, seed = []) {
  const logs = [], calls = [], writes = [];
  const url = `https://example.invalid/rejected-lines-${++seq}`;
  const lineKey = `${targetId}|${url}|he|v2`;
  const store = new Map(seed);
  t.mock.method(console, 'log', msg => logs.push(String(msg)));
  t.mock.method(db, 'loadMap', async (ns, key) => ns === 'line' && key === lineKey ? new Map(store) : new Map());
  t.mock.method(db, 'saveMap', async (ns, key, rows) => {
    if (ns === 'line') {
      assert.equal(key, lineKey);
      writes.push(...rows);
      for (const [id, text] of rows) store.set(id, text);
    }
    return true;
  });
  t.mock.method(db, 'loadDoc', async () => null);
  t.mock.method(db, 'saveDoc', async () => true);
  t.mock.method(axios, 'post', async (endpoint, body) => {
    const prompt = body.contents[0].parts[0].text;
    const marker = 'Content to translate:\n';
    if (!prompt.includes(marker)) return wrap('[]');
    const items = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length));
    const model = endpoint.split('/').at(-1).split(':')[0];
    calls.push([model, items.map(it => it.id)]);
    const rows = respond(items, model, calls.length);
    return wrap(typeof rows === 'string' ? rows : JSON.stringify(rows));
  });
  return {
    logs, calls, writes,
    rejects: () => logs.filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length))),
    run: (engine, format, input, options = {}) => engine['handleTranslation' + format + 'Detailed'](
      url, [`test-key-${seq}`], A, null, targetId, null,
      { preloadedText: input, trackNum: format === 'Srt' ? 3 : 9, srcLang: 'he', ...options })
  };
}

test('SRT logs a rejected model attempt with full source, exact timestamps and raw reply, without caching the rejection', async t => {
  const source = '<i>Do we stay?</i>\nOr leave now?';
  const bad = '  <i>Still English.</i>\\NSecond line.  ';
  const f = fixture(t, (items, _model, n) => items.map(({ id }) => ({ id, text: n === 1 && id === 0 ? bad : accepted })));
  const result = await f.run(api, 'Srt', srt([source, 'Take us home.']));
  assert.equal(result.missing, 0);
  assert.deepEqual(f.calls, [[A, [0, 1]], [A, [0]]]);
  assert.deepEqual(f.writes, [[1, accepted], [0, accepted]]);
  assert.deepEqual(f.rejects(), [{
    targetId, season: '2', episode: '3', format: 'SRT', track: 3, trackInternal: 3,
    line: 1, cueId: 0, start: '00:00:01,237', end: '00:00:02,496',
    original: source.replace('\n', '\\N'), translated: bad, reason: 'foreign-dialogue', model: A
  }]);
  assert.match(result.content, /علينا الذهاب الآن/);
});

test('ASS logs the active rescue model, preserves source before Hebrew visual repair, and only retries the missing event', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = '{\\i1}?קופר\\N?שלום';
  const primaryBad = 'ما زال קופר هنا.';
  const backupBad = '  النص�  ';
  let backup = 0;
  const f = fixture(t, (items, model) => {
    if (model === A) {
      assert.ok(items.every(item => item.id === 1));
      assert.match(items[0].text, /קופר\?/u, 'visual-order preparation moved the source punctuation');
    }
    const text = model === A ? primaryBad : ++backup === 1 ? backupBad : accepted;
    return items.map(({ id }) => ({ id, text }));
  }, [[0, cached], [2, cached]]);
  const pending = f.run(api, 'Ass', ass(['?רגע', source, '?בוא']), { managedAi: true, resumeAi: true });
  await new Promise(setImmediate);
  assert.ok(f.calls.length > 0 && f.calls.every(([model]) => model === A));
  t.mock.timers.tick(10000);
  const result = await pending;
  assert.equal(result.missing, 0);
  assert.equal(result.lastModel, B);
  assert.equal(backup, 2);
  assert.ok(f.calls.every(([, ids]) => ids.length === 1 && ids[0] === 1));
  assert.deepEqual(f.writes, [[1, accepted]]);
  const rejects = f.rejects();
  assert.equal(rejects.length, f.calls.length - 1);
  assert.ok(rejects.slice(0, -1).every(r => r.model === A && r.reason === 'foreign-script' && r.translated === primaryBad));
  assert.deepEqual(rejects.at(-1), {
    targetId, season: '2', episode: '3', format: 'ASS', track: 3, trackInternal: 9,
    line: 2, cueId: 1, start: '0:00:03.12', end: '0:00:04.34',
    original: source, translated: backupBad, reason: 'invalid', model: B
  });
  assert.match(result.content, /هذا سطر مخزن/);
});

test('switching off diagnostics on a partial retry leaves actual output, requests and cache writes unchanged', async t => {
  const filename = require.resolve('../../ai/ai');
  const originalModule = fs.readFileSync(filename, 'utf8');
  const noDiagnostics = originalModule.replace('const AI_LOG_REJECTED_LINES = true;', 'const AI_LOG_REJECTED_LINES = false;');
  assert.notEqual(originalModule, noDiagnostics);
  const configured = new Module(filename, module);
  configured.filename = filename;
  configured.paths = require.cache[filename].paths;
  configured._compile(noDiagnostics, filename);

  const rows = srt(['We are going home.', 'Stop right there.']);
  const bad = '  \tThey forgot to translate this.  ';
  const response = (items, _model, n) => {
    // A recoverable malformed envelope exercises the parser's fallback.
    if (n === 1) return '{"id":1,"text":' + JSON.stringify(bad) + '} trailing';
    return items.map(({ id }) => ({ id, text: accepted }));
  };
  const off = fixture(t, response, [[0, cached]]);
  const options = { resumeAi: true, round: 2 };
  const silent = await off.run(configured.exports, 'Srt', rows, options);
  assert.deepEqual(off.rejects(), []);
  assert.match(off.logs.join('\n'), /rejectedLanguage=1/);
  t.mock.restoreAll();
  const on = fixture(t, response, [[0, cached]]);
  const diagnosed = await on.run(api, 'Srt', rows, options);
  assert.deepEqual(diagnosed, silent);
  assert.deepEqual(on.calls, [[A, [1]], [A, [1]]]);
  assert.deepEqual(on.calls, off.calls);
  assert.deepEqual(on.writes, [[1, accepted]]);
  assert.deepEqual(on.writes, off.writes);
  assert.deepEqual(on.rejects().map(r => [r.line, r.reason, r.translated]), [[2, 'foreign-dialogue', bad]]);
});

test('long batches log the rejection and resend only that cue when the main queue drains', async t => {
  const bad = 'Still English.';
  const rejectedId = 42;
  const f = fixture(t, (items, _model, n) => items.map(({ id }) => ({
    id, text: n === 1 && id === rejectedId ? bad : accepted
  })));
  const result = await f.run(api, 'Srt', srt(Array(1601).fill('We are going home.')));
  assert.equal(result.missing, 0);
  assert.deepEqual(f.calls.map(([,ids]) => ids.length), [400, 400, 400, 400, 1, 1]);
  assert.deepEqual(f.calls.at(-1), [A, [rejectedId]]);
  assert.equal(f.writes.length, 1601);
  assert.equal(new Set(f.writes.map(([id]) => id)).size, 1601);
  assert.deepEqual(f.rejects().map(r => [r.line, r.reason, r.model, r.translated]),
    [[rejectedId + 1, 'foreign-dialogue', A, bad]]);
});
});

describe('ai-empty-cues.test.js', () => {
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const db = require('../../core/core').database;
const { shared, handleTranslationSrtDetailed, handleTranslationAssDetailed } = require('../../ai/ai');

const model = 'gemini-3.1-flash-lite';
const translation = 'عاد المسافر إلى المنزل.';
const original = 'The traveler returned home.';
const srt = rows => rows.map((text, i) => `${i + 1}\n00:00:01,230 --> 00:00:02,490\n${text}\n\n`).join('');
const assHeader = '[Script Info]\nScriptType: v4.00+\n\n[Events]\n' +
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
const event = 'Dialogue: 2,0:00:01.01,0:00:02.49,Custom,Actor,01,02,03,,';
const ass = rows => assHeader + rows.map(text => event + text + '\n').join('');
const reply = rows => ({ data: { candidates: [{ content: { parts: [{ text: JSON.stringify(rows) }] } }] } });
let sequence = 0;

function fixture(t, cached = [], respond = items => items.map(({ id }) => ({ id, text: translation }))) {
  const seq = ++sequence;
  const url = `https://example.invalid/subsource/fixture-${seq}`;
  const keys = [`fixture-ai-empty-${seq}`];
  const lineKey = `null|${url}|he|v2`;
  const calls = [], writes = [], stored = new Map(cached);
  const loads = [];
  t.mock.method(db, 'loadMap', async (ns, key) => {
    if (ns !== 'line' || key !== lineKey) return new Map();
    loads.push(key);
    return new Map(stored);
  });
  t.mock.method(db, 'saveMap', async (ns, key, rows) => {
    if (ns !== 'line' || key !== lineKey) return false;
    writes.push(...rows);
    for (const [id, text] of rows) stored.set(id, text);
    return true;
  });
  t.mock.method(db, 'loadDoc', async () => null);
  t.mock.method(db, 'saveDoc', async () => true);
  t.mock.method(axios, 'post', async (endpoint, body) => {
    const prompt = body.contents[0].parts[0].text;
    const marker = 'Content to translate:\n';
    if (!prompt.includes(marker)) {
      calls.push({ other: prompt.split('\n')[0] });
      return reply([]);
    }
    const items = JSON.parse(prompt.split(marker).at(-1));
    calls.push({ items, model: endpoint.split('/').at(-1).split(':')[0] });
    return reply(respond(items));
  });
  const restart = () => shared.dropLineCaches(key => key === lineKey);
  t.after(restart);
  return {
    calls, writes, loads, restart,
    run: (handler, preloadedText) =>
      handler(url, keys, model, null, null, null, { preloadedText, srcLang: 'he', resumeAi: true })
  };
}

test('AI eligibility requires visible letters in the supported source range, not punctuation in that range', () => {
  const noText = ['، ، !', '؟ ؟', '・', 'ーー', '…', '!!!', '- ؟', 'ـ ؟', '־ ׀ ׃', '। ॥', '× ±', '♪',
    '１２３', '١٢', '१२', '<i>؟</i>\\N<b>...</b>', '{\\i1}…{\\i0}\\N-\\h؟',
    '&rlm;&amp;&#x30fb;&#1567;', '\u064e\u05b0', '{\\p1}m 0 0 l 20 20'];
  for (const text of noText) assert.equal(shared.needsTranslation(text), false, text);
  for (const text of ['Go!', 'I', 'あ', 'ーあー', '猫', '한', 'أ!', 'الساعة 12', 'ש', 'न', '<i>ك</i>\\N؟', '&#x732B;', '&#65;']) {
    assert.equal(shared.needsTranslation(text), true, text);
  }
  assert.equal(shared.needsTranslation('ภาษาไทย', true), true);
  assert.equal(shared.needsTranslation('ภาษาไทย'), false);
});

test('AI SRT with 289 restored dialogue cues plus one punctuation cue completes without a model request, also after restart', async t => {
  const local = 137;
  const text = '<i>・</i>\n<b>، ، !</b>';
  const rows = Array.from({ length: 290 }, (_, i) => i === local ? text : original);
  const f = fixture(t, rows.flatMap((_, i) => i === local ? [] : [[i, translation]]));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.run(handleTranslationSrtDetailed, srt(rows));
    assert.equal(result.failed, false);
    assert.equal(result.total, 290);
    assert.equal(result.translatable, 289);
    assert.equal(result.missing, 0, 'markup and punctuation must not be sent to Gemini');
    assert.deepEqual(result.attemptedModels, []);
    assert.equal((result.content.match(/ --> /g) || []).length, 290);
    assert.ok(result.content.includes('00:00:01,230 --> 00:00:02,490\n' + text));
    f.restart();
  }
  assert.equal(f.loads.length, 2);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('AI ASS retains the unmodified symbol event and ignores any old cached rendition for that cue', async t => {
  const untranslatable = '{\\i1}... \\h !{\\i0}\\N- ؟';
  const rows = [untranslatable, original];
  const f = fixture(t, [[0, 'نص قديم غير مطابق'], [1, translation]]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.run(handleTranslationAssDetailed, ass(rows));
    assert.equal(result.missing, 0);
    assert.equal(result.total, 2);
    assert.equal(result.translatable, 1);
    const events = result.content.split('\n').filter(line => line.startsWith('Dialogue:'));
    assert.deepEqual(events, [event + untranslatable, event + translation]);
    f.restart();
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('AI ASS conversion from SRT keeps punctuation and multiline markup without requesting translation', async t => {
  const f = fixture(t);
  const result = await f.run(handleTranslationAssDetailed, srt(['<i>، ، !</i>\n？']));
  assert.equal(result.failed, false);
  assert.equal(result.missing, 0);
  assert.equal(result.translatable, 0);
  assert.match(result.content, /Dialogue: 0,0:00:01\.23,0:00:02\.49,Default,,0,0,0,,<i>، ، !<\/i>\\N？/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('AI sends a one-letter cue and a line containing words and digits, caching only valid translations', async t => {
  const f = fixture(t, [], items => items.map(({ id }) =>
    ({ id, text: id === 1 ? 'أنا.' : 'الساعة 12.' })));
  const result = await f.run(handleTranslationSrtDetailed, srt(['، ؟', 'I', '12 o’clock']));
  assert.equal(result.missing, 0);
  assert.equal(result.translatable, 2);
  const batches = f.calls.filter(call => call.items);
  assert.deepEqual(batches.flatMap(call => call.items.map(x => x.id)), [1, 2]);
  assert.deepEqual(f.writes, [[1, 'أنا.'], [2, 'الساعة 12.']]);
  assert.match(result.content, /أنا\./);
  assert.match(result.content, /الساعة 12\./);
});

test('a genuine dialogue cue stays missing when both models return only punctuation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, [], items => items.map(({ id }) => ({ id, text: '، ؟' })));
  const pending = f.run(handleTranslationAssDetailed, ass(['؟ ؟', 'Go now!']));
  await new Promise(setImmediate);
  t.mock.timers.tick(10000);
  const result = await pending;
  assert.equal(result.missing, 1);
  assert.equal(result.translatable, 1);
  assert.equal(result.attemptedModels.length, 2);
  assert.ok(f.calls.every(c => c.items?.length === 1 && c.items[0].id === 1));
  assert.deepEqual(f.writes, []);
  assert.match(result.content, /Go now!/);
});
});

describe('corrector-ass-numeric.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  fixStoredAssPunctuation, handleCorrectionAss, handleCorrectionSrt,
} = require('../../ai/corrector');

const header = [
  '[Script Info]', 'PlayResX: 1280', 'PlayResY: 720', 'ScriptType: v4.00+', '',
  '[V4+ Styles]', 'Format: Name, Fontname, Fontsize, Alignment, MarginV',
  'Style: Default,DejaVu Sans,36,2,72', '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
].join('\r\n') + '\r\n';
const event = 'Dialogue: 0,0:15:55.96,0:15:57.83,Default,,0000,0000,0000,,';
const original = '!5،400 -\\N!5،500 -';
const corrected = '- 5 400!\\N- 5 500!';
const controls = /[\u2067\u202d\u202c\u2069]/g;
const strip = s => s.replace(controls, '');
const marks = s => s.match(controls) || [];
const twoLines = (text, delimiter = '\\N') => text.trimEnd().split(delimiter);

test('stored Arabic-corrector ASS shields only numeric dialogue, with tags, line separators and event bytes intact', () => {
  const src = header + event + '{\\an8}' + corrected.replace('\\N', '\\n') + '{\\r}' + '\r\n';
  const fixed = fixStoredAssPunctuation(src);
  assert.equal(strip(fixed), src);
  assert.equal(fixStoredAssPunctuation(fixed), fixed);
  assert.equal(marks(fixed).length, 8);
  const stable = [
    'حسنًا، 5 400!', '- رقم 5 400!', '- 5 400 tickets!',
    '-5!', '5 400!', '5 400 -', '- 5 400.',
    '{\\p1}m 0 0 l 1 1{\\p0}\\N- 5 400!',
  ];
  for (const text of stable) assert.equal(fixStoredAssPunctuation(event + text), event + text, text);
  const oldArabicDigits = '\u200f– ٥ ٤٠٠؟\u200f';
  const digitsFixed = fixStoredAssPunctuation(event + oldArabicDigits);
  assert.equal(marks(digitsFixed).length, 4);
  assert.equal(strip(digitsFixed), event + '– ٥ ٤٠٠؟');
});

test('numeric text preserves decimal, date, percentage, signed values and independent runs unchanged', () => {
  const values = ['5،400', '1,000.50', '٣٫١٤', '٥٬٤٠٠', '2026/12/09', '2026-12-09', '45%', '٣٥٪',
    '-5', '−4.75', '+7', '12 34', '٥ ٤٠٠', '5\u00a0400', '1{\\b1}2{\\b0} 34'];
  for (const value of values) {
    const s = event + '- ' + value + '?';
    const fixed = fixStoredAssPunctuation(s);
    assert.equal(strip(fixed), s, value);
    assert.equal(marks(fixed).length, 4, value);
  }
});

test('fresh ASS, SRT converted to ASS and ASS repassed through the renderer use the same display direction; SRT stays plain', async t => {
  const { database: db } = require('../../core/core');
  const axios = require('axios');
  t.mock.method(console, 'log', () => {});
  t.mock.method(db, 'loadMap', async () => new Map());
  t.mock.method(db, 'saveMap', () => {});
  let posts = 0;
  t.mock.method(axios, 'post', async (_url, payload) => {
    posts++;
    const prompt = payload.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n';
    const text = prompt.includes(marker) ?
      JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)).map(({id}) => ({id, text: corrected})) : {};
    return {data:{candidates:[{content:{parts:[{text:JSON.stringify(text)}]}}]}};
  });
  const run = (handler, preloadedText) => handler('test-fixture', ['numeric-ass-dummy'], 'gemini-3.1-flash-lite',
    null, null, null, { preloadedText });
  const ass = await run(handleCorrectionAss, header + event + original + '\r\n');
  assert.equal(ass.failed, false);
  assert.equal(ass.missing, 0);
  assert.ok(ass.content.includes('Style: Default,DejaVu Sans,36,2,72'));
  const dialogue = ass.content.trimEnd().split('\n').at(-1);
  assert.ok(dialogue.startsWith(event));
  assert.equal(strip(dialogue.slice(event.length)), corrected);
  assert.equal(marks(dialogue).length, 8);
  assert.equal(posts, 2); // existing punctuator and name-book requests, both simulated

  const srt = '1\n00:15:55,960 --> 00:15:57,830\n' + twoLines(corrected).join('\n') + '\n\n';
  const converted = await run(handleCorrectionAss, srt);
  const convertedCue = converted.content.trimEnd().split('\n').at(-1);
  assert.equal(strip(convertedCue.split(',,').at(-1)), corrected);
  assert.equal(marks(convertedCue).length, 8);
  assert.match(convertedCue, /^Dialogue: 0,0:15:55\.96,0:15:57\.83,/);
  assert.equal((await run(handleCorrectionAss, ass.content)).content.trimEnd(), ass.content.trimEnd());
  assert.equal((await run(handleCorrectionSrt, srt)).content, srt);
  assert.equal(posts, 2);
});

test('FriBidi renders dialogue punctuation on the intended edges without reversing digits or independent runs', t => {
  const cases = [
    [corrected.split('\\N')[0], '!5 400 -'],
    [original.split('\\N')[0], '!5،400 -'],
    ['– ٥ ٤٠٠؟', '؟٥ ٤٠٠ –'],
    ['- 12 34?', '?12 34 -'],
    ['- -4.75!', '!-4.75 -'],
    ['- 2026/12/09?', '?2026/12/09 -'],
    ['- 45%!', '!45% -'],
  ];
  const python = String.raw`
import ctypes as c, ctypes.util, json, sys
name = ctypes.util.find_library("fribidi")
if not name:
    sys.exit(2)
lib = c.CDLL(name)
lib.fribidi_get_bidi_type.argtypes = [c.c_uint32]
lib.fribidi_get_bidi_type.restype = c.c_uint32
lib.fribidi_log2vis.argtypes = [
    c.POINTER(c.c_uint32), c.c_int, c.POINTER(c.c_uint32), c.POINTER(c.c_uint32),
    c.c_void_p, c.c_void_p, c.c_void_p,
]
def visual(text, para):
    n = len(text)
    logical = (c.c_uint32 * n)(*map(ord, text))
    displayed = (c.c_uint32 * n)()
    base = c.c_uint32(lib.fribidi_get_bidi_type(ord(para)))
    assert lib.fribidi_log2vis(logical, n, c.byref(base), displayed, None, None, None)
    return "".join(chr(ch) for ch in displayed if ch not in (0x2067, 0x202d, 0x202c, 0x2069, 0xfeff))
print(json.dumps([[visual(s, p) for p in (" ", "A", "ع")] for s in json.load(sys.stdin)]))
`;
  const result = spawnSync('python3', ['-c', python], {
    input: JSON.stringify(cases.map(([s]) => fixStoredAssPunctuation(event + s).slice(event.length))),
    encoding: 'utf8',
  });
  if (result.error?.code === 'ENOENT' || result.status === 2) return t.skip('Python 3/FriBidi not installed');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), cases.map(([, expected]) => [expected, expected, expected]));
});
});

describe('corrector-empty-cues.test.js', () => {
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { database: db } = require('../../core/core');
const { shared } = require('../../ai/ai');
const { correctAllCues, handleCorrectionSrt, handleCorrectionAss } = require('../../ai/corrector');

const model = 'gemini-3.1-flash-lite';
const keys = ['fixture-empty-correction'];
const cases = ['، ، !', '؟ ؟', '...', '!!!', '- ؟', '<i>!؟</i>\\N<b>...</b>', '{\\i1}…{\\i0}\\N؟\\h؟', 'ـ ؟'];
const spoken = ['نعم!', 'لا؟', 'تباً لك!', 'مرحباً', 'الساعة 12', 'ب!', '١٢'];
const cue = (text, i) => ({ text, start: i * 1000, end: i * 1000 + 500 });
let sequence = 0;

function fixture(t, cached = []) {
  const cacheKey = 'tt0993846|https://example.invalid/subdl/3415564-8339143/' + ++sequence;
  const stored = new Map(cached), writes = [], prompts = [], logs = [];
  const loadCounts = { line: 0 };
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  t.mock.method(db, 'loadMap', async ns => {
    if (ns === 'line') { loadCounts.line++; return new Map(stored); }
    if (ns === 'names') return new Map([[1, '[]'], [2, '[]']]);
    return new Map();
  });
  t.mock.method(db, 'saveMap', async (ns, _key, entries) => {
    if (ns === 'line') {
      writes.push(...entries);
      for (const [id, text] of entries) stored.set(id, text);
    }
    return true;
  });
  t.mock.method(axios, 'post', async (_url, body) => {
    const prompt = body.contents[0].parts[0].text;
    prompts.push(prompt);
    const items = JSON.parse(prompt.split('Content to punctuate:\n').at(-1));
    return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify(items) }] } }] } };
  });
  const clearMemory = () => shared.dropLineCaches(() => true);
  t.after(clearMemory);
  return {
    stored, writes, prompts, logs, loadCounts, clearMemory, url: cacheKey.split('|')[1],
    run: texts => correctAllCues(texts.map(cue), keys, model, cacheKey, { externalPins: {} }),
    sent: () => prompts.flatMap(p => JSON.parse(p.split('Content to punctuate:\n').at(-1))),
  };
}

test('correctAllCues caches punctuation without sending it, but still sends real words, letters and digits', async t => {
  const f = fixture(t, [[0, 'صيغة مخزنة خاطئة']]);
  const result = await f.run([...cases, ...spoken]);
  assert.equal(result.missing, 0);
  assert.equal(result.rejected, 0, JSON.stringify({sent: f.sent(), texts: result.texts}));
  assert.deepEqual(result.texts.slice(0, cases.length), cases);
  assert.deepEqual(f.sent().map(x => x.id), spoken.map((_, i) => cases.length + i));
  assert.deepEqual(cases.map((_, i) => f.stored.get(i)), cases);
  assert.ok(f.logs.some(l => l.includes('استكمال محلي لأسطر الترقيم فقط: 8 | الأسطر: 1، 2، 3، 4، 5، 6، 7، 8')));
  assert.ok(f.prompts.every(p => !p.includes('..."]')), 'pure ellipses are not useful model context');
});

test('2804 restored lines plus punctuation at 8 and 11 completes with zero requests and reuses durable line cache', async t => {
  const text = 'عاد المسافر إلى المنزل';
  const punct = '، ، !';
  const cues = Array(2806).fill(text);
  const ids = [7, 10];
  for (const id of ids) cues[id] = punct;
  const f = fixture(t, cues.flatMap((line, i) => ids.includes(i) ? [] : [[i, line]]));
  for (let run = 0; run < 2; run++) {
    const result = await f.run(cues);
    assert.equal(result.missing, 0);
    assert.equal(result.rejected, 0);
    assert.equal(result.failInfo, null);
    assert.deepEqual(result.attemptedModels, []);
    assert.deepEqual(result.texts, cues);
    assert.equal(f.prompts.length, 0);
    f.clearMemory();
  }
  assert.equal(f.loadCounts.line, 2);
  assert.deepEqual(f.writes, [[7, punct], [10, punct]]);
  assert.equal(f.logs.filter(l => l.includes('استكمال محلي لأسطر الترقيم فقط: 2 | الأسطر: 8، 11')).length, 1);
});

test('ARA SRT preserves punctuation, tags, line breaks and original millisecond timings', async t => {
  const f = fixture(t);
  const source = '1\n00:00:01,237 --> 00:00:02,489\n<i>، ، !</i>\n<b>...</b>\n\n';
  const o = await handleCorrectionSrt(f.url, keys, model, null, 'tt0993846', null, { preloadedText: source });
  assert.equal(o.missing, 0);
  assert.equal(o.total, 1);
  assert.equal(o.content, source);
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.writes, [[0, '<i>، ، !</i>\\N<b>...</b>']]);
});

test('ARA ASS preserves full original punctuation event, overrides, hard space and line break', async t => {
  const f = fixture(t);
  const event = 'Dialogue: 2,0:00:01.01,0:00:02.49,Default,Actor,0,0,0,,{\\i1}... \\h !{\\i0}\\N- ؟';
  const src = '[Script Info]\nScriptType: v4.00+\n\n[Events]\n' +
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' + event + '\n';
  const o = await handleCorrectionAss(f.url, keys, model, null, 'tt0993846', null, { preloadedText: src });
  assert.equal(o.missing, 0);
  assert.equal(o.total, 1);
  assert.equal(o.content.split('\n').find(line => line.startsWith('Dialogue:')), event);
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.writes, [[0, '{\\i1}... \\h !{\\i0}\\N- ؟']]);
});

test('ARA converts SRT punctuation-only cues to ASS without dropping text or inserting direction marks', async t => {
  const f = fixture(t);
  const source = '1\n00:00:01,230 --> 00:00:02,490\n<i>، ، !</i>\n؟\n\n2\n00:00:03,000 --> 00:00:04,000\n-\n\n';
  const o = await handleCorrectionAss(f.url, keys, model, null, 'tt0993846', null, { preloadedText: source });
  assert.equal(o.missing, 0);
  assert.equal(o.total, 2);
  assert.deepEqual(o.content.split('\n').filter(line => line.startsWith('Dialogue:')), [
    'Dialogue: 0,0:00:01.23,0:00:02.49,Default,,0,0,0,,<i>، ، !</i>\\N؟',
    'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,-',
  ]);
  assert.equal(f.prompts.length, 0);
});
});
