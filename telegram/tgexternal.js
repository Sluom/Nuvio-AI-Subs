'use strict';
const lib = require('../core/external');
const db = require('../core/db');
const { parse, processSub, LIMIT } = require('../ai/external-sub');
const corrector = require('../ai/corrector');
const { shared } = require('../ai/ai');
const settings = require('../core/settings');
let H;
const active = new Set();
const waiting = new Map();
const targetRe = /\b(tt\d{5,10})(?:(?:\s*:\s*|\s+)(\d{1,3})(?:\s*:\s*|\s+)(\d{1,4}))?\b/i;
const extRe = /\.(?:srt|ass|ssa|vtt|txt)$/i;
const rows = (id, choices) => choices.map(([text, action]) => [{ text, callback_data: 'ex:'+action+':'+id }]);
const say = (chat,text,keyboard) => H.tg('sendMessage',{chat_id:chat,text,disable_web_page_preview:true,...(keyboard ? {reply_markup:{inline_keyboard:keyboard}} : {})});
const drafts = () => lib.collection('externalDrafts');
async function draft(id) { return (await drafts()).findOne({_id:id,owner:lib.owner}); }
async function update(d,fields) {
  Object.assign(d,fields);
  await (await drafts()).updateOne({_id:d._id,owner:lib.owner},{$set:fields});
}
async function targetInfo(d,input) {
  const m = targetRe.exec(input);
  if (!m) throw new Error('اكتب معرّف IMDb للفيلم أو رقم المسلسل والموسم والحلقة');
  const imdb = m[1].toLowerCase();
  const season = +m[2], episode = +m[3];
  const inferred = /(?:^|[^a-z0-9])(?:s(\d+)[ ._-]*e(\d+)|(\d+)x(\d+))/i.exec(d.source.name);
  const guess = inferred && [imdb, +(inferred[1]||inferred[3]), +(inferred[2]||inferred[4])].join(':');
  if (m[2] && episode > 0) {
    const explicit = [imdb,season,episode].join(':');
    return update(d,{ target:explicit, alternatives:guess && explicit !== guess ? [explicit,guess] : [], explicit:true });
  }
  const meta = await H.getMeta(imdb);
  if (meta || guess) return update(d,{target:null, alternatives:guess ? [guess] : [], series:imdb,explicit:false});
  if (!await H.titleOf(imdb,'movie')) return update(d,{target:null,series:imdb,alternatives:[imdb]});
  return update(d,{target:imdb,alternatives:[],explicit:true});
}

async function card(chat,d) {
  waiting.set(chat,{id:d._id,action:'target'});
  if (!d.source) return say(chat,'ارفق ملف الترجمة أو ابعث رابط مباشر.');
  if (d.alternatives?.length) return say(chat,'الملف: '+d.source.name+'\nأكّد المعرّف، أو اكتب معرّف العمل والموسم والحلقة',rows(d._id,d.alternatives.map((t,i)=>[t,'choice'+i])));
  if (d.series && !d.target && !d.fileOnly) return say(chat,'اكتب رقم الموسم والحلقة، مثلاً '+d.series+':15:1',rows(d._id,[['رجّعها كملف فقط','file']]));
  if (!d.target && !d.fileOnly) return say(chat,'وصل الملف. اكتب معرّف الفيلم أو المسلسل والحلقة، أو اختَر معالجة الملف وحده.',rows(d._id,[['رجّعها كملف فقط','file']]));
  if (d.attachReady && d.target) {
    waiting.delete(chat);
    if (!await lib.binding()) throw new Error('اربط المكتبة أولاً بأمر /external');
    const track=await lib.get(d.parent);
    if (!track || track.rev!==d.parentRev) throw new Error('التراك تغيّر');
    await lib.change(track,{target:d.target,series:d.target.split(':')[0],signature:null});
    await update(d,{completed:track._id});
    return await management(chat,track._id);
  }
  waiting.delete(chat);
  if (!d.lang || d.lang === 'unknown') return say(chat,'حدّد لغة الحوار\n'+d.sample,rows(d._id,[['عربي','ar'],['لغة أجنبية','foreign']]));
  if (d.parent && !d.replaceMode) {
    const current = await lib.get(d.parent);
    if (current && (current.value.ext !== d.ext || current.target !== (d.target || null))) {
      return say(chat,'العمل أو الصيغة يختلف عن التراك السابق. تگدر تضيفه كتراك مستقل.',rows(d._id,[['أضف نسخة ثانية','new']]));
    }
  }
  if (d.parent && !d.replaceMode) return say(chat,'تريد تحديث نفس التراك لو إضافة نسخة ثانية؟',rows(d._id,[['حدّث نفس التراك','replace'],['أضف نسخة ثانية','new']]));
  const caption = d.target ? (await H.titleOf(d.target,d.target.includes(':')?'series':'movie') || '') + ' '+d.target : (d.contextTarget ? 'ملف فقط · '+d.contextTarget : 'ملف فقط');
  const choices = [[d.target?'📺 أضفها مثل ما هي':'📥 الملف الأصلي','raw']];
  if (d.lang === 'ara') choices.push(['✨ تصحيح كامل','correct'],['« » تنصيص وأقواس فقط','marks']);
  else choices.push(['🌐 ترجمة للعربي وتصحيح','translate']);
  if (!d.target && d.ext !== 'txt') choices.push(['اربط بمعرّف','attach']);
  choices.push(['غيّر لغة الحوار','lang']);
  return say(chat,caption+'\n'+d.source.name+' · '+d.ext.toUpperCase()+' · '+d.count+' مقطع',rows(d._id,choices));
}

