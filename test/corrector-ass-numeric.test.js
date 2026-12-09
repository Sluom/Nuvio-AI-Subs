'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  fixStoredAssPunctuation, handleCorrectionAss, handleCorrectionSrt,
} = require('../ai/corrector');

const header = [
  '[Script Info]', 'PlayResX: 1280', 'PlayResY: 720', 'ScriptType: v4.00+', '',
  '[V4+ Styles]', 'Format: Name, Fontname, Fontsize, Alignment, MarginV',
  'Style: Default,DejaVu Sans,36,2,72', '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
].join('\r\n') + '\r\n';
const event = 'Dialogue: 0,0:15:55.96,0:15:57.83,Default,,0000,0000,0000,,';
const original = '!5،400 -\\N!5،500 -';
const corrected = '- 5 400!\\N- 5 500!';
const controls = /[\u2067\u202d\u202c\u2069]/g;
const strip = s => s.replace(controls, '');
const marks = s => s.match(controls) || [];
const twoLines = (text, delimiter = '\\N') => text.trimEnd().split(delimiter);

test('stored Arabic-corrector ASS shields only numeric dialogue, with tags, line separators and event bytes intact', () => {
  const src = header + event + '{\\an8}' + corrected.replace('\\N', '\\n') + '{\\r}' + '\r\n';
  const fixed = fixStoredAssPunctuation(src);
  assert.equal(strip(fixed), src);
  assert.equal(fixStoredAssPunctuation(fixed), fixed);
  assert.equal(marks(fixed).length, 8);
  const stable = [
    'حسنًا، 5 400!', '- رقم 5 400!', '- 5 400 tickets!',
    '-5!', '5 400!', '5 400 -', '- 5 400.',
    '{\\p1}m 0 0 l 1 1{\\p0}\\N- 5 400!',
  ];
  for (const text of stable) assert.equal(fixStoredAssPunctuation(event + text), event + text, text);
  const oldArabicDigits = '\u200f– ٥ ٤٠٠؟\u200f';
  const digitsFixed = fixStoredAssPunctuation(event + oldArabicDigits);
  assert.equal(marks(digitsFixed).length, 4);
  assert.equal(strip(digitsFixed), event + '– ٥ ٤٠٠؟');
});

test('numeric text preserves decimal, date, percentage, signed values and independent runs unchanged', () => {
  const values = ['5،400', '1,000.50', '٣٫١٤', '٥٬٤٠٠', '2026/12/09', '2026-12-09', '45%', '٣٥٪',
    '-5', '−4.75', '+7', '12 34', '٥ ٤٠٠', '5\u00a0400', '1{\\b1}2{\\b0} 34'];
  for (const value of values) {
    const s = event + '- ' + value + '?';
    const fixed = fixStoredAssPunctuation(s);
    assert.equal(strip(fixed), s, value);
    assert.equal(marks(fixed).length, 4, value);
  }
});

test('fresh ASS, SRT converted to ASS and ASS repassed through the renderer use the same display direction; SRT stays plain', async t => {
  const { database: db } = require('../core/core');
  const axios = require('axios');
  t.mock.method(console, 'log', () => {});
  t.mock.method(db, 'loadMap', async () => new Map());
  t.mock.method(db, 'saveMap', () => {});
  let posts = 0;
  t.mock.method(axios, 'post', async (_url, payload) => {
    posts++;
    const prompt = payload.contents[0].parts[0].text;
    const marker = 'Content to punctuate:\n';
    const text = prompt.includes(marker) ?
      JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)).map(({id}) => ({id, text: corrected})) : {};
    return {data:{candidates:[{content:{parts:[{text:JSON.stringify(text)}]}}]}};
  });
  const run = (handler, preloadedText) => handler('test-fixture', ['numeric-ass-dummy'], 'gemini-3.1-flash-lite',
    null, null, null, { preloadedText });
  const ass = await run(handleCorrectionAss, header + event + original + '\r\n');
  assert.equal(ass.failed, false);
  assert.equal(ass.missing, 0);
  assert.ok(ass.content.includes('Style: Default,DejaVu Sans,36,2,72'));
  const dialogue = ass.content.trimEnd().split('\n').at(-1);
  assert.ok(dialogue.startsWith(event));
  assert.equal(strip(dialogue.slice(event.length)), corrected);
  assert.equal(marks(dialogue).length, 8);
  assert.equal(posts, 2); // existing punctuator and name-book requests, both simulated

  const srt = '1\n00:15:55,960 --> 00:15:57,830\n' + twoLines(corrected).join('\n') + '\n\n';
  const converted = await run(handleCorrectionAss, srt);
  const convertedCue = converted.content.trimEnd().split('\n').at(-1);
  assert.equal(strip(convertedCue.split(',,').at(-1)), corrected);
  assert.equal(marks(convertedCue).length, 8);
  assert.match(convertedCue, /^Dialogue: 0,0:15:55\.96,0:15:57\.83,/);
  assert.equal((await run(handleCorrectionAss, ass.content)).content.trimEnd(), ass.content.trimEnd());
  assert.equal((await run(handleCorrectionSrt, srt)).content, srt);
  assert.equal(posts, 2);
});

test('FriBidi renders dialogue punctuation on the intended edges without reversing digits or independent runs', t => {
  const cases = [
    [corrected.split('\\N')[0], '!5 400 -'],
    [original.split('\\N')[0], '!5،400 -'],
    ['– ٥ ٤٠٠؟', '؟٥ ٤٠٠ –'],
    ['- 12 34?', '?12 34 -'],
    ['- -4.75!', '!-4.75 -'],
    ['- 2026/12/09?', '?2026/12/09 -'],
    ['- 45%!', '!45% -'],
  ];
  const python = String.raw`
import ctypes as c, ctypes.util, json, sys
name = ctypes.util.find_library("fribidi")
if not name:
    sys.exit(2)
lib = c.CDLL(name)
lib.fribidi_get_bidi_type.argtypes = [c.c_uint32]
lib.fribidi_get_bidi_type.restype = c.c_uint32
lib.fribidi_log2vis.argtypes = [
    c.POINTER(c.c_uint32), c.c_int, c.POINTER(c.c_uint32), c.POINTER(c.c_uint32),
    c.c_void_p, c.c_void_p, c.c_void_p,
]
def visual(text, para):
    n = len(text)
    logical = (c.c_uint32 * n)(*map(ord, text))
    displayed = (c.c_uint32 * n)()
    base = c.c_uint32(lib.fribidi_get_bidi_type(ord(para)))
    assert lib.fribidi_log2vis(logical, n, c.byref(base), displayed, None, None, None)
    return "".join(chr(ch) for ch in displayed if ch not in (0x2067, 0x202d, 0x202c, 0x2069, 0xfeff))
print(json.dumps([[visual(s, p) for p in (" ", "A", "ع")] for s in json.load(sys.stdin)]))
`;
  const result = spawnSync('python3', ['-c', python], {
    input: JSON.stringify(cases.map(([s]) => fixStoredAssPunctuation(event + s).slice(event.length))),
    encoding: 'utf8',
  });
  if (result.error?.code === 'ENOENT' || result.status === 2) return t.skip('Python 3/FriBidi not installed');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), cases.map(([, expected]) => [expected, expected, expected]));
});
