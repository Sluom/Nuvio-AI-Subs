'use strict';

const { describe } = require('node:test');

describe('ai-parity.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const db = require('../../core/core').database;
const { settings, sourcePins, aiSourcePins } = require('../../core/core');
const { AI_MODELS, selectAiModel, raceTranslation } = require('../../ai/translation-engine').race;
const jobs = require('../../core/core-support').aiJobs;
const { createPinRetry } = require('../../core/core-support').aiPinRetry;
const [A, B] = AI_MODELS;
const id = 'tt9009001:2:4';
const source = 'https://dl.subdl.com/subtitle/fixture.zip';
const path = (ext, n, lang = '', target = id) =>
  '/stream-ai.' + ext + '?' + new URLSearchParams({ id: target, url: source, track: n, src: lang });
const tr = msg => ({ data: { candidates: [{ content: { parts: [{ text: JSON.stringify(msg) }] } }] } });

test('AI enabled takes the chosen primary and batch overrides it; off keeps its historical model', () => {
  assert.deepEqual(selectAiModel(true, B, A, ''), { model: A });
  assert.deepEqual(selectAiModel(true, A, B, ''), { model: B });
  assert.deepEqual(selectAiModel(true, A, A, B), { model: B });
  assert.deepEqual(selectAiModel(false, 'gemini-flash-latest', A, B), { model: 'gemini-flash-latest' });
  assert.deepEqual(selectAiModel(true, B, 'mistral', ''), { model: A, unsupported: 'mistral' });
  assert.deepEqual(selectAiModel(true, 'gemini-flash-latest', '', ''), { model: A, unsupported: 'gemini-flash-latest' });
});

test('both AI setting and corrector model restore from existing shared settings independently of search', async t => {
  let saved = null;
  t.mock.method(db, 'loadDoc', async () => saved);
  t.mock.method(db, 'saveDoc', async (_ns, _key, value) => { saved = structuredClone(value); return true; });
  const oldSearch = settings.get('search_model');
  await settings.set('show_ai_always', true);
  await settings.set('corrector_model', B);
  await settings.load();
  assert.equal(settings.get('show_ai_always'), true);
  assert.equal(settings.get('corrector_model'), B);
  assert.equal(settings.get('search_model'), oldSearch);
});

test('normal AI race makes no spare model request when the primary finishes', async () => {
  const calls = [];
  const out = await raceTranslation([{ id: 1 }], A, async (items, model, hooks) => {
    calls.push(model);
    const lines = new Map([[items[0].id, 'أهلاً']]);
    hooks.onProgress(lines);
    return lines;
  });
  assert.deepEqual(calls, [A]);
  assert.deepEqual([...out], [[1, 'أهلاً']]);
});
for (const winner of [A, B]) test('AI hedge starts only at two failed requests and cancels loser: ' + winner, async () => {
  const calls = [], aborted = [];
  const items = [{ id: 1 }, { id: 2 }];
  let releasePrimary;
  const primaryWait = new Promise(resolve => { releasePrimary = resolve; });
  const out = await raceTranslation(items, A, async (batch, model, hooks) => {
    calls.push(model);
    if (model === A) {
      hooks.onFailure();
      assert.deepEqual(calls, [A]);
      hooks.onProgress(new Map([[1, 'الأول']]));
      hooks.onFailure();
      if (winner === B) {
        await primaryWait;
        assert.equal(hooks.signal.aborted, true);
        aborted.push(A);
        return new Map([[2, 'متأخر']]);
      }
      const rest = new Map([[2, 'اختيار أول']]);
      hooks.onProgress(rest);
      return rest;
    }
    assert.deepEqual(batch, [{ id: 2 }]);
    if (winner === A) {
      await new Promise(resolve => hooks.signal.addEventListener('abort', resolve, { once: true }));
      aborted.push(B);
      return new Map();
    }
    const rest = new Map([[2, 'اختيار ثان'], [8, 'خارج الدفعة']]);
    hooks.onProgress(rest);
    releasePrimary();
    return rest;
  });
  assert.deepEqual(calls, [A, B]);
  assert.deepEqual(aborted, [winner === A ? B : A]);
  assert.deepEqual([...out], [[1, 'الأول'], [2, winner === A ? 'اختيار أول' : 'اختيار ثان']]);
  assert.equal(out.lastModel, winner);
});

test('a pair of partial responses merges distinct IDs only and never overwrites a completed line', async () => {
  const out = await raceTranslation([1,2,3].map(id => ({id})), A, async (_batch, model, hooks) => {
    if (model === A) {
      hooks.onProgress(new Map([[1,'أساسي']]));
      hooks.onFailure(); hooks.onFailure();
      return new Map([[1,'خطأ متأخر']]);
    }
    return new Map([[1,'خطأ احتياطي'],[2,'إنقاذ']]);
  });
  assert.deepEqual([...out], [[1,'أساسي'],[2,'إنقاذ']]);
  assert.ok(!out.has(3));
});

test('the real AI SRT handler rescues missing lines after ten seconds and reuses cached rows', async t => {
  const real = require('../../ai/ai');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], writes = [];
  let guardRequests = 0;
  t.mock.method(db, 'loadMap', async () => new Map([[0, 'سطر مخزّن']]));
  t.mock.method(db, 'saveMap', async (ns, key, rows) => { writes.push({ ns, key, rows }); return true; });
  t.mock.method(axios, 'post', async (url, payload) => {
    const model = url.includes(B) ? B : A;
    const prompt = payload.contents[0].parts[0].text;
    if (prompt.startsWith('AI NAME GUARD.')) { guardRequests++; return tr([]); }
    const items = JSON.parse(prompt.slice(prompt.lastIndexOf('Content to translate:\n') + 'Content to translate:\n'.length));
    calls.push([model, items.map(it => it.id)]);
    if (model === A && items[0].id === 1) return tr([{ id: 1, text: 'السطر الثاني' }]);
    if (model === A) return tr([]);
    return tr(items.map(it => ({ id: it.id, text: 'إنقاذ ناجح' })));
  });
  const preloadedText = ['אחד','שתיים','שלוש'].map((text,i) => (i+1) + '\n00:00:0' + (i+1) + ',000 --> 00:00:0' + (i+2) + ',000\n' + text).join('\n\n');
  const pending = real.handleTranslationSrtDetailed(source, ['fixture-ai-rescue'], A, null, null, null, { preloadedText, srcLang: 'he', managedAi: true });
  await new Promise(setImmediate);
  assert.ok(calls.length >= 2);
  assert.ok(calls.every(c => c[0] === A), 'malformed replies alone do not start a hedge; only the rescue uses B here');
  const beforeRescue = calls.length;
  t.mock.timers.tick(9999);
  await new Promise(setImmediate);
  assert.equal(calls.length, beforeRescue);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.missing, 0);
  assert.equal(guardRequests, 1);
  assert.equal(result.lastModel, B);
  assert.deepEqual(new Set(result.attemptedModels), new Set([A, B]));
  assert.deepEqual(calls.at(-1), [B,[2]]);
  assert.deepEqual(writes.flatMap(x => x.rows.map(r => r[0])).sort(), [1,2]);
  assert.match(result.content, /سطر مخزّن/);
});

