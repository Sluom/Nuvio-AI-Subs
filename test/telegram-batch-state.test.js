'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { database: db, settings } = require('../core/core');
const { createBatchState, pathRef, pathFor, LEASE_MS } = require('../telegram/batch-state');
const axios = require('axios');
const aiJobs = require('../core/ai-jobs');

const chat = { id: 12345 }, C = String(chat.id);
const RAW = JSON.stringify({ model: 'gemini-3.1-flash-lite', keys: ['fixture-secret-key'] });
const MODEL = 'gemini-3.5-flash-lite';
const ID = 'tt9812345';
const id = i => ID + ':1:' + i;
const immediate = () => new Promise(setImmediate);
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    const result = fn();
    if (result) return result;
    await immediate();
  }
  assert.fail('timed out waiting for the batch checkpoint');
}
const clone = x => structuredClone(x);

function mockCollection() {
  const rows = new Map();
  const lookup = (d, k) => k.split('.').reduce((x, part) => x?.[part], d);
  const matches = (d, filter) => Object.entries(filter).every(([k, want]) => {
    if (k === '$or') return want.some(f => matches(d, f));
    const got = lookup(d, k);
    if (want && typeof want === 'object') return Object.entries(want).every(([op, v]) => {
      switch (op) {
        case '$gt': return got > v;
        case '$lte': return got <= v;
        case '$exists': return (got !== undefined) === v;
        case '$ne': return got !== v;
        default: throw new Error('unexpected filter: ' + op);
      }
    });
    return got === want;
  });
  function update(filter, change, options) {
    let row = [...rows.values()].find(d => matches(d, filter));
    if (!row && !options?.upsert) return { row: null, matchedCount: 0, modifiedCount: 0 };
    if (!row && rows.has(filter._id)) throw Object.assign(new Error('duplicate _id'), { code: 11000 });
    const existed = !!row;
    row = row || { _id: filter._id };
    const before = JSON.stringify(row);
    for (const k of Object.keys(change.$unset || {})) delete row[k];
    Object.assign(row, clone(change.$set || {}));
    rows.set(row._id, row);
    return { row: clone(row), matchedCount: Number(existed), upsertedCount: Number(!existed), modifiedCount: Number(JSON.stringify(row) !== before) };
  }
  const coll = {
    rows,
    async findOne(filter) { return clone([...rows.values()].find(r => matches(r, filter)) || null); },
    find(filter) { return { toArray: async () => clone([...rows.values()].filter(r => matches(r, filter))) }; },
    async findOneAndUpdate(filter, change, options) { return update(filter, change, options).row; },
    async updateOne(filter, change, options) { return update(filter, change, options); },
    async deleteOne(filter) {
      const entry = [...rows].find(([,r]) => matches(r, filter));
      return { deletedCount: Number(!!entry && rows.delete(entry[0])) };
    }
  };
  return coll;
}

function stream(ext, ai, number, i, raw = RAW) {
  return pathFor('stream-' + (ai ? 'ai' : 'ara') + '.' + ext + '?id=' + id(i)
    + '&track=' + number + '&url=' + encodeURIComponent('https://subs.invalid/' + id(i) + '.' + ext), raw);
}

