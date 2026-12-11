'use strict';

process.env.MONGODB_URI = 'mongodb://fixture-primary';
process.env.MONGO_URI_TRACKS = 'mongodb://fixture-tracks';
process.env.TELEGRAM_BOT_TOKEN = 'fixture-bot';
process.env.TELEGRAM_CHAT_ID = '42';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const express = require('express');
const axios = require('axios');

const stores = new Map(), deletes = [];
let breakDelete, holdWrite;
const at = (obj, key) => key.split('.').reduce((x, k) => x?.[k], obj);
const matches = (row, query) => Object.entries(query).every(([k, v]) => {
  const field = at(row, k);
  if (k === '$or') return v.some(q => matches(row, q));
  if (k === '$and') return v.every(q => matches(row, q));
  if (v?.$in) return v.$in.some(x => x instanceof RegExp ? x.test(field) : x === field);
  if (v && Object.hasOwn(v, '$ne')) return field !== v.$ne;
  return field === v;
});
function apply(doc, k, value) {
  const steps = k.split('.');
  const tail = steps.pop();
  for (const step of steps) doc = doc[step] ||= {};
  doc[tail] = structuredClone(value);
}
function collection(dbName, name) {
  const nameKey = dbName + ':' + name;
  if (!stores.has(nameKey)) stores.set(nameKey, new Map());
  const rows = stores.get(nameKey);
  const found = filter => [...rows.values()].filter(row => matches(row, filter));
  async function updateOne(q, update) {
    if (holdWrite && name === 'maps' && update.$set.ns === 'line') await holdWrite();
    const had = rows.has(q._id), doc = rows.get(q._id) || { _id: q._id };
    for (const [k,v] of Object.entries(update.$set)) apply(doc, k, v);
    rows.set(q._id, doc);
    return { acknowledged: true, matchedCount: +had, upsertedCount: +!had };
  }
  async function remove(q, options, one) {
    deletes.push({ name, q, options });
    if (breakDelete?.(name,q)) throw Object.assign(Error('db mock failure'), { code: 91 });
    const hits = found(q).slice(0, one ? 1 : undefined);
    for (const hit of hits) rows.delete(hit._id);
    return { acknowledged: true, deletedCount: hits.length };
  }
  return {
    rows, updateOne, findOne: async q => structuredClone(found(q)[0] || null),
    find(q) { return { limit() { return this; }, async toArray() { return structuredClone(found(q)); } }; },
    deleteOne: (q,o) => remove(q,o,true), deleteMany: (q,o) => remove(q,o,false),
    createIndex: async () => 'fixture',
    async bulkWrite(items) {
      const rs = await Promise.all(items.map(({updateOne: w}) => updateOne(w.filter,w.update)));
      return { isOk: () => true, matchedCount: rs.reduce((a,b)=>a+b.matchedCount,0),
        upsertedCount: rs.reduce((a,b)=>a+b.upsertedCount,0) };
    }
  };
}
class FakeMongo {
  async connect() {}
  db(name) { return { collection: c => collection(name,c) }; }
}
const load = Module._load;
Module._load = function(request,...rest) {
  return request === 'mongodb' ? {MongoClient:FakeMongo} : load.call(this,request,...rest);
};
const { database: db, prefetch } = require('../../core/core');
Module._load = load;
const bot = require('../../telegram/tgbot');
const notify = require('../../telegram/tgnotify').notify;
const core = require('../../core/core-support').araClear;
const { keyOf } = require('../../core/core-support').aiJobs;