test('source extraction failure never attempts either translation model', async t => {
  const real = require('../../ai/ai');
  t.mock.method(axios, 'post', async () => { throw Error('unexpected model call'); });
  const r = await real.handleTranslationAssDetailed(source, ['fixture'], A, null, null, null,
    { preloadedText: 'invalid source', srcLang: 'he', managedAi: true });
  assert.equal(r.failed, true);
  assert.equal(axios.post.mock.callCount(), 0);
  assert.equal(r.attemptedModels, undefined);
});

test('source-keyed cache recognizes legacy tags, AI ASS 7–10 and only full result docs', async t => {
  const one = jobs.fromPath(path('srt', 2, 'he'));
  const two = jobs.fromPath(path('ass', 7, 'hi'));
  assert.deepEqual([one.n,two.n], [2,1]);
  assert.equal(one.key, 'SRT_' + id + '_' + source + '_hev2');
  assert.equal(two.key, 'ASS_' + id + '_' + source + '_hiv2');
  assert.equal(jobs.fromPath(path('ass', 1)), null);
  assert.equal(jobs.fromPath('/stream-ara.srt?id=' + id), null);
  const newer = { ...two, site: 'subdl', name: 'current release' };
  const fake = {
    aiJobsByEpisode: async () => [newer],
    savedListsForEpisodes: async () => [
      { value: { subs: [{ path: path('srt', 2, 'he') }] } },
      { ep: 'ai-slots:' + id + ':ass:' + 'a'.repeat(24), value: { slots: [source], pool: [{ url: source,lang:'hin' }] } },
      { value: { subs: [{ path: path('srt', 3, '', 'tt9999999:2:4') }] } }
    ]
  };
  assert.deepEqual((await jobs.discover(fake,[id])).map(x => x.key).sort(), [one.key,two.key].sort());
  assert.equal((await jobs.discover(fake,[id])).find(it => it.key === two.key).name, 'current release');
});

test('AI source pins stay separate from ARA and bind language, provider and stable release name', async t => {
  const store = new Map();
  t.mock.method(db, 'loadSrcPins', async id => ({ ok:true, value: store.get(id) || null, at: Date.now() }));
  t.mock.method(db, 'saveSrcPins', async (id,v) => { store.set(id, v); return true; });
  t.mock.method(db, 'deleteSrcPins', async id => store.delete(id));
  const pin = { kind:'ass',track:1,site:'subdl',name:'Show.S02E04.WEB-DL.Group.ass',lang:'eng' };
  const ara = await sourcePins.add(id, { ...pin, name: 'ARA Group' });
  const ai = await aiSourcePins.add(id,pin);
  assert.ok(ara.ok && ai.ok);
  assert.deepEqual([...store.keys()].sort(), ['ai:tt9009001','tt9009001']);
  const candidate = { url: 'https://dl.subdl.com/subtitle/next-episode.zip', name:'Show.S02E05.WEB-DL.Group.ass',_site:'subdl',lang:'eng' };
  assert.ok(aiSourcePins.matches(ai.pin,candidate));
  assert.equal(aiSourcePins.matches(ai.pin,{...candidate,lang:'heb'}), false);
  assert.equal(aiSourcePins.matches(ai.pin,{...candidate,_site:'subsource'}), false);
  assert.equal((await aiSourcePins.remove(id,'ass',1,'stale')).ok,false);
  assert.ok((await aiSourcePins.remove(id,'ass',1,aiSourcePins.tokenOf(ai.pin))).ok);
  assert.equal((await sourcePins.forSeries(id))[0].name,'ARA Group');
  assert.equal((await aiSourcePins.forSeries(id)).length,0);
});

test('pin recovery waits 10s then 20s, coalesces requests and cools down without unpinning', async () => {
  let time = 1000; const waits = [], used = [];
  const find = createPinRetry({ waits:[10000,20000], cooldown:1800000, budget:60000,
    sleep: async ms => { waits.push(ms); time += ms; }, now:()=>time });
  const pins = [{ name:'release', kind:'srt' }];
  const fetch = async wanted => { used.push(wanted); return []; };
  const m = (p,s) => p.name === s.name;
  const [x,y] = await Promise.all([find('same',pins,fetch,m),find('same',pins,fetch,m)]);
  assert.deepEqual([x,y],[[],[]]);
  assert.deepEqual(waits,[10000,20000]);
  await find('same',pins,fetch,m);
  assert.equal(used.length,2);
  assert.deepEqual(await find('another',pins,async () => [{...pins[0],url:source,ext:'srt'}],m),
    [{...pins[0],url:source,ext:'srt'}]);
  assert.deepEqual(waits,[10000,20000,10000]);
});

test('AI clear gate refuses active or aliased jobs and blocks a racing restart', async () => {
  const gate = jobs.createJobGate();
  const d = jobs.fromPath(path('srt',2));
  assert.ok(gate.begin(d));
  assert.ok(gate.alias(d,'repaired'));
  assert.equal(gate.begin({...d,key:'repaired'}),false);
  assert.deepEqual(await gate.clear([id],()=>assert.fail('must wait')), {busy:true});
  gate.end(d);
  const result = await gate.clear([id],async () => {
    assert.equal(gate.begin(d),false);
    return { deleted:1 };
  });
  assert.deepEqual(result,{deleted:1});
  assert.ok(gate.begin(d));
  assert.equal(gate.version(),1);
});