function fixture(t, { ext = 'srt', ai = false, isReady = true } = {}) {
  const oldChat = process.env.TELEGRAM_CHAT_ID;
  process.env.TELEGRAM_CHAT_ID = C;
  t.after(() => { if (oldChat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = oldChat; });
  const file = require.resolve('../telegram/tgbot');
  const fresh = ({ fromDb = false } = {}) => {
    delete require.cache[file];
    const bot = require(file);
    if (!fromDb) bot.noteContext({ params: { config: RAW }, headers: { host: 'fixture.test' } });
    return bot._t;
  };
  const collection = mockCollection();
  const flags = { persistent_batches: true, show_ai_always: true };
  t.mock.method(db, 'getPrimaryDb', async () => ({ collection: name => (assert.equal(name, 'telegramBatches'), collection) }));
  t.mock.method(db, 'loadDoc', async (ns, key) => ns === 'tgctx' && key === 'ctx'
    ? { rawConfig: RAW, host: 'fixture.test', proto: 'https' } : ns === 'job' && isReady ? { content: 'cached subtitle' } : null);
  t.mock.method(db, 'aiJobsByEpisode', async () => []);
  t.mock.method(db, 'deleteDoc', async () => 1);
  t.mock.method(db, 'saveDoc', async () => true);
  t.mock.method(settings, 'get', k => flags[k]);
  t.mock.method(settings, 'set', async (k,v) => (flags[k] = v, { ok:true, saved:true }));
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: Date.parse('2026-12-11T00:00:00Z') });
  const track = ai && ext === 'ass' ? 7 : 1;
  const launched = [], telegram = [];
  let launchBehavior, onList;
  const path = (i, raw) => stream(ext, ai, track, i, raw);
  t.mock.method(axios, 'get', async url => {
    const u = new URL(url);
    if (u.pathname.includes('/stream-')) {
      launched.push(u);
      return launchBehavior ? await launchBehavior(u) : { status: 200, headers: { 'content-disposition': 'attachment; filename=Trans-Track-1.' + ext }, data: 'fixture' };
    }
    if (u.pathname.includes('/subtitles/')) {
      if (onList) await onList(u);
      const i = Number(/:(\d+)\.json$/.exec(u.pathname)[1]);
      const raw = decodeURIComponent(u.pathname.split('/')[1]);
      return { status: 200, data: { subtitles: [{ url: 'https://fixture.test' + path(i, raw), site: 'subdl' }] } };
    }
    return { data: { meta: { name: 'Fixture', videos: [1,2,3,4].map(episode => ({ season: 1, episode })) } } };
  });
  t.mock.method(axios, 'post', async (url, data) => {
    telegram.push({ method: url.slice(url.lastIndexOf('/') + 1), ...data });
    return { data: { ok: true, result: { message_id: 100 + telegram.length } } };
  });
  const doc = () => collection.rows.get('active:' + C);
  const notices = () => telegram.filter(m => m.reply_markup?.inline_keyboard?.flat().some(b => b.callback_data?.startsWith('bs:')));
  const callback = (bot, data, currentChat = chat) => bot.handleUpdate({callback_query: {id:'cb',data,message:{chat:currentChat,message_id:5}}});
  const start = async (bot, count = 4) => bot.startBatch({ chat, messageId: 5, title: 'Fixture', head: ['Fixture'], targetId: id(1),
    track: { ext, ai, track, path: path(1), site:'subdl' }, count, allMode: 'series',
    remainingIds: Array.from({length:count},(_,i)=>id(i+1)), model: MODEL, gapMs: 600_000 });
  return { fresh, start, callback, notices, doc, launched, telegram, flags, collection, track, path,
    setLaunch: fn => { launchBehavior = fn; }, setList: fn => { onList = fn; }, advance: n => t.mock.timers.setTime(Date.now()+n) };
}

test('Mongo lease is exclusive even across instances, and stale owners cannot checkpoint or finish', async () => {
  let now = 1000;
  const collection = mockCollection();
  const store = { getPrimaryDb: async () => ({ collection: () => collection }) };
  const one = createBatchState(store, C, () => now), two = createBatchState(store, C, () => now);
  const run = { key: 'bc123456', batch: { started: 1 } };
  const starts = await Promise.all([one.claim(run), two.claim(run)]);
  assert.equal(starts.filter(Boolean).length, 1);
  const old = starts.find(Boolean);
  assert.equal(await two.claim(null, run.key), null);
  now += LEASE_MS + 1;
  const resumes = await Promise.all([one.claim(null, run.key), two.claim(null, run.key)]);
  assert.equal(resumes.filter(Boolean).length, 1);
  const current = resumes.find(Boolean);
  await assert.rejects(one.save(old.owner, run), /lease lost/);
  await assert.rejects(one.finish(old.owner), /lease lost/);
  await two.requestStop(run.key);
  assert.equal(await two.save(current.owner), true);
  await two.finish(current.owner);
  assert.equal(await two.claim(null, run.key), null);
});

