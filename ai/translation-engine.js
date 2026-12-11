'use strict';

// translation-scheduler.js
function initScheduler() {
'use strict';

const { alternate, raceTranslation } = module.exports.race;

const CHUNK = 120;
const MAX_WORKERS = 16;
const GROUP = 8;
const LAUNCH_DELAY_MS = 3000;
const LONG_THRESHOLD = 1600;
const LONG_CHUNK = 400;
const LONG_LAUNCH_DELAY_MS = 5000;
const MISSING_CHUNK = 100;
const MISSING_WAIT_MS = 5000;
const HEDGE_AFTER_FAILURES = 2;
const REQUEST_ATTEMPTS = 4;
const RESCUE_WAIT_MS = 10000;

async function scheduleTranslation(items, keys, model, deps) {
  if (!items.length) return;
  const long = items.length > LONG_THRESHOLD;
  const size = long ? LONG_CHUNK : CHUNK;
  const backup = alternate(model);
  const { accepted, event, delay } = deps;
  if (long) console.log(`[AI long] enabled | pending=${items.length} | base chunk=${size}`);
  await phase(items, model, backup);
  const missing = items.filter(it => !accepted(it.id));
  if (!backup || !missing.length || keys.every(k => deps.deadKeys.has(k))) return;
  console.log(`[AI rescue] ${backup} | ${missing.length} lines | ${RESCUE_WAIT_MS / 1000}s`);
  event({ kind: 'rescue', model, other: backup });
  await delay(RESCUE_WAIT_MS);
  await phase(missing, backup, null);

  async function phase(work, active, alternateModel) {
    const { deadKeys, keyCooldowns, acquireKey, context, accept, request, recover, maxMissingRetries } = deps;
    const primary = [];
    for (let i = 0; i < work.length; i += size) primary.push(work.slice(i, i + size));
    const live = [...new Set(keys)].filter(k => !deadKeys.has(k));
    if (!live.length) return;
    const now = Date.now();
    const ready = live.filter(k => (keyCooldowns.get(k) || 0) <= now);
    const cooling = live.filter(k => !ready.includes(k)).sort((a, b) => keyCooldowns.get(a) - keyCooldowns.get(b));
    const anchor = ready.length ? await acquireKey(ready, 0) : null;
    const offset = Math.max(0, ready.indexOf(anchor));
    const ordered = [...ready.slice(offset), ...ready.slice(0, offset), ...cooling];
    const keyLimit = Math.min(MAX_WORKERS, ordered.length);
    const workers = long ? keyLimit : Math.min(keyLimit, primary.length);
    const first = Math.min(GROUP, workers);
    const second = workers - first;
    const pools = second ? [ordered.slice(0, first), ordered.slice(first, workers)] : [ordered, []];
    if (second) ordered.slice(workers).forEach((key, i) => pools[i % 2].push(key));

    const limits = [first, second], running = [0, 0], started = [false, false];
    const leases = new Set(), waiters = new Set();
    let secondOpen = !second;
    const wakeKeys = () => { for (const wake of waiters) wake(); };
    async function takeKey(pool, signal) {
      while (!signal?.aborted) {
        const candidates = (secondOpen ? ordered : pool).filter(k => !deadKeys.has(k));
        if (!candidates.length) return null;
        const free = candidates.filter(k => !leases.has(k));
        const now = Date.now();
        const ready = free.filter(k => (keyCooldowns.get(k) || 0) <= now);
        if (leases.size < (secondOpen ? keyLimit : GROUP) && ready.length) {
          const local = ready.filter(k => pool.includes(k));
          const key = await acquireKey(local.length ? local : ready, 0);
          if (signal?.aborted) return null;
          if (!key || leases.size >= (secondOpen ? keyLimit : GROUP) || leases.has(key) || deadKeys.has(key) ||
              (keyCooldowns.get(key) || 0) > Date.now()) continue;
          leases.add(key);
          return { key, release() { leases.delete(key); wakeKeys(); } };
        }
        const wait = Math.min(...free.filter(k => (keyCooldowns.get(k) || 0) > now)
          .map(k => keyCooldowns.get(k) - now));
        await new Promise(resolve => {
          let timer;
          const wake = () => {
            clearTimeout(timer);
            waiters.delete(wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          waiters.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
          if (Number.isFinite(wait)) timer = setTimeout(wake, wait);
        });
      }
      return null;
    }

    const choke = (batch, other) => {
      console.log(`[AI ${long ? 'long] sequential fallback' : 'hedge]'} ${active} -> ${other} | ${batch.length} lines`);
      event({ kind: 'choke', model: active, other, fails: HEDGE_AFTER_FAILURES });
    };
    const won = (batch, other) => {
      console.log(`[AI fallback-won] ${other} | ${batch.length} lines`);
      event({ kind: 'fallback-won', model: other, other: active });
    };
    async function runShort(batch, pool) {
      const ctx = context(batch);
      const run = (part, model, hooks) => recover(part, model, ctx, {
        ...hooks, onTransportFailure: hooks.onFailure, onFailure: undefined,
        takeKey: signal => takeKey(pool, signal), splitMin: 1
      });
      if (alternateModel) {
        const map = await raceTranslation(batch, active, run, (a, b) => choke(batch, b), accept);
        if (map.size === batch.length && map.lastModel === alternateModel) won(batch, alternateModel);
      } else {
        await run(batch, active, { onProgress: delta => accept(delta, active) });
      }
    }
    async function sendLong(batch, pool) {
      let current = active, failures = 0;
      const ctx = context(batch);
      for (let attempt = 0; attempt < REQUEST_ATTEMPTS; attempt++) {
        let key;
        const reply = await request(batch, current, ctx, {
          attemptLimit: 1,
          takeKey: async () => {
            const lease = await takeKey(pool);
            key = lease?.key;
            return lease;
          },
          onTransportFailure: () => { failures++; }
        });
        if (reply.status !== 'api_exhausted') return { ...reply, model: current };
        if (alternateModel && current === active && failures === HEDGE_AFTER_FAILURES) {
          current = alternateModel;
          choke(batch, current);
        }
        if (attempt + 1 < REQUEST_ATTEMPTS && !deadKeys.has(key)) await delay(2000 + Math.random() * 2000);
      }
      return { status: 'api_exhausted' };
    }

    const waiting = new Map(), queued = [], retries = new Map();
    let primaryLeft = primary.length, idleTimer, waveTimer;
    await new Promise(resolve => {
      function enqueue(reason) {
        const batch = [...waiting.values()].slice(0, MISSING_CHUNK);
        for (const it of batch) waiting.delete(it.id);
        queued.push({ batch: batch.sort((a, b) => a.id - b.id), reason });
      }
      function flush(reason) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
        while (waiting.size) enqueue(reason);
      }
      function defer(batch) {
        for (const it of batch) {
          const count = retries.get(it.id) || 0;
          if (count < maxMissingRetries) {
            retries.set(it.id, count + 1);
            waiting.set(it.id, it);
          }
        }
        if (!waiting.size) return;
        console.log(`[AI long] missing buffered: ${waiting.size} lines`);
        while (waiting.size >= MISSING_CHUNK) enqueue('threshold');
        clearTimeout(idleTimer);
        idleTimer = undefined;
        if (!primaryLeft) flush('primary-finished');
        else if (waiting.size) idleTimer = setTimeout(() => { flush('idle-timeout'); pump(); }, MISSING_WAIT_MS);
        pump();
      }
      async function runLong(batch, pool) {
        const reply = await sendLong(batch, pool);
        if (reply.status === 'no_keys' || reply.status === 'api_exhausted') {
          console.log(`[AI long] defer to rescue: ${reply.status} | ${batch.length} lines`);
          return;
        }
        if ((reply.status === 'bad_ids' || reply.status === 'bad_format') && batch.length > 1) {
          const mid = Math.ceil(batch.length / 2);
          console.log(`[AI long] split malformed reply | ${batch.length} lines`);
          await runLong(batch.slice(0, mid), pool);
          await runLong(batch.slice(mid), pool);
          return;
        }
        const delta = reply.map || new Map();
        accept(delta, reply.model);
        const missing = batch.filter(it => !delta.has(it.id));
        if (!missing.length && reply.model !== active) won(batch, reply.model);
        if (missing.length) defer(missing);
      }
      function pump() {
        if (ordered.every(k => deadKeys.has(k))) {
          primaryLeft -= primary.length;
          primary.length = queued.length = 0;
          waiting.clear();
        }
        for (let wave = 0; wave < (secondOpen ? 2 : 1); wave++) {
          if ((secondOpen ? ordered : pools[wave]).every(k => deadKeys.has(k))) continue;
          while (running[wave] < limits[wave] && (queued.length || primary.length)) {
            const isPrimary = !queued.length;
            const job = isPrimary ? { batch: primary.shift() } : queued.shift();
            if (!isPrimary) console.log(`[AI long] missing launch: ${job.reason} | ${job.batch.length} lines`);
            if (!started[wave]) {
              started[wave] = true;
              console.log(`[AI${long ? ' long' : ''} wave ${wave + 1}/${second ? 2 : 1}] ${active} | up to ${Math.min(limits[wave], 1 + primary.length + queued.length)} workers | ${size} lines per base batch`);
            }
            running[wave]++;
            void (long ? runLong : runShort)(job.batch, pools[wave]).catch(e => {
              console.log(`[AI scheduler] batch failed | ${active} | ${e?.name || 'Error'}`);
            }).finally(() => {
              running[wave]--;
              if (isPrimary && !--primaryLeft) flush('primary-finished');
              pump();
            });
          }
        }
        if (running[0] || running[1] || primary.length || queued.length || waiting.size) return;
        clearTimeout(waveTimer);
        clearTimeout(idleTimer);
        resolve();
      }
      if (second) waveTimer = setTimeout(() => {
        secondOpen = true;
        wakeKeys();
        pump();
      }, long ? LONG_LAUNCH_DELAY_MS : LAUNCH_DELAY_MS);
      pump();
    });
  }
}

return { scheduleTranslation };
}

// translation-quality.js
function initQuality() {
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

return { validateArabicTranslation };
}

// translation-race.js
function initRace() {
'use strict';

const AI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
const supported = model => AI_MODELS.includes(String(model || '').replace(/^models\//, '').trim());
const alternate = model => model === AI_MODELS[0] ? AI_MODELS[1] : model === AI_MODELS[1] ? AI_MODELS[0] : null;
function selectAiModel(enabled, original, selected, batch) {
  if (!enabled || !(batch || selected || original)) return { model: original };
  const chosen = String(batch || selected || original).replace(/^models\//, '').trim();
  return supported(chosen) ? { model: chosen } : { model: AI_MODELS[0], unsupported: chosen };
}

// Only this coordinator passes accepted race results to the line-cache owner.
async function raceTranslation(items, primary, recover, onHedge = () => {}, onAccept = () => {}) {
  const other = alternate(primary);
  if (!other) return recover(items, primary, {});
  const controllers = [new AbortController(), new AbortController()];
  const wanted = new Set(items.map(it => it.id));
  const collected = new Map();
  let failures = 0, hedge = null, lastModel = null;
  const accept = (delta, model) => {
    const fresh = new Map();
    for (const [id, text] of delta) if (wanted.has(id) && text && !collected.has(id)) {
      collected.set(id, text);
      fresh.set(id, text);
      lastModel = model;
    }
    if (fresh.size) onAccept(fresh, model);
  };
  const run = async (batch, model, idx, onFailure) => {
    if (!batch.length || controllers[idx].signal.aborted) return;
    try {
      const map = await recover(batch, model, {
        signal: controllers[idx].signal, onFailure,
        onProgress: delta => {
          if (controllers[idx].signal.aborted) return;
          accept(delta, model);
          if (collected.size === wanted.size) controllers[1 - idx].abort();
        }
      });
      if (!controllers[idx].signal.aborted) accept(map, model);
    } catch (e) {
      if (!controllers[idx].signal.aborted) throw e;
    }
  };
  try {
    await run(items, primary, 0, () => {
      if (++failures !== 2 || hedge || controllers[0].signal.aborted || collected.size === wanted.size) return;
      onHedge(primary, other);
      hedge = run(items.filter(it => !collected.has(it.id)), other, 1).then(() => null, error => error);
    });
    if (collected.size === wanted.size) controllers[1].abort();
    if (hedge) {
      const error = await hedge;
      if (error && collected.size < wanted.size) throw error;
    }
    return Object.assign(collected, { lastModel });
  } finally {
    controllers.forEach(c => c.abort());
  }
}

const bothModelsFailed = (result, attempted) =>
  !!result && !result.failed && result.missing > 0 && AI_MODELS.every(model => attempted.has(model));
return { AI_MODELS, supported, bothModelsFailed, selectAiModel, alternate, raceTranslation };
}

let quality, race, scheduler;
module.exports = {
  get quality() { return quality ??= initQuality(); },
  get race() { return race ??= initRace(); },
  get scheduler() { return scheduler ??= initScheduler(); }
};
