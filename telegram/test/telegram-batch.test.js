'use strict';

const { describe } = require('node:test');

describe('telegram-batch-state.test.js', () => {
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { database: db, settings } = require('../../core/core');
const { createBatchState, pathRef, pathFor, LEASE_MS } = require('../telegram-support').batchState;
const axios = require('axios');
const aiJobs = require('../../core/core-support').aiJobs;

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
  const file = require.resolve('../../telegram/tgbot');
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

test('a stored legacy false is ignored by the settings loader and is not writable', async t => {
  const loads = t.mock.method(db, 'loadDoc', async () => ({ persistent_batches: false }));
  const writes = t.mock.method(db, 'saveDoc', async () => true);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  assert.equal(await settings.load(), true);
  assert.ok(loads.mock.calls.some(({ arguments: args }) => args[0] === 'cfg' && args[1] === 'settings'));
  assert.equal(settings.get('persistent_batches'), undefined);
  assert.equal((await settings.set('persistent_batches', false)).ok, false);
  assert.equal(writes.mock.callCount(), 0);
});

test('Telegram no longer shows or toggles batch persistence, including from an old button', async t => {
  const f = fixture(t);
  const a = f.fresh();
  await f.start(a);
  await until(()=>f.doc()?.state?.batch.started===1);
  const state = clone(f.doc());
  assert.doesNotMatch(a.settingsText(), /حفظ الدفعات/);
  assert.ok(!a.settingsKeyboard().inline_keyboard.flat().some(b=>b.callback_data==='st:b' || /حفظ الدفعات/.test(b.text)));
  await f.callback(a,'st:b');
  assert.equal(settings.set.mock.callCount(),0);
  assert.ok(f.telegram.some(m=>m.method==='answerCallbackQuery' && m.callback_query_id==='cb'));
  assert.deepEqual(f.doc(),state);
  await a.stopBatch(chat.id);
  await until(()=>!f.doc()?.state);
});

test('Telegram settings put resets above the correct slots and give search models a read-only heading', async t => {
  const f = fixture(t);
  const bot = f.fresh();
  f.flags.search_model = 'gemini-3.5-flash-lite';
  const rows = bot.settingsKeyboard().inline_keyboard;
  assert.deepEqual(rows.map(row=>row.map(b=>b.callback_data)), [
    ['st:sd'], ['st:s:0','st:s:1','st:s:2','st:s:3'],
    ['st:rd'], ['st:r:0','st:r:1','st:r:2','st:r:3'],
    ['st:mh'], ['st:m:0','st:m:1'], ['st:m:2','st:m:3'],
    ['st:cmh'], ['st:cm:0','st:cm:1'], ['st:cm:2','st:cm:3'], ['st:a']
  ]);
  assert.ok(rows.slice(0,2).flat().every(b=>b.style==='danger'));
  assert.ok(rows.slice(2,4).flat().every(b=>b.style==='success'));
  assert.equal(rows[10][0].style,'primary');
  assert.deepEqual(rows[4],[{text:'🔍 موديل البحث',callback_data:'st:mh'}]);
  assert.equal(rows[5][0].text,'✅ 3.5 lite');
  const clear = t.mock.method(settings,'clear',async () => ({ok:true,saved:true}));
  const events = f.telegram.length;
  await f.callback(bot,'st:mh');
  assert.deepEqual(f.telegram.slice(events), [{
    method:'answerCallbackQuery',callback_query_id:'cb',text:'اختر موديل البحث من الأزرار تحته.'
  }]);
  assert.equal(settings.set.mock.callCount(),0);
  assert.equal(clear.mock.callCount(),0);
  await f.callback(bot,'st:sd');
  await f.callback(bot,'st:rd');
  assert.deepEqual(clear.mock.calls.map(c=>c.arguments),[['ass_slots'],['srt_slots']]);
  await f.callback(bot,'st:m:2');
  assert.equal(f.flags.search_model,'gemini-3.1-flash-lite');
});

test('legacy false cannot stop a new checkpoint, recovery notice or manual resume after restart', async t => {
  const f=fixture(t);
  f.flags.persistent_batches=false;
  const a=f.fresh();
  await f.start(a);
  await until(()=>f.doc()?.state?.batch.started===1);
  const k=f.doc().state.key;
  f.advance(LEASE_MS+600001);
  const b=f.fresh({fromDb:true});
  await b.recoverBatches();
  assert.equal(f.notices().length,1);
  assert.equal(f.launched.length,1);
  assert.equal(f.doc().state.key,k);
  await f.callback(b,'bs:'+k);
  assert.equal(f.flags.persistent_batches,false);
  assert.ok(f.telegram.some(m=>/استؤنفت الدفعة بنجاح/.test(m.text||'')));
  assert.equal(f.doc().state.key,k);
  await immediate();
  t.mock.timers.tick(5);
  await until(()=>f.doc()?.state?.batch.started===2);
  assert.deepEqual(f.launched.map(u=>u.searchParams.get('id')),[id(1),id(2)]);
  await b.stopBatch(chat.id);
  await until(()=>!f.doc()?.state);
  assert.equal(f.launched.length,2);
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
  const pack=require('../../telegram/tglibrary').downloads.pack;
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
  const botFile = require.resolve('../../telegram/tgbot');
  f.fresh();
  const bot = require(botFile);
  const exp = require('express');
  t.mock.method(exp.application,'listen',()=>({ close() {} }));
  const app = require('../../index');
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

  test(label+': retry from a saved report with a legacy false setting keeps its config and persists progress', async t => {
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
    const activeAtLaunch=[];
    f.setLaunch(() => {
      activeAtLaunch.push(clone(f.doc()?.state));
      return { status: 200, headers: { 'content-disposition': 'attachment; filename=Trans-Track-1.' + ext }, data: 'fixture' };
    });
    await f.callback(bot,'bq:'+key);
    const launched=await until(()=>f.launched[0]);
    const cfg=JSON.parse(decodeURIComponent(launched.pathname.split('/')[1]));
    assert.deepEqual(cfg.keys,['fixture-secret-key']);
    assert.equal(cfg.batchCorrectorModel,MODEL);
    assert.equal(launched.searchParams.get('id'),id(1));
    assert.equal(launched.searchParams.get('track'),String(f.track));
    assert.equal(launched.searchParams.get('nopf'),'1');
    assert.equal(launched.searchParams.get('airetry'),ai?'1':null);
    assert.equal(activeAtLaunch.length,1);
    assert.equal(activeAtLaunch[0].kind,'retry');
    assert.equal(activeAtLaunch[0].report.key,key);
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
});

describe('series-batch.test.js', () => {
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { seriesPlan, nextInSeries } = require('../../telegram/tgbot')._t;

const imdb = 'tt12345';
const meta = { all: new Map([[1, 3], [2, 60], [3, 2]]), airedEpisodes: new Set(['1:1', '1:2', '1:3', '3:1']) };
for (let e = 1; e <= 60; e++) if (e !== 2) meta.airedEpisodes.add('2:' + e);

test('whole series starts at the selected episode and crosses season and catalog gaps', async () => {
  const plan = seriesPlan({ imdb, season: 1, episode: 3 }, meta);
  assert.equal(plan.count, 61);
  assert.deepEqual(plan.ids.slice(0,3), [imdb+':1:3', imdb+':2:1', imdb+':2:3']);
  assert.equal(plan.ids.at(-1), imdb+':3:1');
  assert.ok(seriesPlan({ imdb, season: 3, episode: 2 }, meta).error);
  assert.equal((await nextInSeries(plan.ids,0)).id, imdb+':2:1');
  const nx = await nextInSeries(plan.ids,0,async () => ({targetId:imdb+':2:3',skipped:1}));
  assert.deepEqual(nx.fillerIds,[imdb+':2:1']);
  assert.equal(nx.id,plan.ids[nx.consumed]);
  assert.ok((await nextInSeries(plan.ids,plan.count-1)).end);
});

test('absolute numbering stays absolute past fifty episodes', async () => {
  const plan = seriesPlan({ imdb, season: 1, episode: 4 }, meta);
  assert.equal(plan.count,60);
  assert.equal(plan.ids[0],imdb+':1:4');
  assert.equal(plan.ids.at(-1),imdb+':1:64');
  assert.equal((await nextInSeries(plan.ids,49)).id,plan.ids[50]);
  assert.ok((await nextInSeries(plan.ids,59)).end);
});
});

describe('ai-translation-scheduler.test.js', () => {
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { database: db } = require('../../core/core');
const { notify } = require('../../telegram/tgnotify');
const { shared, handleTranslationAssDetailed, handleTranslationSrtDetailed } = require('../../ai/ai');

const model = 'gemini-3.1-flash-lite';
const fallback = 'gemini-3.5-flash-lite';
const sourceText = 'הנוסע חזר הביתה';
const translated = 'عاد المسافر إلى المنزل.';
const cue = (_, id) => ({ text: sourceText, start: id * 1000, end: id * 1000 + 500 });
const srtTime = millis => new Date(millis).toISOString().slice(11,23).replace('.',',');
const idRanges = (n, from=0) => Array.from({length:n}, (_,i)=>i+from);
let fixture = 0;
const tick = async (t, ms) => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
const turn = async () => { await new Promise(setImmediate); };
const gate = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};
const http = status => Object.assign(new Error('simulated transport issue'), { response: { status } });

function setup(t, { keys: keyCount=16, cached=0, respond=call=>call.items }={}) {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:0});
  const seq = ++fixture;
  const keys = idRanges(keyCount).map(i=>'fixture-ai-scheduler-'+seq+'-'+i);
  const logs = [], calls = [], notifications = [];
  const inFlight = new Set(), busyKeys = new Set(), saved = new Map(), multiple = [];
  let max = 0, concurrency = 0;
  t.mock.method(console,'log', (...args)=>logs.push(args.join(' ')));
  t.mock.method(notify,'apiError',()=>{});
  t.mock.method(notify,'modelEvent',ev=>notifications.push(ev));
  t.mock.method(db,'loadMap',async ns=>{
    if (ns==='line') return new Map(idRanges(cached).map(id=>[id,translated]));
    return new Map();
  });
  t.mock.method(db,'loadDoc',async () => null);
  t.mock.method(db,'saveDoc',async () => true);
  t.mock.method(axios,'get',async () => ({data:{meta:{}}}));
  t.mock.method(db,'saveMap',async (ns,_key, entries)=>{
    if (ns==='line') for(const [id,text] of entries) saved.set(id,text);
    return true;
  });
  t.mock.method(axios,'post',async (url,body,conf)=>{
    const prompt = body.contents[0].parts[0].text;
    const prefix = 'Content to translate:\n';
    assert.ok(prompt.includes(prefix),'only actual translation should reach Gemini for this fixture');
    const items=JSON.parse(prompt.split(prefix).at(-1));
    const ids=items.map(x=>x.id);
    const key=conf.headers['x-goog-api-key'];
    if (ids.some(id=>inFlight.has(id)) || busyKeys.has(key)) multiple.push(ids);
    ids.forEach(id=>inFlight.add(id));
    busyKeys.add(key);
    max=Math.max(max,++concurrency);
    const call={ids,items,key,signal:conf.signal,time:Date.now(),model:url.split('/').at(-1).split(':')[0]};
    calls.push(call);
    try {
      let reply=await respond(call,calls);
      if (Array.isArray(reply)) reply=JSON.stringify(reply.map(it=>({id:it.id,text:it.text.includes('{\\i1}') ? '{\\i1}'+translated+'{\\i0}' : translated})));
      return {data:{candidates:[{content:{parts:[{text:reply}]}}]}};
    } finally {
      ids.forEach(id=>inFlight.delete(id));
      busyKeys.delete(key);
      concurrency--;
    }
  });
  t.after(()=>{ for(const k of keys){shared.keyCooldowns.delete(k);shared.deadKeys.delete(k);} });
  return {keys,logs,calls,notifications,saved,multiple,max:()=>max,
    run: (n, primary=model) => shared.translateAllCues(
      Array.from({length:n},cue),keys,primary,8,'ai-scheduler:'+seq,'','he',false,true,
      {notifyCtx:{label:'ASS',trackNum:7,targetId:'tt8800110:1:'+seq}}
    )};
}
async function settle(t,p,limit=100) {
  let done=false, value, failure;
  p.then(r=>{value=r;done=true;},e=>{failure=e;done=true;});
  await turn();
  for(let i=0;!done&&i<limit;i++) await tick(t,1000);
  if(failure)throw failure;
  assert.equal(done,true,'the scheduler must settle');
  return value;
}
const lengths = r => r.calls.map(x=>x.ids.length);
const callsFor = (r,id) => r.calls.filter(c=>c.ids.includes(id));

for (const n of [1599,1600,1601]) {
  test(`AI Gemini threshold at exactly ${n} uncached cues`,async t=>{
    const r=setup(t,{keys:4});
    const result=await settle(t,r.run(n));
    assert.equal(result.missing,0);
    assert.equal(r.saved.size,n);
    assert.ok(result.texts.every(x=>x===translated));
    const chunk=n>1600?400:120;
    assert.deepEqual(lengths(r),[...Array(Math.floor(n/chunk)).fill(chunk),n%chunk].filter(Boolean));
    assert.equal(r.logs.some(x=>x.includes('[AI long] enabled')),n>1600);
  });
}

test('a 3309-cue AI track with 1710 cached cues remains on the short scheduler',async t=>{
  const r=setup(t,{keys:4,cached:1710});
  const result=await settle(t,r.run(3309));
  assert.equal(result.missing,0);
  assert.deepEqual(lengths(r),[...Array(13).fill(120),39]);
  assert.equal(r.saved.size,1599);
  assert.ok(r.calls.every(c=>c.ids[0]>=1710));
  assert.ok(!r.logs.some(x=>x.includes('[AI long] enabled')));
});

test('a 3309-cue AI track with 1708 cached cues uses 400 only for the 1601 missing',async t=>{
  const r=setup(t,{keys:8,cached:1708});
  assert.equal((await settle(t,r.run(3309))).missing,0);
  assert.deepEqual(lengths(r),[400,400,400,400,1]);
  assert.ok(r.calls.every(c=>c.ids[0]>=1708));
  assert.equal(r.saved.size,1601);
});

test('3309 uncached cues launch eight loads then one more at 5000 ms, never eight empty workers',async t=>{
  const hold=gate();
  const r=setup(t,{respond:async call=>{await hold.promise;return call.items;}});
  const p=r.run(3309);
  await turn();
  assert.deepEqual(lengths(r),Array(8).fill(400));
  await tick(t,4999);
  assert.equal(r.calls.length,8);
  await tick(t,1);
  assert.deepEqual(lengths(r),[...Array(8).fill(400),109]);
  assert.equal(r.calls.at(-1).time,5000);
  assert.equal(new Set(r.calls.map(c=>c.key)).size,9);
  hold.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.deepEqual(r.multiple,[]);
});

test('a waiting first-wave worker borrows a ready key only when the second wave opens',async t=>{
  const first=gate(), rest=gate();
  const r=setup(t,{respond:async c=>{
    await (c.ids[0]===0?first:rest).promise;
    return c.items;
  }});
  const p=r.run(3309);
  await turn();
  assert.equal(r.calls.length,8);
  const firstKeys=r.calls.map(c=>c.key);
  for(const k of firstKeys) shared.keyCooldowns.set(k,60000);
  first.resolve();
  await turn();
  await tick(t,4999);
  assert.equal(r.calls.length,8,'a waiting worker must not borrow before wave two opens');
  await tick(t,1);
  assert.equal(r.calls.length,9,'a ready key in wave two becomes available at opening');
  assert.equal(r.calls.at(-1).time,5000);
  assert.equal(firstKeys.includes(r.calls.at(-1).key),false);
  assert.ok(!r.logs.some(x=>x.includes('[AI long wave 2/')));
  rest.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.equal(r.saved.size,3309);
  assert.deepEqual(r.multiple,[]);
});

test('a second-wave worker borrows from the first wave when its own keys cool down',async t=>{
  const first=gate(), rest=gate();
  const r=setup(t,{respond:async c=>{
    await (c.ids[0]===0?first:rest).promise;
    return c.items;
  }});
  const p=r.run(3309);
  await turn();
  assert.equal(r.calls.length,8);
  const firstKey=r.calls.find(c=>c.ids[0]===0).key;
  const firstKeys=new Set(r.calls.map(c=>c.key));
  for(const k of r.keys) if(!firstKeys.has(k)) shared.keyCooldowns.set(k,60000);
  await tick(t,4999);
  assert.equal(r.calls.length,8);
  await tick(t,1);
  assert.equal(r.calls.length,8,'all ready keys are still reserved');
  assert.ok(r.logs.some(x=>x.includes('[AI long wave 2/')));
  first.resolve();
  await turn();
  assert.equal(r.calls.length,9,'a released key from the other wave must wake the waiter');
  assert.equal(r.calls.at(-1).key,firstKey);
  assert.equal(r.calls.at(-1).time,5000);
  rest.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.equal(r.saved.size,3309);
  assert.equal(r.max(),8);
  assert.deepEqual(r.multiple,[]);
});

test('two partial base chunks combine 60 + 40 into one 100-line request during the main wave',async t=>{
  const a=gate(), b=gate(), rest=gate();
  const r=setup(t,{respond:async c=>{
    if(c.ids.length===400 && c.ids[0]===0){await a.promise;return c.items.slice(60);}
    if(c.ids.length===400 && c.ids[0]===400){await b.promise;return c.items.slice(40);}
    if(c.ids.length!==100)await rest.promise;
    return c.items;
  }});
  const p=r.run(1601);
  await turn();
  assert.equal(r.calls.length,5);
  a.resolve();
  await turn();
  assert.equal(r.saved.size,340);
  assert.equal(r.calls.length,5);
  b.resolve();
  await turn();
  const retry=r.calls.at(-1);
  assert.deepEqual(retry.ids,[...idRanges(60),...idRanges(40,400)]);
  assert.equal(retry.time,0);
  assert.equal(r.saved.size,800);
  assert.ok(r.logs.some(x=>x.includes('missing launch: threshold | 100')));
  rest.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.deepEqual(r.multiple,[]);
});

test('less than 100 missing waits five seconds from the most recent partial response',async t=>{
  const a=gate(),b=gate(),rest=gate();
  const r=setup(t,{respond:async c=>{
    if(c.ids.length===400&&c.ids[0]===0){await a.promise;return c.items.slice(10);}
    if(c.ids.length===400&&c.ids[0]===400){await b.promise;return c.items.slice(6);}
    if(c.ids.length!==16)await rest.promise;
    return c.items;
  }});
  const p=r.run(1601);
  await turn();
  a.resolve();
  await turn();
  await tick(t,4000);
  b.resolve();
  await turn();
  await tick(t,4999);
  assert.equal(r.calls.length,5);
  await tick(t,1);
  assert.deepEqual(r.calls.at(-1).ids,[...idRanges(10),...idRanges(6,400)]);
  assert.equal(r.calls.at(-1).time,9000);
  assert.ok(r.logs.some(x=>x.includes('missing launch: idle-timeout | 16')));
  rest.resolve();
  assert.equal((await settle(t,p)).missing,0);
});

test('tail flushes immediately at base completion and must finish before the phase completes',async t=>{
  const retryHold=gate();
  const r=setup(t,{respond:async c=>{
    if(c.ids.length===400&&c.ids[0]===0)return c.items.slice(7);
    if(c.ids.length===7)await retryHold.promise;
    return c.items;
  }});
  let finished=false;
  const p=r.run(1601).then(v=>{finished=true;return v;});
  await turn();
  assert.equal(r.calls.at(-1).time,0);
  assert.deepEqual(r.calls.at(-1).ids,idRanges(7));
  assert.equal(finished,false);
  assert.ok(r.logs.some(x=>x.includes('missing launch: primary-finished | 7')));
  retryHold.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.equal(finished,true);
});

test('main and missing workers share a maximum of sixteen simultaneous requests and exclusive keys',async t=>{
  const held=gate();
  const r=setup(t,{keys:35,respond:async(c,calls)=>{
    if(c.ids.length===400&&c.ids[0]===0&&callsFor({calls},0).length===1){
      await held.promise;
      return c.items.slice(199);
    }
    await held.promise;
    return c.items;
  }});
  const p=r.run(6801);
  await turn();
  assert.equal(r.calls.length,8);
  await tick(t,5000);
  assert.equal(r.calls.length,16);
  assert.equal(r.max(),16);
  held.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.equal(r.max(),16);
  assert.equal(r.saved.size,6801);
  assert.deepEqual(r.multiple,[]);
});

test('429 and 503 keep the same chunk, switch sequentially and keep the final-model rescue',async t=>{
  const r=setup(t,{respond:(c,calls)=>{
    if(c.ids[0]!==0)return c.items;
    const matching=calls.filter(x=>x.ids[0]===0);
    if(matching.length<=4)throw http(matching.length%2?429:503);
    return c.items;
  }});
  const result=await settle(t,r.run(1601));
  assert.equal(result.missing,0);
  const retries=callsFor(r,0);
  assert.deepEqual(retries.map(c=>[c.model,c.ids.length]),[[model,400],[model,400],[fallback,400],[fallback,400],[fallback,400]]);
  const delayedKey=retries[0].key;
  assert.ok(retries.slice(1).every(x=>x.key!==delayedKey || x.time>=60000));
  assert.ok(!r.logs.some(x=>x.includes('split malformed reply')));
  assert.ok(r.notifications.some(x=>x.kind==='choke'));
  assert.ok(r.notifications.some(x=>x.kind==='rescue'));
  assert.equal(r.saved.size,1601);
  assert.deepEqual(r.multiple,[]);
});

test('malformed replies split in half; partial replies save successes and reuse the three existing missing retries',async t=>{
  const r=setup(t,{respond:c=>{
    if(c.model===model&&c.ids[0]===0&&c.ids.length===400)return '{bad json';
    if(c.model===model&&c.ids.includes(200))return c.items.filter(x=>x.id!==200);
    return c.items;
  }});
  const result=await settle(t,r.run(1601));
  assert.equal(result.missing,0);
  assert.ok(r.calls.some(c=>c.ids[0]===0&&c.ids.length===200));
  const seen=callsFor(r,200);
  assert.deepEqual(seen.map(x=>[x.model,x.ids.length]),[[model,400],[model,200],[model,1],[model,1],[model,1],[fallback,1]]);
  assert.equal(r.saved.size,1601);
  assert.deepEqual(r.multiple,[]);
});

test('standard short translation retains per-chunk retries and the old 3000 ms second wave',async t=>{
  const hold=gate();
  let once=false;
  const r=setup(t,{respond:async c=>{
    if(!once&&c.ids[0]===0&&c.ids.length===120) {once=true;return c.items.slice(1);}
    await hold.promise;
    return c.items;
  }});
  const p=r.run(1599);
  await turn();
  assert.deepEqual(callsFor(r,0).map(c=>c.ids.length),[120,1]);
  assert.equal(r.calls.filter(c=>c.ids.length===120).length,8);
  await tick(t,2999);
  assert.equal(r.calls.filter(c=>c.ids.length===120).length,8);
  await tick(t,1);
  assert.equal(r.calls.filter(c=>c.ids.length===120).length,13);
  assert.ok(r.logs.some(x=>x.includes('AI wave 2/2')));
  hold.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.ok(!r.logs.some(x=>x.includes('[AI long]')));
});

test('after two HTTP failures the alternate alone finishes the batch and no final rescue is needed',async t=>{
  const r=setup(t,{respond:(c,calls)=>{
    if(c.ids[0]===0&&calls.filter(x=>x.ids[0]===0).length<=2)throw http(503);
    return c.items;
  }});
  assert.equal((await settle(t,r.run(1601))).missing,0);
  assert.deepEqual(callsFor(r,0).map(c=>c.model),[model,model,fallback]);
  assert.deepEqual(r.notifications.map(x=>x.kind),['choke','fallback-won']);
  assert.deepEqual(r.multiple,[]);
});

test('if all first-wave keys die, the unopened wave keeps the untouched batch and the fallback drains failed work',async t=>{
  const r=setup(t,{keys:9,respond:(c,calls)=>{
    if(c.time<5000)throw http(401);
    return c.items;
  }});
  const p=r.run(3309);
  await turn();
  assert.equal(r.calls.length,8);
  assert.ok(r.calls.every(c=>shared.deadKeys.has(c.key)));
  await tick(t,4999);
  assert.equal(r.calls.length,8);
  await tick(t,1);
  assert.deepEqual(r.calls.at(-1).ids,idRanges(109,3200));
  assert.equal((await settle(t,p)).missing,0);
  assert.equal(r.saved.size,3309);
  assert.ok(r.notifications.some(x=>x.kind==='rescue'));
  assert.deepEqual(r.multiple,[]);
});

for (const n of [121,1601]) {
  test(`AI ASS uses the scheduler for ${n} cues and retains tags, style, actor, and timing`,async t=>{
    const r=setup(t,{keys:4});
    const prefix='Dialogue: 0,0:00:01.00,0:00:02.00,Custom,Speaker,01,02,03,,';
    const source='[Script Info]\nScriptType: v4.00+\n\n[Events]\n'
      +'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
      +Array.from({length:n},()=>prefix+`{\\i1}${sourceText}{\\i0}\n`).join('');
    const result=await settle(t,handleTranslationAssDetailed('https://example.invalid/scheduler-'+n+'.ass',r.keys,model,null,null,null,{preloadedText:source,srcLang:'he'}));
    assert.equal(result.failed,false);
    assert.equal(result.missing,0);
    assert.equal(result.total,n);
    const lines=result.content.split('\n').filter(line=>line.startsWith('Dialogue:'));
    assert.equal(lines.length,n);
    assert.ok(lines.every(line=>line===prefix+'{\\i1}'+translated+'{\\i0}'));
    assert.deepEqual(lengths(r),n>1600?[400,400,400,400,1]:[120,1]);
  });

  test(`AI SRT uses the scheduler for ${n} cues and returns the original timings`,async t=>{
    const r=setup(t,{keys:4});
    const source=Array.from({length:n},(_,i)=>`${i+1}\n${srtTime(i*1500)} --> ${srtTime(i*1500+500)}\n${sourceText}\n\n`).join('');
    const result=await settle(t,handleTranslationSrtDetailed('https://example.invalid/scheduler-'+n+'.srt',r.keys,model,null,null,null,{preloadedText:source,srcLang:'he'}));
    assert.equal(result.failed,false);
    assert.equal(result.missing,0);
    assert.equal(result.total,n);
    assert.equal((result.content.match(/ --> /g)||[]).length,n);
    assert.ok(result.content.includes(srtTime((n-1)*1500)+' --> '+srtTime((n-1)*1500+500)));
    assert.ok(result.content.includes(translated));
    assert.deepEqual(lengths(r),n>1600?[400,400,400,400,1]:[120,1]);
  });
}

test('short tracks hedge only after two HTTP failures and abort the losing request', async t=>{
  const hold = gate();
  const r = setup(t,{respond: async (c,calls) => {
    if (c.model === fallback && calls.filter(x=>x.model===fallback).length <= 2) throw http(503);
    if (c.model === fallback) {
      await new Promise(resolve=>c.signal.addEventListener('abort',resolve,{once:true}));
      throw new Error('aborted');
    }
    await hold.promise;
    return c.items;
  }});
  const p = r.run(2,fallback);
  await turn();
  assert.deepEqual(r.calls.map(x=>x.model),[fallback]);
  await tick(t,4000);
  assert.deepEqual(r.calls.map(x=>x.model),[fallback,fallback,model]);
  await tick(t,4000);
  assert.deepEqual(r.calls.map(x=>x.model),[fallback,fallback,model,fallback]);
  // Keep the original model's third request in flight until the hedge completes.
  // The transport mock records abort signaling, while the winning result owns writes.
  hold.resolve();
  const result = await settle(t,p);
  assert.equal(result.missing,0);
  assert.equal(r.saved.size,2);
  assert.ok(r.notifications.some(x=>x.kind==='choke'));
  assert.equal(r.calls.at(-1).signal.aborted,true);
  assert.equal(result.lastModel,model);
  assert.equal(r.notifications.at(-1).kind,'fallback-won');
});

test('a long track rejects untranslated model rows before writing and retries the exact IDs', async t=>{
  const r=setup(t,{respond:c=>{
    if(c.ids.length!==400 || c.ids[0]!==0)return c.items;
    return JSON.stringify(c.items.map(it=>({id:it.id,text:it.id===9?sourceText:translated})));
  }});
  assert.equal((await settle(t,r.run(1601))).missing,0);
  assert.deepEqual(callsFor(r,9).map(c=>c.ids.length),[400,1]);
  assert.equal(r.saved.get(9),translated);
  assert.ok(r.logs.some(x=>x.includes('rejectedLanguage=1')));
});
});
