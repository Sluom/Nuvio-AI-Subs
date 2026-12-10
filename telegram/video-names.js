'use strict';

const digits = '0123456789٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
const numeric = s => Number([...s].map(c => digits.indexOf(c) % 10).join(''));

const VIDEO_EXT = /\.(?:mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|mpg|mpeg)$/i;

function videoStemOf(line, requireExtension = false) {
  const text = line.trim();
  if (requireExtension && !VIDEO_EXT.test(text)) return null;
  const stem = text.replace(VIDEO_EXT, '');
  if (!stem || /[\\/:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(stem) ||
      stem.startsWith('.') || /[. ]$/.test(stem) || Buffer.byteLength(stem) > 245) return null;
  return stem;
}

function parseVideoName(line) {
  const stem = videoStemOf(line);
  if (!stem) return null;
  const tokens = [...stem.matchAll(/(?<![\p{L}\p{N}])(s?)([0-9٠-٩۰-۹]{1,3})([ ._-]*e|x|-)([0-9٠-٩۰-۹]{1,4})(?![\p{L}\p{N}])/giu)];
  if (tokens.length !== 1) return null;
  const [m] = tokens;
  const season = numeric(m[2]), episode = numeric(m[4]);
  if (!season || !episode) return null;
  const prefix = stem.slice(0, m.index), suffix = stem.slice(m.index + m[0].length);
  const format = (n, sample) => {
    const offset = digits.indexOf(sample[0]) - digits.indexOf(sample[0]) % 10;
    const str = String(n).padStart(numeric(sample[0]) === 0 ? sample.length : 1, '0');
    return [...str].map(c => digits[offset + Number(c)]).join('');
  };
  return { stem, season, episode, query: prefix.replace(/[._-]+/g,' ').trim(),
    render: ep => prefix + m[1] + format(ep.season,m[2]) + m[3] + format(ep.episode,m[4]) + suffix };
}

function packNames(text, wanted) {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  const names = new Map();
  const keys = new Set(wanted.map(ep => ep.season + ':' + ep.episode));
  for (const line of lines) {
    const file = parseVideoName(line);
    if (!file) throw new Error('اكتب اسم فيديو واحد بكل سطر، مثل لوست 1-2.mkv أو Lost.S01E02.mkv.');
    const key = file.season + ':' + file.episode;
    if (!keys.has(key)) throw new Error('الحلقة ' + key + ' خارج النطاق المختار.');
    if (names.has(key)) throw new Error('رقم الحلقة مكرر بالقائمة: ' + key);
    if (lines.length === 1) {
      for (const ep of wanted) names.set(ep.season + ':' + ep.episode, file.render(ep));
    } else names.set(key, file.stem);
  }
  return names;
}

module.exports = { parseVideoName, packNames, videoStemOf };