async function libraryPage(chat,tracks,page) {
  const ordered = tracks.sort((a,b)=>a.name.localeCompare(b.name) || a._id.localeCompare(b._id));
  const start = page * 12;
  const keyboard = ordered.slice(start,start+12).map(t=>[{text:t.name+' · '+(t.target || 'ملف فقط'),callback_data:'ex:manage:'+t._id}]);
  const nav = [];
  if (page) nav.push({text:'السابق',callback_data:'ex:page:'+String(page-1)});
  if (ordered.length>start+12) nav.push({text:'التالي',callback_data:'ex:page:'+String(page+1)});
  if (nav.length) keyboard.push(nav);
  return say(chat,'📁 ترجماتي الخارجية',keyboard);
}
async function management(chat,id) {
  const t = await lib.get(id);
  if (!t) return say(chat,'التراك انشال من المكتبة.');
  const choices = [['📥 نزّل التراك','download'],['📄 نزّل الأصل','original'],['✏️ تسمية التراك','rename']];
  if (!t.target && t.value.ext !== 'txt') choices.push(['📺 اربط بعمل','link']);
  if (t.previous) choices.push(['↩ رجّع النسخة السابقة','undo'+t.rev]);
  choices.push(['احذف من مكتبتي','remove'+t.rev]);
  return say(chat,'✅ '+t.name+' · '+(t.target || 'ملف فقط')+'\nتگدر ترد على هالرسالة بملف أو رابط لتحديث التراك.',rows(id,choices));
}