test('batch and prefetch chooser respect the pinned AI source, nearest track, format and engine', () => {
  const bot = require('../../telegram/tgbot')._t;
  const tracks = [{ ai:false,ext:'ass',track:8 },{ ai:true,ext:'srt',track:4 },
    { ai:true,ext:'ass',track:7 },{ ai:true,ext:'ass',track:8,pinned:true }];
  assert.equal(bot.pickBatchTrack(tracks,'ass',7,null,true).t.track,8);
  tracks.at(-1).pinned = false;
  assert.equal(bot.pickBatchTrack(tracks,'ass',10,null,true).t.track,8);
  assert.equal(bot.pickBatchTrack(tracks,'ass',7,null,false).t.ai,false);
  assert.equal(jobs.chooseTrack([{track:1},{track:2}],4).track,2);
  assert.equal(bot.pickBatchTrack([{ai:false,ext:'ass',track:1}],'ass',7,null,true),null);
});

test('bot exposes AI in individual and batch options only while enabled; best stays untouched', async t => {
  const bot = require('../../telegram/tgbot');
  bot.noteContext({params:{config:'{}'},query:{},headers:{host:'local'}});
  let enabled = false;
  const get = settings.get.bind(settings);
  t.mock.method(settings,'get', k => k === 'show_ai_always' ? enabled : get(k));
  t.mock.method(axios,'get',async () => ({status:200,data:{subtitles:[
    {url:'https://example.test'+path('ass',7), id:'nuvio-ai-ass-1',site:'subdl',sourceLang:'eng',displayNumber:1,ready:true},
    {url:'https://example.test'+path('ass',1).replace('stream-ai','stream-ara'),id:'trans-subdl-ara-ass-1'}
  ]}}));
  assert.equal((await bot._t.fetchTracks('series',id,undefined,true)).length,1);
  enabled=true;
  assert.deepEqual((await bot._t.fetchTracks('series',id,undefined,true)).map(x=>[x.ai,x.displayNumber]),[[false,1],[true,1]]);
  assert.equal((await bot._t.fetchTracks('series',id,undefined,false,'manual')).length,2);
  assert.equal((await bot._t.fetchTracks('series',id,undefined,false,'best')).length,1);
});

test('bot startPath never mistakes a partial or a failed response for saved AI', async t => {
  const bot = require('../../telegram/tgbot')._t;
  let name = 'Trans-Wait-SRT.srt';
  t.mock.method(axios, 'get', async () => ({ status:200,headers:{'content-disposition':'attachment; filename="'+name+'"'},data:'fixture' }));
  assert.equal(await bot.startPath(path('srt',1),true),true);
  name = 'Trans-Partial-SRT.srt';
  assert.equal(await bot.startPath(path('srt',1),true),true);
  name = 'Trans-Failed-SRT.srt';
  assert.equal(await bot.startPath(path('srt',1),true),null);
  name = 'Trans-Track1-SRT.srt';
  assert.equal(await bot.startPath(path('srt',1),true),false);
});

test('the subtitle route stores actual AI tracks, reuses the list, and leaves native fallback alone', async t => {
  const express = require('express');
  t.mock.method(express.application, 'listen', () => ({}));
  let enabled = true, hasArabic = false, searches = 0;
  const allSettings = settings.get.bind(settings);
  t.mock.method(settings, 'get', k => k === 'show_ai_always' ? enabled : allSettings(k));
  const fixtures = Array.from({ length: 8 }, (_, i) => ({ url: source.replace('fixture', 'fixture-' + i), lang: 'eng', name: 'Release ' + i }));
  t.mock.method(require('../../sources/hebHindi'), 'getHebHindiSubs', async () => []);
  t.mock.method(require('../../sources/subdl'), 'getSubDL', async () => []);
  t.mock.method(require('../../sources/subsource'), 'getSubSource', async () => []);
  t.mock.method(require('../../sources/araFetch'), 'getArabicSubsForCorrection',
    async () => hasArabic ? { srt:[{ url: source, _source:'subdl', name:'Ready Arabic' }],ass:[],correctorSrt:[] } :
      { srt:[],ass:[],correctorSrt:[] });
  t.mock.method(require('../../core/core').prefetch,'alternateEpisodeListId',async () => null);
  t.mock.method(aiSourcePins,'forSeries',async () => []);
  t.mock.method(aiSourcePins,'changedSince',async () => false);
  const persisted = new Map();
  t.mock.method(db,'loadDoc',async () => null);
  t.mock.method(db,'saveDoc',async () => true);
  t.mock.method(db,'loadList',async (id,key) => persisted.get(id + '|' + key) || null);
  t.mock.method(db,'saveList',async (id,key,finalTargetId,body) => {
    persisted.set(id + '|' + key,{...body,finalTargetId,savedAt:Date.now()}); return true;
  });
  t.mock.method(axios,'get',async (url) => {
    if (/opensubtitles/i.test(url)) { searches++; return {data:{subtitles:fixtures}}; }
    return {data:{subtitles:[]}};
  });
  const app = require('../../index');
  const route = app._router.stack.find(s => [s.route?.path].flat().includes('/subtitles/:type/:reqId(*)')).route.stack[0].handle;
  async function list(id, query={}) {
    const res={setHeader(){},set(){},json(value){this.body=value;return value;}};
    await route({params:{type:'movie',reqId:id+'.json'},headers:{host:'nuvio.test'},query},res);
    return res.body?.subtitles || [];
  }
  const first = await list('tt9009001',{bgq:'1',manual:'1'});
  assert.ok(first.some(s => /^nuvio-ai/.test(s.id)));
  const before = searches;
  const second = await list('tt9009001',{bgq:'1',batch:'1'});
  assert.equal(searches,before);
  assert.equal(second.filter(s => /^nuvio-ai/.test(s.id)).length,first.filter(s => /^nuvio-ai/.test(s.id)).length);
  assert.ok(second.some(s => s.sourceLang === 'eng' && s.displayNumber === 1));
  enabled=false;
  hasArabic=true;
  assert.ok(!(await list('tt9009002')).some(s => /\/stream-ai\./.test(s.url)));
  hasArabic=false;
  assert.ok((await list('tt9009003')).some(s => /\/stream-ai\./.test(s.url)));
  assert.ok([...persisted.values()].some(v => v.aiAlways && v.subs?.some(s => /^\/stream-ai/.test(s.path))));
  assert.equal(db.LISTS_TTL_DAYS,90);
});

