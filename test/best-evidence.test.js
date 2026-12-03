'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {alignment, scenes, evidence, packEpisodes, spellingPenalty, episodeScore, episodeWinner} = require('../telegram/tgsearch').bestEvidence;

function profile(text, transform = t=>t) {
  const cues = Array.from({length:120},(_,i)=>{
    const time=i*5+i%7;
    return {start:transform(time),end:transform(time+2),text:text+' '+i,top:false};
  }).sort((a,b)=>a.start-b.start);
  return {lines:cues,cues};
}
test('aligns frame-rate drift, keeps individual reference and falls back for other files',()=>{
  const ref = profile('reference');
  const valid = profile('العربية',t=>(t+30)*25/24);
  const invalid = profile('أخرى',t=>t*2+4000);
  assert.ok(alignment(ref.lines,valid.lines));
  assert.equal(alignment(ref.lines,invalid.lines),null);
  const [good,bad]=scenes([valid,invalid],[{language:'ja',profile:ref}],3);
  assert.equal(good.length,3);
  assert.ok(good.every(s=>s.reference.length && s.arabic.length));
  assert.ok(bad.every(s=>!s.reference.length && s.arabic.length));
  assert.deepEqual(evidence(good[0],{verdict:'kept',ref:0,ar:0}).text,
    good[0].reference[0].text+'\n'+good[0].arabic[0].text);
  assert.equal(evidence(good[0],{verdict:'changed',ref:999,ar:0}),null);
  assert.equal(evidence(bad[0],{verdict:'changed',ref:0,ar:0}),null);
});

test('one unaligned file does not erase verified accuracy in a close comparison',()=>{
  const a={common:78,accuracy:98,reference:'ja'}, b={common:82,accuracy:60,reference:'ja'};
  assert.equal(episodeWinner([a,b,{common:64,reference:null}]),a);
  assert.equal(episodeWinner([a,b,{common:80,reference:null}]),null);
  assert.equal(episodeWinner([a,{...a}]),null);
});

test('only unambiguous season, episode and format can confirm a distant archive member',()=>{
  const pack=packEpisodes(['S01E01.srt','folder/S01E12.srt','Season 2/13.srt','13.srt','S01E13.ass','other/S01E12.srt','S01E20.srt'],1,'srt');
  assert.equal(pack.get(1),'S01E01.srt');
  assert.equal(pack.get(12),null);
  assert.equal(pack.get(13),undefined);
  assert.equal(pack.get(20),'S01E20.srt');
});

test('reads only the named subtitle from a multi-season pack', async t => {
  const Zip = require('adm-zip');
  const { shared } = require('../ai/ai');
  const zip = new Zip();
  zip.addFile('S01E12.srt',Buffer.from('الموسم الأول'));
  zip.addFile('S02E12.srt',Buffer.from('الموسم الثاني'));
  const bytes = zip.toBuffer();
  t.mock.method(shared.axios,'get',async()=>({status:200,data:bytes,headers:{}}));
  const url = 'https://dl.subdl.com/exact-member-test.zip';
  assert.equal(await shared.subtitleArchiveMember(url,'','S02E12.srt'),'الموسم الثاني');
  assert.equal(await shared.subtitleArchiveMember(url,'','S03E12.srt'),null);
});

test('five distinct spellings apply one silent deduction to the score and winner', () => {
  const cues = ['فى', 'الذى', 'التى', 'وفى', 'والذى', 'والتى'].map(text => ({text}));
  assert.equal(spellingPenalty([...cues.slice(0, 4), cues[0]]), 0);
  assert.equal(spellingPenalty(cues.slice(0, 5)), 40);
  const flagged = {common: 94, accuracy: 94, reference: 'en', spellingPenalty: spellingPenalty(cues)};
  const clean = {common: 80, accuracy: 80, reference: 'en'};
  assert.equal(episodeScore(flagged, true), 54);
  assert.equal(episodeScore(flagged, false), 54);
  assert.equal(episodeScore({...flagged, common: 21}, false), 0);
  assert.equal(episodeWinner([flagged, clean]), clean);
  const unaligned = {...clean, reference: null};
  assert.equal(episodeWinner([flagged, unaligned]), unaligned);
});