test('saved path references do not include the add-on configuration or its keys', () => {
  const p = stream('ass', true, 7, 1);
  const ref = pathRef(p);
  assert.match(ref, /^stream-ai\.ass\?/);
  assert.doesNotMatch(ref, /fixture-secret-key/);
  assert.equal(pathFor(ref, RAW), p);
  assert.equal(pathFor('https://other.invalid/stream-ai.ass?id=12', RAW), '');
});

for (const [ai, ext] of [[false,'srt'],[false,'ass'],[true,'srt'],[true,'ass']]) {
  test((ai ? 'AI ' : 'ARA ') + ext.toUpperCase() + ': overlapping processes, two Deploys, long wait, original button and model', async t => {
    const f = fixture(t,{ai,ext});
    const old = f.fresh();
    await f.start(old);
    await until(()=>f.doc()?.state?.batch.started===1);
    assert.equal(f.launched.length,1);
    const runKey = f.doc().state.key;
    const booted = f.fresh();
    await booted.recoverBatches();
    await f.callback(booted,'bs:'+runKey);
    await f.start(booted);
    assert.equal(f.notices().length,0);
    assert.equal(f.launched.length,1);
    f.advance(365*86400000);
    await booted.recoverBatches();
    const restarted = f.fresh();
    await restarted.recoverBatches();
    assert.equal(f.notices().length,1);
    assert.equal(f.launched.length,1);
    assert.match(JSON.stringify(f.notices()[0]), /أُرسلت 1\/4/);
    assert.doesNotMatch(JSON.stringify([...f.collection.rows.values()]), /fixture-secret-key/);
    await f.callback(restarted,'bs:'+runKey,{id:321});
    assert.equal(f.launched.length,1);
    await Promise.all([f.callback(booted,'bs:'+runKey),f.callback(restarted,'bs:'+runKey),f.callback(restarted,'bs:'+runKey)]);
    // Let the next-episode gap fire, including the stale process's timer.
    t.mock.timers.tick(5);
    await until(()=>f.doc()?.state?.batch.started===2);
    assert.deepEqual(f.launched.map(u=>u.searchParams.get('id')),[id(1),id(2)]);
    assert.deepEqual(f.launched.map(u=>Number(u.searchParams.get('track'))),[f.track,f.track]);
    assert.ok(f.launched.every(u=>JSON.parse(decodeURIComponent(u.pathname.split('/')[1])).batchCorrectorModel===MODEL));
    assert.equal(f.telegram.filter(e=>e.method==='sendMessage' && /استؤنفت الدفعة بنجاح/.test(e.text)).length,1);
    await (booted.isBatchActive() ? booted : restarted).stopBatch(chat.id);
    await until(()=>!f.doc()?.state);
    assert.equal(f.launched.length,2);
    await f.callback(f.fresh(),'bs:'+runKey);
    assert.equal(f.launched.length,2);
  });
}

test('setting defaults on and can be disabled and reenabled through Telegram without automatically dispatching', async t => {
  assert.equal(settings.get('persistent_batches'), true);
  const f = fixture(t);
  const a = f.fresh();
  await f.start(a);
  await until(()=>f.doc()?.state?.batch.started===1);
  const k=f.doc().state.key;
  f.advance(LEASE_MS+1);
  const b=f.fresh();
  await f.callback(b,'st:b');
  assert.equal(f.flags.persistent_batches,false);
  await b.recoverBatches();
  await f.callback(b,'bs:'+k);
  assert.equal(f.notices().length,0);
  assert.equal(f.launched.length,1);
  await f.callback(b,'st:b');
  await until(()=>f.notices().length===1);
  assert.equal(f.launched.length,1);
  await b.stopBatch(chat.id);
  await until(()=>!f.doc()?.state);
  assert.equal(f.launched.length,1);
});