async function processDraft(chat,d,mode,force) {
  if (d.completed) return management(chat,d.completed);
  if (d.alternatives?.length || (!d.target && !d.fileOnly) || !d.lang || d.lang==='unknown' ||
      (d.parent && !d.replaceMode)) return card(chat,d);
  if ((mode==='translate' && d.lang==='ara') || (['correct','marks'].includes(mode) && d.lang!=='ara')) return card(chat,d);
  let cfg = {};
  const binding = await lib.binding();
  if (binding) {
    const link = await db.loadLink(binding.link);
    if (!link.value) throw new Error('تعذرت قراءة إعدادات الإضافة المربوطة');
    cfg = JSON.parse(link.value);
  }
  if ((d.target || ['correct','translate'].includes(mode)) && !binding)
    return say(chat,'اربط نسخة Nuvio الخاصة بيك مرة واحدة. ابعث /external وبعده رابط تثبيت إضافتك، ثم اضغط خيار الملف مرة ثانية.');
  const contextTarget = d.target || d.contextTarget || null;
  const pinResult = contextTarget ? await db.loadPins(contextTarget.split(':')[0]) : { ok:true };
  if (mode !== 'raw' && !pinResult.ok) throw new Error('تعذرت قراءة قواعد الأسماء. أعد المحاولة');
  const pins = pinResult.value || {};
  const model = corrector.selectCorrectorModel(cfg.model,settings.get('corrector_model'),'');
  const translationModel = corrector.geminiModelFor(corrector.isMistralModel(cfg.model) ? cfg.translationModel : cfg.model);
  const signature = lib.digest(JSON.stringify([contextTarget,d.source.hash,d.lang, mode, mode==='raw'?null:[corrector.CORRECTOR_REV,model,translationModel,pins]]));
  const prior = d.replaceMode==='replace' && await lib.get(d.parent);
  if (d.replaceMode==='replace' && (!prior || prior.rev !== d.parentRev)) throw new Error('التراك تغيّر. ردّ على رسالته وأرسل التحديث من جديد');
  if (prior && (prior.target !== (d.target || null) || prior.value.ext !== d.ext)) throw new Error('التحديث لازم يكون لنفس العمل. اختَر إضافة نسخة ثانية');
  const same = (await lib.list({ signature,target:d.target || null }))[0];
  if (same && (!prior || prior._id===same._id) && !force) {
    await update(d,{reuse:same._id,reuseSignature:signature,mode});
    return say(chat,'سبق وجهزت نفس الملف لنفس العمل والخيارات.',rows(d._id,[['استخدم النسخة الجاهزة','reuse'],['جهّز نسخة مستقلة','copy']]));
  }
  const parsed = parse(await lib.original(d.source),d.source.name);
  if (parsed.ext==='txt' && d.target) throw new Error('النص بدون توقيت. اختَر معالجة كملف فقط');
  await say(chat,'⏳ جاري تجهيز '+d.name);
  const content = await processSub(parsed,mode,{ ...cfg,model,translationModel,namesModel:corrector.geminiModelFor(model) },contextTarget,signature,pins);
  const value = { content,ext:parsed.ext,lang:mode==='raw' && d.lang!=='ara' ? 'und':'ara' };
  const id = await lib.save({...d,signature},value,prior);
  await update(d,{ completed:id });
  if (!d.target) {
    if (mode === 'raw') await H.sendDoc(chat,d.source.name,await lib.original(d.source));
    else await H.sendDoc(chat,d.name+'.'+value.ext,Buffer.from(content));
  }
  return management(chat,id);
}

