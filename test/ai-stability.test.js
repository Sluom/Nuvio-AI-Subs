'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const db = require('../core/core').database;
const {keyOf} = require('../core/ai-jobs');
const [A,B] = require('../ai/translation-race').AI_MODELS;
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
  for (const mod of ['../ai/ai','../ai/ai-guard-progress']) delete require.cache[require.resolve(mod)];
  return require('../ai/ai');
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
  await require('../ai/ai-guard-progress').resetGuardProgress(db,keyOf('srt',id,url,'he'));
  const rebuilt=await get();
  assert.equal(rebuilt.content,first.content);
  assert.deepEqual(requests,[A,B,A,B]);
  assert.equal(mem.writes.filter(x=>x.ns==='line').length,0);
});

test('guard state rejects stale cue fingerprints and is isolated by format and source key',async t=>{
  store(t);
  const {openGuardProgress,sourceFingerprint}=require('../ai/ai-guard-progress');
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
  const {notify}=require('../telegram/tgnotify');
  const bot=require('../telegram/tgbot');
  const id='tt9819623';
  const url='https://dl.subdl.com/stability-sdh-route.srt';
  const input=srt(['We should leave now.','[DOOR SLAMS]']);
  const mem=store(t,[[0,'علينا المغادرة الآن.']]);
  t.mock.method(db,'loadList',async()=>null);
  for (const [mod,name] of [[require('../meta/metadata').anilist,'getAnilistCast'],[require('../meta/metadata').tmdb,'getTmdbCast']]){
    t.mock.method(mod,name,async()=>({ok:false,cast:[]}));
  }
  const post=t.mock.method(axios,'post',async()=>assert.fail('no Gemini requests expected'));
  t.mock.method(axios,'get',async u=>u===url?{status:200,data:Buffer.from(input),headers:{}}:{status:200,data:{}});
  let signal;
  const finished=new Promise(resolve=>{signal=resolve;});
  const events=[];
  t.mock.method(notify,'trackEvent',event=>{events.push(event);signal();});
  const app=require('../index');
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
  const {openGuardProgress}=require('../ai/ai-guard-progress');
  await (await openGuardProgress(db,key,'a')).checkpoint([[0,'رأيت (ناسا).']],['رأيت ناسا.']);
  await (await openGuardProgress(db,other,'b')).checkpoint([[0,'رأيت (ناسا).']],['رأيت ناسا.']);
  mem.docs.set('job:'+key,{content:'AI SRT'});
  mem.docs.set('job:'+savedAra,{content:'ARA SRT'});
  mem.docs.set('gender-progress:fixture',{v:1,phase:'partial'});
  t.mock.method(db,'deleteDoc',async(ns,k)=>+mem.docs.delete(ns+':'+k));
  t.mock.method(db,'deleteMap',async()=>assert.fail('line cache must not be cleared'));
  t.mock.method(db,'aiJobsByEpisode',async()=>[]);
  t.mock.method(db,'savedListsForEpisodes',async()=>[]);
  const app=require('../index');
  assert.deepEqual(await app._aiTest.clearAiJobs([id],key),{deleted:1,failed:0});
  restart();
  const readAfterRestart=require('../ai/ai-guard-progress').openGuardProgress;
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