test('disabled option preserves volatile batch execution without persistent rows', async t => {
  const f=fixture(t);
  f.flags.persistent_batches=false;
  const a=f.fresh();
  await f.start(a,1);
  await until(()=>f.launched.length===1 && !a.isBatchActive());
  assert.equal(f.collection.rows.size,0);
});

test('a different live instance can send /stop to the owner and prevent the next dispatch', async t => {
  const f=fixture(t);
  const a=f.fresh(), b=f.fresh();
  await f.start(a);
  await until(()=>f.doc()?.state?.batch.started===1);
  await b.stopBatch(chat.id);
  assert.equal(f.doc().stopRequested,true);
  t.mock.timers.tick(3001);
  await until(()=>!f.doc()?.state);
  assert.equal(f.launched.length,1);
});

test('existing report download button works after multiple new bot instances', async t => {
  const f=fixture(t);
  const a=f.fresh();
  await f.start(a,1);
  const report = await until(()=>[...f.collection.rows.values()].find(x=>x.report?.done)?.report);
  assert.equal(report.eps.length,1);
  assert.equal(report.eps[0].id,id(1));
  assert.doesNotMatch(JSON.stringify(report),/fixture-secret-key/);
  const pack=require('../telegram/tglibrary').downloads.pack;
  let used;
  t.mock.method(pack,'startBatchDownload',async (chatId, rep)=>{ used={chatId,rep}; });
  const b=f.fresh();
  await b.recoverBatches();
  await f.callback(f.fresh(),'bz:'+report.key);
  assert.equal(used?.chatId,chat.id);
  assert.equal(used.rep.eps[0].id,id(1));
  assert.equal(f.launched.length,1);
});

test('retry-failed batch retains the retry cursor and excludes ready and skipped episodes across Deploy', async t => {
  const f=fixture(t,{ai:true,ext:'ass'});
  const n=f.track;
  const initial = f.fresh();
  const key = 'bbaabbcc';
  const eps=[1,2,3,4].map(i=>({ kind:i===3?'skip':'ep', id:id(i), ep:i, season:1, storageId:id(i), track:n,
    aiKey:aiJobs.fromPath(f.path(i)).key, path:'/'+pathRef(f.path(i)), res: true,
    result:{kind:i===1?'done':'partial',targetId:id(i)}, ...(i===3?{why:'list'}:{}) }));
  const store=createBatchState(db,C);
  await store.saveReport({ key, chat, ai:true, ext:'ass', track:n, title:'Fixture', head:['Fixture'], model:MODEL, startedAt:Date.now(),
    gapMs:600000, count:4, startId:id(1), text:'report', entities:[], final:'done', ended:true, done:true, retrying:false, eps });
  await f.callback(initial,'bq:'+key);
  await until(()=>f.doc()?.state?.batch.offset===1);
  assert.equal(f.doc().state.kind,'retry');
  assert.deepEqual(f.launched.map(u=>u.searchParams.get('id')),[id(2)]);
  const resumed=f.fresh();
  f.advance(7*86400000);
  await resumed.recoverBatches();
  assert.equal(f.notices().length,1);
  assert.match(f.notices()[0].text,/إعادة المتعثرة/);
  assert.equal(f.launched.length,1);
  await f.callback(resumed,'bs:'+f.doc().state.key);
  t.mock.timers.tick(5);
  await until(()=>f.collection.rows.get('report:'+C+':'+key)?.report.done &&
    f.collection.rows.get('report:'+C+':'+key)?.report.retryRun);
  assert.deepEqual(f.launched.map(u=>u.searchParams.get('id')),[id(2),id(4)]);
  assert.deepEqual(f.collection.rows.get('report:'+C+':'+key).report.retryRun.indexes,[1,3]);
});

