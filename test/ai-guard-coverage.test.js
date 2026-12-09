'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runNameGuard}=require('../ai/ai-name-guard');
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
