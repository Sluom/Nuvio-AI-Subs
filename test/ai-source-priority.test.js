'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { database: db, settings, aiSourcePins, sourcePins, prefetch } = require('../core/core');
const { notify } = require('../telegram/tgnotify');

const sites = {
    dl: ['https://dl.subdl.com/subtitle/', 'subdl'],
    subs: ['https://api.subsource.net/api/v1/subtitles/', 'subsource'],
    os: ['https://subs.strem.io/', 'os_mirror'],
    legacy: ['https://dl.opensubtitles.org/en/download/sub/', 'os_legacy']
};
const candidate = (site, id, ext, extras = {}) => ({
    url: sites[site][0] + id + '.' + ext,
    fileName: id + '.' + ext, lang: 'eng', format: ext,
    _source: sites[site][1], ...extras
});
const legacy = item => ({
    SubDownloadLink: item.url, SubFileName: item.fileName,
    SubFormat: item.format, IDSubtitleFile: item.url
});
const turn = () => new Promise(setImmediate);
const latch = () => { let resolve; const pending = new Promise(r => { resolve = r; }); return { pending, resolve }; };
let next = 0;

function setup(t, {
    dl = [], subs = [], os = [], fallback = [], pri = [], rejected = [], pins = [],
    enable = true, arabic = { srt: [], ass: [], correctorSrt: [] }
} = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [], writes = new Map();
    const id = 'tt815' + String(++next).padStart(4, '0');
    const get = settings.get.bind(settings);
    t.mock.method(settings, 'get', key => key === 'show_ai_always' ? enable : get(key));
    t.mock.method(require('express').application, 'listen', () => ({}));
    t.mock.method(require('../sources/araFetch'), 'getArabicSubsForCorrection', async () => arabic);
    t.mock.method(require('../sources/hebHindi'), 'getHebHindiSubs', async () => pri);
    t.mock.method(require('../sources/subdl'), 'getSubDL', async args => {
        assert.equal(args.imdbId, id);
        calls.push('dl');
        return await (typeof dl === 'function' ? dl() : dl);
    });
    t.mock.method(require('../sources/subsource'), 'getSubSource', async args => {
        assert.equal(args.imdbId, id);
        assert.equal(args.language, 'english');
        calls.push('subs');
        return await (typeof subs === 'function' ? subs() : subs);
    });
    t.mock.method(axios, 'get', async (url, opts) => {
        if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/')) {
            calls.push('os');
            return { data: { subtitles: await (typeof os === 'function' ? os() : os) } };
        }
        if (opts?.responseType === 'arraybuffer') {
            calls.push('download:' + url);
            assert.ok(pins.length, 'normal search must not download subtitle files');
            return { status: 200, data: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nvalid pinned subtitle\n') };
        }
        return { data: {} };
    });
    t.mock.method(global, 'fetch', async url => {
        assert.match(url, /^https:\/\/rest\.opensubtitles\.org\/search\//);
        calls.push('legacy');
        return { ok: true, json: async () => fallback.map(legacy) };
    });
    t.mock.method(aiSourcePins, 'forSeries', async () => pins);
    t.mock.method(sourcePins, 'forSeries', async () => []);
    t.mock.method(prefetch, 'alternateEpisodeListId', async () => null);
    t.mock.method(notify, 'titleOf', async () => '');
    t.mock.method(db, 'loadDoc', async () => null);
    t.mock.method(db, 'saveDoc', async () => true);
    t.mock.method(db, 'loadList', async (_key, hash) => hash === 'ai-slots'
        ? { pool: [], slots: [], rejected, repairs: [] } : null);
    t.mock.method(db, 'saveList', async (key, hash, _id, data) => {
        if (hash === 'ai-slots') writes.set(key, data);
        return true;
    });
    const filename = require.resolve('../index');
    delete require.cache[filename];
    const app = require(filename);
    const route = app._router.stack.find(s => [s.route?.path].flat().includes('/subtitles/:type/:reqId(*)')).route.stack[0].handle;
    return {
        calls, writes,
        start: async () => {
            const res = { set(){}, setHeader(){}, json(value){this.body=value;return value;} };
            await route({ params: { type:'movie', reqId:id+'.json' }, query:{ bgq:'1', manual:'1' },
                headers:{host:'nuvio.test'} }, res);
            return res.body.subtitles;
        },
        async done(promise) {
            await turn();
            for (let i = 0; i < 3; i++) { t.mock.timers.tick(1000); await turn(); }
            return promise;
        }
    };
}
const sources = (tracks, ext) => tracks.filter(x => x.id.startsWith('nuvio-ai-' + ext))
    .map(track => new URL(track.url).searchParams.get('url'));
const pool = (f, ext) => [...f.writes.entries()].find(([key]) => key.includes(':' + ext + ':'))?.[1].pool || [];

test('AI starts the three English providers concurrently and selects SubDL, SubSource, then OS for both formats', async t => {
    const slow = latch(), medium = latch(), fast = latch();
    const dl = [candidate('dl','dl-sdh','srt'), candidate('dl','dl','ass')];
    const subs = [candidate('subs','subs','srt'), candidate('subs','subs','ass')];
    const os = ['srt', 'ass'].flatMap(ext => [0,1,2,3].map(i => candidate('os','os-'+i,ext,{_source:undefined})));
    const f = setup(t,{dl:() => slow.pending, subs:() => medium.pending, os:() => fast.pending});
    const p = f.start();
    await turn();
    assert.deepEqual([...f.calls].sort(), ['dl','os','subs']);
    fast.resolve(os); await turn();
    medium.resolve(subs); await turn();
    assert.equal(f.calls.includes('legacy'), false, 'do not decide before SubDL responds');
    slow.resolve(dl);
    const tracks = await f.done(p);
    for (const ext of ['srt','ass']) {
        const expected = [...dl,...subs,...os].filter(x => x.format === ext).slice(0,4).map(x => x.url);
        assert.deepEqual(sources(tracks, ext), expected);
    }
    assert.equal(f.calls.includes('legacy'), false);
    assert.equal(tracks.find(x=>x.id==='nuvio-ai-ass-3').source, 'opensubtitles');
    assert.deepEqual(tracks.filter(x=>x.id.startsWith('nuvio-ai-ass')).map(x=>new URL(x.url).searchParams.get('track')),['7','8','9','10']);
});

for (const short of ['srt','ass']) {
    test(`only the shortage in ${short.toUpperCase()} admits legacy entries after primary results`, async t => {
        const full = short === 'ass' ? 'srt' : 'ass';
        const primary = [candidate('dl','first',short), candidate('subs','second',short)];
        const primaryFull = [0,1,2,3].map(i => candidate('os','full-'+i,full));
        const fallback = [candidate('legacy','backup-a',short),candidate('legacy','backup-b',short),candidate('legacy','ignored',full)];
        const f = setup(t,{dl:primary.slice(0,1),subs:primary.slice(1),os:primaryFull,fallback});
        const tracks = await f.done(f.start());
        assert.deepEqual(sources(tracks,short), [...primary, ...fallback.slice(0,2)].map(x => x.url));
        assert.deepEqual(sources(tracks,full), primaryFull.map(x => x.url));
        assert.ok(f.calls.includes('legacy'));
        assert.equal(pool(f,full).some(x => x._source === 'os_legacy'),false);
    });
}

test('invalid, duplicate and previously rejected hits do not prevent English fallback', async t => {
    const dl = candidate('dl','same','ass');
    const blocked = candidate('subs','rejected','ass');
    const broken = candidate('os','invalid','ass',{url:'not-a-url'});
    const flagged = candidate('os','known-bad','ass',{_bad:true});
    const srtRow = candidate('os','ordinary','srt');
    const backup = ['ass','srt'].flatMap(ext => [1,2,3].map(i => candidate('legacy','rescue-'+i,ext)));
    const f = setup(t,{dl:[dl],subs:[dl,blocked],os:[broken,flagged,srtRow],rejected:[blocked.url],fallback:backup});
    const tracks = await f.done(f.start());
    assert.deepEqual(sources(tracks,'ass'),[dl,...backup.filter(x=>x.format==='ass')].map(x=>x.url));
    assert.deepEqual(sources(tracks,'srt'),[srtRow,...backup.filter(x=>x.format==='srt')].map(x=>x.url));
});

test('ordinary non-English slots keep their order and Hebrew first slots count toward the SRT limit', async t => {
    const heb = [candidate('os','he1','srt',{lang:'heb'}),candidate('os','he2','srt',{lang:'heb'})];
    const english = [candidate('dl','en1','srt'),candidate('subs','en2','srt')];
    const ass = [0,1,2,3].map(i => candidate('os','full-'+i,'ass'));
    const french = candidate('os','fr','srt',{lang:'fre'});
    const german = candidate('dl','de','srt',{lang:'ger'});
    const hindi = candidate('os','hi','srt',{lang:'hin'});
    const f = setup(t,{dl:[english[0],german],subs:[english[1]],os:[...ass,french],pri:[...heb,hindi]});
    const tracks = await f.done(f.start());
    assert.deepEqual(sources(tracks,'srt'),[...heb,...english].map(x=>x.url));
    assert.deepEqual(pool(f,'srt').map(x=>x.url),[...heb,...english,french,german,hindi].map(x=>x.url));
    assert.equal(f.calls.includes('legacy'),false);
});

test('AI off with Arabic available does not start English searches or change the Arabic list', async t => {
    const f = setup(t,{enable:false,arabic:{srt:[candidate('dl','arabic','srt',{lang:'ara'})],ass:[],correctorSrt:[]}});
    const tracks = await f.done(f.start());
    assert.equal(tracks.length,2);
    assert.ok(tracks.every(x=> /\/stream-(ara|raw)\.srt/.test(x.url)));
    assert.deepEqual(f.calls,[]);
});

test('without Arabic the existing AI fallback still searches the three providers', async t => {
    const f = setup(t,{enable:false,dl:[candidate('dl','no-ar','srt')],fallback:[candidate('legacy','backup','ass')]});
    const tracks = await f.done(f.start());
    assert.ok(['dl','subs','os','legacy'].every(x=>f.calls.includes(x)));
    assert.equal(sources(tracks,'srt').length,1);
    assert.equal(sources(tracks,'ass').length,1);
});

test('an explicit legacy pin remains available ahead of the ordinary provider order', async t => {
    const pin = candidate('legacy','pinned-release','srt');
    const full = ['srt','ass'].flatMap(ext=>[1,2,3,4].map(i=>candidate('os','normal-'+i,ext)));
    const f = setup(t,{os:full,fallback:[pin],pins:[{kind:'srt',track:1,lang:'eng',site:'os_legacy',name:pin.fileName}]});
    const tracks = await f.done(f.start());
    assert.equal(sources(tracks,'srt')[0],pin.url);
    assert.equal(tracks.find(x=>x.sourcePinned)?.id,'nuvio-ai-srt-1');
    assert.ok(f.calls.includes('download:'+pin.url));
    assert.equal(pool(f,'ass').some(x=>x._source==='os_legacy'), false);
});

for (const ext of ['srt', 'ass']) {
    test(`${ext.toUpperCase()} fills four slots when the first 19 of 23 primary candidates were rejected`, async t => {
        const other = ext === 'srt' ? 'ass' : 'srt';
        const rejected = Array.from({length:19}, (_, i) => candidate('dl','rejected-'+i,ext));
        const dl = candidate('dl','valid-dl',ext);
        const subs = candidate('subs','valid-subs',ext);
        const os = [candidate('os','valid-os-1',ext),candidate('os','valid-os-2',ext)];
        const completeOther = Array.from({length:4}, (_, i) => candidate('os','other-'+i,other));
        const f = setup(t,{dl:[...rejected,dl],subs:[subs],os:[...os,...completeOther],rejected:rejected.map(x=>x.url)});
        const tracks = await f.done(f.start());
        const expected = [dl,subs,...os].map(x=>x.url);
        assert.deepEqual(sources(tracks,ext),expected);
        assert.deepEqual(pool(f,ext).map(x=>x.url),expected);
        assert.equal(f.calls.includes('legacy'),false,'the four valid primary candidates are sufficient');
    });
}
