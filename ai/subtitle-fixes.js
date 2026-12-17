'use strict';

/*
 * CENTRAL SUBTITLE FIXES — PERMANENT MAINTENANCE POLICY
 *
 * 1. This file is the primary entry point for future subtitle
 *    correction and presentation fixes.
 *
 * 2. Always investigate whether a requested fix can be
 *    implemented here before modifying other files.
 *
 * 3. Reuse existing functions from name-book.js, corrector.js,
 *    index.js and other modules through safe imports or
 *    injected dependencies. Never duplicate existing logic
 *    or introduce circular dependencies.
 *
 * 4. Prefer modifying this file alone whenever possible.
 *    Modify other files only when technically necessary.
 *
 * 5. Preserve existing correction rules, execution order,
 *    features, exclusions and approved behavior.
 *
 * 6. Every new rule must explicitly respect its applicable
 *    format, track kind, mode and processing stage.
 *
 * 7. Safe presentation fixes must work retroactively on
 *    existing and newly generated subtitles when requested,
 *    without requiring correction or translation again.
 *
 * 8. Never invalidate caches, change revision identifiers,
 *    rewrite stored subtitles or consume AI quota merely
 *    to apply a presentation fix.
 *
 * 9. Preserve valid text, names, timestamps, formatting,
 *    ASS tags, styles and line breaks unless explicitly
 *    targeted by the approved fix.
 *
 * 10. Keep fixes surgical, deterministic and idempotent.
 *     Leave unaffected content unchanged.
 *
 * 11. Preserve source selection, pinned tracks, downloads,
 *     background processing and all unrelated features.
 *
 * 12. Verify direct and indirect calls and perform
 *     non-regression tests against the latest main.
 *
 * 13. Do not reopen previously resolved issues unless
 *     a real regression is demonstrated.
 *
 * 14. Do not commit, push or deploy without explicit
 *     user approval.
 *
 * CORE PRINCIPLES:
 * - Centralized maintenance.
 * - Non-regression.
 * - Retroactive fixes.
 * - Reuse existing functions.
 * - Minimum necessary file changes.
 */

// Final subtitle corrections. Keep stage boundaries: output-only rules must
// never rewrite stored content, apply to originals, or run in the AI pipeline.
// Name evidence is supplied by the existing corrector; no reverse import of it.
const { fixConfirmedVoiceParens, storedVoiceBook, seriesInfoFromTarget, bookKey } = require('./name-book');

const DIALOGUE = /^(Dialogue:[^,\r\n]*,(?:[^,\r\n]*,){8})([^\r\n]*)/gim;
const OVERRIDE_TAG = /\{[^{}]*\}/g;
const ASS_GROUPED_NUMBER = /\{[^{}]*\}|(?<!\p{Nd})[1-9][0-9]{0,2}(?: [0-9]{3})+(?!\p{Nd})/gu;
const DRAWING_MODE = /\{[^{}]*\\p0*[1-9]\d*[^{}]*\}/i;
const ARABIC_LETTER = /(?=\p{Letter})\p{Script=Arabic}/u;
const LATIN_LETTER = /(?=\p{Letter})\p{Script=Latin}/u;
const FONT_ENCODING = /\{[^{}]*\\fe-?\d*[^{}]*\}/i;
const EXPLICIT_DIRECTION = /[\u202A-\u202E\u2066-\u2069]/;

function keepThousandsTogether(text) {
    return text.replace(ASS_GROUPED_NUMBER, match =>
        match.startsWith('{') ? match : match.replace(/ /g, '\u00A0'));
}

// In RTL text a normal space can reverse digit groups. Protect only visible
// SRT dialogue at playback, including tracks saved before this fix.
function fixSrtNumbers(content) {
    if (typeof content !== 'string' || !/[0-9] [0-9]{3}/.test(content)) return content;
    return content.replace(/[^\r\n]+/g, line => {
        if (line.includes('-->') || !/[0-9] [0-9]{3}/.test(line)) return line;
        const parts = line.split(/(<[^<>]*>|\{[^{}]*\})/);
        if (!parts.some((part, i) => !(i % 2) && ARABIC_LETTER.test(part))) return line;
        return parts.map((part, i) => i % 2 ? part : keepThousandsTogether(part)).join('');
    });
}

