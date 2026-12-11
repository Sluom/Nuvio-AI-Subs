'use strict';

// Inspect only: callers retain the original subtitle byte-for-byte on success.
const BREAKS = /\r?\n|\\+[Nn]/g;
const TAGS = /\{\\[^{}\r\n]*\}|<\/?(?:i|b|u|s|font|span|ruby|rt|br|v|c|lang|div|p)(?=[\s>/.])[^<>\r\n]*>|<\d{2}:\d{2}(?::\d{2})?\.\d{3}>|&(?:amp|lt|gt|quot|apos|nbsp|lrm|rlm|#\d+|#x[\da-f]+);/giu;
const ADDRESS = /(?:https?:\/\/|www\.)[^\s<>]+|[\p{L}\p{N}.%_+-]+@[\p{L}\p{N}.-]+\.[a-z]{2,}/giu;
const TOKEN = /[\p{L}\p{M}\p{N}]+(?:[.'’_+/-][\p{L}\p{M}\p{N}]+)*\+{0,2}/gu;
const WORD = /\p{L}/u;
const ARABIC = /\p{Script=Arabic}/u;
const HEBREW_OR_HINDI = /\p{Script=Hebrew}|\p{Script=Devanagari}/u;
const COMMON_CAPS = new Set(('a an the i you he she it we they me him her us them that this these those what who ' +
  'where when which why how do did does will would shall should could can may might must has have had is are was were ' +
  'be been being my your his its our their in of on at by to for from with into out off up down not no ' +
  'yes and or but as if so now then very just there here come go went stop start wait look help hello bye good ' +
  'great okay welcome danger warning emergency exit open closed follow menu live news loading title').split(' '));
const TECHNICAL = new Set(['pH','DNA','RNA','mRNA','rRNA','tRNA','m/s','m/s²','km/h','kg','km','cm','mm','nm','ms',
  'kHz','MHz','GHz','Hz','kW','MW','Pa','kPa','MPa','dB','pKa','kDa','Wi-Fi','Bluetooth','C++','NaCl','CO2','H2O']);
const KNOWN_INITIALISMS = new Set(('NASA ESA JAXA ISRO CERN SETI GPS GSM LTE UTC GMT PM SOS NATO UN UNICEF ' +
  'UNESCO OPEC FBI CIA NSA MI6 DEA SWAT LAPD NYPD BBC CNN NBC HBO ISIS CPU GPU RAM SSD HDD USB HDMI RGB LED OLED ' +
  'API HTTP HTTPS SQL SSH IP TCP UDP WiFi XML JSON HTML CSS PDF PNG JPEG GIF DVD CD MP3 ID PIN IQ USA UK UAE EU ' +
  'DNA RNA MRI CT ECG EKG ICU CPR HIV AIDS PCR COVID UFO UAP TNT AI AR VR IMAX').split(' '));
const UNIT = /^(?:(?:kg|km|cm|mm|nm|ms|AM|m|s|g|h|V|A|W|K|mol|L|Gy|Sv|eV|bar|atm|C|F)(?:\^?[23])?)(?:\/(?:s|h|m|L|mol)(?:\^?[23])?)?$/u;
const EL = /^(?:(?:H|He|Li|Be|B|C|N|O|F|Ne|Na|Mg|Al|Si|P|S|Cl|Ar|K|Ca|Fe|Ni|Cu|Zn|Br|Ag|I|Xe|Ba|Pt|Au|Hg|Pb|U)\d*){2,}$/;
const VAR = /^[\p{Script=Greek}a-zA-Z]$/u;
const PRODUCT_CONTEXT = /(?:هاتف|منتج|علامة|شركة|تطبيق|جهاز|إصدار|نظام|حاسوب)\s*$/u;
const CLITIC = /^(?:[وف][بكل]?|[بكل])?ـ?$/u;
const CONTROLS = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
// U+0640 is a letter in Script=Common; ignore it only in the inspection copy.
const normalized = s => s.normalize('NFKC').replace(CONTROLS, '').replace(/\u0640/g, '');

function inspect(text) {
  let addresses = 0;
  const withoutTags = text.replace(TAGS,' ');
  const addressPossible = /@|https?:\/\/|www\./iu.test(withoutTags);
  const plain = normalized(addressPossible ? withoutTags.replace(ADDRESS,() => { addresses++; return ' '; }) : withoutTags);
  const tokens = [...plain.matchAll(TOKEN)].map(m => ({ token:m[0], at:m.index }));
  return { addresses, plain, tokens };
}

function technical(entry, line, sourceTokens) {
  const { token, at } = entry;
  if (!WORD.test(token)) return true;
  const tail = line.slice(at + token.length);
  const head = line.slice(0, at);
  if (TECHNICAL.has(token) || KNOWN_INITIALISMS.has(token) || (/[a-z0-9]/u.test(token) && EL.test(token))) return true;
  if (UNIT.test(token) && /\p{N}\s*[°]?\s*$/u.test(head)) return true;
  if (VAR.test(token) && (/[=+×÷±<>∑√^]/u.test(head.trimEnd().at(-1) || '') ||
    /^\s*[=+×÷±<>^]/u.test(tail))) return true;
  if (/^\p{Script=Greek}$/u.test(token) && sourceTokens.has(token)) return true;
  if (!/^[A-Za-z0-9.'’_+/-]+$/u.test(token)) return false;
  const caps = /^[A-Z]{2,8}$/u.test(token);
  const sourceExact = sourceTokens.has(token);
  if (caps) return sourceExact && !COMMON_CAPS.has(token.toLowerCase()) ? 'initialism' : false;
  if (!sourceExact) return false;
  // Retained identifiers and brands are anchored to the source, and normal
  // title-cased dialogue does not count as an identifier.
  if (/\d/u.test(token) || /^[A-Z0-9]+(?:[-_.][A-Z0-9]+)+$/u.test(token)) return true;
  if (/^[A-Za-z]+[A-Z][A-Za-z]+$/u.test(token)) return true;
  if (!/^(?:[A-Z][a-z]+)(?:[-'][A-Z][a-z]+)*$/u.test(token) || COMMON_CAPS.has(token.toLowerCase())) return false;
  return (/\(\s*$/u.test(head) && /^\s*\)/u.test(tail)) || PRODUCT_CONTEXT.test(head);
}

function retainedProductSpans(line, originalPlain) {
  const spans=[];
  const groups=line.matchAll(/\(([A-Z][A-Za-z0-9+.'’-]*(?: [A-Z][A-Za-z0-9+.'’-]*){1,3})\)/gu);
  for (const m of groups) {
    if (!PRODUCT_CONTEXT.test(line.slice(0,m.index))) continue;
    // Require the whole case-sensitive phrase at a source word boundary.
    const at=originalPlain.indexOf(m[1]);
    if (at===-1 || WORD.test(originalPlain[at-1] || '') || WORD.test(originalPlain[at+m[1].length] || '')) continue;
    spans.push([m.index+1,m.index+1+m[1].length]);
  }
  return spans;
}

function classify(data, originalTokens, originalPlain) {
  let arabic = false;
  let controls = 0, initialisms = 0, lastInitialism = null;
  const retained=retainedProductSpans(data.plain,originalPlain);
  for (const entry of data.tokens) {
    const letters = [...entry.token].filter(c=>WORD.test(c));
    if (!letters.length) { controls++; continue; }
    const ar = letters.some(c=>ARABIC.test(c));
    const outside = letters.filter(c=>!ARABIC.test(c));
    if (ar && outside.length === 0) { arabic = true; continue; }
    if (outside.some(c=>HEBREW_OR_HINDI.test(c))) return 'foreign-script';
    if (ar) {
      // Common joined Arabic conjunction/preposition + Latin identifier.
      const attached = /^([\p{Script=Arabic}ـ]+)([A-Z][A-Z0-9]{1,8})$/u.exec(entry.token);
      if (attached && CLITIC.test(attached[1]) && technical({token:attached[2],at:entry.at+attached[1].length},data.plain,originalTokens)) {
        controls++; continue;
      }
      return 'mixed-script';
    }
    const allowed = retained.some(([a,b])=>entry.at>=a && entry.at+entry.token.length<=b) ||
      technical(entry,data.plain,originalTokens);
    if (!allowed) {
      return /\p{Script=Latin}/u.test(entry.token) ? 'foreign-dialogue' : 'foreign-script';
    }
    if (allowed==='initialism') {
      if (lastInitialism && /^\s*$/u.test(data.plain.slice(lastInitialism.at+lastInitialism.token.length,entry.at))) return 'foreign-dialogue';
      initialisms++;
      lastInitialism = entry;
    }
    controls++;
  }
  const symbols = /[♪♫♬=+×÷±<>∑√∞%٪°]/u.test(data.plain);
  return { arabic, initialisms, material: controls>0 || data.addresses>0 || symbols };
}

/**
 * null means valid. Closed reason codes never include subtitle text.
 * This is a language/leakage guard, not a semantic or formatting validator.
 */
function validateArabicTranslation(original, candidate) {
  if (typeof candidate!=='string' || !candidate.trim()) return 'empty';
  if (/\uFFFD|\p{Surrogate}/u.test(candidate)) return 'invalid';
  const source = typeof original==='string' ? original : '';
  const parsedSource = inspect(source.replace(BREAKS,'\n'));
  const originalTokens = new Set(parsedSource.tokens.map(t=>t.token));
  const originalPlain = parsedSource.plain;
  const outputLines = candidate.split(BREAKS);
  let hasArabic = false, material = false;
  for (const line of outputLines) {
    const state = classify(inspect(line),originalTokens,originalPlain);
    if (typeof state==='string') return state;
    hasArabic ||= state.arabic;
    material ||= state.material;
    if (state.initialisms>0 && !state.arabic) return 'foreign-dialogue';
  }
  if (hasArabic) return null;
  if (!material) return 'empty';
  // Standalone numbers, formulas, links and identifiers need no Arabic
  // letters. They are not a substitute for ordinary source dialogue.
  for (const line of source.split(BREAKS)) {
    const state = classify(inspect(line),originalTokens,originalPlain);
    if (typeof state==='string' || state.arabic) return 'no-arabic';
  }
  return null;
}

module.exports = { validateArabicTranslation };