function replyId(msg) {
  return msg?.reply_markup?.inline_keyboard?.flat().map(b=>/^ex:[^:]+:([a-f0-9]{24})$/.exec(b.callback_data || '')?.[1]).find(Boolean);
}
async function ingest(chat,msg,text,document,url) {
  const parentId = replyId(msg.reply_to_message);
  const parent = parentId && await lib.get(parentId);
  const pending = !parent && (parentId || ['retry','upload'].includes(waiting.get(chat)?.action) && waiting.get(chat).id);
  const earlier = pending && await draft(pending);
  let filename = document?.file_name || 'subtitle';
  if (!document && url) {
    try { filename = decodeURIComponent(new URL(url).pathname.split('/').pop()) || filename; } catch {}
  }
  filename = filename.split(/[\\/]/).pop().replace(/[\x00-\x1f]/g,'').slice(0,160) || 'subtitle';
  const d = { _id:lib.token(),owner:lib.owner, name:filename.replace(/\.[^.]+$/,'').slice(0,80)||'ترجمتي الخاصة',
    target:parent?.target || earlier?.target || null,parent:parent?._id || null,parentRev:parent?.rev || 0 };
  let bytes;
  try {
    if (document?.file_size > LIMIT) throw new Error('big');
    bytes = document ? await H.tgDownload(document.file_id,LIMIT) : await shared.downloadSubtitleFile(url,{},20000,LIMIT,true);
    const parsed = parse(bytes,filename);
    Object.assign(d,{ lang:parsed.language,ext:parsed.ext,count:parsed.count,
      sample:parsed.cues.slice(0,2).map(c=>c.text.slice(0,120)).join('\n') });
  } catch (e) {
    if (document) throw new Error(e.message==='big'?'الحد 2 ميغابايت للملف': (/^[\u0600-\u06ff]/.test(e.message) ? e.message : 'تعذرت قراءة الملف. تأكد من الصيغة والحجم'));
    await (await drafts()).insertOne(d);
    const target = targetRe.exec(text.replace(url,''));
    if (target) await update(d,{target:target[0].trim().replace(/\s+/g,':')});
    waiting.set(chat,{id:d._id,action:'retry'});
    return say(chat,'تعذرت قراءة الرابط كملف ترجمة. ارفق الملف بنفس الطلب.',rows(d._id,[['أرسل ملف بديل','retry']]));
  }
  d.source = {name:filename,hash:await lib.blob(bytes)};
  await (await drafts()).insertOne(d);
  const target = targetRe.exec(url ? text.replace(url,'') : text);
  if (d.ext === 'txt') {
    const context = target || targetRe.exec(d.target || '');
    const contextTarget = context ? [context[1].toLowerCase(), ...context.slice(2).filter(Boolean).map(Number)].join(':') : null;
    await update(d,{fileOnly:true,target:null,parent:parent?.value.ext==='txt'?parent._id:null,contextTarget});
  }
  else if (target || d.target) await targetInfo(d,target?.[0] || d.target);
  return card(chat,d);
}
async function handle(chat,msg) {
  const text = String(msg.caption || msg.text || '').trim();
  if (/^\/external(?:@\w+)?(?:\s|$)/i.test(text)) {
    waiting.delete(chat);
    const link = text.split(/\s+/)[1];
    if (link && /^tt\d+$/i.test(link.split(':')[0])) {
      const m = targetRe.exec(text);
      if (!m) throw new Error('اكتب معرّف IMDb صالح');
      const target = [m[1].toLowerCase(),...m.slice(2).filter(Boolean).map(Number)].join(':');
      const d = {_id:lib.token(),owner:lib.owner,target};
      await (await drafts()).insertOne(d);
      waiting.set(chat,{id:d._id,action:'upload'});
      await say(chat,'ارفق الترجمة أو رابطها لـ '+target,rows(d._id,[['أرسل الترجمة','retry']]));
    } else if (link) {
      const m = /^(?:https?:\/\/[^/]+\/|stremio:\/\/[^/]+\/)?(x[\w-]{22})(?:\/manifest\.json)?\/?$/.exec(link);
      if (!m) throw new Error('ابعث رابط تثبيت الإضافة المنتهي بـ manifest.json');
      await lib.bind(m[1]);
      await say(chat,'✅ ربطت مكتبتك بنسخة Nuvio. ارجع لخيار الملف أو ارفق ترجمة.');
    } else {
      const tracks = await lib.list({});
      if (tracks.length) await libraryPage(chat,tracks,0);
      await say(chat,'ارفق الترجمة أو رابطها المباشر واكتب معرّف العمل بالتعليق. تگدر أيضاً تحوّل ملف وترد عليه بالمعرّف. لربط المكتبة مرة واحدة اكتب /external وبعده رابط تثبيت Nuvio AI Subs الخاص بيك.');
    }
    return true;
  }
  if (text.startsWith('/')) { waiting.delete(chat); return false; }
  const doc = msg.document || (!msg.document && targetRe.test(text) && msg.reply_to_message?.document);
  const url = text.match(/https?:\/\/[^\s<>]+/i)?.[0];
  if ((doc && extRe.test(doc.file_name||'')) || (!doc && url && (text===url || targetRe.test(text) || replyId(msg.reply_to_message)))) {
    await ingest(chat,msg,text,doc,url);return true;
  }
  const pending = waiting.get(chat);
  const id = replyId(msg.reply_to_message) || pending?.id;
  if (!id || !text) return false;
  if (pending?.id===id && pending.action==='rename') {
    const t = await lib.get(id);
    if (!t) return false;
    await lib.change(t,{name:text.slice(0,80)});
    waiting.delete(chat);await management(chat,id);return true;
  }
  if (!targetRe.test(text)) return false;
  if (pending?.id===id && pending.action==='link') {
    const t=await lib.get(id);
    if (!t) return false;
    const d={ _id:lib.token(),owner:lib.owner,name:t.name,source:t.source,ext:t.value.ext,lang:t.value.lang==='ara'?'ara':'foreign',
      parent:id,parentRev:t.rev,replaceMode:'replace',attachReady:true };
    await (await drafts()).insertOne(d);
    await targetInfo(d,text);await card(chat,d);return true;
  }
  const d=await draft(id);
  if (!d || d.completed) return false;
  await update(d,{fileOnly:false,series:null});
  await targetInfo(d,text);await card(chat,d);return true;
}
async function callback(cq) {
  const [,a,id]=cq.data.split(':');
  const chat=cq.message.chat.id;
  await H.answerCb(cq);
  if (a==='page' && /^\d{1,6}$/.test(id)) return libraryPage(chat,await lib.list({}),Number(id));
  if (!/^[a-f0-9]{24}$/.test(id) || active.has(id)) return;
  active.add(id);
  try {
    const t=await lib.get(id);
    if (t) {
      if (a==='original') return await H.sendDoc(chat,t.source.name,await lib.original(t.source));
      if (a==='download') return await H.sendDoc(chat,t.name+'.'+t.value.ext,Buffer.from(t.value.content));
      if (a==='rename' || a==='link') {
        waiting.set(chat,{id,action:a});
        return await say(chat,a==='rename'?'اكتب الاسم الجديد للتراك':'اكتب معرّف الفيلم أو الحلقة');
      }
      if (a==='undo'+t.rev && t.previous) {
        await lib.change(t,t.previous,{previous:'',nameEdit:''});
        return await management(chat,id);
      }
      if (a==='remove'+t.rev) return await say(chat,'تشيل '+t.name+' من مكتبتك؟',rows(id,[['أكّد الحذف','delete'+t.rev]]));
      if (a==='delete'+t.rev) {
        const deleted=await (await lib.collection('externalTracks')).deleteOne({_id:id,owner:lib.owner,rev:t.rev});
        return await say(chat,deleted.deletedCount?'تم حذف التراك.':'تغيّرت النسخة. افتح التراك مرة ثانية.');
      }
      return await management(chat,id);
    }
    const d=await draft(id);
    if (!d) return await say(chat,'هذا الطلب انتهى، ارفق الملف من جديد.');
    if (d.completed) return await management(chat,d.completed);
    if (/^choice\d$/.test(a) && d.alternatives?.[+a.slice(6)]) await update(d,{target:d.alternatives[+a.slice(6)],alternatives:[]});
    else if (a==='file') await update(d,{target:null,fileOnly:true,series:null,parent:null,alternatives:[]});
    else if (a==='ar' || a==='foreign') await update(d,{lang:a==='ar'?'ara':'foreign'});
    else if (a==='lang') await update(d,{lang:'unknown'});
    else if (a==='attach') await update(d,{fileOnly:false});
    else if (a==='replace' || a==='new') await update(d,{replaceMode:a});
    else if (a==='retry') { waiting.set(chat,{id,action:'retry'});return await say(chat,'ارفق ملف الترجمة.'); }
    else if (a==='reuse' && d.reuse) {
      const ready = await lib.get(d.reuse);
      if (ready && ready.signature === d.reuseSignature) {
        await update(d,{completed:ready._id});
        if (!d.target) await H.sendDoc(chat,ready.name+'.'+ready.value.ext,Buffer.from(ready.value.content));
        return await management(chat,ready._id);
      }
    }
    else if (a==='copy' && d.reuse) {
      const ready = await lib.get(d.reuse);
      if (ready && ready.signature === d.reuseSignature) {
        const copy = await lib.save({...d,signature:ready.signature},ready.value,null);
        await update(d,{completed:copy});
        if (!d.target) await H.sendDoc(chat,d.name+'.'+ready.value.ext,Buffer.from(ready.value.content));
        return await management(chat,copy);
      }
    } else if (['raw','correct','marks','translate'].includes(a)) return await processDraft(chat,d,a,false);
    return await card(chat,d);
  } finally { active.delete(id); }
}
module.exports = { init:h=>{H=h;},handle,callback };
