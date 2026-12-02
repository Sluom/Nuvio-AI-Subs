'use strict';
const iconv = require('iconv-lite');
const { shared } = require('./ai');
const corrector = require('./corrector');
const { applyPins, applyNameExclusions, bookKey, makeBook, buildNameBook, mergeSeriesNames } = require('./name-book');
const db = require('../core/db');

const LIMIT = 2 * 1024 * 1024;
const timing = /^(?:(?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*(?:(?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})(?:\s|$)/;
function parse(bytes, filename, maxBytes = LIMIT) {
  if (!bytes.length || bytes.length > maxBytes) throw new Error('حجم ملف الترجمة المقبول لحد 2 ميغابايت');
  let text;
  if (bytes[0] === 255 && bytes[1] === 254) text = iconv.decode(bytes, 'utf16-le');
  else if (bytes[0] === 254 && bytes[1] === 255) text = iconv.decode(bytes, 'utf16-be');
  else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { text = iconv.decode(bytes, 'windows-1256'); }
  }
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/[\x00-\x08\x0e-\x1f]/.test(text) || /^\s*(?:<!doctype|<html|<\?xml|<head|<body)/i.test(text)) throw new Error('الرابط أو الملف ما يحتوي ترجمة نصية. ارفق الملف بنفس الطلب');
  const lines = text.split('\n');
  const ass = /^\[Events\]\s*$/im.test(text);
  const vtt = /^WEBVTT(?:\s|$)/.test(text);
  const timed = lines.some(l => timing.test(l.trim()));
  const ext = ass ? (/^\[V4 Styles\]/im.test(text) ? 'ssa' : 'ass') : vtt ? 'vtt' : timed ? 'srt' : 'txt';
  if (ext === 'txt' && !/\.txt$/i.test(filename)) throw new Error('تعذر تمييز صيغة الترجمة. للنص بدون توقيت ارفق ملف TXT');
  const cues = [], slots = [];
  let count = 0, section = '', binding = null;
  function line(i, start, end, prefix = '') {
    const parts = lines[i].slice(prefix.length).split(/(\{[^}\n]*\}|<[^>\n]+>|\\[Nnh])/g);
    const slot = { i, prefix, parts, indexes: [] };
    parts.forEach((part,j) => {
      if (j % 2 || !/\p{L}/u.test(part)) return;
      slot.indexes.push([j,cues.length]);
      cues.push({ text: part, start, end });
    });
    slots.push(slot);
  }
  for (let i=0; i<lines.length; i++) {
    const l = lines[i];
    if (ass) {
      if (/^\s*\[/.test(l)) { section = l.trim().toLowerCase(); binding = null; }
      if (section !== '[events]') continue;
      if (/^Format:/i.test(l)) binding = l.slice(l.indexOf(':')+1).toLowerCase().split(',').map(x=>x.trim());
      if (!/^Dialogue:/i.test(l)) continue;
      const fields = binding || ['layer','start','end','style','name','marginl','marginr','marginv','effect','text'];
      if (fields.at(-1) !== 'text') throw new Error('تنسيق أعمدة ASS غير مدعوم');
      let pos = 0;
      for (let n=1;n<fields.length;n++) { pos = l.indexOf(',',pos)+1; if (!pos) throw new Error('سطر ASS غير مكتمل'); }
      count++;
      if (!/\{[^}]*\\p[1-9]/.test(l.slice(pos))) line(i,l.split(',')[fields.indexOf('start')],l.split(',')[fields.indexOf('end')],l.slice(0,pos));
    } else if (ext === 'txt') {
      if (l.trim()) { count++; line(i,'',''); }
    } else if (vtt && /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(l)) {
      while (i+1 < lines.length && lines[i+1].trim()) i++;
    } else if (timing.test(l.trim())) {
      count++;
      const [start,end] = l.trim().split(/\s*-->\s*/);
      while (i+1 < lines.length && lines[i+1].trim()) line(++i,start,end.split(/\s/)[0]);
    }
  }
  if (!count || !cues.length) throw new Error('ما لقيت حوار قابل للقراءة في الملف');
  const sample = cues.map(c=>c.text).join(' ');
  const letters = sample.match(/\p{L}/gu)?.length || 1;
  const ratio = (sample.match(/\p{Script=Arabic}/gu)?.length || 0)/letters;
  return { text, ext, count, cues, language: ratio > .75 && !/[پچژگ]/.test(sample) ? 'ara' : ratio < .1 ? 'foreign' : 'unknown',
    render(texts) {
      if (texts.length !== cues.length) throw new Error('عدد المقاطع الناتجة غير مطابق');
      const output = [...lines];
      for (const { i, prefix, parts, indexes } of slots) {
        const next = [...parts];
        for (const [j,k] of indexes) {
          if (!texts[k]?.trim()) throw new Error('التصحيح رجّع مقطع فارغ');
          next[j] = parts[j].match(/^\s*/)[0] + texts[k].trim().replace(/[\r\n]+/g,' ') + parts[j].match(/\s*$/)[0];
        }
        output[i] = prefix + next.join('');
      }
      const result = output.join('\n');
      if (Buffer.byteLength(result) > LIMIT * 2) throw new Error('التراك الناتج تجاوز حجم التخزين');
      if (parse(Buffer.from(result), 'output.'+ext, LIMIT * 2).count !== count) throw new Error('تعذر التحقق من التوقيتات');
      return result;
    }
  };
}