test('finished episodes are reconciled from the existing cache, without a stream launch', async t => {
  const f=fixture(t,{isReady:true});
  f.setLaunch(()=>({ status:200,data:'قيد التنفيذ' }));
  const a=f.fresh();
  await f.start(a);
  await until(()=>f.doc()?.state?.batch.started===1 && f.doc().state.report.eps[0].res===true);
  f.advance(7*86400000);
  const b=f.fresh();
  await f.callback(b,'bs:'+f.doc().state.key);
  await until(()=>f.doc()?.state?.report.eps[0]?.result?.kind==='done');
  await immediate();
  t.mock.timers.tick(5);
  await until(()=>f.doc()?.state?.batch.started===2);
  assert.deepEqual(f.launched.map(u=>u.searchParams.get('id')),[id(1),id(2)]);
  assert.equal(f.doc().state.report.eps[0].result.kind,'done');
  await b.stopBatch(chat.id);
  await until(()=>!f.doc()?.state);
});

test('interruption before acknowledgment resumes that episode from its saved result', async t => {
  const f=fixture(t,{isReady:true});
  f.setLaunch(()=>new Promise(()=>{}));
  const a=f.fresh();
  await f.start(a,1);
  await until(()=>f.doc()?.state?.batch.pending && f.launched.length===1);
  f.advance(7*86400000);
  const b=f.fresh();
  await f.callback(b,'bs:'+f.doc().state.key);
  await until(()=>!f.doc()?.state);
  assert.deepEqual(f.launched.map(u=>u.searchParams.get('id')),[id(1)]);
  const rep=await until(()=>[...f.collection.rows.values()].find(x=>x.report?.done)?.report);
  assert.equal(rep.eps[0].result.kind,'done');
});

test('episode ticket prevents concurrent dispatch when a new process takes the expired batch lease', async () => {
  let now = 1000;
  const collection = mockCollection();
  const store = { getPrimaryDb: async () => ({ collection: () => collection }) };
  const a = createBatchState(store, C, () => now), b = createBatchState(store, C, () => now);
  const run = { key: 'bc123456', batch: { started: 1, model: 'gemini-3.8-flash' } };
  const first = await a.claim(run);
  const job = await a.holdEpisode('ARA-SRT_tt9812345:1:1_track1');
  assert.ok(job);
  try {
    assert.equal((await a.dispatchState(first.owner)).model, 'gemini-3.8-flash');
    now += LEASE_MS / 2;
    assert.equal(await job.alive(), true);
    now += LEASE_MS / 2 + 1;
    const resumed = await b.claim(null, run.key);
    assert.equal(await a.dispatchState(first.owner), null);
    assert.equal((await b.dispatchState(resumed.owner)).model, 'gemini-3.8-flash');
    assert.equal(await b.holdEpisode('ARA-SRT_tt9812345:1:1_track1'), null);
    const other = await b.holdEpisode('ASS_tt9812345:1:1_ai');
    assert.ok(other);
    await other.release();
    await job.release();
    const recovered = await b.holdEpisode('ARA-SRT_tt9812345:1:1_track1');
    assert.ok(recovered);
    await recovered.release();
  } finally { await job.release(); }
});