test('both-model alert requires real attempts and unresolved rows, not downloads or success', () => {
  const failed = require('../../ai/translation-engine').race.bothModelsFailed;
  assert.equal(failed({ missing:2 },new Set([A,B])),true);
  assert.equal(failed({ missing:2 },new Set([A])),false);
  assert.equal(failed({ missing:0 },new Set([A,B])),false);
  assert.equal(failed({ missing:2,failed:true },new Set([A,B])),false);
  assert.equal(failed(null,new Set([A,B])),false);
});

test('AI notification limits callback size and offers only the correct actions by state', async t => {
  const { aiNoticeMarkup } = require('../../telegram/tgnotify').notify._t;
  const d = {...jobs.fromPath(path('ass',7)),site:'subdl',name:'Group Release',pinLang:'eng'};
  let enabled = true, pin = null;
  t.mock.method(settings,'get',() => enabled);
  t.mock.method(aiSourcePins,'forSeries',async () => pin ? [pin] : []);
  const saved = new Map();
  t.mock.method(db,'saveDoc',async (ns,key,doc) => { saved.set(key,doc); return ns === 'ai-action'; });
  const buttons = async kind => (await aiNoticeMarkup({kind,aiJob:d},true)).inline_keyboard.flat();
  const complete = await buttons('done');
  assert.deepEqual(complete.map(it=>it.callback_data.split(':')[1]),['d','p']);
  assert.match(complete[0].text,/ASS تراك 1/);
  assert.ok(complete.every(it=>Buffer.byteLength(it.callback_data)<=64));
  assert.deepEqual(saved.get(complete[0].callback_data.split(':')[2]),d);
  assert.match((await buttons('partial'))[0].text,/الناقص فقط/);
  assert.match((await buttons('failed'))[0].text,/أعد المحاولة/);
  assert.equal((await buttons('failed')).length,1);
  pin = { kind:'ass',track:1,site:'subdl',name:d.name,lang:'eng',revision:'fixture' };
  assert.match((await buttons('done'))[1].callback_data,/^aj:u:/);
  enabled=false;
  assert.equal((await buttons('done')).length,1,'completed downloads survive disabled AI');
});

test('AI download button does not call the engine and refuses stale, partial and missing result files', async t => {
  const { downloads } = require('../../telegram/tglibrary');
  const bot = require('../../telegram/tgbot')._t;
  const notice = require('../../telegram/tgnotify').notify;
  const candidate = {...jobs.fromPath(path('ass',7)),site:'subdl'};
  let present = true, tokenState = true;
  const key = 'a'.repeat(24), sends = [], calls = [];
  t.mock.method(db,'loadDoc',async (ns,k) => {
    if (ns === 'ai-action' && tokenState && k === key) return candidate;
    if (ns === 'job' && present && k === candidate.key) return {content:'ASS COMPLETED'};
    return null;
  });
  t.mock.method(notice,'titleOf',async()=> 'Fixture');
  t.mock.method(downloads,'sendDoc',async (...args) => { sends.push(args); });
  t.mock.method(axios,'post',async (url,payload) => { calls.push([url,payload]); return {data:{ok:true,result:{}}}; });
  t.mock.method(axios,'get',async()=>assert.fail('download button must never call source or translation routes'));
  const cq = { id:'test', data:'aj:d:'+key, message:{chat:{id:7},message_id:1} };
  await bot.onAiAction(cq);
  assert.equal(sends.length,1);
  assert.equal(sends[0][2].toString(),'ASS COMPLETED');
  assert.match(sends[0][1],/\.ass$/);
  present=false;
  await bot.onAiAction(cq);
  tokenState=false;
  await bot.onAiAction(cq);
  assert.equal(sends.length,1);
  assert.match(calls.at(-1)[1].text,/قديم/);
});

test('AI batch ZIP reads the resolved job only, excludes partials, and preserves video names', async t => {
  const { packs, downloads } = require('../../telegram/tglibrary');
  const Zip = require('adm-zip');
  const doneKey = jobs.fromPath(path('ass',7)).key;
  const chat = 49494, read = [];
  t.mock.method(db,'loadDoc',async (_,key)=>{ read.push(key); return {content:'fixture ASS'}; });
  let menu, files;
  packs.init({slugTitle:downloads.slugTitle,fileNameOf:downloads.fileNameOf,
    trackKey:()=>assert.fail('AI ZIP used ARA cache key'),
    tg:async (_,body)=>{ menu=body; return {message_id:1}; }, answerCb:async()=>{},logErr:()=>{},
    sendDoc:async (_,name,data)=>{ files=new Zip(data).getEntries().map(e=>[e.entryName,e.getData().toString()]); }});
  async function wait(text) {
    for (let i=0;i<100 && !menu?.text.includes(text);i++) await new Promise(r=>setTimeout(r,5));
    assert.ok(menu?.text.includes(text),menu?.text);
    await new Promise(setImmediate);
  }
  async function click(label,next) {
    const button=menu.reply_markup.inline_keyboard.flat().find(b=>b.text.includes(label));
    assert.ok(button,label);
    await packs.callback({data:button.callback_data,message:{chat:{id:chat}}});
    await wait(next);
  }
  await packs.startBatchDownload(chat,{ai:true,title:'Fixture',startId:id,ext:'ass',track:7,eps:[
    {kind:'ep',id,season:2,ep:4,track:7,result:{kind:'done',jobKey:doneKey}},
    {kind:'ep',id:'tt9009001:2:5',season:2,ep:5,track:7,result:{kind:'partial'}}
  ]});
  await click('فيديوهاتي','ابعث مثال');
  await packs.input(chat,'مثال 2-4.mkv');
  await wait('مثال 2-4');
  await click('بالأسماء المختارة','الحلقات الناقصة');
  await click('نزّل ZIP','تم إرسال');
  assert.deepEqual(files,[['مثال 2-4.ass','fixture ASS']]);
  assert.deepEqual(read,[doneKey]);
});

