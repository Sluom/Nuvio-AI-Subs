'use strict';

const { describe } = require('node:test');

describe('best-quality.test.js', () => {
'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { grade, verifyNames, sdhPenalty, commonBasis } = require('../telegram-support').bestQuality;
const { markProfile } = require('../../sources/mark-profile');
const { scenes, bestProfile, bestSignature, episodeWinner, deepEpisodes, episodeCatalog, parseJudgement } =
  require('../../telegram/tgsearch').bestEvidence;
const perfect = { language: 100, coverage: 100, punctuation: 100, accuracy: 100, reading: 100, reference: 'en' };
for (const [names, egypt, sdh, score] of [
  [100, 0, 0, 100],
  [80, 0, 0, 95],
  [50, 0, 0, 87.5],
  [0, 0, 0, 75],
  [100, 40, 0, 60],
  [100, 0, 40, 60],
  [0, 0, 40, 35],
  [100, 40, 40, 20],
  [0, 40, 40, 0]
])
  test('grade names=' + names + ' spelling=' + egypt + ' SDH=' + sdh + ' gives ' + score, () => {
    assert.equal(grade({ ...perfect, names, spellingPenalty: egypt, sdhPenalty: sdh }).score, score);
  });

function mentions(text, triples, options = {}) {
  const line = { text, id: 77, ...options };
  const samples = [{ arabic: [line] }, { arabic: [line] }];
  const claims = triples.map(([word, kind, mark]) => ({
    track: 1,
    episode: 'ep',
    scene: 0,
    line: 77,
    word,
    kind,
    mark,
    start: text.indexOf(word)
  }));
  return verifyNames(samples, claims.concat(claims.map((c) => ({ ...c, scene: 1 }))), 'ep', 1);
}
test('verified occurrences separate coverage, type, unmarked names and wrongly marked adjectives', () => {
  const result = mentions('ذهب ساسكي مع "ناروتو" إلى (كونوها) وهو «سعيد».', [
    ['ساسكي', 'person', 'none'],
    ['ناروتو', 'person', 'quote'],
    ['كونوها', 'entity', 'paren'],
    ['سعيد', 'ordinary', 'quote'],
    ['مزيف', 'person', 'quote'],
    ['ناروتو', 'person', 'none']
  ]);
  assert.equal(result.witnesses.length, 4);
  assert.equal(result.rejected, 4);
  assert.equal(result.rates.person, 50);
  assert.equal(result.rates.entity, 100);
  assert.equal(result.rates.type, 100);
  assert.equal(result.counts.ordinary, 1);
  assert.ok(result.limited);
  const swapped = mentions('ذهب (ساسكي) إلى "كونوها".', [
    ['ساسكي', 'person', 'paren'],
    ['كونوها', 'entity', 'quote']
  ]);
  assert.equal(swapped.score, 90);
  const plain = mentions('ذهب ساسكي إلى كونوها.', [
    ['ساسكي', 'person', 'none'],
    ['كونوها', 'entity', 'none']
  ]);
  assert.equal(plain.score, 0);
  assert.equal(grade({ ...perfect, nameEvidence: plain }).score, 75);
  const ambiguous = mentions('قال "علي" لصديقه "ساكون" اعتمد عليّ وسأكون هناك.', [
    ['علي', 'person', 'quote'],
    ['ساكون', 'person', 'quote']
  ]);
  assert.equal(ambiguous.counts.person, 2);
  assert.equal(ambiguous.rates.entity, null);
  const invalid = mentions('اعتمد عليّ وسأكون هناك.', [
    ['علي', 'person', 'none'],
    ['ساكون', 'person', 'none']
  ]);
  assert.equal(invalid.score, null);
  assert.equal(mentions('"هيا يا ساسكي!"', [['ساسكي', 'person', 'none']]).score, null);
  assert.equal(mentions('♪ هيا "ساسكي"', [['ساسكي', 'person', 'quote']]).score, null);
});
test('penalties require reliable SDH evidence and do not stack for multiple indicators', () => {
  const lines = ['[صوت جرس]', '[تصفيق الجمهور]', '[صوت خطوات]', '[موسيقى خافتة]'];
  const cues = (list) => list.map((text) => ({ text }));
  assert.equal(sdhPenalty(cues([...Array(20).fill('♪ أغنية'), lines[0]]), {}), 0);
  assert.equal(sdhPenalty(cues(Array(25).fill('(كونوها)')), {}), 0);
  const reliable = cues([...lines, ...lines, ...lines, ...lines, ...Array(20).fill('حوار')]);
  assert.equal(sdhPenalty(reliable, {}), 40);
  assert.equal(sdhPenalty(reliable, { sdhMeta: true, name: 'movie.SDH.srt' }), 40);
});

function fixture(ext, marked = false, number = 180) {
  const time = (seconds) => new Date(seconds * 1000).toISOString().slice(11, 23);
  const lines = Array.from({ length: number }, (_, i) => {
    const text = (marked ? 'قال «ناروتو» في (كونوها)' : 'قال ناروتو في كونوها') + ' اليوم ' + i + '.';
    const a = time(i * 6),
      b = time(i * 6 + 4);
    return ext === 'srt'
      ? i + 1 + '\n' + a.replace('.', ',') + ' --> ' + b.replace('.', ',') + '\n' + text
      : 'Dialogue: 0,' + a + ',' + b + ',Default,,0,0,0,,{\\i1}' + text;
  });
  return lines.join(ext === 'srt' ? '\n\n' : '\n');
}
test('original SRT and ASS preserve punctuation, detect duplicates and sample six distributed scenes', () => {
  for (const ext of ['srt', 'ass']) {
    const marked = bestProfile(fixture(ext, true), ext),
      plain = bestProfile(fixture(ext), ext);
    assert.notEqual(bestSignature(marked), bestSignature(plain));
    assert.equal(marked.stats.marks.quarters, 4);
    assert.equal(marked.stats.marks.parens, 180);
    const sample = scenes([plain, marked], [], 6);
    assert.ok(sample.every((s) => s.length === 6));
    assert.ok(sample[0][0].arabic[0].id < 40 && sample[0].at(-1).arabic[0].id > 130);
  }
  const stats = markProfile(['{\\pos(2,8)}<b>قال</b> "علي"', '«جملة كاملة»', '♪ «أغنية»', 'ذهب (']);
  assert.equal(stats.marked, 1);
  assert.equal(stats.unmatched, 1);
  assert.equal(stats.parens, 0);
});
test('archive plans maximize shared coverage, preserve scoped seasons and ignore ambiguity', () => {
  const catalog = new Map(Array.from({ length: 90 }, (_, i) => ['1:' + (i + 1), 'member']));
  assert.deepEqual(deepEpisodes([catalog, catalog], '1:1'), ['1:90', '1:45']);
  catalog.set('2:1', 'member');
  assert.deepEqual(deepEpisodes([catalog], '1:1'), ['1:90', '2:1']);
  assert.deepEqual(
    deepEpisodes(
      [
        new Map([
          ['1:1', 'a'],
          ['1:250', 'b']
        ])
      ],
      '1:1'
    ),
    ['1:250']
  );
  assert.deepEqual(deepEpisodes([new Map()], '1:1'), []);
  const m = episodeCatalog(
    ['Season 1/Ep 372.ass', 'Season 1/Ep 373.ass', 'Season 1/OVA 374.ass', 'Season 1/Ep 410.ass'],
    { url: 'https://dl.subdl.com/test', epInfo: { season: 1, episode: 372 }, ext: 'ass' },
    { requested: { season: 17, episode: 11 }, seasonSizes: new Map([[17, 20]]) }
  );
  assert.deepEqual([...m.keys()], ['17:11', '17:12']);
});
test('missing references and malformed judgements never invent scores; weak verified meaning vetoes winner', () => {
  const p = bestProfile(fixture('srt', true), 'srt');
  const file = {
    track: 1,
    episodeId: 'fixture',
    scenes: scenes([p], [], 3)[0],
    flags: { spellingPenalty: 0, sdhPenalty: 0 }
  };
  assert.equal(parseJudgement(file, {}, p).common, undefined);
  const j = parseJudgement(file, { language: 90, coverage: 95, accuracy: 100, punctuation: 90 }, p);
  assert.equal(j.accuracy, null);
  assert.ok(!commonBasis([j]).keys.includes('accuracy'));
  assert.equal(
    episodeWinner([
      { ...j, weakMeaning: true, common: 99, language: 100 },
      { ...j, common: 60, language: 40 }
    ]),
    null
  );
  assert.equal(episodeWinner([j]), null);
});

test('two-stage examination scores each actual package independently and returns partial results under deadline', async (t) => {
  const search = require('../../telegram/tgsearch'),
    { shared } = require('../../ai/ai'),
    axios = require('axios');
  const sceneData = fixture('srt', true, 42),
    alternate = sceneData.replaceAll('اليوم', 'غداً');
  const urls = [
    'https://dl.subdl.com/best-testing-A.zip',
    'https://dl.subdl.com/best-testing-B.zip',
    'https://dl.subdl.com/best-testing-C.zip'
  ];
  let requests = 0,
    downloads = 0,
    invalid = false,
    expireAfterFirst = false;
  const clock = Date.now.bind(Date);
  let offset = 0;
  t.mock.method(Date, 'now', () => clock() + offset);
  const session = (id) => ({
    type: 'series',
    imdb: id,
    targetId: id + ':1:1',
    requested: { season: 1, episode: 1 },
    config: {},
    tracks: urls.map((url, i) => ({
      url,
      source: 'subdl',
      name: 'test-' + i,
      ext: 'srt',
      track: i + 1,
      epInfo: { season: 1, episode: 1 }
    }))
  });
  search.init({
    getMeta: async () => ({ all: new Map([[1, 90]]) }),
    getCtx: () => ({ rawConfig: JSON.stringify({ keys: ['fixture'] }) }),
    withTimeout: (p) => Promise.resolve(p).catch(() => undefined)
  });
  t.mock.method(shared, 'acquireKey', async () => 'fixture');
  t.mock.method(shared, 'fetchAndExtractSub', async (url) => (url === urls[2] ? alternate : sceneData));
  t.mock.method(shared, 'subtitleEntryNames', async (url) =>
    url === urls[2] ? [] : ['S01E01.srt', 'S01E45.srt', 'S01E90.srt']
  );
  t.mock.method(shared, 'subtitleArchiveMember', async (url) => {
    downloads++;
    return url === urls[1] ? sceneData : alternate;
  });
  t.mock.method(axios, 'get', async () => ({ data: { subtitles: [] } }));
  t.mock.method(shared.axios, 'post', async (_, body) => {
    requests++;
    const files = JSON.parse(body.contents[0].parts[0].text.split('\n').at(-1));
    const results = files.map((f) => {
      const first = f.episodeId.endsWith(':1:1');
      const v = first ? (f.track === 3 ? 65 : 95) : f.track === 1 ? 40 : 94;
      return {
        episodeId: f.episodeId,
        track: f.track,
        language: v,
        coverage: v,
        punctuation: v,
        accuracy: 99,
        scenes: f.scenes.map(() => ({ verdict: 'unclear' })),
        names: []
      };
    });
    if (expireAfterFirst) offset = 180000;
    return {
      data: { candidates: [{ content: { parts: [{ text: invalid ? 'invalid' : JSON.stringify({ results }) }] } }] }
    };
  });
  const groups = await search.evaluateBestTracks(session('tt9012345'), async () => {});
  const result = groups[0];
  assert.equal(result.compared, 2);
  assert.equal(result.pinWinner, 2);
  assert.equal(result.entries.find((r) => r.track.track === 2).duplicateOf, 1);
  assert.ok(
    result.entries
      .filter((r) => r.track.track !== 3)
      .every((r) => r.additional.length === 2 && r.accuracy === null)
  );
  assert.ok(requests >= 2 && requests <= 3);
  assert.equal(downloads, 4);
  const before = requests;
  const film = { ...session('tt9012346'), type: 'movie', tracks: [session('id').tracks[0]] };
  invalid = true;
  const [single] = await search.evaluateBestTracks(film, async () => {});
  assert.equal(single.winner, undefined);
  assert.equal(single.entries[0].score, undefined);
  assert.equal(requests, before + 1);
  invalid = false;
  expireAfterFirst = true;
  const slow = session('tt9012347');
  const [partial] = await search.evaluateBestTracks(slow, async () => {});
  assert.ok(partial.entries.some((r) => Number.isFinite(r.score)));
  assert.equal(partial.pinWinner, undefined);
  assert.ok(slow.timedOut);
  const expired = session('tt9012348');
  expired.bestDeadline = Date.now() - 10;
  const count = requests;
  const [empty] = await search.evaluateBestTracks(expired, async () => {});
  assert.ok(empty.entries.every((r) => r.failed));
  assert.equal(requests, count);
});

test('season coverage inspects availability only, including uncertain and missing releases', async (t) => {
  const search = require('../../telegram/tgsearch');
  const shared = require('../../ai/ai').shared;
  const base = 'https://dl.subdl.com/subtitle/';
  const track = { source: 'subdl', ext: 'srt', url: base + '100.zip', name: 'Group S01 WEB-DL' };
  const rows = new Map([
    [1, { ...track, fileName: track.name, uploader: 'alice' }],
    [2, { url: base + '200.zip', fileName: 'Group S02 WEB-DL', uploader: 'alice' }],
    [3, { url: base + '300.zip', fileName: 'Group S03 WEB-DL', uploader: 'bob' }]
  ]);
  const catalogCalls = [];
  let generations = 0,
    extractions = 0;
  search.init({ getMeta: async () => ({ all: new Map([1, 2, 3, 4, 5].map((s) => [s, 10])) }) });
  t.mock.method(shared.axios, 'post', async () => {
    generations++;
  });
  t.mock.method(shared, 'subtitleArchiveMember', async () => {
    extractions++;
  });
  t.mock.method(shared, 'subtitleEntryNames', async (url) => [
    'S0' + url.slice(base.length, base.length + 1) + 'E01.srt'
  ]);
  t.mock.method(require('../../sources/subdl'), 'fetchOfficial', async ({ season, episode }) => {
    catalogCalls.push(episode);
    if (season === 5) throw Error('temporary catalog outage');
    return rows.has(season) ? [rows.get(season)] : [];
  });
  const session = {
    imdb: 'tt9004545',
    requested: { season: 1, episode: 1 },
    coverageKeys: { subdlKey: 'fixture' }
  };
  const checked = await search.scanBestSeasons(session, { track }, () => true);
  assert.deepEqual(
    checked.map((s) => s.status),
    ['pack', 'owner', 'similar', 'none', 'unknown']
  );
  assert.ok(catalogCalls.every((ep) => ep === 1));
  assert.equal(generations, 0);
  assert.equal(extractions, 0);
});

test('regular SRT and ASS prefer measurable marking within a release tier and preserve a matching pin', async (t) => {
  const ara = require('../../sources/araFetch');
  const { settings } = require('../../core/core');
  const get = settings.get.bind(settings);
  t.mock.method(settings, 'get', (k) => (/^(srt|ass)_slots$/.test(k) ? 'subdl' : get(k)));
  for (const ext of ['srt', 'ass']) {
    const files = ['A', 'B', 'C'].map((name, i) => ({
      _site: 'subdl',
      format: ext,
      _sig: i < 2 ? 'same' : 'different',
      url: 'https://dl.subdl.com/subtitle/' + (900 + i) + '.zip',
      _verified: true,
      fileName: 'Group.' + name,
      _punct: i === 0 ? 0.02 : i === 1 ? 0.72 : 0.42,
      _badSpelling: false,
      _isSdh: false
    }));
    const empty = { srtList: [], assList: [] };
    const opts = {
      legacyPre: empty,
      osPre: empty,
      subdlPre: { ...empty, [ext + 'List']: files },
      subsourcePre: empty,
      oscomPre: empty,
      verifiedZipItems: files,
      priorityPins: true,
      quietPins: true
    };
    const select = (pins) => {
      const v = ara._t.buildFinalArabicLists({ ...opts, pins });
      return ext === 'srt' ? v.correctorSrt : v.ass;
    };
    assert.equal(select([])[0].url, files[1].url);
    assert.equal(
      select([{ kind: ext, track: 1, site: 'subdl', pack: '900', name: 'Group.A' }])[0].url,
      files[0].url
    );
    assert.ok(files.every((f) => f.score === undefined && f.sdhPenalty === undefined));
  }
});

test('missing entity evidence stays unavailable and a continuing sentence gets no automatic punctuation deduction', () => {
  const p = bestProfile(
    '1\n00:00:01,000 --> 00:00:03,000\nقال «علي» إنه\n\n2\n00:00:03,000 --> 00:00:04,000\nسيعود غداً.',
    'srt'
  );
  const f = {
    flags: { spellingPenalty: 0, sdhPenalty: 0 },
    episodeId: 'tt:1:1',
    track: 1,
    scenes: scenes([p], [], 3)[0]
  };
  const j = parseJudgement(f, { language: 100, coverage: 100, punctuation: 100, names: [] }, p);
  assert.equal(j.punctuation, 100);
  assert.equal(j.nameEvidence.rates.entity, null);
  assert.equal(j.nameEvidence.limited, true);
});

test('matching form and release season are required for bare numbered members', () => {
  const members = ['001.srt', '045.srt', '090.srt', '045.ass'];
  const track = {
    url: 'https://dl.subdl.com/bare-numbered.zip',
    ext: 'srt',
    epInfo: { season: '1', episode: '1' }
  };
  const session = { requested: { season: 1, episode: 1 }, seasonSizes: new Map([[1, 90]]) };
  assert.deepEqual([...episodeCatalog(members, track, session)], []);
  assert.deepEqual(
    [...episodeCatalog(members, { ...track, name: 'Show.S01.Group' }, session).keys()],
    ['1:1', '1:45', '1:90']
  );
});

test('an unmarked competitor cannot hide swapped mark types on another track', () => {
  const goodMeaning = {
    accuracy: 100,
    reference: 'en',
    language: 100,
    reading: 100,
    coverage: 100,
    punctuation: 100
  };
  const unmarked = {
    ...goodMeaning,
    nameEvidence: mentions('ذهب ساسكي إلى كونوها.', [
      ['ساسكي', 'person', 'none'],
      ['كونوها', 'entity', 'none']
    ])
  };
  const swapped = {
    ...goodMeaning,
    nameEvidence: mentions('ذهب (ساسكي) إلى «كونوها».', [
      ['ساسكي', 'person', 'paren'],
      ['كونوها', 'entity', 'quote']
    ])
  };
  const basis = commonBasis([unmarked, swapped]);
  assert.equal(grade(swapped, basis.keys, basis.nameKeys).score, 97.5);
  assert.equal(grade(unmarked, basis.keys, basis.nameKeys).score, 75);
});

test('Telegram result pages retain format buttons, witness, coverage-only action and explicit pin confirmation', async (t) => {
  const { createBestMenu } = require('../../telegram/tgnotify');
  const { sourcePins } = require('../../core/core');
  const tracks = ['srt', 'ass'].flatMap((ext) =>
    Array.from({ length: 4 }, (_, i) => ({
      ext,
      track: i + 1,
      site: 'subdl',
      source: 'subdl',
      url: 'https://dl.subdl.com/subtitle/' + (321 + i) + '.zip',
      targetId: 'tt9022222:1:1',
      name: 'Group.' + 'a'.repeat(940)
    }))
  );
  const edits = [];
  let evaluations = 0,
    pinCalls = 0;
  const existing = { kind: 'srt', track: 1, site: 'subsource', pack: '998', name: 'Different' };
  t.mock.method(sourcePins, 'add', async (_id, pin, options) => {
    pinCalls++;
    assert.equal(options.moveToFirst, true);
    assert.equal(pin.track, 1);
    return options.expectedPin === JSON.stringify(existing)
      ? { ok: true }
      : { ok: false, reason: 'changed', current: existing };
  });
  const shown = (awaitable) => Promise.resolve(awaitable);
  const menu = createBestMenu({
    tg: async () => ({ message_id: 5 }),
    rtl: String,
    latin: String,
    loadCtx: async () => {},
    getCtx: () => ({ rawConfig: '{}' }),
    withTimeout: shown,
    fetchTracks: async () => tracks,
    MAX_TRACK: 4,
    editMsg: async (msg, text, markup) => edits.push({ text, markup }),
    logErr: (_label, err) => {
      throw err;
    },
    answerCb: async () => {},
    search: {
      BEST_DURATION_MS: 175000,
      evaluateBestTracks: async (session) => {
        evaluations++;
        session.duration = 12;
        return ['srt', 'ass'].map((ext) => ({
          ext,
          winner: 1,
          compared: 4,
          entries: tracks
            .filter((t) => t.ext === ext)
            .map((track) => ({
              track,
              episodeId: track.targetId,
              score: 56,
              base: 96,
              reading: 100,
              language: 96,
              coverage: 96,
              spellingPenalty: 0,
              sdhPenalty: 40,
              nameEvidence: mentions('قال «علي» ذلك.', [['علي', 'person', 'quote']]),
              additional: []
            }))
        }));
      }
    }
  });
  await menu.askBest(99);
  const s = menu.current();
  await menu.showBestTracks(
    s,
    { imdb: 'tt9022222', season: 1, episode: 1, targetId: 'tt9022222:1:1' },
    'Fixture',
    'series'
  );
  const press = (op, arg) =>
    menu.onBestCallback({
      message: { chat: { id: 99 }, message_id: 5 },
      data: [op, s.token, arg].filter(Boolean).join(':')
    });
  await press('br');
  await new Promise(setImmediate);
  assert.equal(s.stage, 'done');
  assert.equal(evaluations, 1);
  for (let i = 0; i < s.pages; i++) {
    await press('bv', String(i));
    const page = edits.at(-1);
    assert.ok(page.text.length <= 4096);
    assert.match(page.text, /SDH −40/);
    const buttons = page.markup.inline_keyboard.flat();
    assert.ok(buttons.some((b) => b.callback_data.startsWith('bsm:')));
    assert.ok(buttons.some((b) => b.callback_data.startsWith('bp:')));
    assert.ok(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64));
    assert.ok(!buttons.some((b) => /إعادة تقييم/.test(b.text)));
  }
  await press('bw', 'srt-1');
  assert.match(edits.at(-1).text, /علي/);
  assert.equal(pinCalls, 0);
  await press('bp', 'srt-1');
  assert.equal(pinCalls, 0);
  await press('bpg', 'srt-1');
  assert.equal(s.confirm.id, 'srt-1');
  assert.ok(!s.results[0].entries[0].pinned);
  await press('bc', s.confirm.token);
  assert.equal(s.results[0].entries[0].pinned, true);
  assert.equal(pinCalls, 2);
});

test('all twelve prefixes preserve exact person and place offsets with and without marks', () => {
  const prefixes = ['و', 'أ', 'ب', 'ل', 'ك', 'ف', 'وب', 'ول', 'وك', 'فب', 'فل', 'فك', 'وَبِـ'];
  for (const [word, kind, left, right] of [
    ['ساسكي', 'person', '"', '"'],
    ['بغداد', 'entity', '(', ')'],
    ['علي', 'person', '«', '»']
  ]) {
    for (const prefix of prefixes) {
      for (const [token, mark] of [
        [prefix + word, 'none'],
        [prefix + left + word + right, kind === 'person' ? 'quote' : 'paren'],
        [left + prefix + word + right, kind === 'person' ? 'quote' : 'paren']
      ]) {
        const text = 'تحدثنا عن ' + token + ' اليوم.';
        const r = mentions(text, [[word, kind, mark]]);
        assert.equal(r.witnesses.length, 1, text);
        assert.equal(r.witnesses[0].start, text.indexOf(word));
        assert.equal(r.witnesses[0].mark, mark);
        assert.equal(r.counts[kind], 1, 'overlapping scenes count once');
      }
    }
  }
});

test('prefix witnesses keep full names and exclude unsupported splits and ambiguous ordinary uses', () => {
  for (const word of ['وسام', 'بسام', 'فريد', 'وليد']) {
    for (const [prefix, left, right, mark] of [
      ['', '', '', 'none'],
      ['', '"', '"', 'quote'],
      ['و', '', '', 'none']
    ]) {
      const text = 'جاء ' + prefix + left + word + right + '.';
      const r = mentions(text, [
        [word, 'person', mark],
        [word.slice(1), 'person', mark]
      ]);
      assert.deepEqual(
        r.witnesses.map((w) => [w.word, w.start]),
        [[word, text.indexOf(word)]],
        text
      );
    }
  }
  for (const [text, word] of [
    ['سأكون هناك', 'ساكون'],
    ['واعتمد عليّ', 'علي'],
    ['جاء ولكن تأخر', 'لكن'],
    ['جاء ولكن تأخر', 'كن'],
    ['كيف حدث ذلك', 'يف'],
    ['مررت بصديقساسكي', 'ساسكي'],
    ['هذا خبر وسعيد جدا', 'سعيد'],
    ['عاد بساسكيان', 'ساسكي'],
    ['ذهب ووالساسكي', 'ساسكي'],
    ['النظام 2وساسكي', 'ساسكي'],
    ['عاد وهو بخير', 'خير']
  ]) {
    assert.equal(mentions(text, [[word, 'person', 'none']]).witnesses.length, 0, text);
  }
  const r = mentions('جاء وساسكي.', [
    ['ساسكي', 'person', 'none'],
    ['وساسكي', 'person', 'none']
  ]);
  assert.equal(r.counts.person, 0, 'conflicting segmentation across the same token is unresolved');
});

test('pin recommendations require independent packages scoring a shared extra episode', async (t) => {
  const search = require('../../telegram/tgsearch');
  const { shared } = require('../../ai/ai');
  const tracks = [1, 2].map((i) => ({
    source: 'subdl',
    ext: 'srt',
    track: i,
    epInfo: { season: 1, episode: 1 },
    name: 'Release ' + i,
    url: 'https://dl.subdl.com/subtitle/' + (85000 + i) + '.zip'
  }));
  let available;
  const base = fixture('srt', true, 60);
  t.mock.method(shared, 'fetchAndExtractSub', async (url) =>
    url === tracks[0].url ? base : base.replaceAll('اليوم', 'البارحة')
  );
  t.mock.method(shared, 'subtitleEntryNames', async (url) =>
    (available.get(url) || [1]).map((ep) => 'S01E' + ep + '.srt')
  );
  t.mock.method(shared, 'subtitleArchiveMember', async () => base);
  t.mock.method(require('axios'), 'get', async () => ({ data: { subtitles: [] } }));
  t.mock.method(shared, 'acquireKey', async () => 'fixture');
  t.mock.method(shared.axios, 'post', async (_, body) => {
    const samples = JSON.parse(body.contents[0].parts[0].text.split('\n').at(-1));
    const results = samples.map((s) => ({
      ...s,
      language: s.track === 1 ? 96 : 85,
      coverage: s.track === 1 ? 96 : 85,
      punctuation: s.track === 1 ? 96 : 85,
      accuracy: null,
      scenes: [],
      names: []
    }));
    return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify({ results }) }] } }] } };
  });
  search.init({
    getMeta: async () => ({ all: new Map([[1, 90]]) }),
    getCtx: () => ({ rawConfig: JSON.stringify({ keys: ['fixture'] }) }),
    withTimeout: (p) => Promise.resolve(p).catch(() => undefined)
  });
  async function examine(catalogs, selected = tracks) {
    available = new Map(selected.map((tr, i) => [tr.url, catalogs[i]]));
    const session = {
      type: 'series',
      imdb: 'tt9058111',
      targetId: 'tt9058111:1:1',
      requested: { season: 1, episode: 1 },
      config: {},
      tracks: selected
    };
    const [result] = await search.evaluateBestTracks(session, async () => {});
    return result;
  }
  const alone = await examine([[1, 45, 90], [1]]);
  assert.equal(alone.winner, 1);
  assert.equal(alone.pinWinner, undefined);
  assert.equal(alone.entries[0].observedAverage, alone.entries[0].score);
  assert.equal(alone.entries[0].observedRange, 0);
  assert.equal(alone.entries[1].additional.length, 0);

  const disjoint = await examine([
    [1, 45],
    [1, 90]
  ]);
  assert.equal(disjoint.winner, 1);
  assert.equal(disjoint.pinWinner, undefined);
  assert.ok(disjoint.entries.every((r) => Number.isFinite(r.observedAverage)));

  const sharedEpisode = await examine([
    [1, 45, 90],
    [1, 45]
  ]);
  assert.equal(sharedEpisode.winner, 1);
  assert.equal(sharedEpisode.pinWinner, 1);

  const alias = { ...tracks[1], url: tracks[0].url + '?mirror=1' };
  const aliases = await examine(
    [
      [1, 45],
      [1, 45]
    ],
    [tracks[0], alias]
  );
  assert.equal(aliases.pinWinner, undefined, 'two slots for one archive are one source');
});