const url = filename => 'https://dl.subdl.com/' + filename + '.srt';
const output = text => ({ data:{ candidates:[{ content:{ parts:[{ text:JSON.stringify(text) }] } }] } });
const fixture = ['أين ذهب ساسكي', 'لقد عدنا إلى المنزل'];
const captions = fixture.map((s,i)=> (i+1) + '\n00:00:0' + (i+1) + ',000 --> 00:00:0' + (i+2) + ',000\n' + s + '\n\n').join('');
const preservedSeries = id => 'ARB2_snames_' + id.split(':')[0];
const jobKey = (id,ext,n) => 'ARA-' + ext.toUpperCase() + '_' + id + '_track' + n + '_' + corrector().CORRECTOR_REV + corrector().TRACKS_TAG;
const legacyKey = (id,ext,u) => 'ARA-' + ext.toUpperCase() + '_' + id + '_' + u + '_' + corrector().CORRECTOR_REV + corrector().TRACKS_TAG;
const orderKey = id => 'corr_pins_' + id + corrector().TRACKS_TAG;
const maps = (id,u) => core.mapKeys(id,u,corrector().CORRECTOR_REV);
const rawKey = (id,n) => id + '_track' + n + corrector().TRACKS_TAG;
const corrector = () => require('../../ai/corrector');
const shared = () => require('../../ai/ai').shared;
const sleep = () => new Promise(r => setTimeout(r,5));
async function until(check) {
  for(let n=0;n<300;n++) { const r=await check(); if(r) return r; await sleep(); }
  assert.fail('background work did not finish');
}
function reload() {
  for(const mod of ['../../index','../../ai/corrector','../../ai/ai']) delete require.cache[require.resolve(mod)];
  return require('../../index');
}
function rig(t, altId) {
  t.mock.method(express.application, 'listen', () => ({}));
  t.mock.method(prefetch,'alternateEpisodeListId', async () => altId || null);
  t.mock.method(notify,'trackEvent', () => {});
  t.mock.method(notify,'modelEvent', () => {});
  t.mock.method(notify,'titleOf', async () => 'Fixture');
  t.mock.method(notify,'describeEpisode', async () => ({ text:'Fixture episode',alt:null }));
  const src = require('../../sources/araFetch');
  t.mock.method(src,'getRawArabicSubContent',async()=>captions);
  t.mock.method(axios,'get',async()=>({data:Buffer.from(captions),status:200,headers:{'content-type':'text/plain'}}));
  const calls=[], messages=[];
  t.mock.method(axios,'post',async (endpoint, body) => {
    if (endpoint.startsWith('https://api.telegram.org/')) {
      messages.push({ method:endpoint.split('/').at(-1), ...structuredClone(body) });
      return {data:{result:{message_id:50}}};
    }
    const prompt=body.contents[0].parts[0].text;
    const marker='Content to punctuate:\n';
    if (prompt.includes(marker)) {
      const rows=JSON.parse(prompt.split(marker).at(-1));
      calls.push(rows.map(({id})=>id));
      return output(rows.map(({id,text})=>({id,text:text+'!'})));
    }
    calls.push('names');
    return output({persons:[],entities:[],ambiguous:[]});
  });
  t.after(()=>{breakDelete=null; holdWrite=null;});
  return {calls,messages,app:reload()};
}
async function stream(app,id,u,track=1,ext='srt') {
  const route=app._router.stack.find(x=>[x.route?.path].flat().includes('/stream-ara.'+ext)).route.stack[0].handle;
  const res={headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},send(s){this.body=s;return this;}};
  await route({method:'GET',query:{id,url:u,track:String(track),nopf:'1'},params:{config:JSON.stringify({keys:['fixture-correction'], model:'gemini-3.1-flash-lite'})},headers:{}},res);
  return res;
}
async function tgClear(id,messages,action='cy') {
  const msg={chat:{id:42},message_id:50};
  await bot._t.handleUpdate({message:{...msg,text:'/clear'}});
  await bot._t.handleUpdate({message:{...msg,text:id}});
  const p=messages.findLast(x=>x.method==='editMessageText'&&x.reply_markup?.inline_keyboard);
  assert.match(p.text,/كاش الأسطر وقواميس أسماء/);
  assert.match(p.text,/من الصفر/);
  const btn=p.reply_markup.inline_keyboard.flat().find(x=>x.callback_data.startsWith(action+':'));
  await bot._t.handleUpdate({callback_query:{data:btn.callback_data,message:msg,id:'fixture-callback'}});
  return messages.findLast(x=>x.method==='editMessageText').text;
}
async function saveLegacyMaps(id,u) {
  const k=maps(id,u);
  await db.saveMap('line',k.line,[[0,'هذه نتيجة قديمة.'],[1,'نتيجة قديمة ثانية.']]);
  await db.saveMap('names',k.names,[[1,'[]'],[2,'[]']]);
}