test('actual AI next-episode prefetch chooses a pinned source, otherwise the nearest same-format track', async t => {
  const { prefetch } = require('../../core/core');
  t.mock.method(settings,'get',()=>true);
  const started = [];
  let pinned = true;
  t.mock.method(axios,'get',async url => {
    if (url.includes('cinemeta')) return {data:{meta:{videos:[{season:1,episode:1},{season:1,episode:2},{season:1,episode:3}]}}};
    if (url.includes('/subtitles/')) {
      return {data:{subtitles:[
        {url:'https://example.test'+path('srt',1,'','tt8000800:1:2'),sourcePinned:pinned},
        {url:'https://example.test'+path('srt',2,'','tt8000800:1:2')},
        {url:'https://example.test'+path('ass',7,'','tt8000800:1:2'),sourcePinned:true}
      ]}};
    }
    if (url.includes('/stream-ai.')) { started.push(new URL(url)); return {status:200}; }
    return {data:{}};
  });
  await prefetch._t.runNextEpisodePrefetch({targetId:'tt8000800:1:1',trackNum:'4',label:'SRT',port:7000});
  assert.equal(started[0]?.searchParams.get('track'),'1');
  pinned = false;
  await prefetch._t.runNextEpisodePrefetch({targetId:'tt8000800:1:2',trackNum:'4',label:'SRT',port:7000});
  assert.equal(started[1]?.searchParams.get('track'),'2');
  assert.ok(started.every(u=>u.searchParams.get('prefetch')==='1' && u.pathname.endsWith('srt')));
});

test('AI batch uses the shared menu, model and gap, and stops before dispatching the next episode', async t => {
  const { _t: bot, noteContext } = require('../../telegram/tgbot');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-09T00:00:00Z')});
  t.mock.method(settings,'get', k=>k==='show_ai_always');
  let menu;
  t.mock.method(axios,'post',async (_url,data)=>{
    if (data.reply_markup) menu=data.reply_markup.inline_keyboard;
    return {data:{ok:true,result:{message_id:5}}};
  });
  await bot.askCount(123);
  assert.deepEqual(menu.flat().map(it=>it.callback_data),['bn:4','bn:6','bn:8','bn:10','bn:ALL','bn:END','bn:0']);
  const raw=JSON.stringify({model:A,keys:['fixture']});
  noteContext({params:{config:raw},query:{},headers:{host:'localhost'}});
  const seen=[];
  t.mock.method(axios,'get',async url=>{
    if (url.includes('/stream-ai.ass')) {
      const u=new URL(url);
      seen.push(JSON.parse(decodeURIComponent(u.pathname.split('/')[1])).batchCorrectorModel);
      return {status:200,headers:{'content-disposition':'attachment; filename=Trans-Wait-ASS.ass'},data:'wait'};
    }
    return {data:{meta:{videos:[{season:1,episode:1},{season:1,episode:2},{season:1,episode:3},{season:1,episode:4}]}}};
  });
  const first='tt8800881:1:1';
  await bot.startBatch({chat:{id:123},messageId:5,targetId:first,title:'Fixture',head:['Fixture'],
    track:{ai:true,ext:'ass',track:7,path:'/'+encodeURIComponent(raw)+path('ass',7,'',first)},
    count:4,allMode:'series',remainingIds:[first,'tt8800881:1:2','tt8800881:1:3','tt8800881:1:4'],model:B,gapMs:600000});
  await new Promise(setImmediate);
  assert.deepEqual(seen,[B]);
  assert.equal(bot.isBatchActive(),true);
  t.mock.timers.tick(599999);
  await new Promise(setImmediate);
  assert.deepEqual(seen,[B]);
  await bot.stopBatch(123);
  await new Promise(setImmediate);
  assert.equal(bot.isBatchActive(),false);
  assert.deepEqual(seen,[B]);
});

test('AI episode clear deletes SRT and ASS result keys only; targeted clear keeps other formats', async t => {
  const app = require('../../index');
  const s = jobs.fromPath(path('srt',2,'he'));
  const a = jobs.fromPath(path('ass',7));
  const calls=[];
  t.mock.method(db,'aiJobsByEpisode',async () => [s,a,{...a,key:'ARA-ASS_'+id+'_track1'}]);
  t.mock.method(db,'savedListsForEpisodes',async () => []);
  t.mock.method(db,'deleteDoc',async (ns,key) => {calls.push([ns,key]);return 1;});
  t.mock.method(db,'deleteMap',async () => assert.fail('clear removed line cache'));
  const one = await app._aiTest.clearAiJobs([id],s.key);
  assert.deepEqual(one,{deleted:1,failed:0});
  assert.deepEqual(calls,[['job',s.key]]);
  calls.length=0;
  assert.deepEqual(await app._aiTest.clearAiJobs([id]),{deleted:2,failed:0});
  assert.deepEqual(calls,[['job',s.key],['job',a.key]]);
});

test('AI remains partial if both real handler models stay unable to complete the missing line', async t => {
  const { shared } = require('../../ai/ai');
  t.mock.timers.enable({ apis:['setTimeout'] });
  t.mock.method(db,'loadMap',async () => new Map([[0,'محفوظ']]));
  t.mock.method(db,'saveMap',async () => assert.fail('bad model rows must not be saved'));
  const calls=[];
  t.mock.method(axios,'post',async (url,payload) => {
    const data = payload.contents[0].parts[0].text;
    const pending = JSON.parse(data.slice(data.lastIndexOf('Content to translate:\n') + 'Content to translate:\n'.length));
    calls.push([url.includes(B) ? B : A,pending.map(it=>it.id)]);
    return tr([]);
  });
  let result;
  const pending = shared.translateAllCues([{text:'אחד'},{text:'שניים'}],['fixture-still-partial'],A,2,
    'parity-remaining', '', 'he', false, true).then(r=>{result=r;});
  for (let i=0; i<8 && !result; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(12000);
  }
  await pending;
  assert.equal(result.missing,1);
  assert.ok(calls.every(c=>c[1].length===1 && c[1][0]===1));
  assert.equal(require('../../ai/translation-engine').race.bothModelsFailed(result,new Set(result.attemptedModels)),true);
  assert.match(result.texts[0],/محفوظ/);
});