// libass uses automatic paragraph direction with \fe-1. The right-to-left
// mark sets that direction even when the first visible character is Latin.
const RTL_ASS = '{\\fe-1}\u200F';
function fixAssDirection(content) {
    if (typeof content !== 'string') return content;
    return content.replace(DIALOGUE, (event, prefix, text) => {
        if (DRAWING_MODE.test(text) || FONT_ENCODING.test(text)) return event;
        return prefix + text.split(/(\\[Nn])/).map((part, i) => {
            if (i % 2) return part;
            const visible = part.replace(OVERRIDE_TAG, '').replace(/\\h/g, ' ');
            if (!ARABIC_LETTER.test(visible)) return part;
            // Keep space-separated thousands together without changing ASS tags.
            const grouped = keepThousandsTogether(part);
            if (!LATIN_LETTER.test(visible) || EXPLICIT_DIRECTION.test(visible)) return grouped;
            return RTL_ASS + grouped;
        }).join('');
    });
}


const HAS_ARABIC = /[\u0600-\u06FF]/;
const TAG_RE = /\{[^}]*\}|<[^>]*>/g;
const TAIL_TAGS = /(?:\{[^}]*\}|<[^>]*>|\s)*$/;
const DRAWING_RE = /\{[^}]*\\p0*[1-9][^}]*\}/;
const LEAD_TAGS = /^(?:\{[^}]*\}|<[^>]*>|\s)*/;