test('marked and bare occurrences of the same Arabic name share the coverage denominator', () => {
  const text = 'جاء و"ساسكي"، ثم جاء وساسكي. ذهبت لساسكي وتحدثت مع ساسكي. مررت بـ"ساسكي" ومررت بساسكي.';
  const samples = [0, 1].map(() => ({ arabic: [{ id: 17, text }] }));
  const claims = samples.flatMap((_, scene) =>
    [...text.matchAll(/ساسكي/gu)].map(({ index: start }) => ({
      episode: 'ep',
      track: 2,
      scene,
      line: 17,
      start,
      word: 'ساسكي',
      kind: 'person',
      mark: text[start - 1] === '"' ? 'quote' : 'none'
    }))
  );
  const evidence = verifyNames(samples, claims, 'ep', 2);
  assert.equal(evidence.counts.person, 6);
  assert.equal(evidence.counts.markedPerson, 2);
  assert.deepEqual(
    evidence.witnesses.map((w) => w.start),
    claims.slice(0, 6).map((c) => c.start)
  );
});
});

describe('best-evidence.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {alignment, scenes, evidence, packEpisodes, spellingPenalty, episodeScore, episodeWinner} = require('../../telegram/tgsearch').bestEvidence;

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
  const { shared } = require('../../ai/ai');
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
});

describe('ai-source-priority.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { database: db, settings, aiSourcePins, sourcePins, prefetch } = require('../../core/core');
const { notify } = require('../../telegram/tgnotify');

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
    t.mock.method(require('../../sources/araFetch'), 'getArabicSubsForCorrection', async () => arabic);
    t.mock.method(require('../../sources/hebHindi'), 'getHebHindiSubs', async () => pri);
    t.mock.method(require('../../sources/subdl'), 'getSubDL', async args => {
        assert.equal(args.imdbId, id);
        calls.push('dl');
        return await (typeof dl === 'function' ? dl() : dl);
    });
    t.mock.method(require('../../sources/subsource'), 'getSubSource', async args => {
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
    const filename = require.resolve('../../index');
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
});