test('AI batch plans dispatch exactly 4, 6, 8 and 10 ready results using shared scheduling across seasons', async t => {
  const { _t: bot, noteContext } = require('../../telegram/tgbot');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-09T00:00:00Z')});
  t.mock.method(settings,'get', k=>k==='show_ai_always');
  t.mock.method(axios,'post',async()=>({data:{ok:true,result:{message_id:5}}}));
  const raw='{}';
  noteContext({params:{config:raw},query:{},headers:{host:'localhost'}});
  const seen=[];
  t.mock.method(axios,'get',async input=>{
    const url=new URL(input);
    if (url.pathname.includes('/stream-ai.srt')) {
      seen.push(url.searchParams.get('id'));
      return {status:200,headers:{'content-disposition':'attachment; filename=Trans-Track1-SRT.srt'},data:'cached'};
    }
    if (url.pathname.includes('/subtitles/')) {
      const ep = url.pathname.split('/').at(-1).replace('.json','');
      return {status:200,data:{subtitles:[{url:'https://example.test'+path('srt',1,'',ep),id:'nuvio-ai-srt-1',sourceLang:'eng',ready:true}]}};
    }
    return {data:{meta:{videos:[]}}};
  });
  for (const count of [4,6,8,10]) {
    const imdb='tt880044'+count;
    const all=Array.from({length:count},(_,i)=>imdb+':'+(i<3?'1:'+(i+1):'2:'+(i-2)));
    const first=all[0], offset=seen.length;
    await bot.startBatch({chat:{id:456},messageId:5,targetId:first,title:'Fixture',head:['Fixture'],
      track:{ai:true,ext:'srt',track:1,path:path('srt',1,'',first)},
      count,allMode:'series',remainingIds:all,gapMs:300000});
    for (let i=0;i<count+3 && bot.isBatchActive();i++) {
      await new Promise(setImmediate);
      t.mock.timers.tick(310000);
    }
    assert.equal(bot.isBatchActive(),false);
    assert.deepEqual(seen.slice(offset),all);
  }
});

test('an explicit AI pin can take the first slot beyond the capped pool without changing ordinary ranking', async () => {
  const { createAiSlots } = require('../../core/core-support').aiSlots;
  const saved=new Map();
  const slots = createAiSlots({
    db:{loadList:async k=>saved.get(k),saveList:async (k,_hash,_id,v)=>{saved.set(k,structuredClone(v));return true;}},
    limit:4,maxCandidates:1, validate:async()=>null, searchMs:20,itemMs:20,raceMs:p=>p
  });
  const items=Array.from({length:7},(_,i)=>({url:source.replace('fixture','pin-'+i),lang:'eng',name:'release '+i,_site:'subdl'}));
  assert.deepEqual((await slots.list('original',items)).map(s=>s.url),items.slice(0,4).map(s=>s.url));
  const pinned=await slots.list('pinned',items,[{track:1,item:items[6]}]);
  assert.equal(pinned[0].url,items[6].url);
  assert.equal(pinned.length,4);
  assert.equal(new Set(pinned.map(x=>x.url)).size,4);
  assert.match((await slots.describe('pinned',items[6].url)).name,/release 6/);
});

test('stored AI season and whole-series /get packs split at the existing ZIP limit without contacting providers', async t => {
  const { packs, downloads } = require('../../telegram/tglibrary');
  const Zip = require('adm-zip');
  const work = 'tt8030803';
  const entries = Array.from({length:9},(_,i)=>{
    const ep = work + (i < 5 ? ':1:'+(i+1) : ':2:'+(i-4));
    return jobs.fromPath(path(i%2 ? 'ass' : 'srt',i%2 ? 7 : 1,'',ep));
  });
  const read = [], archives=[];
  t.mock.method(db,'aiJobsByEpisode',async ids => entries.filter(d=>ids.includes(d.id)));
  t.mock.method(db,'savedListsForEpisodes',async()=>[]);
  t.mock.method(db,'existingDocKeys',async(_,keys)=>new Set(keys));
  const payload = 'ا'.repeat(2*1024*1024);
  t.mock.method(db,'loadDoc',async (ns,key)=> {
    assert.equal(ns,'job');
    read.push(key);
    return {content:payload};
  });
  t.mock.method(axios,'get',async()=>assert.fail('stored pack queried an external source'));
  let menu;
  packs.init({getMeta:async()=>({all:new Map([[1,5],[2,4]])}),slugTitle:downloads.slugTitle,
    tg:async (_,b)=>{menu=b;return {message_id:1};},answerCb:async()=>{},logErr:()=>{},
    sendDoc:async (_,filename,buf)=>archives.push({filename,entries:new Zip(buf).getEntries().map(x=>x.entryName)})});
  const chat=45452;
  async function wait(text) {
    for(let i=0;i<300 && !menu?.text.includes(text);i++) await new Promise(r=>setTimeout(r,5));
    assert.ok(menu?.text.includes(text),menu?.text);
    await new Promise(setImmediate);
  }
  async function click(label,next) {
    const b=menu.reply_markup.inline_keyboard.flat().find(x=>x.text.includes(label));
    assert.ok(b,label);
    await packs.callback({data:b.callback_data,message:{chat:{id:chat}}});
    await wait(next);
  }
  for (const [scope,n,parts] of [['م 1',5,1],['كل المسلسل',9,2]]) {
    const before=archives.length, count=read.length;
    await packs.start(chat,work); await wait('نطاق');
    await click(scope,'اختَر الترجمات');
    await click('AI المحفوظة','محفوظة لـ '+n);
    await click('جهّز ZIP','تغطية الملفات');
    await click('نزّل ZIP','تم إرسال');
    const files=archives.slice(before);
    assert.equal(files.length,parts);
    assert.equal(files.flatMap(x=>x.entries).length,n);
    assert.ok(files.flatMap(x=>x.entries).every(name=>/AI\.track1\./.test(name)));
    assert.equal(read.length-count,n);
  }
});
});

