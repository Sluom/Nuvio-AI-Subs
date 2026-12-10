'use strict';

const { markedSpans, ignored } = require('../sources/mark-profile');
const { acceptsNamePrefix } = require('../ai/name-book');
const { detectSdhInLines, isHearingImpairedMeta } = require('../sources/araFetch');

const WEIGHTS = Object.freeze({
  accuracy: 30,
  language: 18.75,
  reading: 11.25,
  coverage: 11.25,
  punctuation: 3.75,
  names: 25
});
const NAME_WEIGHTS = Object.freeze({ person: 40, entity: 30, precision: 20, type: 10 });
const valid = (n) => Number.isFinite(n) && n >= 0 && n <= 100;
const ratio = (n, d) => (d ? (100 * n) / d : null);
const round = (n) => Math.round(n * 100) / 100;
function weighted(values, weights, keys = Object.keys(weights)) {
  let sum = 0,
    total = 0;
  for (const k of keys)
    if (valid(values[k])) {
      sum += values[k] * weights[k];
      total += weights[k];
    }
  return total ? sum / total : null;
}

function verifyNames(samples, claims, episode, track) {
  const positions = new Map(),
    conflicts = new Set();
  let rejected = 0;
  for (const c of Array.isArray(claims) ? claims : []) {
    const line = samples[c?.scene]?.arabic?.find((l) => l.id === c.line);
    if (
      !line ||
      c.episode !== episode ||
      c.track !== track ||
      !Number.isInteger(c.scene) ||
      !Number.isInteger(c.line) ||
      !['person', 'entity', 'ordinary'].includes(c.kind) ||
      !Number.isInteger(c.start) ||
      c.start < 0 ||
      typeof c.word !== 'string' ||
      !c.word.trim() ||
      c.word !== c.word.trim() ||
      line.text.slice(c.start, c.start + c.word.length) !== c.word ||
      /[\p{L}\p{M}\p{N}]/u.test(line.text[c.start + c.word.length] || '') ||
      line.sign ||
      line.excluded ||
      ignored.test(line.text)
    ) {
      rejected++;
      continue;
    }
    const before = line.text.slice(0, c.start);
    const prefix = before.match(/[\p{L}\p{M}\p{N}]+$/u)?.[0] || '';
    if (prefix) {
      if (
        c.kind === 'ordinary' ||
        !/^(?=\p{L})\p{Script=Arabic}/u.test(c.word) ||
        !acceptsNamePrefix(
          prefix,
          c.word,
          before.slice(0, -prefix.length),
          line.text.slice(c.start + c.word.length)
        )
      ) {
        rejected++;
        continue;
      }
    }
    const tokenStart = c.start - prefix.length;
    const spans = markedSpans(line.text).spans;
    if (spans.some((s) => s.whole && s.kind === 'quote')) {
      rejected++;
      continue;
    }
    const enclosing = spans.filter(
      (s) => s.start <= c.start && s.start + s.value.length >= c.start + c.word.length
    );
    if (
      enclosing.some(
        (s) =>
          !(s.start === c.start && s.value === c.word) && !(s.start === tokenStart && s.value === prefix + c.word)
      )
    ) {
      rejected++;
      continue;
    }
    const mark = enclosing[0]?.kind || 'none';
    if (mark !== c.mark || (c.kind === 'ordinary' && mark === 'none')) {
      rejected++;
      continue;
    }
    const key = line.id + ':' + tokenStart;
    const prior = positions.get(key);
    if (prior && (prior.kind !== c.kind || prior.word !== c.word || prior.start !== c.start)) conflicts.add(key);
    positions.set(key, {
      episode,
      track,
      scene: c.scene,
      line: line.id,
      start: c.start,
      word: c.word,
      kind: c.kind,
      mark
    });
  }
  for (const key of conflicts) {
    positions.delete(key);
    rejected++;
  }
  const witnesses = [...positions.values()];
  const counts = { person: 0, entity: 0, markedPerson: 0, markedEntity: 0, ordinary: 0, correctType: 0 };
  for (const w of witnesses) {
    counts[w.kind]++;
    if (w.kind === 'ordinary' || w.mark === 'none') continue;
    counts[w.kind === 'person' ? 'markedPerson' : 'markedEntity']++;
    if (w.mark === (w.kind === 'person' ? 'quote' : 'paren')) counts.correctType++;
  }
  const marked = counts.markedPerson + counts.markedEntity;
  const rates = {
    person: ratio(counts.markedPerson, counts.person),
    entity: ratio(counts.markedEntity, counts.entity),
    precision: ratio(marked, marked + counts.ordinary),
    type: ratio(counts.correctType, marked)
  };
  return {
    witnesses,
    counts,
    rates,
    rejected,
    limited: counts.person + counts.entity < 5,
    score: weighted(rates, NAME_WEIGHTS)
  };
}

function sdhPenalty(lines, track) {
  if (track?.sdhMeta || isHearingImpairedMeta({ name: track?.name, url: track?.url })) return 40;
  // Song cues, signs and isolated stage directions are not sufficient evidence.
  const texts = lines.map((l) => (l.top || /[♪♫]/u.test(l.text) ? '' : l.text));
  const descriptions = texts.filter((t) =>
    /^\s*[[（(].*(?:صوت|موسيقى|يضحك|ضحك|تنهد|تصفيق|يصرخ|صراخ|طرق|جرس|همس|بكاء|رنين|صفير|انفجار|صمت|خطوات|زقزقة|أصوات)/u.test(
      t
    )
  );
  return descriptions.length >= 4 && new Set(descriptions).size >= 3 && detectSdhInLines(texts) ? 40 : 0;
}

function noVerifiedMarks(evidence) {
  const counts = evidence?.counts;
  return counts && counts.person + counts.entity > 0 && counts.markedPerson + counts.markedEntity === 0;
}

function grade(row, keys, nameKeys) {
  const names = noVerifiedMarks(row.nameEvidence)
    ? 0
    : row.nameEvidence
      ? weighted(row.nameEvidence.rates, NAME_WEIGHTS, nameKeys)
      : row.names;
  const base = weighted({ ...row, names }, WEIGHTS, keys);
  if (base == null) return { base: null, score: null };
  return {
    base: round(base),
    score: round(Math.max(0, Math.min(100, base - (row.spellingPenalty || 0) - (row.sdhPenalty || 0))))
  };
}

function commonBasis(rows) {
  const nameKeys = Object.keys(NAME_WEIGHTS).filter((key) => {
    // A subtitle with observed names but no markings already receives zero for
    // naming. It cannot exempt its competitors from precision or mark-type checks.
    const eligible =
      key === 'precision' || key === 'type' ? rows.filter((r) => !noVerifiedMarks(r.nameEvidence)) : rows;
    return eligible.length && eligible.every((r) => valid(r.nameEvidence?.rates[key]));
  });
  const keys = Object.keys(WEIGHTS).filter((k) =>
    k === 'names' ? nameKeys.length : rows.every((r) => valid(r[k]))
  );
  if (!rows.every((r) => r.reference && r.reference === rows[0].reference && r.dub === rows[0].dub)) {
    const i = keys.indexOf('accuracy');
    if (i >= 0) keys.splice(i, 1);
  }
  return { keys, nameKeys };
}
module.exports = { WEIGHTS, NAME_WEIGHTS, grade, verifyNames, sdhPenalty, commonBasis, valid, round };