const ASS_DLG_RE = /^(Dialogue:\s*[^,]*,[^,]*,[^,]*,(?:[^,]*,){6})(.*)$/i;
const ASS_RTL_MARKS = true;
const RLM = '\u200F';
// ASS overrides and direction marks are invisible when identifying a line's first character.
function fixAssLeadingBang(line) {
  if (!line.includes('!') || DRAWING_RE.test(line)) return line;
  const lead = /^((?:\{[^}]*\}|<[^>]*>|[\s\u200e\u200f\u061c])*)(!+)[ \t]*/.exec(line);
  if (!lead) return line;
  const rest = line.slice(lead[0].length);
  const visible = rest.replace(TAG_RE, '').replace(/[\u200e\u200f\u061c]/g, '').trim();
  if (!HAS_ARABIC.test(visible) || !/^[-–—\s"'«(]*\p{Script=Arabic}/u.test(visible)) return line;
  if (/[.!?؟…:،؛]["'”»)\]]*$/.test(visible)) return lead[1] + rest;
  const suffix = rest.match(/(?:\{[^}]*\}|<[^>]*>|[\s\u200e\u200f\u061c])*$/)[0];
  return lead[1] + rest.slice(0, rest.length - suffix.length) + lead[2] + suffix;
}

// Force only the visual direction: leave every digit, separator and space in
// the numeric run as delivered. LRO also keeps separate Arabic-digit runs in
// their original order, without treating a space as a thousands separator.
function fixAssNumericDialogue(line) {
  const lead = line.match(LEAD_TAGS)[0];
  const rest = line.slice(lead.length);
  const tail = rest.match(TAIL_TAGS)[0];
  const marked = rest.slice(0, rest.length - tail.length);
  if (/^\u2067[-–—][ \t\u00a0\u202f]+\u202d.*\u202c[!?؟]+\u2069$/u.test(marked)) return line;
  const body = marked.replace(/^[\u200e\u200f\u061c]+|[\u200e\u200f\u061c]+$/g, '');
  const logical = /^([-–—])([ \t\u00a0\u202f]+)(.+?)([!?؟]+)$/u.exec(body);
  const visual = /^([!?؟]+)(.+?)([ \t\u00a0\u202f]+)([-–—])$/u.exec(body);
  if (!logical && !visual) return null;
  const [, dash, space, number, punct] = logical || [null, visual[4], visual[3], visual[2], visual[1]];
  if (!/^[+−-]?\p{Nd}+(?:(?:[.,،٬٫:/-]|[ \t\u00a0\u202f]+)\p{Nd}+)*[%٪]?$/u.test(number.replace(TAG_RE, ''))) return null;
  return lead + '\u2067' + dash + space + '\u202d' + number + '\u202c' + punct + '\u2069' + tail;
}

function fixStoredAssPunctuation(content) {
  return content.replace(/^Dialogue:[^\r\n]*/gim, event => {
    const match = ASS_DLG_RE.exec(event);
    if (!match || !/[!?؟]/.test(match[2]) || DRAWING_RE.test(match[2])) return event;
    return match[1] + match[2].split(/(\\[Nn])/).map((line, i) => i % 2 ? line : fixAssNumericDialogue(line) ?? fixAssLeadingBang(line)).join('');
  });
}
function addRlm(text) {
  if (!ASS_RTL_MARKS) return text;
  const numericEligible = !DRAWING_RE.test(text);
  return String(text).split(/(\\N|\\n|\r?\n)/).map((p, i) => {
    if (i % 2 || !p.trim()) return p;
    if (numericEligible) {
      const numeric = fixAssNumericDialogue(p);
      if (numeric != null) return numeric;
    }
    p = fixAssLeadingBang(p);
    const lead = p.match(LEAD_TAGS)[0];
    const rest = p.slice(lead.length);
    const tail = rest.match(TAIL_TAGS)[0];
    const body = rest.slice(0, rest.length - tail.length);
    if (!HAS_ARABIC.test(body)) return p;
    return lead + RLM + body + RLM + tail;
  }).join('');
}

// A presentation-only pass; never run correction or mutate a saved subtitle.
async function applyStoredAraFixes(content, context, { db, validAraId, readStoredVoiceBook }) {
  const { format: ext, targetId, ara, jobKey } = context;
  const standard = applySubtitleFixes(content, { ...context, kind: 'ara', stage: 'stored-ara' });
  if (!validAraId(targetId) || (ara?.id && ara.id !== targetId) ||
      !/\([^()]*\([^()]+\)[^()]*\)/u.test(standard) || !standard.includes('"')) return standard;
  const info = seriesInfoFromTarget(targetId);
  const sid = info?.seriesId || targetId;
  const parse = raw => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };
  let timer;
  try {
    const hit = await Promise.race([
      Promise.all([db.loadPins(sid),
        info ? db.loadMap('names', 'ARB2_snames_' + sid) : null,
        readStoredVoiceBook(targetId, ara, jobKey, ext).catch(() => null)]),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 750); })
    ]);
    // If user exclusions cannot be checked, leave the stored presentation alone.
    if (!hit || !hit[0]?.ok) return standard;
    const [pins, memory, names] = hit;
    const book = storedVoiceBook(parse(names), parse(memory?.get(1)), targetId, pins.value);
    const blocked = new Set((Array.isArray(pins.value?.blocked) ? pins.value.blocked : []).map(bookKey));
    if (!book.map.size) return standard;
    const fix = text => DRAWING_RE.test(text) ? text : fixConfirmedVoiceParens(text, book, blocked);
    if (ext === 'ass') return standard.replace(/^Dialogue:[^\r\n]*/gim, event => {
      const m = ASS_DLG_RE.exec(event);
      return m ? m[1] + fix(m[2]) : event;
    });
    if (ext === 'srt') {
      // Preserve BOM, identifiers, time lines, separators and line endings verbatim.
      return standard.replace(/(^|\r?\n[^\S\r\n]*\r?\n)(\uFEFF?\d+[^\S\r\n]*\r?\n\d{1,3}:\d{2}:\d{2}[,.]\d{3}[^\r\n]*-->[^\r\n]+\r?\n)([\s\S]*?)(?=\r?\n[^\S\r\n]*\r?\n|$)/g,
        (_, gap, header, text) => gap + header + fix(text));
    }
  } catch { /* No trustworthy evidence; return the saved text as before. */ }
  finally { clearTimeout(timer); }
  return standard;
}

// One dispatcher for deterministic fixes. Existing call sites deliberately
// use different stages; e.g. legacy ASS transport still runs on internal
// requests, whereas SRT number repair only runs before the live rating badge.
// Future rules go here and must explicitly opt in to format, kind, mode and
// stage. Download receives a Buffer (possibly non-UTF8): keep original bytes
// unless an explicitly approved, format-aware transformation is applicable.
function applySubtitleFixes(content, context) {
  const { stage, format, kind, mode } = context;
  switch (stage) {
    case 'stored-ara':
      return kind === 'ara' && format === 'ass' ? fixStoredAssPunctuation(content) : content;
    case 'generated-ass-line':
      return kind === 'ara' && format === 'ass' ? addRlm(content) : content;
    case 'before-badge':
      return mode === 'playback' && format === 'srt' ? fixSrtNumbers(content) : content;
    case 'transport':
      return format === 'ass' ? fixAssDirection(content) : content;
    case 'download':
      // Existing Telegram downloads retain their exact bytes. Stored ARA has
      // already gone through applyStoredAraFixes when the old path requires it.
      return content;
    default:
      return content;
  }
}

module.exports = { applySubtitleFixes, applyStoredAraFixes, fixStoredAssPunctuation, ASS_DLG_RE };