describe('corrector-long-track.test.js', () => {
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { database: db } = require('../../core/core');
const { notify } = require('../../telegram/tgnotify');
const { correctAllCues, handleCorrectionAss, handleCorrectionSrt } = require('../../ai/corrector');
const { shared } = require('../../ai/ai');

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
});

describe('external-sub.test.js', () => {
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse, processSub } = require('../../telegram/tglibrary').external;
const corrector = require('../../ai/corrector');
const { shared } = require('../../ai/ai');

const srt = '1\n00:00:01,000 --> 00:00:03,000\n<i>Hello</i> there\n';
const vtt = 'WEBVTT\n\nNOTE Keep this note\n\n00:01.000 --> 00:03.000 align:start\n<v Sam>Hello</v>\n';
const ass = '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
  + 'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\i1}Hello\\Nfriend\n';

test('round trips subtitle formats with styling, overrides, timing and metadata intact', () => {
  for (const [ext, text] of Object.entries({srt, vtt, ass, ssa: '[V4 Styles]\n'+ass, txt: 'Hello'})) {
    const sub = parse(Buffer.from(text), 'demo.'+ext);
    assert.equal(sub.ext, ext);
    assert.equal(sub.render(sub.cues.map(c => c.text)), text);
  }
  const sub = parse(Buffer.from('\uFEFF'+srt, 'utf16le'), 'demo.srt');
  assert.equal(sub.cues[0].end, '00:00:03,000');
  assert.equal(sub.render(['أهلاً', 'بك']), srt.replace('Hello','أهلاً').replace('there','بك'));
  assert.throws(() => parse(Buffer.from('<html>Login</html>'), 'download.txt'));
});

test('translates dialogue then runs correction with title rules, rejecting incomplete results', async t => {
  const sub = parse(Buffer.from(vtt), 'demo.vtt');
  const pins = {p:['ناروتو']};
  t.mock.method(shared, 'resolveCastPromptBlock', async id => {
    assert.equal(id, 'tt12345');
    return 'cast';
  });
  const translator = t.mock.method(shared, 'translateAllCues', async (cues, keys, model, workers, cache, cast) => {
    assert.equal(cast, 'cast');
    assert.deepEqual(cues.map(c=>c.text), ['Hello']);
    return {texts:['اهلا'], missing:0};
  });
  t.mock.method(corrector, 'correctAllCues', async (cues, keys, model, cache, opts) => {
    assert.equal(opts.externalPins, pins);
    assert.equal(cues[0].text, 'اهلا');
    return {texts:['أهلاً'], missing:0};
  });
  const run = () => processSub(sub, 'translate', {keys:['fixture']}, 'tt12345', 'test', pins);
  assert.equal(await run(), vtt.replace('Hello','أهلاً'));
  translator.mock.mockImplementation(async () => ({missing:1}));
  await assert.rejects(run);
});
});

describe('telegram-get-movie.test.js', () => {
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { database, externalTracks, settings } = require('../../core/core');
const { notify } = require('../../telegram/tgnotify');
const { downloads, packs } = require('../../telegram/tglibrary');
const { _t: { parseRequest } } = require('../../telegram/tgbot');

const movieId = 'tt0993846';
const seriesId = 'tt0306414';
const episodeId = seriesId + ':1:2';
const formats = ['ara-srt', 'ara-ass', 'ai-srt', 'ai-ass', 'raw-srt', 'raw-ass'];
const example = Buffer.from('اختبار');
let nextChat = 800;

function fixture(t) {
  const chat = ++nextChat;
  const messages = [], requests = [], metaCalls = [], titles = [], docs = [];
  const errors = [];
  let searches = 0;
  const getMeta = async id => {
    metaCalls.push(id);
    return id === seriesId ? { all: new Map([[1, 12]]), title: 'Lost' } : null;
  };
  t.mock.method(externalTracks, 'list', async () => []);
  t.mock.method(database, 'aiJobsByEpisode', async () => []);
  t.mock.method(database, 'savedListsForEpisodes', async () => []);
  t.mock.method(settings, 'get', () => true);
  t.mock.method(notify, 'titleOf', async (id, type) => {
    titles.push([id, type]);
    return type === 'movie' ? 'The Wolf of Wall Street' : 'Lost';
  });
  t.mock.method(notify, 'describeEpisode', async () => null);
  t.mock.method(globalThis, 'fetch', async (url, opt) => {
    assert.match(url, /\/sendDocument$/);
    const file = opt.body.get('document');
    docs.push({ name: file.name, text: await file.text() });
    return { ok: true };
  });
  t.mock.method(axios, 'get', async url => {
    const u = new URL(url);
    requests.push(u.pathname + u.search);
    if (u.pathname.startsWith('/subtitles/')) {
      return { status: 200, data: { subtitles: formats.map(key => {
        const [kind, ext] = key.split('-');
        return { id: key, site: 'subdl', ready: true, url: 'https://example.invalid/stream-' + kind + '.' + ext + '?track=' + (key === 'ai-ass' ? 7 : 1) };
      }) } };
    }
    assert.match(u.pathname, /^\/stream-(ara|ai|raw)\.(srt|ass)$/);
    return { status: 200, headers: { 'content-disposition': 'attachment; filename="Trans-Track.srt"' }, data: example };
  });
  downloads.init({
    getMeta, parseRequest, cinemetaSearch: async () => { searches++; return []; },
    getCtx: () => ({ rawConfig: '', host: 'example.invalid', proto: 'https' }),
    loadLast: async () => null, loadCtx: async () => null, idsOf: async id => [id],
    tg: async (method, body) => { messages.push({ method, ...body }); return { message_id: messages.length }; },
    answerCb: async () => {}, scrub: s => s, logErr: (...args) => errors.push(args),
  });
  const callback = data => ({ data, message: { chat: { id: chat }, message_id: messages.length } });
  return {
    messages, metaCalls, titles, requests, docs, searches: () => searches,
    async open() {
      await downloads.onGetCmd(chat, '');
      const buttons = messages.at(-1).reply_markup.inline_keyboard.flat();
      assert.deepEqual(buttons.map(b => b.text), ['📦 تحميل بكج مسلسل', '📥 تحميل حلقات/أفلام']);
      await packs.callback(callback(buttons[1].callback_data));
      assert.match(messages.at(-1).text, /tt0993846/);
      assert.match(messages.at(-1).text, /tt0306414:1:2/);
      assert.match(messages.at(-1).text, /اسم ملف الفيديو/);
    },
    send: text => packs.input(chat, text),
    tracks: () => messages.findLast(m => m.reply_markup?.inline_keyboard.flat().some(b => b.callback_data.startsWith('gt:')))
      ?.reply_markup.inline_keyboard.flat().filter(b => /:\d+$/.test(b.callback_data)),
    async download(track) {
      await downloads.onGetCallback(callback(track.callback_data));
      assert.deepEqual(errors, []);
    },
  };
}

test('Telegram /get session lists and downloads all existing track groups for a bare movie ID', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send(movieId), true);
  assert.deepEqual(f.metaCalls, [movieId]);
  assert.deepEqual(f.titles, [[movieId, 'movie']]);
  assert.deepEqual(f.requests, ['/subtitles/movie/' + movieId + '.json?bgq=1&download=1']);
  assert.equal(f.searches(), 0);
  const tracks = f.tracks();
  assert.equal(tracks.length, 6);
  for (const button of tracks) await f.download(button);
  assert.deepEqual(f.docs.map(d => d.name), formats.map(key => 'The.Wolf.of.Wall.Street.subdl.' + key.split('-')[1]));
});

