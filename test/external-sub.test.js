'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse, processSub } = require('../telegram/tglibrary').external;
const corrector = require('../ai/corrector');
const { shared } = require('../ai/ai');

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