test('actual AI and ARA stream routes reject stale batch ownership and do not start a second job for a live ticket', async t => {
  const f = fixture(t, {isReady:false});
  const botFile = require.resolve('../telegram/tgbot');
  f.fresh();
  const bot = require(botFile);
  const exp = require('express');
  t.mock.method(exp.application,'listen',()=>({ close() {} }));
  const app = require('../index');
  const store = createBatchState(db,C);
  const claim = await store.claim({ key:'abcd1234', batch:{ started:0 } });
  t.mock.method(db,'araClearGeneration',async()=>null);
  let dbReads=0;
  t.mock.method(db,'loadDoc',async()=>{ dbReads++; return null; });
  const heldKeys=[];
  t.mock.method(bot,'holdBatchEpisode',async key=>{ heldKeys.push(key); return null; });
  for (const [kind, ext, n] of [['ara','srt',1],['ara','ass',1],['ai','srt',1],['ai','ass',7]]) {
    const path='/stream-'+kind+'.'+ext;
    const handle=app._router.stack.find(x=>[x.route?.path].flat().includes(path)).route.stack[0].handle;
    const request=owner=>{
      const res={headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},send(s){this.body=s;return this;}};
      const query={id:id(1),url:'https://dl.subdl.com/test.'+ext,track:String(n),nopf:'1'};
      const req={ method:'GET', query, params:{config:RAW}, headers:{'x-nuvio-batch-lease':owner}, socket:{remoteAddress:'127.0.0.1'} };
      return handle(req,res).then(()=>res);
    };
    const stale=await request('stale');
    assert.equal(stale.code,409);
    assert.equal(stale.headers['x-nuvio-batch-paused'],'1');
    const busy=await request(claim.owner);
    assert.match(busy.headers['Content-Disposition'],/Trans-Wait/);
  }
  assert.equal(new Set(heldKeys).size,4);
  assert.equal(dbReads,0);
});

test('ARA failed-only retry interrupted during dispatch preserves the selected path and does not clear it twice', async t => {
  const f=fixture(t,{ai:false,ext:'ass'});
  f.setLaunch(()=>new Promise(()=>{}));
  const first=f.fresh();
  const key='b00bf00d';
  const store=createBatchState(db,C);
  await store.saveReport({ key,chat,ai:false,ext:'ass',track:1,title:'Fixture',head:['Fixture'],model:MODEL,startedAt:Date.now(),
    gapMs:600000,count:1,startId:id(1),text:'report',entities:[],final:'finished',ended:true,done:true,retrying:false,
    eps:[{kind:'ep',id:id(1),season:1,ep:1,storageId:id(1),track:1,path:'/'+pathRef(f.path(1)),res:true,result:{kind:'partial',targetId:id(1)}}] });
  await f.callback(first,'bq:'+key);
  await until(()=>f.doc()?.state?.batch.pending && f.launched.length===1);
  assert.equal(db.deleteDoc.mock.callCount(),1);
  f.advance(LEASE_MS+1);
  const next=f.fresh();
  await f.callback(next,'bs:'+f.doc().state.key);
  await until(()=>!f.doc()?.state);
  assert.equal(db.deleteDoc.mock.callCount(),1);
  assert.equal(f.launched.length,1);
  await until(()=>f.collection.rows.get('report:'+C+':'+key)?.report.done);
  assert.equal(f.collection.rows.get('report:'+C+':'+key).report.eps[0].result.kind,'done');
});

test('an unfinished report is reconciled from saved results without pressing resume or relaunching an episode', async t=>{
  const f=fixture(t,{isReady:true});
  f.setLaunch(()=>({status:200,data:'قيد التنفيذ'}));
  const a=f.fresh();
  await f.start(a,1);
  const pending=await until(()=>[...f.collection.rows.values()].find(r=>r.pending && r.report));
  assert.equal(pending.report.done,false);
  const b=f.fresh();
  await b.recoverBatches();
  const archived=await until(()=>f.collection.rows.get(pending._id)?.report.done && f.collection.rows.get(pending._id).report);
  assert.equal(archived.eps[0].result.kind,'done');
  assert.equal(f.notices().length,0);
  assert.equal(f.launched.length,1);
});

test('restart notice is retried after an unacknowledged send, but not after confirmation', async () => {
  let now=0;
  const collection=mockCollection();
  const db={getPrimaryDb:async()=>({collection:()=>collection})};
  const a=createBatchState(db,C,()=>now), b=createBatchState(db,C,()=>now);
  await a.claim({key:'12344321',batch:{started:1}});
  now += LEASE_MS+1;
  const row=await a.read();
  const first=await a.takeNotice(row);
  assert.ok(first);
  assert.equal(await b.takeNotice(row),null);
  now += LEASE_MS+1;
  const second=await b.takeNotice(row);
  assert.ok(second);
  assert.notEqual(second,first);
  await a.releaseNotice(row,first);
  await b.confirmNotice(row,second);
  now += 365*86400000;
  assert.equal(await a.takeNotice(row),null);
  assert.ok(await a.claim(null,row.state.key));
});

