'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVideoName, packNames } = require('../telegram/video-names');

const wanted = [1,2,10].map(episode => ({season:1,episode}));
test('templates preserve title, separators, padding, digit script and release suffix', () => {
  for (const [input, output] of [
    ['لوست 1-1.mkv','لوست 1-10'],
    ['Lost.S01E02.1080p.mp4','Lost.S01E10.1080p'],
    ['فقدت ٠١-٠٢.mkv','فقدت ٠١-١٠']
  ]) assert.equal(packNames(input,wanted).get('1:10'),output);
});
test('explicit names use episode identity and reject unsafe or ambiguous names', () => {
  const names = packNames('فقدت 1-2.mkv\nlost 1-1.mp4', wanted);
  assert.equal(names.get('1:1'),'lost 1-1');
  assert.equal(names.get('1:2'),'فقدت 1-2');
  assert.equal(names.has('1:10'),false);
  for (const input of ['../Lost 1-1','Lost 1-1 / 2-1','Lost 1-1 2-1']) assert.equal(parseVideoName(input),null);
  assert.throws(() => packNames('Lost 1-1\nفقدت 1-1',wanted));
  assert.throws(() => packNames('Lost 2-1',wanted));
});

test('pack preview, duplicate tracks and download use the supplied names', async t => {
  const { packs } = require('../telegram/tglibrary');
  const { database, externalTracks } = require('../core/core');
  const Zip = require('adm-zip');
  t.mock.method(database,'existingDocKeys',async () => new Set());
  t.mock.method(externalTracks,'list',async () => [
    {_id:'one',target:'tt12345:1:1',value:{ext:'srt'}},
    {_id:'two',target:'tt12345:1:1',value:{ext:'srt'}},
    {_id:'three',target:'tt12345:1:2',value:{ext:'ass'}}
  ]);
  t.mock.method(externalTracks,'get',async id => ({value:{content:id}}));
  let menu, entries;
  packs.init({getMeta:async () => ({all:new Map([[1,3]])}), slugTitle:()=>'Lost',
    tg:async (_,body) => { menu=body; return {message_id:1}; }, trackKey:()=>'unused',
    answerCb:async()=>{},logErr:()=>{},sendDoc:async (_,name,bytes) => {entries=new Zip(bytes).getEntries().map(e=>e.entryName);} });
  const chat=123;
  async function wait(text) {
    for (let i=0;i<100 && !menu?.text.includes(text);i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(menu?.text.includes(text),menu?.text);
    await new Promise(resolve=>setImmediate(resolve));
  }
  async function click(label,next) {
    const b=menu.reply_markup.inline_keyboard.flat().find(x=>x.text.includes(label));
    assert.ok(b,label);
    await packs.callback({data:b.callback_data,message:{chat:{id:chat}}});
    await wait(next);
  }
  await packs.start(chat,'tt12345');
  await wait('نطاق');
  await click('م 1','اختَر الترجمات');
  await click('مثل فيديوهاتي','مثال واحد');
  await packs.input(chat,'فقدت 1-2.mkv\nlost 1-1.mkv');
  await wait('معاينة');
  await click('مصحّحة عندي','يغطي');
  await click('جهّز','S01E03');
  assert.match(menu.text,/فقدت 1-2\.ass/);
  await click('نزّل ZIP','تم إرسال');
  assert.deepEqual(entries.sort(),['Track 2/lost 1-1.srt','lost 1-1.srt','فقدت 1-2.ass'].sort());
});

test('single episode keeps its original Arabic filename across an alternate title search',async () => {
  const { packs }=require('../telegram/tglibrary');
  let delivered;
  packs.init({parseRequest:()=>null,cinemetaSearch:async()=>[],tg:async()=>({message_id:1}),
    logErr:()=>{},onGetCmd:async (...args)=>{delivered=args;}});
  await packs.start(321,null,'episode');
  await packs.input(321,'فقدت 1-2.mkv');
  await new Promise(resolve=>setImmediate(resolve));
  await packs.input(321,'tt0411008');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(delivered,[321,'tt0411008:1:2','فقدت 1-2']);
});
