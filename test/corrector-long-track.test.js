'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { database: db } = require('../core/core');
const { notify } = require('../telegram/tgnotify');
const { correctAllCues, handleCorrectionAss, handleCorrectionSrt } = require('../ai/corrector');
const { shared } = require('../ai/ai');

const model = 'gemini-3.1-flash-lite';
const fallback = 'gemini-3.5-flash-lite';
const arabic = 'عاد المسافر إلى المنزل';
const punctuated = arabic + '.';
const cue = (_, id) => ({ text: arabic, start: id * 1000, end: id * 1000 + 500 });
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
  const keys = idRanges(keyCount).map(i=>'fixture-long-'+seq+'-'+i);
  const logs = [], calls = [], notifications = [];
  const inFlight = new Set(), busyKeys = new Set(), saved = new Map(), multiple = [];
  let max = 0, concurrency = 0;
  t.mock.method(console,'log', (...args)=>logs.push(args.join(' ')));
  t.mock.method(notify,'apiError',()=>{});
  t.mock.method(notify,'modelEvent',ev=>notifications.push(ev));
  t.mock.method(db,'loadMap',async ns=>{
    if (ns==='line') return new Map(idRanges(cached).map(id=>[id,punctuated]));
    if (ns==='names') return new Map([[1,'[]'],[2,'[]']]);
    return new Map();
  });
  t.mock.method(db,'saveMap',async (ns,_key, entries)=>{
    if (ns==='line') for(const [id,text] of entries) saved.set(id,text);
    return true;
  });
  t.mock.method(axios,'post',async (url,body,conf)=>{
    const prompt = body.contents[0].parts[0].text;
    const items=JSON.parse(prompt.split('Content to punctuate:\n').at(-1));
    const ids=items.map(x=>x.id);
    const key=conf.headers['x-goog-api-key'];
    if (ids.some(id=>inFlight.has(id)) || busyKeys.has(key)) multiple.push(ids);
    ids.forEach(id=>inFlight.add(id));
    busyKeys.add(key);
    max=Math.max(max,++concurrency);
    const call={ids,items,key,time:Date.now(),model:url.split('/').at(-1).split(':')[0]};
    calls.push(call);
    try {
      let reply=await respond(call,calls);
      if (Array.isArray(reply)) reply=JSON.stringify(reply.map(it=>({id:it.id,text:punctuated})));
      return {data:{candidates:[{content:{parts:[{text:reply}]}}]}};
    } finally {
      ids.forEach(id=>inFlight.delete(id));
      busyKeys.delete(key);
      concurrency--;
    }
  });
  t.after(()=>{ for(const k of keys){shared.keyCooldowns.delete(k);shared.deadKeys.delete(k);} });
  return {keys,logs,calls,notifications,saved,multiple,max:()=>max,
    run: n => correctAllCues(Array.from({length:n},cue),keys,model,'tt8800110:1:'+seq+'|https://example.invalid/long',{externalPins:{}})};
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
  test(`ARA Gemini threshold at exactly ${n} uncached cues`,async t=>{
    const r=setup(t,{keys:4});
    const result=await settle(t,r.run(n));
    assert.equal(result.missing,0);
    assert.equal(r.saved.size,n);
    assert.ok(result.texts.every(x=>x===punctuated));
    const chunk=n>1600?400:120;
    assert.deepEqual(lengths(r),[...Array(Math.floor(n/chunk)).fill(chunk),n%chunk].filter(Boolean));
    assert.equal(r.logs.some(x=>x.includes('[Corrector long] enabled')),n>1600);
  });
}

test('a 3309-cue ARA track with 1710 cached cues remains on the short scheduler',async t=>{
  const r=setup(t,{keys:4,cached:1710});
  const result=await settle(t,r.run(3309));
  assert.equal(result.missing,0);
  assert.deepEqual(lengths(r),[...Array(13).fill(120),39]);
  assert.equal(r.saved.size,1599);
  assert.ok(r.calls.every(c=>c.ids[0]>=1710));
  assert.ok(!r.logs.some(x=>x.includes('[Corrector long] enabled')));
});

test('a 3309-cue ARA track with 1708 cached cues uses 400 only for the 1601 missing',async t=>{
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
  assert.ok(!r.logs.some(x=>x.includes('[Corrector long] wave 2/')));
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
  assert.ok(r.logs.some(x=>x.includes('[Corrector long] wave 2/')));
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

test('standard short correction retains per-chunk retries and the old 3000 ms second wave',async t=>{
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
  assert.ok(r.logs.some(x=>x.includes('Corrector wave 2/2')));
  hold.resolve();
  assert.equal((await settle(t,p)).missing,0);
  assert.ok(!r.logs.some(x=>x.includes('[Corrector long]')));
});

test('ASS uses the shared long scheduler and retains its event count and tags',async t=>{
  const r=setup(t,{keys:4});
  const n=1601;
  const source='[Script Info]\nScriptType: v4.00+\n\n[Events]\n'
    +'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
    +Array.from({length:n},()=>`Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\i1}${arabic}{\\i0}\n`).join('');
  const corrected=await settle(t,handleCorrectionAss('https://example.invalid/long.ass',r.keys,model,null,'tt8800111',null,{preloadedText:source}));
  assert.equal(corrected.failed,false);
  assert.equal(corrected.missing,0);
  assert.equal(corrected.total,n);
  assert.equal((corrected.content.match(/^Dialogue:/gm)||[]).length,n);
  assert.ok(corrected.content.includes('{\\i1}'));
  assert.deepEqual(lengths(r),[400,400,400,400,1]);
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

test('SRT also schedules from its uncached count and returns the original timings',async t=>{
  const r=setup(t,{keys:4});
  const n=1601;
  const source=Array.from({length:n},(_,i)=>`${i+1}\n${srtTime(i*1500)} --> ${srtTime(i*1500+500)}\n${arabic}\n\n`).join('');
  const result=await settle(t,handleCorrectionSrt('https://example.invalid/long.srt',r.keys,model,null,'tt8800112',null,{preloadedText:source}));
  assert.equal(result.failed,false);
  assert.equal(result.missing,0);
  assert.equal(result.total,n);
  assert.equal((result.content.match(/ --> /g)||[]).length,n);
  assert.ok(result.content.includes(srtTime(1600*1500)+' --> '+srtTime(1600*1500+500)));
  assert.deepEqual(lengths(r),[400,400,400,400,1]);
});