test('clear confirms and deletes eight SRT/ASS slots, both ID forms, legacy sources and tagged maps without touching other data', async t => {
  const id='tt8001000:2:6', alias='tt8001000:1:18', other='tt8001000:2:60', u=url('clear-current'), old=url('clear-replaced'), listed=url('clear-list-old');
  const {messages}=rig(t,alias);
  for (const ext of ['srt','ass']) for(let n=1;n<=4;n++) await db.saveDoc('job',jobKey(id,ext,n),{content:'previous'});
  await db.saveDoc('job',jobKey(alias,'ass',2),{content:'aliased'});
  await db.saveDoc('job',legacyKey(id,'srt',listed),{content:'legacy'});
  await db.saveDoc('job',legacyKey(alias,'ass',old),{content:'tagged-old',ara:{id:alias}});
  await db.saveDoc('job',jobKey(other,'srt',1),{content:'another episode',ara:{id:other}});
  await db.saveDoc('job',jobKey('tt8101000','srt',1),{content:'another film',ara:{id:'tt8101000'}});
  await db.saveDoc('rawsrt',rawKey(id,1),{text:captions});
  await db.saveDoc('job',orderKey(id),{srt:[{url:u}]});
  await db.saveList(id,'fixture-list',id,{subs:[{path:'/stream-ara.srt?id='+id+'&url='+encodeURIComponent(listed)}]});
  await db.savePins('tt8001000',{blocked:['اسم'],r:[['أ','ب']]});
  await db.saveSrcPins('tt8001000',{pins:[{url:u}]});
  await db.saveMap('names',preservedSeries(id),[[1,'{}']]);
  await db.saveDoc('job',keyOf('srt',id,u,''),{content:'AI'});
  await db.saveDoc('ai-guard','keep-guard',{still:true});
  await db.saveDoc('gender-progress','keep-gender',{still:true});
  await db.saveMap('line', u, [[0,'AI cache']]);
  await saveLegacyMaps(id,u);
  await saveLegacyMaps(id,listed);
  const k=maps(alias,old);
  await db.saveMap('line',k.line,[[0,'hidden old source']],{id:alias});
  await db.saveMap('names',k.names,[[1,'[]']],{id:alias});
  await db.saveMap('line',maps(other,old).line,[[0,'another episode']],{id:other});
  const local=shared().getLineCache(maps(id,u).line), localOther=shared().getLineCache(maps(other,old).line);
  local.set(0,'in process'); localOther.set(0,'keep');
  const cancel=await tgClear(id,messages,'cn');
  assert.match(cancel,/تم الإلغاء/);
  assert.ok(await db.loadDoc('job',jobKey(id,'srt',1)));
  const msg=await tgClear(id,messages);
  assert.match(msg,/المحذوفة: 11/);
  assert.match(msg,/البيانات: 3 \| من الذاكرة: 1/);
  assert.match(msg,/القواميس|قواميس التراكات المحذوفة: 3/);
  assert.match(msg,/الفاشلة: 0/);
  for (const ext of ['srt','ass']) for(let n=1;n<=4;n++) assert.equal(await db.loadDoc('job',jobKey(id,ext,n)),null);
  assert.equal(await db.loadDoc('job',jobKey(alias,'ass',2)),null);
  assert.equal(await db.loadDoc('job',legacyKey(id,'srt',listed)),null);
  assert.equal(await db.loadDoc('job',legacyKey(alias,'ass',old)),null);
  for (const [id2,u2] of [[id,u],[id,listed],[alias,old]]) {
    assert.equal((await db.loadMap('line',maps(id2,u2).line)).size,0);
    assert.equal((await db.loadMap('names',maps(id2,u2).names)).size,0);
  }
  assert.equal(local.size,0);
  assert.equal(localOther.get(0),'keep');
  assert.equal((await db.loadMap('line',maps(other,old).line)).get(0),'another episode');
  assert.ok(await db.loadDoc('job',jobKey(other,'srt',1)));
  assert.ok(await db.loadDoc('job',jobKey('tt8101000','srt',1)));
  assert.equal((await db.loadDoc('rawsrt',rawKey(id,1))).text,captions);
  assert.ok(await db.loadDoc('job',orderKey(id)));
  assert.ok(await db.loadList(id,'fixture-list'));
  assert.deepEqual((await db.loadPins('tt8001000')).value.blocked,['اسم']);
  assert.ok((await db.loadSrcPins('tt8001000')).value);
  assert.equal((await db.loadMap('names',preservedSeries(id))).get(1),'{}');
  assert.equal((await db.loadMap('line',u)).get(0),'AI cache');
  assert.ok(await db.loadDoc('job',keyOf('srt',id,u,'')));
  assert.ok(await db.loadDoc('ai-guard','keep-guard'));
  assert.ok(await db.loadDoc('gender-progress','keep-gender'));
  assert.ok(deletes.filter(x=>x.q.$or).some(x=>x.options?.writeConcern?.w === 'majority'));
});

