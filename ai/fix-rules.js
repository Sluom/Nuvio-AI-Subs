'use strict';
const AR = '\\u0621-\\u065F\\u0670-\\u06D3';
const DIAC_STRIP = /[ً-ٰٟـ]/g;
const DIAC = '[\\u064B-\\u065F\\u0670\\u0640]*';
const LETTER_CLASS = {
  'ا': '[اأإآٱ]', 'أ': '[اأإآٱ]', 'إ': '[اأإآٱ]', 'آ': '[اأإآٱ]', 'ٱ': '[اأإآٱ]',
  'ى': '[ىي]', 'ي': '[يى]', 'ة': '[ةه]', 'ه': '[هة]'
};
const escapeChar = ch => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordPattern = w => [...w].map(ch => (LETTER_CLASS[ch] || escapeChar(ch)) + DIAC).join('');
const clean = s => String(s == null ? '' : s).replace(DIAC_STRIP, '').replace(/\s+/g, ' ').trim();

const wordGap = '(?:[ \\t]+|[ \\t\\u200e\\u200f]*(?:\\r?\\n|\\\\[Nn])[ \\t\\u200e\\u200f]*)';

function compileRule(from, to) {
  const f = clean(from);
  const t = clean(to);
  if (!f || !t) return null;
  const body = f.split(' ').map(wordPattern).join(wordGap);
  const left = '(?<![' + AR + '])';
  const right = '(?![' + AR + '])';
  const patterns = [{ re: new RegExp(left + '([وف]?[بكل]?)' + body + right, 'gu'), fn: (m, pre) => pre + t }];
  if (f.startsWith('ال') && f.length > 4) {
    const rest = f.slice(2).split(' ').map(wordPattern).join(wordGap);
    const lamLam = t.startsWith('ال') && t.length > 4 ? 'لل' + t.slice(2) : 'ل' + t;
    patterns.push({ re: new RegExp(left + '([وف]?)لل' + rest + right, 'gu'), fn: (m, pre) => pre + lamLam });
  }
  return patterns;
}

const compiled = new Map();
function compiledFor(rule) {
  const key = rule[0] + '\u0001' + rule[1];
  if (!compiled.has(key)) compiled.set(key, compileRule(rule[0], rule[1]));
  return compiled.get(key);
}

function applyReplaceRules(text, rules) {
  if (typeof text !== 'string' || !Array.isArray(rules) || !rules.length) return text;
  let out = text;
  for (const rule of rules) {
    if (!Array.isArray(rule) || typeof rule[0] !== 'string' || typeof rule[1] !== 'string') continue;
    const patterns = compiledFor(rule);
    if (!patterns) continue;
    for (const p of patterns) out = out.replace(p.re, p.fn);
  }
  return out;
}

module.exports = { applyReplaceRules };