test('an ARA retry interrupted before selecting a stream keeps its old result and launches only once', async t => {
  const f=fixture(t,{ai:false,ext:'srt',isReady:false});
  f.setList(()=>new Promise(()=>{}));
  const a=f.fresh(), key='face0101', store=createBatchState(db,C);
  await store.saveReport({key,chat,ai:false,ext:'srt',track:1,title:'Fixture',head:['Fixture'],model:MODEL,startedAt:Date.now(),
    gapMs:600000,count:1,startId:id(1),text:'report',entities:[],final:'finished',ended:true,done:true,retrying:false,
    eps:[{kind:'ep',id:id(1),season:1,ep:1,storageId:id(1),track:1,path:'/'+pathRef(f.path(1)),res:true,
      result:{kind:'partial',targetId:id(1)}}]});
  await f.callback(a,'bq:'+key);
  await until(()=>db.deleteDoc.mock.callCount()===1);
  assert.equal(f.doc().state.batch.pending,null);
  assert.equal(f.doc().state.report.eps[0].result.kind,'partial');
  assert.equal(f.launched.length,0);
  f.advance(LEASE_MS+1);
  f.setList(null);
  await f.callback(f.fresh(),'bs:'+f.doc().state.key);
  await until(()=>!f.doc()?.state);
  assert.deepEqual(f.launched.map(u=>u.searchParams.get('id')),[id(1)]);
});

test('completing a report releases the report lock so an immediate failed-only retry can publish its update', async () => {
  const c=mockCollection();
  const db={getPrimaryDb:async()=>({collection:()=>c})};
  const a=createBatchState(db,C,()=>1_000), b=createBatchState(db,C,()=>1_001);
  const report={key:'bca12344'};
  const initial = await a.saveReport({...report,done:false});
  const owned = await a.claimReport(report.key, initial);
  assert.ok(owned);
  assert.equal(await b.claimReport(report.key, owned),null);
  const done = await a.saveReport({...report,done:true}, owned, true);
  const retry = await b.saveReport({...report,done:false}, done);
  assert.ok(await b.claimReport(report.key, retry));
});