test('after /order and Deploy the unknown old source is discarded and corrected from scratch, then the new cache is reused', async t=>{
  const id='tt8001030:2:8', unknown=url('clear-unknown-after-order');
  const {calls}=rig(t);
  await db.saveDoc('rawsrt',rawKey(id,2),{text:captions});
  await db.saveDoc('job',orderKey(id),{srt:[{url:unknown}]});
  await saveLegacyMaps(id,unknown);
  await db.saveDoc('job',legacyKey(id,'srt',unknown),{content:'LEGACY_FILE'});
  assert.equal((await bot._t.clearOrder(id)).failed,0);
  assert.equal(await db.loadDoc('job',orderKey(id)),null);
  // Seed a pre-clear memory entry too, to prove the old scope is dropped.
  const memory=shared().getLineCache(maps(id,url('clear-only-in-memory')).line);
  memory.set(0,'old in memory');
  await db.saveMap('line',maps(id,url('clear-only-in-memory')).line,[[0,'old serial']]);
  const result=await bot._t.clearEpisode(id);
  assert.equal(result.failed,0);
  assert.equal(result.memory,1);
  assert.equal(result.lines,1);
  assert.equal(memory.size,0);
  assert.ok(await db.loadDoc('job',legacyKey(id,'srt',unknown)), 'hash-only record not enumerable at clear');
  assert.equal((await db.loadMap('line',maps(id,unknown).line)).size,2);
  const afterDeploy=reload();
  await db.saveDoc('rawsrt',rawKey(id,2),{text:captions});
  assert.match((await stream(afterDeploy,id,unknown,2)).headers['Content-Disposition'],/Trans-Wait-ARA/);
  const ready=await until(()=>db.loadDoc('job',jobKey(id,'srt',2)));
  assert.match(ready.content,/ساسكي/);
  assert.doesNotMatch(ready.content,/قديمة|LEGACY_FILE/);
  assert.equal(ready.ara.generation,await db.araClearGeneration(id));
  assert.deepEqual(calls.filter(Array.isArray),[[0,1]]);
  assert.ok(calls.includes('names'));
  assert.equal(await db.loadDoc('job',legacyKey(id,'srt',unknown)),null);
  const mapsAfter = maps(id,unknown);
  assert.equal((await db.loadMap('line',mapsAfter.line)).size,2);
  assert.equal((await db.loadMap('names',mapsAfter.names)).size,2);
  const n=calls.length;
  const persisted=reload();
  assert.equal((await stream(persisted,id,unknown,2)).body, ready.content);
  assert.equal(calls.length,n);
  // Remove only the final file to exercise ordinary cache reuse without /clear.
  assert.equal(await db.deleteDoc('job',jobKey(id,'srt',2)),1);
  const next=reload();
  await stream(next,id,unknown,2);
  const rebuilt=await until(()=>db.loadDoc('job',jobKey(id,'srt',2)));
  assert.equal(rebuilt.content,ready.content);
  assert.equal(calls.length,n);
});

test('a queued/running ARA job and its last pending line write both block clear; after the write it can be erased', async t=>{
  const id='tt8001040:1:4', u=url('clear-race'), {app}=rig(t);
  let release, started;
  const pending=new Promise(r=>{release=r;});
  const hasWrite=new Promise(r=>{started=r;});
  holdWrite=async()=>{started();await pending;};
  await db.saveDoc('rawsrt',rawKey(id,1),{text:captions});
  try {
    await stream(app,id,u);
    assert.equal((await bot._t.clearEpisode(id)).busy,true);
    await hasWrite;
    await until(()=>db.loadDoc('job',jobKey(id,'srt',1)));
    assert.equal((await bot._t.clearEpisode(id)).busy,true);
    assert.equal(await db.araClearGeneration(id),null);
  } finally {
    holdWrite=null;
    release();
  }
  await until(async()=>!(await bot._t.clearEpisode(id)).busy);
  assert.equal(await db.loadDoc('job',jobKey(id,'srt',1)),null);
  assert.equal((await db.loadMap('line',maps(id,u).line)).size,0);
});

