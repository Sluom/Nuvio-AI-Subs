'use strict';

const HELIUM = 'gemini-helium';
const LITE_35 = 'gemini-3.5-flash-lite';
const LITE_31 = 'gemini-3.1-flash-lite';
const FLASH_RESCUE = 'gemini-3.6-flash';
const normalizeRescueModel = model => String(model || '').trim().replace(/^models\//, '');
function geminiRescueOrder(model) {
  const primary = normalizeRescueModel(model) || LITE_31;
  return [...new Set([primary, HELIUM, LITE_35, LITE_31, FLASH_RESCUE])].slice(0, 4);
}
function initScheduler() {
'use strict';

const CHUNK = 300;
const MAX_WORKERS = 16;
const GROUP = 8;
const LAUNCH_DELAY_MS = 3000;
const LONG_THRESHOLD = 1600;
const LONG_CHUNK = 300;
const LONG_LAUNCH_DELAY_MS = 5000;
const MISSING_CHUNK = 100;
const MISSING_WAIT_MS = 5000;
// Same rescue rules as the Arabic corrector (ai/corrector.js).
const HEDGE_AFTER_FAILURES = 2;
const REQUEST_ATTEMPTS = 4;
const RESCUER_ATTEMPTS = 2;
const CHOKE_RETRY_MS = 3000;
const LITE_SILENT_MS = 50000;
const SILENT_MS = 60000;
const RESCUE_WAIT_MS = 10000;
const RESCUE_SPLIT_CHUNK = 150;
const RESCUERS = [LITE_35, LITE_31];
const HEAVY = [HELIUM, FLASH_RESCUE];

const silentLimitOf = model => /flash-lite/i.test(model) ? LITE_SILENT_MS : SILENT_MS;
const retryDelay = status => status === 429 ? 0 : CHOKE_RETRY_MS;
const shortName = model => {
  const lite = model.match(/^gemini-(\d+(?:\.\d+)?)-flash-lite/i);
  if (lite) return lite[1] + ' لايت';
  const flash = model.match(/^gemini-(\d+(?:\.\d+)?)-flash/i);
  return flash ? flash[1] + ' فلاش' : model;
};
const exhausted = reply => reply.status === 'api_exhausted' || reply.status === 'no_keys';

// The primary runs first; each next rescuer joins beside it and the first usable reply wins.
function rescueRace(primary, run, { event, lines }) {
  const chain = [primary, ...RESCUERS.filter(m => m !== primary)];
  return new Promise(resolve => {
    const stop = new AbortController();
    const replies = [];
    let settled = false, launched = 0, open = 0;
    const settle = winner => {
      if (settled) return;
      settled = true;
      stop.abort();
      resolve({ winner, replies });
    };
    const launch = (index, why) => {
      if (settled || index !== launched || index >= chain.length) return;
      const model = chain[index];
      launched++;
      open++;
      if (index) {
        const slow = chain[index - 1];
        const reason = why === 'silent' ? `ما رد خلال ${silentLimitOf(slow) / 1000} ث` : why === 'choke' ? `اختنق ${HEDGE_AFTER_FAILURES} مرات` : why === 'unreadable' ? 'رجّع رد ما ينقرا' : 'ما أنجز الدفعة';
        console.log(`\u200F[AI طلب احتياطي 🏇] (${shortName(slow)}) ${reason} ⟵ شغّلت (${shortName(model)}) بالتوازي لهالدفعة (${lines} سطر).`);
        if (index === 1) event({ kind: 'choke', model: primary, other: model, fails: HEDGE_AFTER_FAILURES });
      }
      let chokes = 0;
      const hooks = {
        signal: stop.signal,
        attemptLimit: index ? RESCUER_ATTEMPTS : REQUEST_ATTEMPTS,
        silentMs: silentLimitOf(model),
        retryDelay,
        onTransportFailure: status => { if (status !== 429 && ++chokes === HEDGE_AFTER_FAILURES) launch(index + 1, 'choke'); },
        onSilent: () => launch(index + 1, 'silent')
      };
      run(model, hooks).catch(() => null).then(reply => {
        open--;
        if (settled) return;
        const row = { index, model, reply };
        if (reply) replies.push(row);
        if (reply && reply.status === 'ok' && reply.map.size > 0) return settle(row);
        const unreadable = !!reply && !exhausted(reply);
        if (unreadable) console.log(`\u200F[AI رد ما ينقرا ⚠] (${shortName(model)}) دفعة (${lines} سطر).`);
        // A rescuer that answers with nothing usable must not leave the chunk waiting on a slow primary.
        if (!unreadable) launch(index + 1, 'failed');
        else if (index) launch(index + 1, 'unreadable');
        if (!open) settle(null);
      });
    };
    launch(0);
  });
}

async function scheduleTranslation(items, keys, model, deps) {
  if (!items.length) return;
  const long = items.length > LONG_THRESHOLD;
  const size = long ? LONG_CHUNK : CHUNK;
  const tag = long ? 'AI long' : 'AI';
  const active = normalizeRescueModel(model) || LITE_31;
  const { accepted, accept, context, request, recover, deadKeys, takeKey, delay, event, maxMissingRetries } = deps;
  if (long) console.log(`[AI long] enabled | pending=${items.length} | base chunk=${size}`);
  await phase();

  const unprocessed = items.filter(it => !accepted(it.id));
  if (!unprocessed.length || keys.every(k => deadKeys.has(k))) return;
  const pieces = [];
  for (let i = 0; i < unprocessed.length; i += RESCUE_SPLIT_CHUNK) pieces.push(unprocessed.slice(i, i + RESCUE_SPLIT_CHUNK));
  const heavyNames = HEAVY.slice(0, pieces.length).map(shortName).join(' و');
  console.log(`[AI rescue] ${heavyNames} | ${unprocessed.length} lines | ${RESCUE_WAIT_MS / 1000}s`);
  event({ kind: 'rescue', model: active, other: heavyNames });
  await delay(RESCUE_WAIT_MS);
  let next = 0;
  const rescueWorker = async () => {
    while (next < pieces.length && keys.some(k => !deadKeys.has(k))) {
      const index = next++, piece = pieces[index], heavy = HEAVY[index % HEAVY.length];
      try {
        await recover(piece, heavy, context(piece), {
          takeKey, attemptLimit: RESCUER_ATTEMPTS, retryDelay, splitMin: 1,
          onProgress: delta => accept(delta, heavy)
        });
      } catch (e) {
        console.log(`[AI scheduler] batch failed | ${heavy} | ${e?.name || 'Error'}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(GROUP, pieces.length) }, rescueWorker));

  async function phase() {
    const primary = [];
    for (let i = 0; i < items.length; i += size) primary.push(items.slice(i, i + size));
    const live = [...new Set(keys)].filter(k => !deadKeys.has(k));
    if (!live.length) return;
    const first = Math.min(GROUP, live.length);
    const second = Math.min(MAX_WORKERS - first, live.length - first);
    const limits = [first, second], running = [0, 0], started = [false, false];
    let secondOpen = !second;

    async function send(batch) {
      const ctx = context(batch);
      const { winner, replies } = await rescueRace(active,
        (current, hooks) => request(batch, current, ctx, { ...hooks, takeKey }),
        { event, lines: batch.length });
      if (winner?.index) console.log(`\u200F[AI طلب احتياطي ✅] (${shortName(winner.model)}) أنجز الدفعة (${batch.length} سطر) قبل (${shortName(active)}).`);
      const row = winner || replies.find(r => !exhausted(r.reply) && r.reply.status !== 'aborted');
      return row ? { ...row.reply, model: row.model } : { status: 'api_exhausted' };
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
          if (accepted(it.id)) continue;
          const count = retries.get(it.id) || 0;
          if (count < maxMissingRetries) {
            retries.set(it.id, count + 1);
            waiting.set(it.id, it);
          }
        }
        if (!waiting.size) return;
        console.log(`[${tag}] missing buffered: ${waiting.size} lines`);
        while (waiting.size >= MISSING_CHUNK) enqueue('threshold');
        clearTimeout(idleTimer);
        idleTimer = undefined;
        if (!primaryLeft) flush('primary-finished');
        else if (waiting.size) idleTimer = setTimeout(() => { flush('idle-timeout'); pump(); }, MISSING_WAIT_MS);
        pump();
      }
      async function run(batch) {
        const reply = await send(batch);
        if (reply.status === 'no_keys' || reply.status === 'api_exhausted') {
          console.log(`[${tag}] defer to rescue: ${reply.status} | ${batch.length} lines`);
          return;
        }
        if ((reply.status === 'bad_ids' || reply.status === 'bad_format') && batch.length > 1) {
          const mid = Math.ceil(batch.length / 2);
          console.log(`[${tag}] split malformed reply | ${batch.length} lines`);
          await run(batch.slice(0, mid));
          await run(batch.slice(mid));
          return;
        }
        accept(reply.map || new Map(), reply.model);
        if (reply.status === 'aborted') return;
        const missing = batch.filter(it => !accepted(it.id));
        if (!missing.length && reply.model !== active) {
          console.log(`[AI fallback-won] ${reply.model} | ${batch.length} lines`);
          event({ kind: 'fallback-won', model: reply.model, other: active });
        }
        if (missing.length) defer(missing);
      }
      function pump() {
        if (live.every(k => deadKeys.has(k))) {
          primaryLeft -= primary.length;
          primary.length = queued.length = 0;
          waiting.clear();
        }
        for (let wave = 0; wave < (secondOpen ? 2 : 1); wave++) {
          while (running[wave] < limits[wave] && (queued.length || primary.length)) {
            const isPrimary = !queued.length;
            const job = isPrimary ? { batch: primary.shift() } : queued.shift();
            if (!isPrimary) console.log(`[${tag}] missing launch: ${job.reason} | ${job.batch.length} lines`);
            if (!started[wave]) {
              started[wave] = true;
              console.log(`[AI${long ? ' long' : ''} wave ${wave + 1}/${second ? 2 : 1}] ${active} | up to ${limits[wave]} workers | ${size} lines per base batch`);
            }
            running[wave]++;
            void run(job.batch).catch(e => {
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
        pump();
      }, long ? LONG_LAUNCH_DELAY_MS : LAUNCH_DELAY_MS);
      pump();
    });
  }
}

return { scheduleTranslation };
}

function initQuality() {
'use strict';

const VISIBLE_BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;
const BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]|\\+[Nn]|<br\s*\/?\s*>/gi;
const TAGS = /\{\\[^{}\r\n]*\}|<\/?(?:i|b|u|s|font|span|ruby|rt|br|v|c|lang|div|p)(?=[\s>/.])[^<>\r\n]*>|<\d{2}:\d{2}(?::\d{2})?\.\d{3}>/giu;
const DISPLAY_ENTITIES = {
  amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ', ensp:' ', emsp:' ', thinsp:' ',
  lrm:'', rlm:'', zwnj:'', zwj:'', hellip:'…', ndash:'–', mdash:'—',
  lsquo:'‘', rsquo:'’', ldquo:'“', rdquo:'”', sung:'♪', bull:'•', starf:'★',
  equals:'=', plus:'+', times:'×', divide:'÷', plusmn:'±', sum:'∑', surd:'√', infin:'∞',
  percnt:'%', deg:'°', trade:'™', copy:'©', reg:'®'
};
const INSPECTION_ENTITIES = /&([a-z][a-z\d]*|#\d+|#x[\da-f]+);/giu;
function decodeSubtitleEntities(text) {
  return text.replace(INSPECTION_ENTITIES, (entity, code) => {
    if (code[0] !== '#') {
      const key = code.toLowerCase();
      return Object.hasOwn(DISPLAY_ENTITIES,key) ? DISPLAY_ENTITIES[key] : entity;
    }
    const hex = code[1].toLowerCase() === 'x';
    const cp = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\uFFFD';
  });
}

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
const CONTROLS = /[\u00ad\u034f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu;
const normalized = s => s.normalize('NFKC').replace(CONTROLS, '').replace(/\u0640/g, '');

function inspectLines(text) {
  return text.split(BREAKS).flatMap(line => {
    let addresses = 0;
    const withoutTags = line.replace(TAGS,' ').replace(/\\h/g,' ');
    const withoutAddresses = /@|https?:\/\/|www\./iu.test(withoutTags)
      ? withoutTags.replace(ADDRESS,() => { addresses++; return ' '; }) : withoutTags;
    const display = decodeSubtitleEntities(withoutAddresses).replace(/[™℠℡℻]/gu,' ');
    return normalized(display).split(VISIBLE_BREAKS).map((plain,idx) => ({
      addresses: idx === 0 ? addresses : 0, plain,
      tokens: [...plain.matchAll(TOKEN)].map(m => ({ token:m[0], at:m.index }))
    }));
  });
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
    const at=originalPlain.indexOf(m[1]);
    if (at===-1 || WORD.test(originalPlain[at-1] || '') || WORD.test(originalPlain[at+m[1].length] || '')) continue;
    spans.push([m.index+1,m.index+1+m[1].length]);
  }
  return spans;
}

function classify(data, originalTokens, originalPlain) {
  if (/\uFFFD|\p{Surrogate}/u.test(data.plain)) return 'invalid';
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

const SUBDL_CREDIT = /^[•·*]?\s*SubDL Subtitles v\d+(?:\.\d+){1,3}\s*[•·*]?$/i;
const RELEASE_NAME = /^[a-z0-9]+(?:[._-][a-z0-9]+){3,}$/i;
const RELEASE_QUALITY = /(?:^|[._-])(?:480p|576p|720p|1080[pi]|2160p|4320p|4k)(?=[._-]|$)/i;
const RELEASE_TYPE = /(?:^|[._-])(?:web[._-]?(?:dl|rip)|blu[._-]?ray|b[dr]rip|hdtv|remux|dvd[._-]?rip)(?=[._-]|$)/i;
const UPLOADER = /^(?:[a-z]{8,64}|(?=[a-z0-9_.-]{2,64}$)(?=.*[\d_.-])[a-z0-9][a-z0-9_.-]*[a-z0-9])$/i;
const RELEASE_TAIL = /(?:^|[._-])(?:[xh][._]?26[45]|hevc|avc|av1|xvid)(?:-[a-z0-9][a-z0-9_-]{1,39})?(?:\.(?:srt|ass))?$/i;
const ARTIST = /^\p{Lu}[\p{L}\p{M}\d.'’&-]*(?: \p{Lu}[\p{L}\p{M}\d.'’&-]*){0,5}$/u;
const SPEECH_PRONOUN = /(?:^| )(?:I|You|He|She|It|We|They)(?:[’']| |$)/u;
const ARTIST_DIALOGUE_TAIL = /(?:^| )(?:run|leave|wait|stop|listen|move|duck|hide)(?: now| please)?$|(?:^| )(?:go|come|turn|get|look)(?: away| home| back| here| out| down| up| around)(?: now| please)?$/iu;
const TITLE_CARD = /^(?:"([^"]+)"|“([^“”]+)”|'([\s\S]+)'|‘([^‘’]+)’|«([^«»]+)»)\s+by[ \t]+([^\r\n]+)$/u;
const SUBDL_BANNER_FONT = /^<font\s+color=(?:"[#\w]+"|'[#\w]+')\s*>([^<>]+)<\/font\s*>$/iu;
const ASS_ITALIC_START = /^\{(?:\\an[1-9])?\\i1\}/u;

function isSourceCredit(raw) {
  if (typeof raw !== 'string' || raw.length > 600 || /\uFFFD|\p{Surrogate}/u.test(raw)) return false;
  if (!/SubDL|^\s*(?:<i\s*>|\{)|[♪♫♬]|&(?:sung|#983[456]|#x266[abc]);/iu.test(raw)) return false;

  const rawText = raw.trim();
  const italicHtml = /^<i\s*>([\s\S]+)<\/i\s*>$/iu.exec(rawText);
  const italicAss = !italicHtml && ASS_ITALIC_START.test(rawText);
  const content = italicHtml ? italicHtml[1] : italicAss
    ? rawText.replace(ASS_ITALIC_START,'').replace(/\{\\i0\}$/u,'')
    : rawText;
  const parts = content.split(BREAKS);
  if (!(italicHtml || italicAss) && parts.length === 3) {
    const wrapped = SUBDL_BANNER_FONT.exec(parts[0].trim());
    if (wrapped) parts[0] = wrapped[1];
  }
  if (parts.some(part => /[<>{}\\]/u.test(part.replace(/\\h/g,'')))) return false;

  const decoded = parts.map(part => decodeSubtitleEntities(part.replace(/\\h/g,' ')));
  if (decoded.some(part => VISIBLE_BREAKS.test(part) || /[\u0000-\u0008\u000e-\u001f\u007f<>{}\\\uFFFD]|\p{Surrogate}/u.test(part))) return false;
  const lines = decoded.map(part => normalized(part).trim().replace(/\s+/gu,' '));
  const [banner,release,uploader] = lines;
  if (lines.length === 3 && SUBDL_CREDIT.test(banner) && RELEASE_NAME.test(release) &&
    RELEASE_QUALITY.test(release) && RELEASE_TYPE.test(release) && RELEASE_TAIL.test(release) && UPLOADER.test(uploader) &&
    (/\d|[_.-]/u.test(uploader) || uploader === uploader.toLowerCase())) return true;

  const text = lines.join('\n');
  const music = /^[♪♫♬][\uFE0E\uFE0F]?\s*([\s\S]+?)\s*[♪♫♬][\uFE0E\uFE0F]?$/u.exec(text);
  if ((!italicHtml && !italicAss && !music) || lines.length > 2) return false;
  const title = TITLE_CARD.exec(music ? music[1] : text);
  if (!title) return false;
  const name = title.slice(1,6).find(Boolean);
  return name.length <= 120 && /\p{L}/u.test(name) && !/[!?؟！¿¡♪♫♬]|["“”«»]/u.test(name) &&
    ARTIST.test(title[6]) && !SPEECH_PRONOUN.test(title[6]) && !ARTIST_DIALOGUE_TAIL.test(title[6]) && !/[.!?]$/u.test(title[6]);
}

function validateArabicTranslation(original, candidate) {
  if (typeof candidate!=='string' || !candidate.trim()) return 'empty';
  if (/\uFFFD|\p{Surrogate}/u.test(candidate)) return 'invalid';
  const source = typeof original==='string' ? original : '';
  const sourceLines = inspectLines(source);
  const originalTokens = new Set(sourceLines.flatMap(line => line.tokens.map(t=>t.token)));
  const originalPlain = sourceLines.map(line=>line.plain).join('\n');
  const outputLines = inspectLines(candidate);
  let hasArabic = false, material = false;
  for (const line of outputLines) {
    const state = classify(line,originalTokens,originalPlain);
    if (typeof state==='string') return state;
    hasArabic ||= state.arabic;
    material ||= state.material;
    if (state.initialisms>0 && !state.arabic) return 'foreign-dialogue';
  }
  if (hasArabic) return null;
  if (!material) return 'empty';
  for (const line of sourceLines) {
    const state = classify(line,originalTokens,originalPlain);
    if (typeof state==='string' || state.arabic) return 'no-arabic';
  }
  return null;
}

return { validateArabicTranslation, isSourceCredit, decodeSubtitleEntities };
}

function initRace() {
'use strict';

const AI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
const supported = model => [LITE_31, LITE_35, HELIUM, FLASH_RESCUE,
  'gemini-3.5-flash', 'gemini-3.7-flash', 'gemini-3.8-flash'].includes(normalizeRescueModel(model));
const alternate = model => model === AI_MODELS[0] ? AI_MODELS[1] : model === AI_MODELS[1] ? AI_MODELS[0] : null;
function selectAiModel(enabled, original, selected, batch) {
  if (!enabled || !(batch || selected || original)) return { model: original };
  const chosen = String(batch || selected || original).replace(/^models\//, '').trim();
  return supported(chosen) ? { model: chosen } : { model: AI_MODELS[0], unsupported: chosen };
}

async function raceTranslation(items, primary, recover, onHedge = () => {}, onAccept = () => {}, detachTransport = false, other = alternate(primary)) {
  if (!other) return recover(items, primary, {});
  const controllers = [new AbortController(), new AbortController()];
  const wanted = new Set(items.map(it => it.id));
  const collected = new Map();
  let failures = 0, hedge = null, lastModel = null;
  let complete;
  const completed = detachTransport ? new Promise(resolve => { complete = resolve; }) : null;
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
          if (collected.size === wanted.size) {
            controllers[1 - idx].abort();
            complete?.(Object.assign(collected, { lastModel }));
          }
        }
      });
      if (!controllers[idx].signal.aborted) {
        accept(map, model);
        if (collected.size === wanted.size) complete?.(Object.assign(collected, { lastModel }));
      }
    } catch (e) {
      if (!controllers[idx].signal.aborted) throw e;
    }
  };
  const drain = async () => {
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
  };
  const result = drain();
  return completed ? Promise.race([completed, result]) : result;
}

const bothModelsFailed = (result, attempted) =>
  !!result && !result.failed && result.missing > 0 && AI_MODELS.every(model => attempted.has(model));
return { AI_MODELS, supported, bothModelsFailed, selectAiModel, alternate, raceTranslation };
}

let quality, race, scheduler;
module.exports = {
  geminiRescueOrder,
  get quality() { return quality ??= initQuality(); },
  get race() { return race ??= initRace(); },
  get scheduler() { return scheduler ??= initScheduler(); }
};
