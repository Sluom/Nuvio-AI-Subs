'use strict';

// All offsets refer to the visible cue, in JavaScript string indices.
const closers = { '(': ')', '«': '»', '“': '”', '"': '"' };
const ignored = /[♪♫]|^\s*\[[^\]]+\]\s*$|^\s*(?:صوت|عبر (?:الهاتف|الراديو))\s*[:：]/u;

function markedSpans(text) {
  const spans = [],
    stack = [];
  let unmatched = 0;
  for (const match of text.matchAll(/[()«»“”"]/gu)) {
    const char = match[0],
      open = stack.at(-1);
    if (open && char === closers[open.char]) {
      stack.pop();
      const inner = text.slice(open.pos + 1, match.index);
      const value = inner.trim();
      if (value)
        spans.push({
          start: open.pos + 1 + inner.indexOf(value),
          value,
          kind: open.char === '(' ? 'paren' : 'quote',
          whole: /^[\s\-–—]*$/u.test(text.slice(0, open.pos)) && /^[\s.!؟?…،]*$/u.test(text.slice(match.index + 1))
        });
    } else if (closers[char]) stack.push({ char, pos: match.index });
    else unmatched++;
  }
  return { spans, unmatched: unmatched + stack.length };
}

function markProfile(lines) {
  let quotes = 0,
    parens = 0,
    marked = 0,
    unmatched = 0,
    words = 0,
    punctuation = 0;
  const quarters = new Set(),
    forms = new Map();
  lines.forEach((raw, i) => {
    const text = raw
      .replace(/\{[^}]*\}|<[^>]*>/g, '')
      .replace(/\\[Nnh]/g, ' ')
      .trim();
    words += (text.match(/\p{L}+/gu) || []).length;
    punctuation += (text.match(/[.!?؟،؛:…]/gu) || []).length;
    const parsed = markedSpans(text);
    unmatched += parsed.unmatched;
    const quotedDialogue = parsed.spans.some((s) => s.kind === 'quote' && s.whole);
    for (const span of parsed.spans) {
      if (span.kind === 'quote') quotes++;
      else parens++;
      if (
        span.whole ||
        quotedDialogue ||
        ignored.test(text) ||
        span.value.split(/\s+/).length > 4 ||
        !/\p{Script=Arabic}/u.test(span.value)
      )
        continue;
      marked++;
      quarters.add(Math.floor((i * 4) / lines.length));
      forms.set(span.value, (forms.get(span.value) || 0) + 1);
    }
  });
  const spellings = new Map();
  for (const form of forms.keys()) {
    const folded = form
      .normalize('NFC')
      .replace(/[\u064b-\u065fـ]/gu, '')
      .replace(/[أإآ]/gu, 'ا')
      .replace(/ى/gu, 'ي');
    spellings.set(folded, (spellings.get(folded) || 0) + 1);
  }
  const variantGroups = [...spellings.values()].filter((n) => n > 1).length;
  const density = marked / Math.max(1, words);
  return {
    quotes,
    parens,
    unmatched,
    marked,
    words,
    density,
    quarters: quarters.size,
    punctuation,
    distinct: forms.size,
    repeated: marked - forms.size,
    variantGroups,
    preference: Math.min(1, density * 25) * (quarters.size / 4) * (marked / (marked + unmatched || 1))
  };
}

module.exports = { markProfile, markedSpans, ignored };