test('partial Mongo delete failure is explicit and does not claim success; retry removes the remaining maps', async t=>{
  const id='tt8001050', u=url('clear-mongo-failure');
  const {messages}=rig(t);
  await db.saveDoc('job',jobKey(id,'srt',1),{content:'old final'});
  await db.saveDoc('job',orderKey(id),{srt:[{url:u}]});
  await saveLegacyMaps(id,u);
  breakDelete=(name,q)=>name==='maps' && q.ns==='names';
  let text=await tgClear(id,messages);
  assert.match(text,/المسح لم يكتمل/);
  assert.match(text,/الفاشلة: 1/);
  assert.doesNotMatch(text,/لن يُستعاد عند الطلب القادم/);
  assert.equal((await db.loadMap('names',maps(id,u).names)).size,2);
  assert.equal((await db.loadMap('line',maps(id,u).line)).size,0);
  assert.equal(await db.loadDoc('job',jobKey(id,'srt',1)),null);
  breakDelete=null;
  text=await tgClear(id,messages);
  assert.match(text,/قواميس التراكات المحذوفة: 1/);
  assert.match(text,/الفاشلة: 0/);
  assert.equal((await db.loadMap('names',maps(id,u).names)).size,0);
});

test('a normal partial correction still preserves good cached cues and asks only for missing IDs',async t=>{
  const id='tt8001060:1:5', u=url('clear-normal-resume');
  const {app,calls}=rig(t);
  const k=maps(id,u);
  await db.saveDoc('rawsrt',rawKey(id,1),{text:captions});
  await db.saveMap('line',k.line,[[0,'أين ذهب ساسكي؟']]);
  await db.saveMap('names',k.names,[[1,'[]'],[2,'[]']]);
  await stream(app,id,u);
  const ready=await until(()=>db.loadDoc('job',jobKey(id,'srt',1)));
  assert.match(ready.content,/أين ذهب .*ساسكي.*؟/);
  assert.deepEqual(calls,[[1]]);
  assert.equal(await db.araClearGeneration(id),null);
});

test('a saved Kitsu alias is verified through the existing saved episode mapping',async t=>{
  const kitsu='kitsu:212:82', imdb='tt8001070:3:2', another='tt8001070:3:3';
  rig(t);
  await db.saveList(kitsu,'episode-link',imdb,{subs:[]});
  await db.saveDoc('job',jobKey(kitsu,'ass',4),{content:'old'});
  await db.saveDoc('job',jobKey(imdb,'ass',4),{content:'old alias'});
  await db.saveDoc('job',jobKey(another,'ass',4),{content:'do not delete'});
  const r=await bot._t.clearEpisode(imdb);
  assert.deepEqual(r.ids,[imdb,kitsu]);
  assert.equal(r.corrected,2);
  assert.ok(await db.loadDoc('job',jobKey(another,'ass',4)));
});

test('ASS track 4 can be corrected anew after clear and a process restart',async t=>{
  const id='tt8001080', u=url('clear-ass-regeneration');
  const {calls}=rig(t);
  await db.saveDoc('job',jobKey(id,'ass',4),{content:'old ASS'});
  await db.saveDoc('job',orderKey(id),{ass:[{url:u}]});
  await saveLegacyMaps(id,u);
  assert.deepEqual(await bot._t.clearEpisode(id),{ids:[id],corrected:1,lines:1,names:1,memory:0,failed:0});
  const fresh=reload();
  const first=await stream(fresh,id,u,4,'ass');
  assert.match(first.headers['Content-Disposition'],/Trans-Wait-ARA-ASS/);
  const ready=await until(()=>db.loadDoc('job',jobKey(id,'ass',4)));
  assert.match(ready.content,/Dialogue:.*ساسكي/);
  assert.deepEqual(calls.filter(Array.isArray),[[0,1]]);
  assert.equal((await stream(fresh,id,u,4,'ass')).body,ready.content);
});

