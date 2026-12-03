'use strict';

const { hasEgyptianSpelling } = require('../ai/arabic-spelling');

function spellingPenalty(cues) {
  return hasEgyptianSpelling(cues.map(cue => cue.text).join(' '), 5) ? 40 : 0;
}

function episodeScore(row, withAccuracy) {
  const grade = withAccuracy ? row.common * .6 + row.accuracy * .4 : row.common;
  return Math.max(0, Math.round(grade) - (row.spellingPenalty || 0));
}

// Map a candidate's time to the reference clock, tolerating different release speeds.
function alignment(reference, lines) {
  if (reference === lines) return {scale:1, offset:0};
  if (Math.min(reference.length, lines.length) < 20) return null;
  const anchors = lines.filter((_, i) => i % Math.ceil(lines.length / 40) === 0);
  let best = null, highest = 0;
  for (const scale of [1, 25/24, 24/25, 25/23.976, 23.976/25]) {
    const votes = new Map();
    let left = 0;
    for (const cue of anchors) {
      const time = cue.start * scale;
      while (left < reference.length && reference[left].start < time - 120) left++;
      for (let j = left; j < reference.length && reference[j].start <= time + 120; j++) {
        const offset = Math.round((reference[j].start - time) * 2) / 2;
        votes.set(offset, (votes.get(offset) || 0) + 1);
      }
    }
    const offsets = [...votes].sort((a,b) => b[1]-a[1] || Math.abs(a[0])-Math.abs(b[0])).slice(0,12);
    for (const [offset] of offsets) {
      let j = 0, hits = 0;
      for (const cue of anchors) {
        const t = cue.start * scale + offset;
        while (j < reference.length && reference[j].start < t - 0.65) j++;
        if (j < reference.length && reference[j].start <= t + 0.65) { hits++; j++; }
      }
      if (hits > highest) { best = {scale,offset}; highest = hits; }
    }
    if (highest === anchors.length) break;
  }
  return highest >= anchors.length * .58 ? best : null;
}