async function processSub(parsed, mode, cfg, target, signature, pins) {
  if (mode === 'raw') return parsed.text;
  let cues = parsed.cues;
  if (mode === 'marks') {
    let book = makeBook(new Map());
    if (cfg.keys?.length) {
      const detected = await buildNameBook(cues.map(c=>c.text),cfg.keys,cfg.namesModel,shared);
      if (!detected || detected.complete === false) throw new Error('تعذّر استخراج الأسماء من الملف. جرّب مرة ثانية');
      book = detected;
    }
    if (target) {
      const memory = await db.loadMap('names','ARB2_snames_'+target.split(':')[0]);
      if (memory.has(1)) mergeSeriesNames(book, JSON.parse(memory.get(1)), target, false);
    }
    applyPins(book, pins);
    if (!book.map.size && !cfg.keys?.length && !pins?.blocked?.length) throw new Error('أضف مفتاح Gemini لاستخراج الأسماء أو ثبّت أسماء العمل بأمر /names');
    const blocked = new Set((pins?.blocked || []).map(bookKey));
    return parsed.render(cues.map(c => applyNameExclusions(c.text, book.apply(c.text), blocked)));
  }
  const keys = cfg.keys || [];
  const cache = (target || 'external') + '|external-' + signature;
  if (mode === 'translate') {
    if (!keys.length) throw new Error('أضف مفتاح Gemini في إعدادات الإضافة المربوطة');
    const cast = await shared.resolveCastPromptBlock(target, null, cfg.tmdbKey);
    const tr = await shared.translateAllCues(cues, keys, cfg.translationModel, 4, cache+'-translation', cast, '', true);
    if (tr.missing) throw new Error('بقت مقاطع بدون ترجمة. أعد المحاولة حتى يكتمل الملف');
    cues = cues.map((c,i)=>({ ...c,text:tr.texts[i] }));
  }
  if (!keys.length && !(corrector.isMistralModel(cfg.model) && corrector.mistralAvailable(keys))) throw new Error('إعدادات المصحح تحتاج مفتاح صالح');
  const output = await corrector.correctAllCues(cues, keys, cfg.model, cache, { namesModel:cfg.namesModel, externalPins:pins });
  if (output.missing) throw new Error('التصحيح بعده ناقص. أعد المحاولة حتى يكتمل');
  return parsed.render(output.texts);
}
module.exports = { parse, processSub, LIMIT };