test('a reset-marker write failure leaves results untouched and cannot be reported as success', async t=>{
  const id='tt8001090', {messages}=rig(t);
  const key=jobKey(id,'ass',1);
  await db.saveDoc('job',key,{content:'old must remain'});
  t.mock.method(db,'markAraCleared',async()=>false);
  const text=await tgClear(id,messages);
  assert.match(text,/المسح لم يكتمل/);
  assert.match(text,/الفاشلة: 1/);
  assert.equal((await db.loadDoc('job',key)).content,'old must remain');
});

test('a stream reading a stale result across clear does not put it back into memory', async t=>{
  const id='tt8001100', u=url('clear-stale-reader'), {app}=rig(t);
  const key=jobKey(id,'srt',1);
  await db.saveDoc('job',key,{content:'STALE_BEFORE_CLEAR'});
  let enter, release, held=false;
  const entered=new Promise(resolve=>{enter=resolve;});
  const resumed=new Promise(resolve=>{release=resolve;});
  const real=db.loadDoc;
  t.mock.method(db,'loadDoc',async(ns,k)=>{
    const doc=await real(ns,k);
    if(ns==='job' && k===key && !held) {
      held=true;
      enter();
      await resumed;
    }
    return doc;
  });
  const inflight=stream(app,id,u);
  await entered;
  try {
    assert.equal((await bot._t.clearEpisode(id)).corrected,1);
  } finally { release(); }
  const response=await inflight;
  assert.match(response.headers['Content-Disposition'],/Trans-Wait-ARA/);
  assert.doesNotMatch(response.body,/STALE_BEFORE_CLEAR/);
  assert.equal(await db.loadDoc('job',key),null);
});

test('an old batch ZIP still downloads a legacy result that remains stored after /clear', async t=>{
  const id='tt8001110:2:7', u=url('clear-batch-archive'), old='نتيجة قديمة للمقارنة';
  const {calls}=rig(t);
  const key=legacyKey(id,'srt',u);
  await db.saveDoc('job',key,{content:old});
  assert.equal((await bot._t.clearEpisode(id)).failed,0);
  assert.ok(await db.araClearGeneration(id));
  assert.equal((await db.loadDoc('job',key)).content,old);
  assert.equal(await db.loadDoc('job',jobKey(id,'srt',2)),null);

  const {packs,downloads}=require('../../telegram/tglibrary');
  const Zip=require('adm-zip');
  let menu, archive;
  packs.init({slugTitle:downloads.slugTitle,fileNameOf:downloads.fileNameOf,
    trackKey:(label,target,n)=>jobKey(target,label.slice(4).toLowerCase(),n),
    legacyKey:(label,target,source)=>legacyKey(target,label.slice(4).toLowerCase(),source),
    tg:async (_,body)=>{menu=body;return {message_id:51};},answerCb:async()=>{},logErr:()=>{},
    sendDoc:async (_,filename,data)=>{archive={filename,contents:new Zip(data).getEntries().map(e=>e.getData().toString())};}});
  const chat=42;
  async function click(label,next) {
    const button=menu.reply_markup.inline_keyboard.flat().find(b=>b.text.includes(label));
    assert.ok(button,label);
    await packs.callback({data:button.callback_data,message:{chat:{id:chat}}});
    await until(()=>menu?.text.includes(next));
    await new Promise(setImmediate);
  }
  await packs.startBatchDownload(chat,{ai:false,title:'Fixture',startId:id,ext:'srt',track:2,eps:[
    {kind:'ep',id,url:u,season:2,ep:7,track:2,site:'subdl',result:{kind:'done',targetId:id}}
  ]});
  await click('بالأسماء الأصلية','تغطية الملفات');
  const download=menu.reply_markup.inline_keyboard.flat().find(b=>b.text.includes('نزّل ZIP'));
  assert.ok(download,'a stored legacy result should make the old batch downloadable');
  await packs.callback({data:download.callback_data,message:{chat:{id:chat}}});
  await until(()=>archive);
  assert.deepEqual(archive.contents,[old]);
  assert.deepEqual(calls,[]);
});