function firstAt(lines, time) {
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = (lo+hi) >>> 1;
    if (lines[mid].start < time) lo = mid+1;
    else hi = mid;
  }
  return lo;
}
function near(lines,time,radius) {
  const out = [];
  for (let i = firstAt(lines,time-radius); i < lines.length && lines[i].start <= time+radius; i++) out.push(lines[i]);
  return out;
}
const local = (t,map) => (t-map.offset)/map.scale;
const fraction = (lines, f) => lines[Math.round((lines.length-1)*f)].start;
function clues(text) {
  const words = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return [words.some(w => /^(?:لا|لم|لن|ليس|ليست|ما|إلا|دون)$/.test(w)),
    (text.match(/\p{Nd}+/gu)||[]).join(' '), /[؟?]/.test(text),
    [...text.matchAll(/[«"(]([^»")]{2,28})[»")]/g)].map(m=>m[1]).join(' ')];
}

function scenes(profiles, refs, count) {
  const matches = profiles.map(p => refs.map(ref => alignment(ref.profile.lines,p.lines)));
  const refIndex = refs.map((_,i)=>({i,n:matches.filter(ms=>ms[i]).length}))
    .sort((a,b)=>b.n-a.n || a.i-b.i)[0];
  const clock = refIndex?.n ? refs[refIndex.i].profile : profiles[0];
  const maps = profiles.map((p,i)=>clock === profiles[0] ? alignment(clock.lines,p.lines) : matches[i][refIndex.i]);
  const times = clock.lines;
  const candidates = times.map((c,i)=>{
    const samples = profiles.flatMap((p,k)=>maps[k] ? [near(p.lines,local(c.start,maps[k]),3).map(l=>l.text).join(' ')] : []);
    const lengths = samples.map(t=>t.length);
    const signals = samples.map(clues);
    let risk = 0;
    if (samples.length >= 2) {
      if (!Math.min(...lengths) && Math.max(...lengths)>12) risk += 4;
      if (Math.min(...lengths)*3 < Math.max(...lengths)) risk++;
      for (let j=0;j<4;j++) if (new Set(signals.map(s=>s[j])).size>1) risk++;
    }
    if (clock !== profiles[0] && samples.some(t=>!t) && c.text.length>12) risk+=2;
    const dialogue = near(times,c.start,12).length;
    return {time:c.start, f:i/Math.max(1,times.length-1),risk,dialogue};
  });
  const central = candidates.filter(c=>c.f>=.07 && c.f<=.94);
  const pool = central.length ? central : candidates;
  const chosen = [];
  const gap = (times.at(-1).start-times[0].start)*.18;
  for (let slot=0;slot<count;slot++) {
    const distant = pool.filter(c=>chosen.every(p=>Math.abs(p.time-c.time)>=gap && p!==c));
    if (!distant.length) break;
    const metric = slot===1 ? 'dialogue' : 'risk';
    chosen.push(distant.sort((a,b)=>b[metric]-a[metric] || Math.abs(a.f-[.3,.58,.85][slot])-Math.abs(b.f-[.3,.58,.85][slot]))[0]);
  }
  function excerpt(profile,time) {
    let cues = near(profile.cues,time,22).sort((a,b)=>Math.abs(a.start-time)-Math.abs(b.start-time)).slice(0,12);
    if (!cues.some(c=>!c.top)) {
      const next = firstAt(profile.lines,time);
      cues = cues.concat(profile.lines.slice(Math.max(0,next-1),next+1));
    }
    return [...new Set(cues)].sort((a,b)=>a.start-b.start).map(c=>({
      text:c.text.slice(0,220), relativeSeconds:Math.round(c.start-time), ...(c.top?{sign:true}:{})
    }));
  }
  return profiles.map((p,k)=>{
    const ix = matches[k].findIndex(Boolean);
    const ref = refs[ix];
    return chosen.map(c=>{
      const t = maps[k] ? local(c.time,maps[k]) : fraction(p.lines,c.f);
      return {arabic:excerpt(p,t), reference:ref ? excerpt(ref.profile,t*matches[k][ix].scale+matches[k][ix].offset):[],
        language:ref?.language || null, dub:ref?.dub || false};
    });
  });
}

function evidence(sample, judgement) {
  if (!sample?.reference.length || !['kept','changed'].includes(judgement?.verdict)) return null;
  const index = n => Number.isInteger(n) && n>=0;
  if (!index(judgement.ref) || !index(judgement.ar)) return null;
  const ref = sample.reference[judgement.ref], arabic = sample.arabic[judgement.ar];
  if (!ref || !arabic) return null;
  return { verdict:judgement.verdict, language:sample.language, dub:sample.dub,
    text:ref.text+'\n'+arabic.text };
}

function packEpisodes(names, season, ext) {
  const out = new Map();
  for (const name of names) {
    if (!(ext==='ass'?/\.(ass|ssa)$/i:/\.srt$/i).test(name)) continue;
    const tag = /(?:^|[^a-z0-9])(?:s(\d+)[ ._-]*e(\d+)|(\d+)x(\d+))(?=[^0-9]|$)/i.exec(name);
    const dir = /(?:^|[\\/])(?:s|season)[ ._-]*(\d+)[\\/]/i.exec(name);
    const simple = /(?:^|[\\/])(?:e|ep|episode)?[ ._-]*(\d+)\.(?:srt|ssa|ass)$/i.exec(name);
    const s = tag ? +(tag[1]||tag[3]) : dir && +dir[1];
    const ep = tag ? +(tag[2]||tag[4]) : simple && +simple[1];
    if (s===season && ep>0) out.set(ep,out.has(ep)?null:name);
  }
  return out;
}


// Compare like evidence with like evidence. A third unaligned track cannot remove
// the accuracy comparison between two tracks with a verified common reference.
function episodePreference(a,b) {
  const same = a.reference && a.reference===b.reference && a.dub===b.dub;
  return episodeScore(a, same) - episodeScore(b, same);
}
function episodeWinner(rows) {
  if (rows.length<2 || rows.some(r=>!Number.isFinite(r.common))) return null;
  return rows.find(a=>rows.every(b=>a===b || episodePreference(a,b)>0)) || null;
}
module.exports = { alignment, scenes, evidence, packEpisodes, spellingPenalty, episodeScore, episodeWinner };