for (const [ai,ext] of [[false,'srt'],[false,'ass'],[true,'srt'],[true,'ass']]) {
  const label=(ai?'AI ':'ARA ')+ext.toUpperCase();
  test(label+': expired finalizer and stale observer cannot overwrite a recovered report', async () => {
    const c=mockCollection();
    let now=1000;
    const db={getPrimaryDb:async()=>({collection:()=>c})};
    const a=createBatchState(db,C,()=>now), b=createBatchState(db,C,()=>now);
    const rep={key:'bace4321',ai,ext,done:false,text:'pending'};
    // Reports written by the previous version lack a revision.
    const key='report:'+C+':'+rep.key;
    c.rows.set(key,{_id:key,chat:C,pending:true,report:rep});
    const older=await a.loadReport(rep.key);
    assert.equal(older.reportVersion,'');
    const first=await a.claimReport(rep.key,older.reportVersion);
    assert.ok(first);
    assert.equal(await a.reportOwned(rep.key,first),true);
    now+=LEASE_MS+1;
    const stale={...rep,done:true,text:'outdated'};
    const lost={code:'REPORT_OWNERSHIP_LOST'};
    await assert.rejects(a.saveReport(stale,first,true),lost);
    assert.equal(await a.reportOwned(rep.key,first),false);
    const pending=(await b.pendingReports())[0].report;
    const second=await b.claimReport(rep.key,pending.reportVersion);
    assert.ok(second);
    assert.notEqual(first,second);
    const newest={...rep,done:true,text:'recovered'};
    const final=await b.saveReport(newest,second,true);
    for (const args of [[first,true],[older.reportVersion,false],[]]) {
      await assert.rejects(a.saveReport(stale,...args),lost);
    }
    assert.deepEqual(await b.loadReport(rep.key),{...newest,reportVersion:final});
    assert.equal(c.rows.get(key).reportUntil,undefined);
  });

  test(label+': retry from a saved report with persistence off loads the existing config after restart', async t => {
    const f=fixture(t,{ai,ext,isReady:false});
    f.flags.persistent_batches=false;
    const bot=f.fresh({fromDb:true});
    await immediate();
    assert.deepEqual(bot.getCtx() && JSON.parse(bot.getCtx().rawConfig).keys,['fixture-secret-key']);
    const key='feed7890', rawPath=f.path(1);
    const store=createBatchState(db,C);
    await store.saveReport({ key,chat,ai,ext,track:f.track,title:'Fixture',head:['Fixture'],model:MODEL,startedAt:Date.now(),
      gapMs:600000,count:1,startId:id(1),text:'report',entities:[],final:'finished',ended:true,done:true,retrying:false,
      eps:[{kind:'ep',id:id(1),season:1,ep:1,storageId:id(1),track:f.track,path:'/'+pathRef(rawPath),res:true,
        ...(ai?{aiKey:aiJobs.fromPath(rawPath).key}:{}),result:{kind:'partial',targetId:id(1)}}] });
    await f.callback(bot,'bq:'+key);
    const launched=await until(()=>f.launched[0]);
    const cfg=JSON.parse(decodeURIComponent(launched.pathname.split('/')[1]));
    assert.deepEqual(cfg.keys,['fixture-secret-key']);
    assert.equal(cfg.batchCorrectorModel,MODEL);
    assert.equal(launched.searchParams.get('id'),id(1));
    assert.equal(launched.searchParams.get('track'),String(f.track));
    assert.equal(launched.searchParams.get('nopf'),'1');
    assert.equal(launched.searchParams.get('airetry'),ai?'1':null);
    assert.equal(f.doc(),undefined);
    const updated=await until(()=>f.collection.rows.get('report:'+C+':'+key)?.report.retryRun &&
      f.collection.rows.get('report:'+C+':'+key)?.report.done);
    assert.equal(updated,true);
    assert.doesNotMatch(JSON.stringify([...f.collection.rows.values()]),/fixture-secret-key/);
  });
}


test('a delayed bot finalizer cannot persist its report after another bot has completed it', async t => {
  const f=fixture(t,{ai:true,ext:'ass'});
  const key='ae001133', rowKey='report:'+C+':'+key;
  const a=f.fresh(), b=f.fresh();
  const store=createBatchState(db,C);
  await store.saveReport({ key,chat,ai:true,ext:'ass',track:f.track,title:'Fixture',head:['Fixture'],
    startedAt:Date.now(),startId:id(1),done:false,ended:true,msg:{message_id:55},
    eps:[{kind:'ep',id:id(1),season:1,ep:1,res:false}] });
  const update=f.collection.updateOne.bind(f.collection);
  let resumeOldWrite;
  t.mock.method(f.collection,'updateOne',async (filter,edit,options)=>{
    if (!resumeOldWrite && filter._id===rowKey && edit.$set?.report?.done) {
      await new Promise(resolve=>{resumeOldWrite=resolve;});
    }
    return update(filter,edit,options);
  });
  const old=a.recoverBatches();
  await until(()=>resumeOldWrite);
  f.advance(LEASE_MS+1);
  await b.recoverBatches();
  const newest=await store.loadReport(key);
  assert.equal(newest.done,true);
  resumeOldWrite();
  await old;
  assert.deepEqual(await store.loadReport(key),newest);
  assert.equal(f.launched.length,0);
});