test('Telegram /get session keeps the full episode ID route and downloads the selected track', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send(episodeId), true);
  assert.deepEqual(f.metaCalls, []);
  assert.deepEqual(f.titles, [[episodeId, 'series']]);
  assert.deepEqual(f.requests, ['/subtitles/series/' + episodeId + '.json?bgq=1&download=1']);
  await f.download(f.tracks()[0]);
  assert.deepEqual(f.docs, [{ name: 'Lost.S01E02.subdl.srt', text: 'اختبار' }]);
});

test('bare series ID in the download session asks for season and episode without fetching tracks', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send(seriesId), true);
  assert.match(f.messages.at(-1).text, /مع الموسم والحلقة/);
  assert.deepEqual(f.requests, []);
  assert.equal(await f.send(episodeId), true);
  assert.deepEqual(f.metaCalls, [seriesId]);
  assert.equal(f.tracks().length, 6);
});

test('a film filename is matched exactly after the user provides its IMDb ID', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.send('ذئب وول ستريت.2013.mkv'), true);
  assert.match(f.messages.at(-1).text, /معرّف الفيلم/);
  assert.deepEqual(f.requests, []);
  assert.equal(f.searches(), 0);
  assert.equal(await f.send(movieId), true);
  await f.download(f.tracks()[1]);
  assert.deepEqual(f.docs, [{ name: 'ذئب وول ستريت.2013.ass', text: 'اختبار' }]);
});
});

describe('video-names.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVideoName, packNames } = require('../telegram-support').videoNames;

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
  const { packs } = require('../../telegram/tglibrary');
  const { database, externalTracks } = require('../../core/core');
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
  const { packs }=require('../../telegram/tglibrary');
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

test('batch ZIP reads only the selected episode tracks and includes recovered episodes on the next download', async t => {
  const { packs, downloads } = require('../../telegram/tglibrary');
  const { database } = require('../../core/core');
  const Zip = require('adm-zip');
  const chat = 512;
  const id = 'tt12345';
  const rep = {title:'Lost',startId:id+':2:1',ext:'srt',track:3,eps:[
    {kind:'ep',id:id+':2:1',season:2,ep:1,site:'subs',storageId:id+':1:25',track:1,res:false},
    {kind:'skip',why:'filler',season:2,ep:2},
    {kind:'ep',id:id+':2:3',season:2,ep:3,site:'subdl',track:3,result:{kind:'partial'}}
  ]};
  let menu, files;
  const dbKeys = [];
  t.mock.method(database,'loadDoc',async (_,key) => {
    dbKeys.push(key);
    return {content:key};
  });
  packs.init({slugTitle:downloads.slugTitle,fileNameOf:downloads.fileNameOf,
    trackKey:(label,id,n)=>[label,id,n].join('/'),
    tg:async (_,body)=>{menu=body; return {message_id:42};}, answerCb:async()=>{},logErr:()=>{},
    sendDoc:async (_,name,data)=>{files=new Zip(data).getEntries().map(e=>e.entryName).sort();}});
  async function wait(str) {
    for (let i=0;i<100 && !menu?.text.includes(str);i++) await new Promise(r=>setTimeout(r,5));
    assert.ok(menu?.text.includes(str),menu?.text);
    await new Promise(r=>setImmediate(r));
  }
  async function click(label,next) {
    const button=menu.reply_markup.inline_keyboard.flat().find(b=>b.text.includes(label));
    await packs.callback({data:button.callback_data,message:{chat:{id:chat}}});
    await wait(next);
  }
  await packs.startBatchDownload(chat,rep);
  await click('بالأسماء الأصلية','الحلقات الناقصة');
  assert.match(menu.text,/S02E03/);
  await click('نزّل ZIP','تم إرسال');
  assert.deepEqual(files,['Lost.S02E01.subs.srt']);
  assert.deepEqual(dbKeys,['ARA-SRT/tt12345:1:25/1']);
  rep.eps[2].result={kind:'done',targetId:id+':1:27'};
  await packs.startBatchDownload(chat,rep);
  await click('فيديوهاتي','ابعث مثال');
  await packs.input(chat,'لوست 2-1.mkv');
  await wait('لوست 2-1');
  await click('بالأسماء المختارة','تغطية الملفات');
  assert.doesNotMatch(menu.text,/الحلقات الناقصة/);
  await click('نزّل ZIP','تم إرسال');
  assert.deepEqual(files,['لوست 2-1.srt','لوست 2-3.srt']);
  assert.equal(dbKeys.at(-1),'ARA-SRT/tt12345:1:27/3');
});
});
