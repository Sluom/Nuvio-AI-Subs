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

function markProfile(lines, inspect) {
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
    if (inspect) inspect(text, parsed, quotedDialogue, i);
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

// Conservative phrase evidence, never a single-word dialect decision. Entries
// are evidence families, not word counts; repeated dialogue cannot supply diversity.
const dialectFamilies = {
  egyptian: ['انا عايز', 'احنا عايزين', 'مش عارف', 'دلوقتي', 'ازاي', 'مافيش', 'ده اللي', 'مفيش حاجة'],
  iraqi: ['شلونك', 'شنو تريد', 'ليش هيج', 'ما ادري شنو', 'اكو شي', 'ماكو شي', 'هسه', 'اني ما'],
  gulf: ['وش تبي', 'وش السالفة', 'ابي اروح', 'ما ودي', 'هالحين', 'وش فيك', 'تو الناس', 'ما عليك زود'],
  levantine: ['بدي اروح', 'شو بدك', 'كيفك اليوم', 'هلأ', 'عم بحكي', 'ما فيني', 'مو هيك', 'لسه هون', 'ما بدي'],
  maghrebi: ['واش كاين', 'كيفاش', 'ما كاينش', 'بغيت نمشي', 'علاش', 'دابا', 'شنوة', 'برشا', 'مانيش'],
  sudanese: ['مالك يا زول', 'يا زول', 'الحاصل شنو', 'هسع', 'داير امشي', 'زاتو', 'ما كدي'],
  yemeni: ['اشتي اروح', 'اشتي اقول', 'ايش تشتي', 'وين بتسير', 'عادني ما', 'دحين', 'ما بش'],
  other: ['ايش تبغى', 'ايش فيك', 'مو عارف', 'ما نبغى', 'لانك مو', 'ماني قادر', 'انا الحين', 'هالشي']
};
const dialectTerms = new Map(), dialectOnsets = new Map();
for (const [region, phrases] of Object.entries(dialectFamilies)) {
  for (const value of phrases) {
    const term = value.replace(/[أإآ]/gu, 'ا');
    const words = term.split(' ');
    dialectTerms.set(term, region);
    if (!dialectOnsets.has(words[0])) dialectOnsets.set(words[0], []);
    dialectOnsets.get(words[0]).push([term, words]);
  }
}
for (const variants of dialectOnsets.values()) variants.sort((a, b) => b[1].length - a[1].length);
const foldArabic = s => s.normalize('NFC').replace(/[\u064b-\u065f\u0670ـ]/gu, '').replace(/[أإآ]/gu, 'ا').replace(/ى/gu, 'ي');
const hoursMs = s => Number(s.slice(0, 2)) * 3600000 + Number(s.slice(3, 5)) * 60000 +
  Number(s.slice(6, 8)) * 1000 + Number(s.slice(9));
const validClock = s => /^[0-9]{2}:[0-5][0-9]:[0-5][0-9],[0-9]{3}$/.test(s);

// The historical profile scans every cue. Only inspect at most 128 of its
// already-tokenized visible lines for quality, evenly spread across the file.
function srtQuality(cues, source = '', collectSamples = false) {
  const sampleCount = Math.min(cues.length, 128);
  let sampleIndex = 0, eligible = 0, dialectHits = 0, plainCount = 0;
  let damagedPunctuation = 0, punctuated = 0, relevantMarks = 0, suspectMarks = 0;
  let arabicLetters = 0, foreignLetters = 0, foreignLines = 0, unreadable = 0, blanks = 0, repeated = 0;
  let timingErrors = 0, reversed = 0, firstStart = Infinity, lastEnd = 0, prevStart = -1;
  let lastLine = '', run = 0, previousEnd = -1;
  const forms = new Map(), regions = new Map(), evidence = new Set(), spread = new Set(), samples = [];
  const windows = new Set();
  const marks = markProfile(cues.map(c => c.text), (text, parsed, quotedDialogue, i) => {
    const [start, end] = cues[i].srtTiming;
    const startMs = hoursMs(start), endMs = hoursMs(end);
    const valid = validClock(start) && validClock(end) && endMs > startMs;
    if (!valid) timingErrors++;
    else {
      if (startMs < prevStart) reversed++;
      prevStart = startMs;
      firstStart = Math.min(firstStart, startMs);
      lastEnd = Math.max(lastEnd, endMs);
    }

    // Only long, contiguous blocks of verbatim dialogue count, not a
    // character repeating a word or the same refrain later in a song.
    if (valid && text.length >= 24 && text === lastLine && startMs >= previousEnd - 150 &&
        startMs <= previousEnd + 500 && !ignored.test(text)) {
      if (++run >= 5) repeated++;
    } else run = 1;
    lastLine = valid ? text : '';
    previousEnd = valid ? endMs : -1;
    if (i !== Math.floor((sampleIndex + 0.5) * cues.length / sampleCount)) return;
    sampleIndex++;
    const clean = text.slice(0, 600);
    const physical = /\\[nN]/.test(cues[i].text)
      ? cues[i].text.slice(0, 720).replace(/\{[^}]*\}|<[^>]*>/g, '').split(/\\[nN]/) : [clean];
    const visible = physical.join(' ');
    if (!/[\p{L}\p{N}]/u.test(visible)) { blanks++; return; }
    if (!valid || ignored.test(visible)) return;
    plainCount++;
    const arabic = (visible.match(/(?=\p{Script=Arabic})\p{L}/gu) || []).length;
    const letters = (visible.match(/\p{L}/gu) || []).length;
    arabicLetters += arabic;
    foreignLetters += letters - arabic;
    if (!arabic && letters >= 16 && (visible.match(/\p{L}+/gu) || []).length >= 4) foreignLines++;
    if (arabic >= 20 && (physical.some(line => [...line].length > 64) || (letters >= 50 && letters * 1000 > 30 * (endMs - startMs)))) unreadable++;

    if (arabic < 4) return;
    eligible++;
    const quarter = Math.floor(i * 4 / cues.length);
    windows.add(quarter);
    if (collectSamples && arabic >= letters * 0.75 && sampleIndex % Math.max(1, Math.floor(sampleCount / 24)) === 0 && samples.length < 28) {
      samples.push({ quarter, text: visible.slice(0, 220) });
    }

    // Count only conspicuous malformed punctuation, not sentence endings.
    const punct = visible.replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+/gi, '');
    if (/[.،,؛;؟?!:…]/u.test(punct)) punctuated++;
    if (/[،,؛;][ \t]*[،,؛;]|[؟?!][ \t]+[؟?!]|[\p{L}][،؛](?=[\p{L}])/u.test(punct)) damagedPunctuation++;

    let dialogue = clean;
    // Remove short marked spans when gathering dialect evidence (proper names,
    // foreign terms and labels); keep whole-voice dialogue for dialect sampling.
    const spans = parsed.spans.filter(s => !s.whole && s.start + s.value.length <= clean.length && s.value.split(/\s+|\\[Nn]/).length <= 6);
    for (const span of [...spans].sort((a, b) => b.start - a.start)) {
      dialogue = dialogue.slice(0, span.start) + ' '.repeat(span.value.length) + dialogue.slice(span.start + span.value.length);
      if (quotedDialogue || parsed.unmatched) continue;
      const value = span.value.replace(/\\[nN]/g, ' ').replace(/\s+/g, ' ');
      // Long dialogue quotes and punctuation-bearing snippets are not name evidence.
      if (!/^(?:\p{Script=Arabic}|\p{M})+(?: (?:\p{Script=Arabic}|\p{M})+){0,5}$/u.test(value)) continue;
      relevantMarks++;
      const key = foldArabic(value);
      if (!forms.has(key)) forms.set(key, { counts: 0, shapes: new Set(), quarters: new Set() });
      const group = forms.get(key);
      group.counts++;
      group.shapes.add(span.kind + ':' + value.normalize('NFC').replace(/[\u064b-\u065f\u0670ـ]/gu, ''));
      group.quarters.add(quarter);
    }
    if (parsed.unmatched && !/^[\s\-–—]*[«“"]|[»”"][.!؟?…]*$/u.test(clean)) suspectMarks++;

    const words = foldArabic(dialogue).replace(/\\[nN]/g, ' ').match(/\p{Script=Arabic}+/gu) || [];
    const hits = new Set();
    for (let j = 0; j < words.length; j++) {
      const variants = dialectOnsets.get(words[j]);
      if (!variants) continue;
      const hit = variants.find(([, parts]) => parts.every((part, k) => words[j + k] === part));
      if (!hit) continue;
      hits.add(hit[0]);
      j += hit[1].length - 1;
    }
    if (hits.size) {
      dialectHits++;
      spread.add(quarter);
      for (const term of hits) {
        evidence.add(term);
        const region = dialectTerms.get(term);
        regions.set(region, (regions.get(region) || 0) + 1);
      }
    }
  });
  // Abstain on sparse evidence. Require cue prevalence, geographic-family
  // corroboration (or heavier mixed evidence), and distribution over time.
  const distinctByFamily = new Map();
  for (const term of evidence) {
    const region = dialectTerms.get(term);
    distinctByFamily.set(region, (distinctByFamily.get(region) || 0) + 1);
  }
  const dialect = eligible >= 18 && dialectHits >= Math.max(8, Math.ceil(eligible * 0.16)) &&
    spread.size >= 2 && (Math.max(0, ...distinctByFamily.values()) >= 3 || evidence.size >= 6);
  const markControls = [...forms.values()].filter(x => x.counts >= 2 && x.quarters.size >= 2);
  const inconsistent = markControls.filter(x => x.shapes.size > 1).length;
  // The universal parser silently drops empty/malformed blocks; count only
  // timestamp-like header lines here, without parsing or decoding them again.
  let headers = 0;
  for (const _ of source.matchAll(/^[ \t]*[0-9:,.]+[ \t]*-->[^\r\n]*/gm)) headers++;
  const dropped = Math.max(0, headers - cues.length);
  return {
    marks,
    dialect,
    regions: dialect ? [...regions].sort((a, b) => b[1] - a[1]).map(x => x[0]) : [],
    invalid: timingErrors === cues.length,
    // Each independent downgrade requires enough evidence to avoid
    // treating a valid style, a brief foreign insert or an intro as a defect.
    technical: Number(plainCount >= 16 && foreignLines >= Math.max(5, plainCount * 0.15)) +
      Number(timingErrors >= Math.max(3, cues.length * 0.04)) +
      Number(reversed >= Math.max(4, cues.length * 0.08)) +
      Number(unreadable >= Math.max(5, plainCount * 0.22)) +
      Number(repeated >= Math.max(6, cues.length * 0.12)) +
      Number(blanks >= Math.max(6, sampleCount * 0.20)) +
      Number(dropped >= Math.max(5, headers * 0.12)),
    punctuation: Number(damagedPunctuation >= Math.max(4, punctuated * 0.22)),
    names: Number(suspectMarks >= Math.max(4, relevantMarks * 0.22)) +
      Number(inconsistent >= Math.max(2, markControls.length * 0.3)) +
      Number(relevantMarks > Math.max(25, marks.words / Math.max(1, cues.length) * sampleCount * 0.19)),
    metrics: { sampleCount, eligible, dialectHits, arabicLetters, foreignLetters, foreignLines, timingErrors, reversed,
      unreadable, repeated, blanks, dropped, damagedPunctuation, relevantMarks, inconsistent,
      spanMs: Number.isFinite(firstStart) ? lastEnd - firstStart : 0, coverageQuarters: windows.size },
    samples
  };
}
module.exports = { markProfile, markedSpans, ignored, srtQuality };
