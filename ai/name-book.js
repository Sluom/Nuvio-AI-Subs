'use strict';
const AR = '\\u0621-\\u065F\\u0670-\\u06D3';
const TOKEN_RE = new RegExp('[' + AR + ']+', 'g');
const INNER_OK = new RegExp('^[' + AR + ' ]+$');
const AR_ONLY = new RegExp('^[' + AR + ' ]+$');
const SPAN_RE = /["“”„«»]([^"“”„«»\n]*)["“”„«»]|\(([^()\n]*(?:\n(?![ \t]*[-–—])[^()\n]*)*)\)/g;
const GAP_OK = /^[ \t\uE002\uE003]*[ \t][ \t\uE002\uE003]*$/;
const LINE_GAP = /^[ \t\uE002\uE003]*\n[ \t\uE002\uE003]*$/;
const MARK_RE = /[\uE002\uE003]/g;
const TAG_RE = /\{[^}]*\}|<[^>]*>/g;
const PH_RE = /\uE000(\d+)\uE001/g;
const TRANSLATOR_MODE = true;
const SLICE_SMALL = 100;
const SLICE_BIG = 300;
const SMALL_MAX_LINES = 600;
const CONC = 3;
const STRONG_MIN_MARKED = 3;
const STRONG_MIN_RATIO = 0.5;
const MEM_MIN_EPS = 2;
const MEM_LOWER_MIN_EPS = 3;
const MEM_MAX_EPS = 2000;
const MEM_MAX_NAMES = 4000;
const MEM_IO_TIMEOUT = 3000;
const DIAC = /[\u064B-\u065F\u0670\u0640]/g;
const bookKey = s => String(s)
  .replace(DIAC, '')
  .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
  .replace(/\s+/g, ' ').trim();
const rawNorm = s => String(s).replace(DIAC, '');
const TANWEEN_OR_END_SHADDA_YA = /[\u064B-\u064D]|[\u064A\u0649]\u0651$/;
const NOT_NAME_RE = /"([\u0621-\u065F\u0670-\u06D3]+)"|\(([\u0621-\u065F\u0670-\u06D3]+)\)/g;
function stripNotNames(text) {
  return text.replace(NOT_NAME_RE, (all, q, p, off, str) => {
    const w = q != null ? q : p;
    if (TANWEEN_OR_END_SHADDA_YA.test(w)) return w;
    if ((rawNorm(w) === 'أليس' || rawNorm(w) === 'اليس') && /^[ \t]+كذلك/.test(str.slice(off + all.length))) return w;
    return all;
  });
}
const NEVER = new Set(['الله', 'الرب'].map(bookKey));
const FUNC_RAW = new Set(['على', 'إلى', 'الى', 'حتى', 'متى', 'لدى', 'سوى', 'عدا']);
const ALWAYS_AMBIG_RAW = 'علي نور امل سعيد جميل كريم رحمة حياة سلام امين صالح طيبة حسن جمال بدر زهرة ورد عزيز حبيب سيف غالي رائد قمر نجم وسام فرح خير هنا آلان أحد سيد لان منى جميلة آية رجاء سعيدة عيد صباح لطيف سام جين خلف كامل مارك باسم ملك وجد فتح وسيلة ملكة غاية مسرور وحيد أسماء مالك لين فريد رفيق شين تمام أنس ذكرى أحسن عادل نجاح أمان ساري وعد غنى هان سحر جبل أمير مفيد جان بشرى أحمد سليم نداء ملاك صادق بشر أميرة راج أسعد شجاع ظريف حكيم نمر شريف ربى صالحة ثابت نادر حافظ بحر مجيد فارس نبيل إلهام زهور ماهر خالد عهد جود فجر بيان وفاق أسد شمس مؤمن مبارك فوز إيمان مخلص عائدة باسمة غرام عاشق كريمة كرم بديع محمود رام جمعة طارق أسلم هوى سماء ياسمين براءة عابد سمير صبري وردة انتصار جنة نصر مطر علاء نذير برهان ربيع شفاء نجاة سينجو رامي غزال سالم حورية مجد كمال نسيم مسك آمال رشيد رؤيا سلطان سحاب يسر شاكر فضة ران شيخ صقر روضة رمضان ضحى أشرف صبور رضا عرفة راشد حازم أنور حسناء رفعة برق ليث أصيل ناصر عزيزة عنبر مهر وليد وجدي إحسان خميس فهد رعد زيتون ريم أيمن سعد إسلام قنديل فرج نجيب أماني حامد رياض تقوى سميرة رنا إخلاص أدهم أريج إسراء أشواق أكرم ألفة أمجاد أمجد أنيس آيات أيسر باسل بشير بنان بهاء بهار توفيق تيسير ثناء جلال جنان جهاد حارث حليم حنان حنين حور خلود دانية دعاء رجب رحاب رغد روابي ريحان زاهد زمرد سجى سراج سلوان سلوى سماح سناء سوسن شعبان شهاب شوق صابر صفا صفاء ضياء عاصم عبير عزة عطاء عفاف علا غفران غيث فادي فردوس لؤلؤ مأمون مجاهد مراد مرجان مروة مزن معاذ معتصم معراج منار منتصر منذر منصور منير مودة نائل نجوى ندى نرجس نهى نوال هادي هدى هلال هناء هيام هيبة وئام وجدان وداد وديع وصال وصفي وفاء ياقوت ساكون';
const ALWAYS_AMBIG = new Set(ALWAYS_AMBIG_RAW.split(/\s+/).map(bookKey));
const AMBIG_RAW_FORMS = new Set(ALWAYS_AMBIG_RAW.split(/\s+/).map(rawNorm));
const NEVER_STRONG_RAW = 'سعيد نور امل حياة سلام جميل غالي عزيز حبيب كريم صالح رحمة خير فرح ورد';
const NEVER_STRONG = new Set(NEVER_STRONG_RAW.split(/\s+/).map(bookKey));
const EXCLUDE_EXTRA_RAW = 'بين انا انت انتي انتم انتن نحن هو هي هم هن لي له لك لنا لها لهم إلي الي كيف ماذا لماذا اين أين هل بات مات الله الرب على إلى الى حتى متى لدى سوى عدا هذا ذلك كأن هذه كنت نعم هناك ليس شيء الذي فقط لكن سوف كانت جدا عندما بعد التي كذلك ربما قبل حقا عليك أيضا تلك بعض كلا أكثر مثل لديك اليوم ألا منذ عليه غير أبدا لدينا علينا إذن دائما تماما لهذا هكذا لذلك حول لديه الجميع كنا خلال عليها عنه منه معه هؤلاء إليك نفس الذين حيث بدون تحت معا دون كانوا خارج غدا منها فعلا بينما لديها منهم معها أقل حين نفسه مهما لديهم تقريبا منا معنا عنها أما عبر أحيانا ذات فوق داخل عليهم ضد بلا أمام بلى أثناء نحو أمس منكم بعدها معهم أولئك إلينا طبعا عليكم نفسها كلما عندها مطلقا إياه لديكم كنتم معكم عندنا عنده عنا إليهم أنفسنا غالبا إياها عنهم تجاه قبله إليكم أنفسهم إنما حتما إياك أينما عندهم حيثما شبه بعده عنكم لعل اللذين اللاتي قبلها اللذان اللواتي ليت كيفما إياهم اللتان اللتين إياكم إيانا إياي';
const EXCLUDE_RAW = [ALWAYS_AMBIG_RAW, NEVER_STRONG_RAW, EXCLUDE_EXTRA_RAW].join(' ');
const NO_BARE = new Set(EXCLUDE_RAW.split(/\s+/).filter(Boolean).map(bookKey));
const DENY_COMBINED = new Set(
  'وسام بسام بديل بريد فريد وريد بعيد وعيد بخير بفضل بحمد باري لارا ليان وليد بلال بشير بنان فادي لارين'
    .split(/\s+/).map(bookKey));
const VOC = new Set(
  'يا سيد السيد سيدة السيدة انسة الانسة آنسة الآنسة دكتور الدكتور دكتورة الدكتورة استاذ الاستاذ أستاذ الأستاذ كابتن الكابتن محقق المحقق ضابط الضابط عم العم عمة العمة خال الخال خالة الخالة'
    .split(/\s+/).map(bookKey));
const ENTITY_HEADS = new Set(
  'شركة مدينة دولة نهر جامعة مطعم فندق فريق نادي بنك مطار ميناء مجمع مستشفى جزيرة جبل بحر مملكة امبراطورية وكالة منظمة مؤسسة عائلة ال'
    .split(/\s+/).map(bookKey));
const CTX_BEFORE_AMBIG = new Set(
  'بلا بدون اي بصيص شعاع قمة منتهى حظ عيد عام سنة خبر وقت مكان شيء رجل شخص'
    .split(/\s+/).map(bookKey));
const CTX_AFTER_AMBIG = new Set(
  'جدا حقا للغاية تماما اكثر اقل'
    .split(/\s+/).map(bookKey));
const KNOWN_ENTITIES = `لندن باريس نيويورك شيكاغو بوسطن ميامي هوليوود طوكيو بكين موسكو روما برلين مدريد فيينا
القاهرة بغداد دمشق بيروت الرياض دبي أبوظبي الدوحة القدس إسطنبول سيدني تورنتو أمستردام برشلونة ميلانو البندقية
أمريكا بريطانيا إنجلترا اسكتلندا أيرلندا فرنسا ألمانيا إيطاليا إسبانيا روسيا الصين اليابان كندا مصر العراق سوريا
لبنان الأردن السعودية الإمارات الكويت قطر المغرب الجزائر تونس ليبيا السودان اليمن فلسطين تركيا إيران الهند
المكسيك البرازيل أستراليا سويسرا السويد النرويج هولندا بلجيكا اليونان كوريا`.split(/\s+/).filter(Boolean).map(bookKey);
const KNOWN_SET = new Set(KNOWN_ENTITIES);
function maskTags(text) {
  const tags = [];
  const masked = String(text).replace(TAG_RE, t => { tags.push(t); return '\uE000' + (tags.length - 1) + '\uE001'; });
  return { masked, tags };
}
async function callJson(prompt, keysArray, model, d) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const activeKey = await d.acquireKey(keysArray);
    if (!activeKey) return null;
    const key = String(activeKey).trim();
    try {
      const r = await d.axios.post(`${d.DEFAULT_GEMINI_API_URL}/models/${model}:generateContent`, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        safetySettings: d.SAFETY_SETTINGS_OFF
      }, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key, 'x-goog-api-client': d.GEMINI_CLIENT_HEADER },
        timeout: 90000, httpAgent: d.httpAgent, httpsAgent: d.httpsAgent, maxContentLength: d.MAX_AI_RESPONSE_BYTES
      });
      const txt = (r.data?.candidates?.[0]?.content?.parts || []).map(p => p?.text || '').join('');
      return JSON.parse(txt.replace(/```json|```/g, '').trim());
    } catch (e) {
      const status = e.response?.status || 0;
      if (d.isGeminiAuthFailure(e)) { d.deadKeys.add(activeKey); continue; }
      if (status) d.keyCooldowns.set(activeKey, Date.now() + d.cooldownForStatus(status));
      if (attempt < 2) await d.delay(1500 + Math.random() * 1500);
    }
  }
  return null;
}
async function callMistralNames(lines, hints, d) {
  const empty = () => ({ persons: [], entities: [], ambiguous: [] });
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await d.mistralText(namesPrompt(lines, hints), { temperature: 0, expectedOutputTokens: Math.max(256, lines.length * 20) });
    if (r.status === 'too_large') {
      if (lines.length <= 1) return { value: empty(), complete: false };
      const mid = Math.ceil(lines.length / 2);
      const left = await callMistralNames(lines.slice(0, mid), hints, d);
      const right = await callMistralNames(lines.slice(mid), hints, d);
      const value = empty();
      for (const field of Object.keys(value)) value[field] = [...new Set([...left.value[field], ...right.value[field]])];
      return { value, complete: left.complete && right.complete };
    }
    if (r.status === 'no_keys' || r.status === 'api_exhausted' || r.status === 'config_error') break;
    if (r.status !== 'ok') continue;
    try {
      const value = JSON.parse(r.text.replace(/```json|```/g, '').trim());
      if (value && !Array.isArray(value) && ['persons', 'entities', 'ambiguous'].every(k => Array.isArray(value[k]))) {
        console.log(`[Mistral Names ✅] ${lines.length} lines | ...${r.keySuffix}`);
        return { value, complete: true };
      }
    } catch {}
  }
  return { value: empty(), complete: false };
}
function namesPrompt(lines, hints) {
  const hintBlock = hints && hints.length
    ? `\nCHARACTER NAMES from the cast database (Latin spelling, reference only; the Arabic spelling in the lines is what counts): ${JSON.stringify(hints.slice(0, 60))}\n`
    : '';
  return `You will receive Arabic subtitle lines from ONE film or TV episode. Extract every proper name that appears in them.
Return ONLY a JSON object: {"persons": [...], "entities": [...], "ambiguous": [...]}
- "persons": names of people, characters, nicknames, animal characters. Only the name itself (no titles like سيد، دكتور، كابتن).
- "entities": cities, countries, regions, landmarks, companies, brands, institutions, organizations, schools, teams, dishes, products.
- "ambiguous": the subset of the two lists above whose spelling is ALSO an ordinary Arabic word (e.g. نور، أمل، سعيد، جميل، ورد), so a program must not wrap every occurrence blindly.
Rules:
1. Write each name EXACTLY as spelled in the lines, without attached prefixes (و ف ب ل ك). Do not translate, do not correct spelling.
2. A full name of 2-3 words is ONE entry. If the first name also appears alone somewhere, list it as its own entry too.
3. Do NOT include: God (الله), titles alone, adjectives, nationalities, common nouns, sound cues, religious terms.
4. Include a name even if it appears only once.
5. No explanations.
${hintBlock}
Lines:
${lines.join('\n')}`;
}
async function runLimited(tasks, n) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (i < tasks.length) { const t = tasks[i++]; await t(); }
  }));
}
function withTimeout(p, ms) {
  let t;
  return Promise.race([
    Promise.resolve(p),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })
  ]).finally(() => clearTimeout(t));
}
function seriesInfoFromTarget(targetId) {
  const p = String(targetId || '').split(':').filter(s => s !== '');
  if (p[0] === 'kitsu') return (p.length >= 3 && /^\d+$/.test(p[1]) && /^\d+$/.test(p[2])) ? { seriesId: 'kitsu:' + p[1], epId: p[2] } : null;
  if (p.length >= 3 && /^\d+$/.test(p[1]) && /^\d+$/.test(p[2])) return { seriesId: p[0], epId: p[1] + ':' + p[2] };
  return null;
}
const memValid = m => !!m && m.v === 1 && Array.isArray(m.order) && !!m.names && typeof m.names === 'object';
function updateSeriesMemory(mem, epId, ownMap) {
  const m = memValid(mem) ? JSON.parse(JSON.stringify(mem)) : { v: 1, order: [], names: {} };
  const ep = String(epId);
  if (m.order.includes(ep)) {
    for (const k of Object.keys(m.names)) delete m.names[k][ep];
  } else {
    m.order.unshift(ep);
  }
  for (const [k, e] of ownMap) {
    if (!e || e.mem || KNOWN_SET.has(k)) continue;
    const amb = e.own !== undefined ? e.own : e.ambig;
    (m.names[k] || (m.names[k] = {}))[ep] = (e.kind === 'person' ? 1 : 2) | (amb ? 4 : 0);
  }
  while (m.order.length > MEM_MAX_EPS) {
    const old = m.order.pop();
    for (const k of Object.keys(m.names)) delete m.names[k][old];
  }
  for (const k of Object.keys(m.names)) if (!Object.keys(m.names[k]).length) delete m.names[k];
  const keys = Object.keys(m.names);
  if (keys.length > MEM_MAX_NAMES) {
    keys.sort((a, b) => Object.keys(m.names[a]).length - Object.keys(m.names[b]).length);
    for (const k of keys.slice(0, keys.length - MEM_MAX_NAMES)) delete m.names[k];
  }
  return m;
}
function mergeSeriesMemory(map, mem, epId) {
  const st = { eps: 0, added: 0, raised: 0, lowered: 0 };
  if (!memValid(mem)) return st;
  const ep = String(epId);
  const prev = mem.order.filter(x => x !== ep);
  st.eps = prev.length;
  if (prev.length < MEM_MIN_EPS) return st;
  const prevSet = new Set(prev);
  for (const [k, rec] of Object.entries(mem.names)) {
    if (KNOWN_SET.has(k) || NEVER.has(k)) continue;
    let n = 0, p = 0, a = 0;
    for (const [id, code] of Object.entries(rec)) {
      if (!prevSet.has(id)) continue;
      n++;
      if (code & 1) p++;
      if (code & 4) a++;
    }
    if (n < MEM_MIN_EPS) continue;
    const cur = map.get(k);
    if (cur && !cur.mem) {
      if (ALWAYS_AMBIG.has(k)) {
        if (!cur.ambig) map.set(k, { ...cur, ambig: true });
        continue;
      }
      const own = cur.own !== undefined ? cur.own : cur.ambig;
      let amb = (a + (own ? 1 : 0)) * 2 >= n + 1;
      if (!amb && own && n < MEM_LOWER_MIN_EPS) amb = true;
      if (amb !== cur.ambig) {
        map.set(k, { ...cur, ambig: amb, own });
        if (amb) st.raised++; else st.lowered++;
      }
    } else {
      if ((NO_BARE.has(k) && !ALWAYS_AMBIG.has(k)) || k.split(' ').length > 3) continue;
      map.set(k, { kind: p * 2 >= n ? 'person' : 'entity', ambig: a * 2 >= n || ALWAYS_AMBIG.has(k), mem: true });
      if (!cur) st.added++;
    }
  }
  return st;
}
const memCache = new Map();
const memCacheGet = sid => memCache.get(sid) || null;
function memCacheSet(sid, m) {
  if (!memCache.has(sid) && memCache.size >= 200) memCache.delete(memCache.keys().next().value);
  memCache.set(sid, m);
}
const memLocks = new Map();
function withSeriesLock(sid, fn) {
  const prev = memLocks.get(sid) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  memLocks.set(sid, next);
  next.catch(() => {}).then(() => { if (memLocks.get(sid) === next) memLocks.delete(sid); });
  return next;
}
async function loadMemSafe(store, sid) {
  try {
    const m = await withTimeout(Promise.resolve().then(() => store.load(sid)), MEM_IO_TIMEOUT);
    return { ok: true, mem: memValid(m) ? m : null };
  } catch (e) {
    return { ok: false, mem: null };
  }
}
function unionMemory(newer, older) {
  const a = memValid(newer) ? newer : null;
  const b = memValid(older) ? older : null;
  if (!a || !b) return a || b;
  const inA = new Set(a.order);
  const names = {};
  for (const [k, rec] of Object.entries(a.names)) names[k] = { ...rec };
  for (const [k, rec] of Object.entries(b.names)) {
    for (const [id, code] of Object.entries(rec)) if (!inA.has(id)) (names[k] || (names[k] = {}))[id] = code;
  }
  return { v: 1, order: a.order.concat(b.order.filter(x => !inA.has(x))), names };
}
function memCanon(m) {
  if (!memValid(m)) return '';
  return JSON.stringify([m.order, Object.keys(m.names).sort().map(k => [k, Object.keys(m.names[k]).sort().map(e => [e, m.names[k][e]])])]);
}
function memFromWire(ser) {
  if (!ser || typeof ser !== 'object') return null;
  if (memValid(ser)) return ser;
  const meta = ser['~'];
  if (meta && meta.v === 1 && Array.isArray(meta.order)) {
    const names = {};
    for (const [k, rec] of Object.entries(ser)) if (k !== '~' && rec && typeof rec === 'object') names[k] = rec;
    return { v: 1, order: meta.order.slice(), names };
  }
  const order = [], seen = new Set(), names = {};
  for (const [k, o] of Object.entries(ser)) {
    if (!o || typeof o !== 'object' || !o.v || typeof o.v !== 'object') continue;
    for (const [id, am] of Object.entries(o.v)) {
      const info = seriesInfoFromTarget(id);
      if (!info) continue;
      if (!seen.has(info.epId)) { seen.add(info.epId); order.push(info.epId); }
      (names[k] || (names[k] = {}))[info.epId] = (o.k === 'person' ? 1 : 2) | (am ? 4 : 0);
    }
  }
  return order.length ? { v: 1, order: order.reverse(), names } : null;
}
function memToWire(m) {
  const out = { '~': { v: 1, order: m.order } };
  for (const [k, rec] of Object.entries(m.names)) out[k] = rec;
  return out;
}
function mergeSeriesNames(book, ser, targetId, canVote) {
  const info = seriesInfoFromTarget(targetId);
  if (!info || !book || !book.map) return { ser, changed: false, added: [] };
  const incoming = memFromWire(ser);
  const base = unionMemory(memCacheGet(info.seriesId), incoming);
  const before = new Set(book.map.keys());
  const own = new Map(book.map);
  mergeSeriesMemory(book.map, base, info.epId);
  book.size = book.map.size;
  const added = [...book.map.keys()].filter(k => !before.has(k));
  const next = canVote ? updateSeriesMemory(base, info.epId, own) : (base || { v: 1, order: [], names: {} });
  memCacheSet(info.seriesId, next);
  const changed = memCanon(next) !== memCanon(incoming);
  return { ser: changed ? memToWire(next) : ser, changed, added };
}
async function buildNameBook(lines, keysArray, modelName, deps, hints = [], conc = CONC, series = null) {
  if (!lines || !lines.length) return null;
  const model = deps.normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  const sid = series && series.seriesId ? String(series.seriesId) : '';
  const eid = series && series.epId != null ? String(series.epId) : '';
  const store = series && series.store;
  const useMem = !!(sid && eid && store && typeof store.load === 'function');
  const memPromise = useMem ? loadMemSafe(store, sid) : Promise.resolve({ ok: true, mem: null });
  const votes = new Map();
  const vote = (arr, field, seen) => {
    for (const w of Array.isArray(arr) ? arr : []) {
      if (typeof w !== 'string' || !AR_ONLY.test(w)) continue;
      const k = bookKey(w);
      const words = k.split(' ');
      if (words.length > 3 || k.replace(/ /g, '').length < 3 || NEVER.has(k) || VOC.has(words[0])) continue;
      let o = votes.get(k); if (!o) votes.set(k, o = { p: 0, e: 0, a: 0, n: 0 });
      o[field]++;
      if (seen && !seen.has(k)) { seen.add(k); o.n++; }
    }
  };
  const tasks = [];
  const tBook = Date.now();
  const SLICE = deps.mistralText ? deps.mistralNamesChunk : (lines.length <= SMALL_MAX_LINES ? SLICE_SMALL : SLICE_BIG);
  const plannedSlices = Math.ceil(lines.length / SLICE);
  let okSlices = 0, totalSlices = 0;
  for (let i = 0; i < lines.length; i += SLICE) {
    const part = lines.slice(i, i + SLICE);
    totalSlices++;
    const sliceNo = totalSlices;
    tasks.push(async () => {
      const tSlice = Date.now();
      const mistralResult = deps.mistralText ? await callMistralNames(part, hints, deps) : null;
      const r = mistralResult ? mistralResult.value : await callJson(namesPrompt(part, hints), keysArray, model, deps);
      if (!r || !['persons', 'entities', 'ambiguous'].every(field => Array.isArray(r[field])) || (mistralResult && !mistralResult.complete)) {
        console.log(`\u200F[قاموس الأسماء ⚠] دفعة ${sliceNo}/${plannedSlices} فشلت بعد ${((Date.now() - tSlice) / 1000).toFixed(1)} ثانية`);
        return;
      }
      okSlices++;
      const seen = new Set();
      vote(r.persons, 'p', seen); vote(r.entities, 'e', seen); vote(r.ambiguous, 'a', null);
    });
  }
  await runLimited(tasks, conc);
  const bookSecs = ((Date.now() - tBook) / 1000).toFixed(1);
  if (!okSlices) {
    console.log(`\u200F[قاموس الأسماء 📖] فشل كامل: دفعات=${totalSlices} | نجحت=0 | الزمن=${bookSecs} ثانية`);
    return null;
  }
  const map = new Map();
  let votedClear = 0;
  for (const [k, v] of votes) {
    if (!v.p && !v.e) continue;
    const byVote = v.a > 0 && v.a * 2 >= Math.max(v.n, v.a);
    const forced = ALWAYS_AMBIG.has(k);
    if (v.a > 0 && !byVote && !forced) votedClear++;
    map.set(k, { kind: v.p >= v.e ? 'person' : 'entity', ambig: byVote || forced });
  }
  const own = new Map(map);
  for (const k of KNOWN_ENTITIES) map.set(k, { kind: 'entity', ambig: false });
  let memory = null;
  if (useMem) {
    const ml = await memPromise;
    memory = unionMemory(memCacheGet(sid), ml.mem);
    mergeSeriesMemory(map, memory, eid);
  }
  const book = makeBook(map);
  book.complete = okSlices === totalSlices;
  let realNames = 0;
  for (const k of own.keys()) if (!KNOWN_SET.has(k)) realNames++;
  book.stats = { total: totalSlices, ok: okSlices, secs: bookSecs, names: realNames, voted: votedClear, slice: SLICE };
  if (!book.complete) console.log(`\u200F[قاموس الأسماء ⚠] القاموس ناقص (نجحت ${okSlices} من ${totalSlices} دفعة) ⟵ ولن يُحفظ`);
  if (useMem && book.complete && typeof store.save === 'function') {
    book.memoryDone = withSeriesLock(sid, async () => {
      try {
        const fr = await loadMemSafe(store, sid);
        const upd = updateSeriesMemory(unionMemory(memCacheGet(sid), fr.mem), eid, own);
        memCacheSet(sid, upd);
        if (!fr.ok) {
          console.log(`\u200F[ذاكرة المسلسل ⚠] تعذرت قراءة الذاكرة المحفوظة، ما كتبت فوقها (الحلقة ${eid} محفوظة مؤقتاً بالذاكرة الحية)`);
          return;
        }
        await store.save(sid, upd);
      } catch (e) {
        console.log(`\u200F[ذاكرة المسلسل ⚠] تعذر الحفظ: ${e && e.message}`);
      }
    });
  }
  return book;
}
const PRE_OK = /^(?:[وف][بلك]?|[بلك])$/;
const SHORT_PRE_ALWAYS = new Set(['و', 'ف', 'ل', 'ول', 'فل']);
const SHORT_PRE_UNAMBIG = new Set(['ب', 'وب', 'فب']);
function splits(k) {
  const out = [{ n: 0, pre: '', base: k }];
  for (let n = 1; n <= 2 && n < k.length; n++) {
    const pre = k.slice(0, n);
    if (!PRE_OK.test(pre)) continue;
    const base = k.slice(n);
    out.push({ n, pre, base });
    if (pre.endsWith('ل') && base[0] === 'ل') out.push({ n, pre, base: 'ا' + base, elided: true });
  }
  return out;
}
// A confirmed person name that carries a glued prefix is written PREFIX + "name", never "PREFIXname".
// Kashida (U+0640) joins the prefix to the opening quote, except after a lone و or أ.
const MARK_CHARS = /[ً-ٰٟـ]/;
// Whole words that are names or ordinary words by themselves: a prefix is never peeled off these on a guess.
const standsAlone = (k, raw = null) => DENY_COMBINED.has(k) || (raw == null ? ALWAYS_AMBIG.has(k) : AMBIG_RAW_FORMS.has(rawNorm(raw)));
// Length of the first n letters of a raw token, with the marks and kashida that belong to them.
function rawPrefixLength(raw, n) {
  let letters = 0, i = 0;
  for (; i < raw.length; i++) {
    if (!MARK_CHARS.test(raw[i])) { if (letters === n) break; letters++; }
  }
  return i;
}
function shapePrefix(rawPrefix) {
  const bare = rawPrefix.replace(/ـ/g, '');
  const letters = bare.replace(/[ً-ٰٟ]/g, '');
  return letters === 'و' || letters === 'أ' ? bare : bare + 'ـ';
}
function makeBook(map) {
  for (const [key, entry] of map) {
    if (entry && ALWAYS_AMBIG.has(key) && !entry.ambig) map.set(key, { ...entry, ambig: true });
  }
  let strong = new Set();
  const protectionBook = { map, barePersonPrefix };
  function lookupKeys(keys, marked, raw = null) {
    const rest = keys.slice(1);
    for (const sp of splits(keys[0])) {
      const key = [sp.base, ...rest].join(' ');
      const e = map.get(key);
      if (!e) continue;
      if (sp.n && DENY_COMBINED.has(keys[0])) continue;
      if (sp.n && !marked) {
        const len = key.replace(/ /g, '').length;
        if (len < 3) continue;
        if (len === 3) {
          const okShort = SHORT_PRE_ALWAYS.has(sp.pre) || (!e.ambig && SHORT_PRE_UNAMBIG.has(sp.pre));
          if (!okShort) continue;
        }
      }
      // peel: the prefix may be written outside the quotes. Never when the whole word is a name or word on its own,
      // or when dropping only the first of two prefix letters leaves one (بسام / وبسام), or for the lam-lam elision.
      const peel = sp.n > 0 && !sp.elided && !standsAlone(keys[0], raw) && !(sp.n > 1 && standsAlone(keys[0].slice(1), raw?.slice(rawPrefixLength(raw, 1))));
      return { key, e, pre: sp.pre, peel };
    }
    return null;
  }
  function barePersonPrefix(words) {
    const first = words[0];
    const match = lookupKeys(words.map(bookKey), false, first);
    // Interrogative أ still requires authored evidence; this pass only adds
    // marks to source positions that were bare.
    if (match?.peel && match.e.kind === 'person' && !match.e.ambig) return rawPrefixLength(first, match.pre.length);
    return 0;
  }
  // The raw hamza is necessary, but only the source mark authorizes this reading.
  function alefSplit(raw, keys) {
    if (raw[0] !== 'أ' || keys[0].length < 4 || standsAlone(keys[0], raw) || FUNC_RAW.has(rawNorm(raw).slice(1))) return null;
    const key = [keys[0].slice(1), ...keys.slice(1)].join(' ');
    const e = map.get(key);
    return e?.kind === 'person' && (keys[0].length >= 5 || e.ambig || NO_BARE.has(key))
      ? { key, e, pre: 'أ', peel: true, question: true } : null;
  }
  function findMatches(s) {
    const prot = splitPersonQuoteRanges(s, protectionBook);
    for (const m of s.matchAll(SPAN_RE)) prot.push([m.index, m.index + m[0].length]);
    const unw = [];
    for (const m of s.matchAll(/\uE002[^\uE003]*\uE003/g)) unw.push([m.index, m.index + m[0].length]);
    const inRange = (rs, p) => rs.some(([a, b]) => p >= a && p < b);
    const toks = [...s.matchAll(TOKEN_RE)].map(m => ({ t: m[0], a: m.index, b: m.index + m[0].length, k: bookKey(m[0]) }));
    const out = [];
    for (let i = 0; i < toks.length;) {
      let hit = null;
      if (!inRange(prot, toks[i].a)) {
        for (let n = Math.min(3, toks.length - i); n >= 1 && !hit; n--) {
          let ok = true, crossesLine = false;
          for (let j = i + 1; j < i + n; j++) {
            const gap = s.slice(toks[j - 1].b, toks[j].a);
            if (LINE_GAP.test(gap.replace(PH_RE, ''))) crossesLine = true;
            else if (!GAP_OK.test(gap)) { ok = false; break; }
            if (inRange(prot, toks[j].a)) { ok = false; break; }
          }
          if (!ok) continue;
          if (n === 1 && FUNC_RAW.has(rawNorm(toks[i].t))) continue;
          const marked = inRange(unw, toks[i].a);
          const keys = toks.slice(i, i + n).map(x => x.k);
          const r = lookupKeys(keys, marked, toks[i].t) || alefSplit(toks[i].t, keys);
          if (!r || (crossesLine && !(r.e.pinned && r.e.kind === 'entity'))) continue;
          const prev = toks[i - 1];
          const next = toks[i + n];
          const prevAdj = !!prev && GAP_OK.test(s.slice(prev.b, toks[i].a));
          const nextAdj = !!next && GAP_OK.test(s.slice(toks[i + n - 1].b, next.a));
          const voc = prevAdj && VOC.has(prev.k);
          const badCtx = r.e.ambig && !voc && (
            (prevAdj && CTX_BEFORE_AMBIG.has(prev.k)) ||
            (nextAdj && CTX_AFTER_AMBIG.has(next.k))
          );
          // These two uses of سام are adjectival unless marked by the translator.
          const toxic = n === 1 && !r.e.pinned && r.key === 'سام' && keys[0] === 'سام' && prevAdj &&
            (prev.k === 'غاز' || prev.k === 'سايل' || prev.k === 'سائل');
          hit = { raw: s.slice(toks[i].a, toks[i + n - 1].b).replace(MARK_RE, ''), a: toks[i].a, b: toks[i + n - 1].b, n, key: r.key, e: r.e, marked, voc, badCtx, question: r.question, sourceOnly: toxic, preLen: r.peel ? rawPrefixLength(toks[i].t, r.pre.length) : 0 };
        }
      }
      if (hit) { out.push(hit); i += hit.n; } else i++;
    }
    return out;
  }
  function prepare(text, fl = null) {
    const { masked, tags } = maskTags(text);
    const splitPeople = splitPersonQuoteRanges(masked, protectionBook);
    const spans = masked.includes('\n') ? [...masked.matchAll(SPAN_RE)] : [];
    const splitPins = spans.length
      ? findMatches(masked.replace(/[()"]/g, '\uE002')).filter(m =>
          m.e.pinned && masked.slice(m.a, m.b).includes('\n') &&
          spans.every(span => {
            const start = span.index + 1, end = start + span[0].length - 2;
            return end <= m.a || start >= m.b || (start >= m.a && end <= m.b);
          }))
      : [];
    const s = masked.replace(SPAN_RE, (all, q, p, pos) => {
      if (splitPeople.some(([a, b]) => pos < b && pos + all.length > a)) return all;
      const raw = q != null ? q : p;
      if (splitPins.some(m => pos + 1 >= m.a && pos + all.length - 1 <= m.b)) {
        return '\uE002' + raw + '\uE003';
      }
      const tm = raw.match(/^(.*?)\s*([!؟?.…،,؛]+)$/);
      const inner = tm ? tm[1] : raw;
      const tail = tm ? tm[2] : '';
      if (!inner.trim() || !INNER_OK.test(inner)) return all;
      const toks = [...inner.matchAll(TOKEN_RE)].map(m => ({ k: bookKey(m[0]), a: m.index + 1 }));
      if (!toks.length || toks.length > 3) return all;
      const probe = '\uE002' + inner + '\uE003';
      const matches = findMatches(probe);
      if (!matches.length) return all;
      if (fl && matches.some(m => m.question)) {
        const start = [...masked.slice(0, pos).matchAll(TOKEN_RE)].length;
        for (const m of matches) {
          if (!m.question) continue;
          const index = start + toks.findIndex(t => t.a === m.a);
          if (fl[index] > 0 && !fl.rawAlef?.has(index)) return all;
        }
      }
      if (q != null && toks.length > 1 && !matches.some(m => m.a === 1 && m.b === probe.length - 1)) {
        // A quoted short utterance is not a bag of independent one-word names.
        const start = [...masked.slice(0, pos).matchAll(TOKEN_RE)].length;
        if (fl?.slice(start, start + toks.length).every(f => f === 3)) return all;
      }
      const inMatch = pos => matches.some(m => pos >= m.a && pos < m.b);
      const allValid = toks.every((t, idx) =>
        inMatch(t.a) ||
        (idx === 0 && toks.length >= 2 && ENTITY_HEADS.has(t.k)) ||
        (idx > 0 && idx < toks.length - 1 && t.k === 'و' && matches.length >= 2)
      );
      return allValid ? probe + tail : all;
    });
    return { s, tags };
  }
  const wrap = (x, kind) => (kind === 'person' ? '"' + x + '"' : '(' + x + ')');
  const allowedOld = m => !m.badCtx && (!(m.question || m.sourceOnly) || m.marked) && (!m.e.ambig || m.marked || m.voc || strong.has(m.key));
  const allowedNew = (m, fl, i0, i1) => {
    const marks = fl && i0 >= 0 && i1 >= i0 ? fl.slice(i0, i1 + 1) : [];
    const authored = marks.length > 0 && marks.every(f => f === 1 || f === 2 || (m.n > 1 && f === 3));
    if (m.marked && !m.question && !m.sourceOnly && !m.badCtx && fl?.innerMarks?.has(i0 + ':' + i1)) return true;
    if (m.question) return authored && fl.rawAlef?.has(i0);
    if (m.sourceOnly || m.e.ambig || NO_BARE.has(m.key) || needsSourceNameMark(m.raw, protectionBook)) return authored;
    return authored || !m.badCtx;
  };
  function apply(text, fl = null, allowUnwrap = true, stats = null) {
    const { s, tags } = prepare(String(text), fl);
    const runs = TRANSLATOR_MODE && fl ? [...s.matchAll(TOKEN_RE)].map(r => [r.index, r.index + r[0].length]) : null;
    const idxAt = pos => (runs ? runs.findIndex(r => pos >= r[0] && pos < r[1]) : -1);
    let out = '', pos = 0;
    for (const m of findMatches(s)) {
      if (!(TRANSLATOR_MODE ? allowedNew(m, fl, idxAt(m.a), idxAt(m.b - 1)) : allowedOld(m))) continue;
      const raw = s.slice(m.a, m.b);
      if (m.preLen > 0 && m.e.kind === 'person') {
        // The prefix stays outside the quotes; only the bare name is quoted.
        out += s.slice(pos, m.a) + shapePrefix(raw.slice(0, m.preLen)) + wrap(raw.slice(m.preLen).replace(MARK_RE, ''), 'person');
        if (stats) stats.split++;
      } else {
        out += s.slice(pos, m.a) + wrap(raw.replace(MARK_RE, ''), m.e.kind);
      }
      pos = m.b;
    }
    out += s.slice(pos);
    return stripNotNames(out.replace(MARK_RE, '')).replace(PH_RE, (_, i) => tags[+i]);
  }
  function prime(texts, eligible) {
    const c = new Map();
    texts.forEach((t, i) => {
      if (!eligible[i]) return;
      const { s } = prepare(String(t));
      for (const m of findMatches(s)) {
        if (!m.e.ambig || NEVER_STRONG.has(m.key) || m.badCtx) continue;
        const o = c.get(m.key) || { m: 0, b: 0 };
        if (m.marked || m.voc) o.m++; else o.b++;
        c.set(m.key, o);
      }
    });
    strong = new Set();
    for (const [k, o] of c) if (o.m >= STRONG_MIN_MARKED && o.m / (o.m + o.b) >= STRONG_MIN_RATIO) strong.add(k);
  }
  const lookup = (phrase, authoredAlef = false) => {
    const toks = String(phrase).match(TOKEN_RE);
    if (!toks || toks.length > 3) return null;
    const keys = toks.map(bookKey);
    const r = lookupKeys(keys, true, toks[0]) || (authoredAlef && alefSplit(toks[0], keys));
    return r && r.e;
  };
  return { map, lookup, apply, prime, barePersonPrefix, size: map.size, complete: true, get strong() { return strong; } };
}
function describeBook(book) {
  try {
    if (!book || !book.map) return '';
    const known = new Set(KNOWN_ENTITIES);
    const list = [...book.map.entries()]
      .filter(([k]) => !known.has(k))
      .slice(0, 250)
      .map(([k, e]) => k + (e.ambig ? '★' : '') + (e.kind === 'entity' ? '(م)' : '') + (e.mem ? '(ذ)' : ''));
    return `\u200F[قاموس الأسماء 📝] ${list.length}: ${list.join('، ')} | ★=غامض (يتنصص فقط لو علّمه المترجم) (م)=مكان/جهة (ذ)=من ذاكرة المسلسل`;
  } catch (e) { return ''; }
}
function applyNameBook(texts, eligible, book, flagsArr = null, stats = null) {
  if (!book || !book.size) return texts;
  if (!TRANSLATOR_MODE) book.prime(texts, eligible);
  const allowUnwrap = book.complete !== false;
  return texts.map((t, i) => (eligible[i] ? book.apply(t, flagsArr ? flagsArr[i] : null, allowUnwrap, stats) : t));
}
// Work in the visible text, but apply edits at the original positions so ASS and HTML tags survive.
const NAME_QUOTE = /["“”„«»]/u;
function nameMarkSpans(text, groupQuoteRuns = false) {
  const offsets = [];
  let visible = '';
  for (const part of text.matchAll(/\{[^}]*\}|<[^>]*>|([^<{]+|[<{])/g)) {
    if (part[1] == null) continue;
    visible += part[0];
    for (let i = 0; i < part[0].length; i++) offsets.push(part.index + i);
  }
  // Non-Arabic words and numbers anchor quote bounds too; they are never edited.
  // Replace ASS line separators with same-width blanks only for token discovery.
  const tokenText = groupQuoteRuns ? visible.replace(/\\[Nn]/g, '  ') : visible;
  const tokenPattern = groupQuoteRuns ? /[\p{L}\p{M}]+|[\p{N}]+/gu : TOKEN_RE;
  const words = [...tokenText.matchAll(tokenPattern)].map(m => ({
    key: bookKey(m[0]), raw: m[0], start: m.index, end: m.index + m[0].length
  }));
  const pairs = [], parens = [];
  const runs = [];
  if (groupQuoteRuns) {
    for (let i = 0; i < visible.length; i++) {
      if (!NAME_QUOTE.test(visible[i])) continue;
      let len = 1;
      while (offsets[i + len] === offsets[i] + len && NAME_QUOTE.test(visible[i + len] || '')) len++;
      runs.push({ at: i, len });
      i += len - 1;
    }
  }
  const between = (a, b) => /[\p{L}\p{N}]/u.test(tokenText.slice(a.at + a.len, b.at));
  const canShare = (r, i) => r.len >= 2 && i > 0 && i + 1 < runs.length &&
    between(runs[i - 1], r) && between(r, runs[i + 1]);
  // A closing glyph immediately followed by an opening glyph is a shared boundary.
  const shared = new Set(runs.filter((r, i) => canShare(r, i) &&
    /[”»][“„«]/u.test(visible.slice(r.at, r.at + r.len))).map(r => r.at));
  // Straight quotes carry no orientation. If collapsing every run leaves an orphan,
  // a doubled inner boundary between nonempty spans can close one and open the next.
  if ((runs.length + shared.size) % 2) {
    let delimiters = 0;
    for (const [i, r] of runs.entries()) {
      if (delimiters % 2 && canShare(r, i) && !shared.has(r.at)) { shared.add(r.at); break; }
      delimiters += shared.has(r.at) ? 2 : 1;
    }
  }
  let quote = -1, openLen = 1;
  function pair(open, close, left, right, a = 1, b = 1) {
    const inside = visible.slice(open + a, close);
    const spanChars = groupQuoteRuns ? /^[\p{L}\p{M}\p{N}\p{P}\p{S}\s\u200e\u200f]+$/u
      : /^[\u0621-\u065F\u0670-\u06D3\s"'“”«»().،؛!؟…:,\u200e\u200f]+$/u;
    if (!spanChars.test(inside.replace(/\\[Nn]/g, ' '))) return;
    const first = words.findIndex(w => w.start >= open + a && w.end <= close);
    if (first < 0) return;
    let last = first;
    while (last + 1 < words.length && words[last + 1].end <= close) last++;
    pairs.push({ open: offsets[open], close: offsets[close], openLen: a, closeLen: b, left, right, first, last });
  }
  for (let i = 0; i < visible.length; i++) {
    const ch = visible[i];
    if (NAME_QUOTE.test(ch)) {
      let len = 1;
      while (groupQuoteRuns && offsets[i + len] === offsets[i] + len && NAME_QUOTE.test(visible[i + len] || '')) len++;
      if (quote < 0) { quote = i; openLen = len; }
      else if (shared.has(i)) {
        const boundary = [...visible.slice(i, i + len)].findIndex((c, j) =>
          j + 1 < len && /[”»]/u.test(c) && /[“„«]/u.test(visible[i + j + 1]));
        const closeLen = boundary >= 0 ? boundary + 1 : 1;
        pair(quote, i, visible[quote], visible[i], openLen, closeLen);
        quote = i + closeLen;
        openLen = len - closeLen;
      } else { pair(quote, i, visible[quote], visible[i + len - 1], openLen, len); quote = -1; }
      i += len - 1;
    } else if (ch === '(') parens.push(i);
    else if (ch === ')' && parens.length) pair(parens.pop(), i, '(', ')');
  }
  const orphan = quote < 0 ? null : { at: offsets[quote], len: openLen, pos: quote };
  return { visible, words, pairs, offsets, orphan };
}

const PERSON_BREAK = /\r?\n|\\[Nn]/g;
// A compound needs its own confirmed dictionary entry, not a match on a part.
// No new mark may cover a protected word, even via an unambiguous whole entry.
function splitPersonEntry(words, book) {
  if (words.length < 2 || words.length > 3 || !words.every(w => INNER_OK.test(w.raw))) return false;
  const phrase = words.map(w => w.raw).join(' ');
  const entry = book.map.get(bookKey(phrase));
  return entry?.kind === 'person' && !entry.ambig &&
    !needsSourceNameMark(phrase, book) &&
    words.every(w => !FUNC_RAW.has(rawNorm(w.raw)) && !needsSourceNameMark(w.raw, book) &&
      !TANWEEN_OR_END_SHADDA_YA.test(w.raw));
}
function splitPersonAt(text, words, quotes) {
  let breaks = 0;
  for (let i = 1; i < words.length; i++) {
    const gap = text.slice(words[i - 1].end, words[i].start);
    const clean = quotes ? gap.replace(/["“”„«»]/gu, '') : gap;
    const split = clean.match(PERSON_BREAK);
    if (!/^[ \t\u200e\u200f]*$/u.test(clean.replace(PERSON_BREAK, '')) || (!split && !/[ \t]/.test(clean))) return -1;
    if (split) breaks += split.length;
  }
  return breaks;
}
// SPAN_RE stays line-local for ordinary quotes and retains its entity behavior.
// Treat only a proven, already-wrapped split person name as an opaque match.
function splitPersonQuoteRanges(masked, book) {
  if (!masked.includes('\n') || !NAME_QUOTE.test(masked)) return [];
  const flat = masked.replace(PH_RE, m => ' '.repeat(m.length));
  const parsed = nameMarkSpans(flat, true);
  return parsed.pairs.flatMap(p => {
    if (!NAME_QUOTE.test(p.left)) return [];
    const words = parsed.words.slice(p.first, p.last + 1);
    if (splitPersonAt(parsed.visible, words, false) !== 1 || !splitPersonForm(words, book)) return [];
    if (!/^[ \t\u200e\u200f]*$/u.test(flat.slice(p.open + p.openLen, words[0].start)) ||
        !/^[ \t\u200e\u200f]*$/u.test(flat.slice(words.at(-1).end, p.close))) return [];
    return [[p.open, p.close + p.closeLen]];
  });
}

function splitPersonParenEdge(parsed, first, last) {
  const before = parsed.visible.slice(parsed.words[first - 1]?.end ?? 0, parsed.words[first].start);
  const after = parsed.visible.slice(parsed.words[last].end, parsed.words[last + 1]?.start ?? parsed.visible.length);
  return /\([ \t\u200e\u200f]*$/u.test(before) || /^[ \t\u200e\u200f]*\)/u.test(after);
}

// Map a prefixed form through the same resolver as single-line names. A draft
// may already show its prefix as a separate token; only the source can prove
// that those adjacent tokens belong to the same originally glued word.
function splitPersonForm(words, book) {
  if (splitPersonEntry(words, book)) return { words, prefixLen: 0 };
  const raw = words.map(w => w.raw);
  const prefixLen = book.barePersonPrefix(raw);
  if (!prefixLen || needsSourceNameMark(raw.join(' '), book) ||
      needsSourceNameMark(raw[0], book)) return null;
  const stem = raw[0].slice(prefixLen);
  const phrase = [{ ...words[0], raw: stem, key: bookKey(stem) }, ...words.slice(1)];
  return splitPersonEntry(phrase, book) ? { words: phrase, prefixLen } : null;
}
function splitPersonDraft(out, i, count, separated, book) {
  const all = out.words.slice(i, i + count + separated);
  const words = all.slice(separated);
  if (splitPersonAt(out.visible, words, true) !== 1) return null;
  if (!separated) return splitPersonForm(words, book);
  const prefix = all[0], stem = words[0];
  if (!isPrefixRaw(prefix.raw) || !/^[ \t"“”„«»]*$/u.test(out.visible.slice(prefix.end, stem.start))) return null;
  const glued = prefix.raw + stem.raw;
  const hit = splitPersonForm([{ ...stem, raw: glued, key: bookKey(glued) }, ...words.slice(1)], book);
  return hit?.prefixLen === prefix.raw.length ? hit : null;
}

// Like keepSplitEntity, compare visible words and edit only real delimiter
// offsets. Unlike entities, bare split persons must be eligible without a
// source mark. Do not consume any translator-authored mark.
function keepSplitPerson(original, corrected, book, blocked) {
  if (!book?.map.size || !/\r?\n|\\[Nn]/.test(corrected)) return corrected;
  const out = nameMarkSpans(corrected, true);
  let source, right;
  const edits = [];
  nextWord: for (let i = 0; i + 1 < out.words.length; i++) {
    for (let n = 3; n >= 2; n--) {
      for (const separated of [0, 1]) {
        const last = i + n + separated - 1;
        if (last >= out.words.length) continue;
        const form = splitPersonDraft(out, i, n, separated, book);
        if (!form) continue;
        const { words, prefixLen } = form;
        if (words.some(w => blocked.has(w.key)) || blocked.has(words.map(w => w.key).join(' '))) continue nextWord;

        if (!source) {
          source = nameMarkSpans(original, true);
          ({ right } = alignNameTokens(source.words.map(w => nameKey(w.raw)), out.words.map(w => nameKey(w.raw))));
        }
        const j = right[i]?.[0];
        if (j === undefined || out.words.slice(i, last + 1).some((_, k) => {
          const p = right[i + k], expected = j + Math.max(0, k - separated);
          return !p || p[0] !== expected || p[1] !== expected;
        })) continue nextWord;
        const originalWords = source.words.slice(j, j + n);
        const sourceForm = splitPersonForm(originalWords, book);
        if (!sourceForm || !!sourceForm.prefixLen !== !!prefixLen ||
            sourceForm.words.some((w, k) => w.key !== words[k].key) ||
            (prefixLen && rawNorm(originalWords[0].raw.slice(0, sourceForm.prefixLen)) !==
              rawNorm(out.words[i].raw.slice(0, prefixLen))) ||
            splitPersonAt(source.visible, originalWords, false) < 0 ||
            source.pairs.some(p => p.first <= j + n - 1 && p.last >= j)) continue nextWord;

        const firstWord = out.words[i + separated], lastWord = out.words[last];
        const firstPos = firstWord.start + (separated ? 0 : prefixLen);
        const start = out.offsets[firstPos], end = out.offsets[lastWord.end - 1] + 1;
        const sourceEnd = originalWords.at(-1).end;
        if (splitPersonParenEdge(source, j, j + n - 1) ||
            (source.orphan && (source.orphan.pos <= sourceEnd ||
              !/[.!؟?؛]/u.test(source.visible.slice(sourceEnd, source.orphan.pos))))) continue nextWord;
        const marks = out.pairs.filter(p => p.first <= last && p.last >= i);
        if (marks.some(p => !NAME_QUOTE.test(p.left) || p.first < i || p.last > last)) continue nextWord;
        if (out.orphan && out.orphan.at >= out.offsets[out.words[i].start] - 1 && out.orphan.at <= end) continue nextWord;
        if (splitPersonParenEdge(out, i, last)) continue nextWord;
        const removed = new Set(marks.flatMap(p => [
          ...Array.from({ length: p.openLen }, (_, k) => p.open + k),
          ...Array.from({ length: p.closeLen }, (_, k) => p.close + k)
        ]));
        const scanStart = out.words[i].start;
        const unowned = [...out.visible.slice(scanStart, lastWord.start).matchAll(/["“”„«»]/gu)]
          .some(m => !removed.has(out.offsets[scanStart + m.index]));
        if (unowned) continue nextWord;

        if (prefixLen) {
          const first = out.words[i];
          const a = out.offsets[first.start], b = out.offsets[first.start + prefixLen - 1] + 1;
          const raw = first.raw.slice(0, prefixLen);
          if (b - a !== prefixLen) continue nextWord; // keep inline tags inside the prefix intact
          if (shapePrefix(raw) !== raw) edits.push([a, prefixLen, shapePrefix(raw)]);
          if (separated) {
            for (let k = first.end; k < firstWord.start; k++) {
              if (/[ \t]/u.test(out.visible[k])) edits.push([out.offsets[k], 1, '']);
            }
          }
        }
        const intact = marks.length === 1 && marks[0].first === i + separated && marks[0].last === last &&
          (!prefixLen || (separated && marks[0].open >= out.offsets[out.words[i].end - 1] + 1));
        if (!intact) {
          for (const p of marks) edits.push([p.open, p.openLen, ''], [p.close, p.closeLen, '']);
          edits.push([start, 0, '"'], [end, 0, '"']);
        }
        i = last;
        continue nextWord;
      }
    }
  }
  for (const [at, len, text] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) {
    corrected = corrected.slice(0, at) + text + corrected.slice(at + len);
  }
  return corrected;
}

function keepSplitEntity(original, corrected, book) {
  if (!book || !original.includes('(') || !corrected.includes('\n')) return corrected;
  const source = nameMarkSpans(original.replace(/\\+[Nn]/g, '\n'));
  const titles = source.pairs.filter(p => {
    if (p.left !== '(' || p.last === p.first || p.last - p.first > 2) return false;
    const words = source.words.slice(p.first, p.last + 1);
    const phrase = source.visible.slice(words[0].start, words.at(-1).end);
    if (!phrase.includes('\n') || !/^[\p{Script=Arabic}\p{M}\s]+$/u.test(phrase)) return false;
    return words.some(w => {
      const entry = book.lookup(w.raw);
      return entry?.pinned && entry.kind === 'entity';
    });
  });
  if (!titles.length) return corrected;
  const out = nameMarkSpans(corrected);
  if (out.words.length !== source.words.length) return corrected;
  const edits = new Map();
  for (const { first, last } of titles) {
    if (source.words.slice(first, last + 1).some((w, i) => w.key !== out.words[first + i].key)) continue;
    const marks = out.pairs.filter(p => p.first <= last && p.last >= first);
    if (marks.some(p => p.first < first || p.last > last)) continue;
    if (marks.length === 1 && marks[0].left === '(' && marks[0].first === first && marks[0].last === last) continue;
    const start = out.words[first].start, end = out.words[last].end;
    if (!/^[\p{Script=Arabic}\p{M}\s()"“”]+$/u.test(out.visible.slice(start, end))) continue;
    for (const p of marks) {
      edits.set(p.open, '');
      edits.set(p.close, '');
    }
    const a = out.offsets[start], b = out.offsets[end - 1];
    edits.set(a, '(' + corrected[a]);
    edits.set(b, corrected[b] + ')');
  }
  for (const [at, value] of [...edits].sort((a, b) => b[0] - a[0])) {
    corrected = corrected.slice(0, at) + value + corrected.slice(at + 1);
  }
  return corrected;
}

const isBain = key => /^(?:[وف][بلك]?|[بلك])?بين$/u.test(key);
function applyNameExclusions(original, corrected, blocked) {
  const maybeBain = /ب[\u064B-\u065F\u0670\u0640]*[يى][\u064B-\u065F\u0670\u0640]*ن/u.test(corrected.replace(TAG_RE, ''));
  if (!maybeBain && (!blocked.size || !/[()"“”„«»]/u.test(corrected))) return corrected;
  const out = nameMarkSpans(corrected);
  const group = new Map();
  for (let i = 0; blocked.size && i < out.words.length; i++) {
    const first = out.words[i];
    const variants = splits(first.key).map(s => s.base);
    let tail = '';
    let end = -1;
    for (let j = i; j < out.words.length && j < i + 3; j++) {
      if (j > i) {
        const gap = out.visible.slice(out.words[j - 1].end, out.words[j].start).replace(/\\[Nn]/g, ' ');
        if (!/^[\s"“”„«»()\u200e\u200f]+$/u.test(gap)) break;
        tail += ' ' + out.words[j].key;
      }
      if (variants.some(v => blocked.has(v + tail))) end = j;
    }
    if (end >= i) {
      for (let j = i; j <= end; j++) group.set(j, i);
      i = end;
    }
  }

  const edits = [];
  const remove = p => {
    edits.push([p.open, 1, ''], [p.close, 1, '']);
    if (corrected[p.open - 1] === '\u0640') edits.push([p.open - 1, 1, '']);
  };
  const neutralMarks = new Map();
  for (const p of out.pairs) {
    if (group.has(p.first) && group.get(p.first) === group.get(p.last)) remove(p);
    else if (p.first === p.last && isBain(out.words[p.first].key)) {
      if (!neutralMarks.has(p.first)) neutralMarks.set(p.first, []);
      neutralMarks.get(p.first).push(p);
    }
  }
  const neutralWords = out.words.map((w, i) => isBain(w.key) ? i : -1).filter(i => i >= 0);
  if (neutralWords.length) {
    // Some RTL subtitle files encode paired parentheses in visual order.
    const source = nameMarkSpans(original.replace(/\)((?:[وف][بلك]?|[بلك])?ب[\u064B-\u065F\u0670\u0640]*[يى][\u064B-\u065F\u0670\u0640]*ن[\u064B-\u065F\u0670\u0640]*)\(/gu, '($1)'));
    const originals = source.words.map((w, i) => isBain(w.key) ? i : -1).filter(i => i >= 0);
    const authored = new Map(source.pairs.filter(p => p.first === p.last).map(p => [p.first, p]));
    neutralWords.forEach((idx, n) => {
      if (group.has(idx)) return;
      const src = originals.length === neutralWords.length ? originals[n] : -1;
      const keep = authored.get(src);
      const marks = neutralMarks.get(idx) || [];
      if (!keep) { marks.forEach(remove); return; }
      const w = out.words[idx];
      const stem = source.words[src].key === 'بين' ? w.raw.search(/ب[\u064B-\u065F\u0670\u0640]*[يى][\u064B-\u065F\u0670\u0640]*ن[\u064B-\u065F\u0670\u0640]*$/u) : 0;
      const start = out.offsets[w.start + Math.max(0, stem)], end = out.offsets[w.end - 1] + 1;
      // Already matched pairs keep their original position relative to tags and punctuation.
      if (marks.length === 1 && stem <= 0) {
        edits.push([marks[0].open, 1, keep.left], [marks[0].close, 1, keep.right]);
      } else {
        marks.forEach(remove);
        edits.push([start, 0, keep.left], [end, 0, keep.right]);
      }
    });
  }
  for (const [at, length, value] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) {
    corrected = corrected.slice(0, at) + value + corrected.slice(at + length);
  }
  return corrected;
}

function applyPins(book, pins) {
  if (!pins || typeof pins !== 'object') return book;
  const persons = Array.isArray(pins.p) ? pins.p : [];
  const places = Array.isArray(pins.c) ? pins.c : [];
  if (!persons.length && !places.length) return book;
  if (!book) { book = makeBook(new Map()); book.complete = false; }
  const variants = [];
  for (const [list, kind] of [[persons, 'person'], [places, 'entity']]) {
    for (const w of list) {
      if (typeof w !== 'string') continue;
      const k = bookKey(w);
      if (!k || k.split(' ').length > 3) continue;
      book.map.set(k, { kind, ambig: ALWAYS_AMBIG.has(k), pinned: true });
      if (!k.includes(' ')) {
        if (k.startsWith('ال')) { if (k.length - 2 >= 3) variants.push([k.slice(2), kind]); }
        else variants.push(['ال' + k, kind]);
      }
    }
  }
  for (const [vk, kind] of variants) {
    const ex = book.map.get(vk);
    if (ex && ex.pinned) continue;
    book.map.set(vk, { kind, ambig: ALWAYS_AMBIG.has(vk), pinned: true });
  }
  book.size = book.map.size;
  return book;
}

// Subtitle marks and name propagation.
const LETTER = /[\p{L}\p{N}]/u;
const NAME_MIN_WRAPS = 2;
const NAME_MIN_RATIO = 0.6;
const NAME_MIN_LEN = 3;
const KNOWN_ENTITIES_RAW = `لندن باريس نيويورك شيكاغو بوسطن ميامي هوليوود طوكيو بكين موسكو روما برلين مدريد فيينا
القاهرة بغداد دمشق بيروت الرياض دبي أبوظبي الدوحة القدس إسطنبول سيدني تورنتو أمستردام برشلونة ميلانو البندقية
أمريكا بريطانيا إنجلترا اسكتلندا أيرلندا فرنسا ألمانيا إيطاليا إسبانيا روسيا الصين اليابان كندا مصر العراق سوريا
لبنان الأردن السعودية الإمارات الكويت قطر المغرب الجزائر تونس ليبيا السودان اليمن فلسطين تركيا إيران الهند
المكسيك البرازيل أستراليا سويسرا السويد النرويج هولندا بلجيكا اليونان كوريا`;
const unmaskTags = (text, tags) => text.replace(PH_RE, (_, i) => tags[+i]);
function tidyQuotes(line) {
  line = line.replace(/[“”„«»]/g, '"');
  let out = '', open = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch !== '"') { out += ch; continue; }
    if (!open) {
      open = true;
      if (LETTER.test(out.slice(-1))) out += ' ';
      out += '"';
      while (line[i + 1] === ' ') i++;
    } else {
      open = false;
      out = out.replace(/ +$/, '') + '"';
      if (LETTER.test(line[i + 1] || '')) out += ' ';
    }
  }
  return { text: out, unclosed: open };
}
function tidyParens(line) {
  return line
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\)([\p{L}\p{N}])/gu, ') $1');
}
const DASH_LEAD = /^[-–—]\s*/;
const stripQ = s => s.replace(/"/g, '').replace(/ {2,}/g, ' ').trim();
function enforceHint(lines, q) {
  const split = lines.map(l => {
    const dm = l.match(DASH_LEAD);
    return { dash: dm ? '- ' : '', body: stripQ(dm ? l.slice(dm[0].length) : l) };
  });
  if (Array.isArray(q)) {
    if (q.length !== split.length) return null;
    return split.map((s, i) => {
      const h = q[i];
      const b = h === 'whole' ? '"' + s.body + '"' : h === 'open' ? '"' + s.body : h === 'close' ? s.body + '"' : s.body;
      return s.dash + b;
    });
  }
  const first = split[0], last = split[split.length - 1];
  if (q === 'whole' || q === 'open') first.body = first.body.replace(/^((?:\uE000\d+\uE001|\s)*)/, '$1"');
  if (q === 'whole' || q === 'close') last.body = last.body.replace(/((?:\uE000\d+\uE001|\s)*)$/, '"$1');
  return split.map(s => s.dash + s.body);
}
// Collapse redundant glyphs, preserving a shared closing/opening boundary
// between two neighboring spans and the original locations of formatting tags.
function collapseQuoteRuns(text) {
  if (!/["“”„«»]{2}/u.test(text)) return text;
  const edits = [];
  for (const p of nameMarkSpans(text, true).pairs) {
    if (p.openLen > 1) edits.push([p.open, p.openLen, p.left]);
    if (p.closeLen > 1) edits.push([p.close, p.closeLen, p.right]);
  }
  for (const [at, length, mark] of edits.sort((a, b) => b[0] - a[0])) {
    text = text.slice(0, at) + mark + text.slice(at + length);
  }
  return text;
}
function fixMarks(text, q = null) {
  const { masked, tags } = maskTags(collapseQuoteRuns(text));
  let lines = masked.replace(/[“”„«»]/g, '"').split('\n');
  if (q) {
    const forced = enforceHint(lines, q);
    if (forced) lines = forced;
  } else {
    lines = lines.map(l => {
      let t = tidyQuotes(l);
      if (t.unclosed || (t.text.match(/"/g) || []).length % 2) t = tidyQuotes(l.replace(/["“”„«»]/g, ''));
      return t.text;
    });
  }
  return unmaskTags(lines.map(tidyParens).map(l => l.replace(/([")])[ \t]+([.…!؟?،؛:,])/g, '$1$2')).join('\n'), tags);
}
const AR_TOKEN = /["“”„«»]([^"“”„«»\n]*)["“”„«»]|\(([^()\n]*(?:\n(?![ \t]*[-–—])[^()\n]*)*)\)|([\u0621-\u065F\u0670-\u06D3]+)/g;
const ONE_WORD = /^[\u0621-\u065F\u0670-\u06D3]+$/;
const nameKey = w => String(w).replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا');
const KNOWN_MARK_ENTITIES = new Set(KNOWN_ENTITIES_RAW.split(/\s+/).filter(Boolean).map(nameKey));
const FALLBACK_NO_BARE = new Set(
  'الله الرب على إلى الى حتى متى لدى سوى عدا سعيد نور امل حياة سلام جميل غالي عزيز حبيب كريم صالح رحمة خير فرح ورد'
    .split(/\s+/).map(nameKey));
const HARD = new Set(EXCLUDE_RAW.split(/\s+/).filter(Boolean).map(nameKey));
// The original translator-mark policy (30e0e2c) uses these initial list
// entries. Expansions guard bare occurrences; they do not veto classification
// of an explicitly marked occurrence.
const SOURCE_MARK_HARD = new Set([
  ...ALWAYS_AMBIG_RAW.split(/\s+/).slice(0, 27),
  ...EXCLUDE_EXTRA_RAW.split(/\s+/).slice(0, 37),
  ...NEVER_STRONG_RAW.split(/\s+/)
].map(nameKey));
function sourceWordMark(flag, key, kind) {
  const excl = SOURCE_MARK_HARD.has(key);
  if (!excl && key.length >= NAME_MIN_LEN) {
    if (kind === 'person') return 'q';
    if (kind === 'entity') return 'p';
  }
  return flag === 1 || excl || kind === 'person' ? 'q' : 'p';
}
function collectNameCandidates(texts, eligible, max = 300, book = null) {
  const seen = new Map();
  texts.forEach((t, i) => {
    if (!eligible[i]) return;
    const { masked } = maskTags(t);
    for (const m of masked.matchAll(AR_TOKEN)) {
      const w = (m[1] != null && ONE_WORD.test(m[1])) ? m[1] : (m[2] != null && ONE_WORD.test(m[2])) ? m[2] : null;
      if (!w) continue;
      const k = nameKey(w);
      if (k.length < NAME_MIN_LEN || KNOWN_MARK_ENTITIES.has(k) || seen.has(k)) continue;
      if (book && book.lookup(w)) continue;
      const ex = masked.replace(PH_RE, '').replace(/["()]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
      seen.set(k, { w, ex });
    }
  });
  return [...seen.values()].slice(0, max);
}
function propagateNames(texts, eligible, kinds = new Map(), book = null) {
  const st = new Map();
  const get = k => { let o = st.get(k); if (!o) st.set(k, o = { q: 0, p: 0, b: 0 }); return o; };
  texts.forEach((t, i) => {
    if (!eligible[i]) return;
    const { masked } = maskTags(t);
    for (const m of masked.matchAll(AR_TOKEN)) {
      if (m[3]) get(nameKey(m[3])).b++;
      else if (m[1] && ONE_WORD.test(m[1])) get(nameKey(m[1])).q++;
      else if (m[2] && ONE_WORD.test(m[2])) get(nameKey(m[2])).p++;
    }
  });
  const names = new Map(), wrapBare = new Set();
  if (!book) {
    for (const k of KNOWN_MARK_ENTITIES) { if (st.has(k)) { names.set(k, 'p'); wrapBare.add(k); } }
  }
  for (const [k, o] of st) {
    if (names.has(k) || k.length < NAME_MIN_LEN) continue;
    if (book && book.lookup(k)) continue;
    const marked = o.q + o.p;
    if (!marked) continue;
    const passes = marked >= NAME_MIN_WRAPS && marked / (marked + o.b) >= NAME_MIN_RATIO && !FALLBACK_NO_BARE.has(k);
    const kind = kinds.get(k);
    if (kind === 'person') { names.set(k, 'q'); if (passes) wrapBare.add(k); }
    else if (kind === 'entity') { names.set(k, 'p'); if (passes) wrapBare.add(k); }
    else if (kind === 'none') { }
    else if (passes) { names.set(k, o.q >= o.p ? 'q' : 'p'); wrapBare.add(k); }
  }
  if (!names.size) return texts;
  const wrap = (w, kind) => (kind === 'q' ? '"' + w + '"' : '(' + w + ')');
  return texts.map((t, i) => {
    if (!eligible[i]) return t;
    const { masked, tags } = maskTags(t);
    const updated = masked.replace(AR_TOKEN, (all, q, p, bare) => {
      const marked = (q != null && ONE_WORD.test(q)) ? q : (p != null && ONE_WORD.test(p)) ? p : null;
      const word = bare || marked;
      if (!word) return all;
      const k = nameKey(word);
      const kind = names.get(k);
      if (!kind) return all;
      if (bare && !wrapBare.has(k)) return all;
      return wrap(word, kind);
    });
    return unmaskTags(updated, tags);
  });
}
const ARW = '[\\u0621-\\u065F\\u0670-\\u06D3]+';
const ARW_G = new RegExp(ARW, 'g');
const ARP = ARW + '(?: ' + ARW + '){0,2}';
const QCH = '["\\u201C\\u201D\\u201E\\u00AB\\u00BB]';
// An opening quote counts when it follows a non-letter, or a lone prefix (و ف ب ل ك أ and their pairs) that starts a word.
const T_MARKS = '[\\u064B-\\u065F\\u0670\\u0640]*';
const T_PREFIX = '(?:\\u0623' + T_MARKS + '|[\\u0648\\u0641]' + T_MARKS + '(?:[\\u0628\\u0644\\u0643]' + T_MARKS + ')?|[\\u0628\\u0644\\u0643]' + T_MARKS + ')';
const T_OPEN_OK = '(?:(?<![\\p{L}\\p{N}])|(?<=(?<![\\p{L}\\p{N}])' + T_PREFIX + '))';
const T_SPAN = new RegExp(T_OPEN_OK + QCH + '(' + ARP + ')[.,\\u060C\\u061B\\u2026!\\u061F?:]{0,3}' + QCH + '(?![\\p{L}\\p{N}])|\\((' + ARP + ')\\)|\\)(' + ARP + ')\\(', 'gu');
function scanTranslator(text) {
  const { masked } = maskTags(text);
  const toks = [...masked.matchAll(ARW_G)].map(m => ({ k: nameKey(m[0]), rawAlef: m[0][0] === 'أ', a: m.index, b: m.index + m[0].length }));
  const flags = new Array(toks.length).fill(0);
  const pairs = new Map();
  for (const m of masked.matchAll(T_SPAN)) {
    const a = m.index, b = a + m[0].length;
    const inside = [];
    toks.forEach((t, j) => { if (t.a >= a && t.b <= b) inside.push(j); });
    if (!inside.length) continue;
    const code = inside.length > 1 ? 3 : (m[1] != null ? 1 : 2);
    inside.forEach(j => { flags[j] = code; });
    if (inside.length === 1) pairs.set(inside[0], [m[0][0], m[0].at(-1)]);
  }
  const covered = new Set();
  for (const m of masked.matchAll(T_SPAN)) for (let p = m.index; p < m.index + m[0].length; p++) covered.add(p);
  const stack = [], lone = [];
  for (let p = 0; p < masked.length; p++) {
    if (covered.has(p)) continue;
    const ch = masked[p];
    if (ch === '(') stack.push(p);
    else if (ch === ')') { if (stack.length) stack.pop(); else lone.push(p); }
  }
  lone.push(...stack);
  for (const p of lone) {
    const j = masked[p] === '(' ? toks.findIndex(t => t.a === p + 1) : toks.findIndex(t => t.b === p);
    if (j < 0 || flags[j] !== 0) continue;
    const k = toks[j].k;
    if (k.length < NAME_MIN_LEN || HARD.has(k)) continue;
    flags[j] = 4;
  }
  return { toks, flags, pairs };
}
// Match positions, not names globally. Fast path preserves glued/split token boundaries.
// With changed text, only pairs forced by every best monotone match can authorize marks.
function alignNameTokens(a, b) {
  const left = Array(a.length).fill(null), right = Array(b.length).fill(null);
  if (a.join('') === b.join('') && a.every(Boolean) && b.every(Boolean)) {
    let i = 0, j = 0, endA = a[0]?.length || 0, endB = b[0]?.length || 0;
    while (i < a.length && j < b.length) {
      (left[i] ||= [j, j])[1] = j;
      (right[j] ||= [i, i])[1] = i;
      const end = Math.min(endA, endB);
      if (endA === end) endA += a[++i]?.length || 0;
      if (endB === end) endB += b[++j]?.length || 0;
    }
    return { left, right, exact: true };
  }
  const n = a.length, m = b.length;
  if (n * m > 32000 || !n || !m) return { left, right, exact: false };
  const f = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  const r = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
    f[i + 1][j + 1] = a[i] === b[j] ? f[i][j] + 1 : Math.max(f[i][j + 1], f[i + 1][j]);
  }
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    r[i][j] = a[i] === b[j] ? r[i + 1][j + 1] + 1 : Math.max(r[i + 1][j], r[i][j + 1]);
  }
  const best = f[n][m];
  const optional = b.map((_, j) => f.some((row, i) => row[j] + r[i][j + 1] === best));
  for (let i = 0; i < n; i++) {
    if (f[i].some((l, j) => l + r[i + 1][j] === best)) continue;
    let match = -1;
    for (let j = 0; j < m; j++) {
      if (a[i] !== b[j] || f[i][j] + 1 + r[i + 1][j + 1] !== best) continue;
      if (match >= 0) { match = -1; break; }
      match = j;
    }
    if (match >= 0 && !optional[match]) { left[i] = [match, match]; right[match] = [i, i]; }
  }
  const anchors = left.flatMap((p, i) => p ? [[i, p[0]]] : []);
  anchors.push([n, m]);
  let ai = -1, bi = -1;
  for (const [ae, be] of anchors) {
    const candidates = [];
    for (let i = ai + 1; i < ae; i++) for (let j = bi + 1; j < be; j++) {
      if (j + 1 < be && PRE_SHAPED.test(b[j]) && a[i] === b[j] + b[j + 1]) candidates.push([i, i, j, j + 1]);
      if (i + 1 < ae && PRE_SHAPED.test(a[i]) && b[j] === a[i] + a[i + 1]) candidates.push([i, i + 1, j, j]);
    }
    for (const c of candidates) {
      const [i, x, j, y] = c;
      if (candidates.some(d => d !== c &&
          !((d[1] < i && d[3] < j) || (x < d[0] && y < d[2])))) continue;
      for (let k = i; k <= x; k++) left[k] = [j, y];
      for (let k = j; k <= y; k++) right[k] = [i, x];
    }
    ai = ae; bi = be;
  }
  return { left, right, exact: false };
}
function sourceMaddaName(src, dst, q, right) {
  if (q.first !== q.last || !right[q.first] || right[q.first][0] !== right[q.first][1]) return false;
  const original = src.words[right[q.first][0]].raw;
  const n = maddaSplit(original);
  return n >= 0 && rawNorm(original).slice(n) === rawNorm(dst.words[q.first].raw);
}

// An outer dialogue delimiter is not evidence for an ambiguous word inside it.
function protectedInnerMark(src, dst, q, right, book) {
  const words = dst.words.slice(q.first, q.last + 1);
  const phrase = words.map(w => w.raw).join(' ');
  if (q.left !== '(' && sourceMaddaName(src, dst, q, right)) return false;
  const protectedWhole = needsSourceNameMark(phrase, book);
  const compound = words.length > 1 && book?.map.get(bookKey(phrase));
  return protectedWhole || (!compound && words.some(w => needsSourceNameMark(w.raw, book)));
}

// A mark strictly inside an authored phrase and a mark crossing its boundary
// are different cases. Only the former can retain a local model decision.
function insideSourcePhrase(overlaps, q, right, src, dst, book) {
  if (!overlaps.length || protectedInnerMark(src, dst, q, right, book)) return false;
  return overlaps.every(p => {
    if (p.first >= p.last || q.first < p.start || q.last > p.end) return false;
    if (q.first === p.start && q.last === p.end) return false;
    const matched = right.slice(q.first, q.last + 1);
    if (!matched.every(r => r && p.first <= r[0] && r[1] <= p.last)) return false;
    // Keep the guard against splitting a complete utterance into individual
    // quoted words (e.g. "سام" "هنا"), with no surrounding phrase context.
    return !right.slice(p.start, p.end + 1).every((_, n) =>
      dst.pairs.some(m => m.first === p.start + n && m.last === m.first));
  });
}

function innerModelMarks(orig, fin) {
  if (!/[()"“”„«»]/.test(orig) || !/[()"“”„«»]/.test(fin)) return null;
  const src = nameMarkSpans(orig, true), dst = nameMarkSpans(fin, true);
  if (!src.pairs.some(p => p.first < p.last) || !dst.pairs.length) return null;
  const { left, right } = alignNameTokens(src.words.map(w => nameKey(w.raw)), dst.words.map(w => nameKey(w.raw)));
  const pairs = src.pairs.filter(p => left[p.first] && left[p.last])
    .map(p => ({ ...p, start: left[p.first][0], end: left[p.last][1] }));
  const marks = new Set();
  for (const q of dst.pairs) {
    if (!insideSourcePhrase(pairs.filter(p => q.first <= p.end && q.last >= p.start), q, right, src, dst)) continue;
    const words = dst.words.slice(q.first, q.last + 1);
    if (!words.every(w => ONE_WORD.test(w.raw))) continue;
    const start = [...dst.visible.slice(0, words[0].start).matchAll(ARW_G)].length;
    marks.add(start + ':' + (start + words.length - 1));
  }
  return marks;
}

function translatorFlags(orig, fin) {
  const o = scanTranslator(orig);
  const ft = [...maskTags(fin).masked.matchAll(ARW_G)].map(m => nameKey(m[0]));
  const a = o.toks.map(t => t.k);
  const { left, right } = alignNameTokens(a, ft);
  if (a.length !== ft.length && right.every(r => !r)) return null;
  const rawAlef = new Set();
  const flags = ft.map((k, j) => {
    const range = right[j];
    if (!range) return -1;
    const [i, end] = range;
    if (left[i][0] === j && o.toks[i].rawAlef) rawAlef.add(j);
    const f = Math.max(...o.flags.slice(i, end + 1));
    // A prefix split off a longer marked word is not itself marked.
    return f > 0 && i === end && a[i].length > k.length && left[i][0] === j && PRE_SHAPED.test(k) ? 0 : f;
  });
  const inner = innerModelMarks(orig, fin);
  if (inner?.size) Object.defineProperty(flags, 'innerMarks', { value: inner });
  return Object.defineProperty(flags, 'rawAlef', { value: rawAlef });
}
const PRE_ONLY = /^(?:[وف][بلك]?|[بلك])$/;
const PRE_SHAPED = /^(?:[وف][بلك]?|[بلك]|ا)$/;
const DIACRITIC_CHAR = /[ً-ٰٟـ]/;
// A lone prefix token: one of the eleven, or a raw أ (its key equals a bare alif, so the raw text decides).
const isPrefixRaw = raw => PRE_ONLY.test(nameKey(raw)) || raw.replace(/[ً-ٰٟـ]/g, '') === 'أ';
// Key positions (letters counted without marks) of names the translator wrote right behind a glued prefix: و"X" ب(X).
function gluedAfterPrefix(o, om) {
  const need = new Set();
  let pos = 0;
  o.toks.forEach((t, j) => {
    if (j > 0 && o.flags[j] >= 1 && o.flags[j] <= 3 && isPrefixRaw(om.slice(o.toks[j - 1].a, o.toks[j - 1].b)) && /^["(“”„«»]$/.test(om.slice(o.toks[j - 1].b, t.a))) need.add(pos);
    pos += t.k.length;
  });
  return need;
}
function splitGluedPrefixes(orig, fin) {
  const o = scanTranslator(orig);
  const { masked, tags } = maskTags(fin);
  const ftoks = [...masked.matchAll(ARW_G)];
  if (o.toks.length === ftoks.length) return fin;
  if (o.toks.map(t => t.k).join('') !== ftoks.map(m => nameKey(m[0])).join('')) return fin;
  const om = maskTags(orig).masked;
  const need = gluedAfterPrefix(o, om);
  if (!need.size) return fin;
  let out = '', last = 0, cum = 0;
  for (const m of ftoks) {
    out += masked.slice(last, m.index);
    last = m.index + m[0].length;
    let cnt = 0;
    for (const ch of m[0]) {
      if (!DIACRITIC_CHAR.test(ch)) {
        if (cnt > 0 && need.has(cum + cnt)) out += ' ';
        cnt++;
      }
      out += ch;
    }
    cum += nameKey(m[0]).length;
  }
  return unmaskTags(out + masked.slice(last), tags);
}
// A glued form cannot acquire permission from an occurrence elsewhere.
function needsSourceNameMark(raw, book) {
  const key = bookKey(raw);
  const entries = book?.map;
  const direct = entries?.get(key);
  if (rawNorm(raw) === 'الآن' || NO_BARE.has(key) || HARD.has(nameKey(raw)) || direct?.ambig) return true;
  // A stale direct classification is not proof that a glued prefix belongs to the name.
  // The explicit whole-spelling protections still take precedence over peeling a shorter name.
  if (direct && DENY_COMBINED.has(key)) return false;
  const parts = key.split(' ');
  for (const p of splits(parts[0])) {
    if (!p.n || p.elided) continue;
    const base = [p.base, ...parts.slice(1)].join(' ');
    const e = entries?.get(base);
    if (NO_BARE.has(base) || e?.ambig) return true;
    if (e && DENY_COMBINED.has(p.base)) return false; // a full approved stem beats a shorter inferred one
  }
  return raw[0] === 'أ' && (NO_BARE.has(key.slice(1)) || entries?.get(key.slice(1))?.ambig === true);
}

// Whole-dialogue cues bypass the ordinary name pass. Reapply their existing
// quote hint only if the model or an old cache marked a protected word inside.
function repairWholeDialogue(orig, text, book) {
  if (orig === text || !/[()"“”„«»]/.test(text)) return text;
  const src = nameMarkSpans(orig, true), dst = nameMarkSpans(text, true);
  const outer = src.pairs.find(p => p.left !== '(' && p.first === 0 && p.last === src.words.length - 1);
  if (!outer || !dst.pairs.some(q => q.first === q.last)) return text;
  const { right } = alignNameTokens(src.words.map(w => nameKey(w.raw)), dst.words.map(w => nameKey(w.raw)));
  const edits = [];
  for (const q of dst.pairs) {
    const match = right[q.first];
    if (q.first !== q.last || !match || match[0] !== match[1]) continue;
    if (src.pairs.some(p => p.first === match[0] && p.last === match[1])) continue;
    if (protectedInnerMark(src, dst, q, right, book)) {
      edits.push([q.open, q.openLen], [q.close, q.closeLen]);
    }
  }
  if (!edits.length) return text;
  for (const [at, length] of edits.sort((a, b) => b[0] - a[0])) {
    text = text.slice(0, at) + text.slice(at + length);
  }
  return fixMarks(text, 'whole');
}

// The whole-cue hint wraps terminal punctuation too. For typographic dialogue
// the translator can explicitly put that punctuation after the closing glyph.
function finishWholeDialogue(orig, text, book) {
  const repaired = repairWholeDialogue(orig, text, book);
  const outside = orig.replace(TAG_RE, '').trimEnd().match(/[»”“]([.…!؟?،,؛:]+)$/u);
  if (!outside) return repaired;
  const { masked, tags } = maskTags(repaired);
  const adjusted = masked.replace(/([.…!؟?،,؛:]+)(["“”„«»])(?=(?:\s|\uE000\d+\uE001)*$)/u,
    (end, punctuation, mark) => punctuation === outside[1] ? mark + punctuation : end);
  return unmaskTags(adjusted, tags);
}

// Reconcile only quote/parenthesis positions, never replace the corrected cue.
function keepSourceNameMarks(orig, out, book, kinds = null) {
  if (!orig || !/[()"“”«»„ـ]/.test(orig + out)) return out;
  const src = nameMarkSpans(orig, true), dst = nameMarkSpans(out, true);
  const { left, right, exact } = alignNameTokens(src.words.map(w => nameKey(w.raw)), dst.words.map(w => nameKey(w.raw)));
  const pairs = src.pairs.map(p => {
    const a = left[p.first], b = left[p.last];
    return a && b ? { ...p, start: a[0], end: b[1] } : null;
  }).filter(Boolean);
  const edits = new Map();
  const put = (pos, len, value) => {
    if (!edits.has(pos)) edits.set(pos, { len, value });
    else if (len === 0) edits.get(pos).value += value;
  };
  const removed = new Set();
  const remove = p => {
    let gap = '';
    if (p.first > 0 && dst.pairs.some(q => q !== p && q.last + 1 === p.first &&
        q.close + q.closeLen === p.open) &&
        p.open + p.openLen === dst.offsets[dst.words[p.first].start]) {
      const a = right[p.first - 1], b = right[p.first];
      // The fresh formatter can consume the space after a mistaken opening quote.
      // Restore that word boundary only when there was a space in the authored cue.
      if (a && b && a[1] + 1 === b[0] &&
          /[ \t]/.test(src.visible.slice(src.words[a[1]].end, src.words[b[0]].start))) gap = ' ';
    }
    put(p.open, p.openLen, gap);
    put(p.close, p.closeLen, '');
    removed.add(p);
  };
  let scanned;
  const sourceFlag = word => {
    const scan = (scanned ||= scanTranslator(src.visible));
    const i = scan.toks.findIndex(t => t.a === word.start && t.b === word.end);
    return scan.flags[i];
  };
  const individuallyMarked = word => [1, 2].includes(sourceFlag(word));
  const authorizedBySource = q => {
    if (q.first !== q.last) return false;
    const match = right[q.first];
    if (!match || match[0] !== match[1]) return false;
    const i = match[0], word = src.words[i];
    return left[i][0] === q.first && left[i][1] === q.last &&
      rawNorm(word.raw) === rawNorm(dst.words[q.first].raw) && individuallyMarked(word);
  };
  // Alternating quote pairing sees two dialogue fragments around a nested
  // name. Their facing delimiters can also tightly enclose the name itself.
  const quotes = src.pairs.filter(p => NAME_QUOTE.test(p.left));
  for (let j = 1; j < quotes.length; j++) {
    const prev = quotes[j - 1], next = quotes[j];
    const first = prev.last + 1, last = next.first - 1;
    if (first > last || src.offsets[src.words[first].start - 1] !== prev.close ||
        src.offsets[src.words[last].end] !== next.open) continue;
    const start = left[first]?.[0], end = left[last]?.[1];
    if (start == null || end !== start + last - first) continue;
    const words = src.words.slice(first, last + 1);
    if (!words.every((w, n) => right[start + n]?.[0] === first + n && right[start + n][1] === first + n &&
        rawNorm(w.raw) === rawNorm(dst.words[start + n].raw) &&
        (first === last ? individuallyMarked(w) : sourceFlag(w) === 3))) continue;
    pairs.push({ first, last, start, end, left: '"', right: '"', open: prev.close,
      close: next.open, nestedExplicit: true });
  }
  const editedPairs = new Set();

  // Earlier unwrapping can leave an invented prefix tatweel after the quotes are gone.
  // This uses the same local mapping even when other words in the cue have changed.
  for (let i = 0; i < dst.words.length; i++) {
    const j = right[i]?.[0], word = dst.words[i];
    if (j === undefined || right[i][1] !== j || !word.raw.includes('ـ') ||
        pairs.some(p => i >= p.start && i <= p.end)) continue;
    const protectedWord = needsSourceNameMark(word.raw, book);
    const approvedWhole = !protectedWord && DENY_COMBINED.has(word.key) &&
      book?.map.get(word.key)?.kind === 'person';
    if (!protectedWord && !approvedWhole) continue;
    const original = src.words[j].raw;
    if (rawNorm(word.raw) !== rawNorm(original)) continue;
    const bare = rawNorm(word.raw);
    for (const n of [1, 2]) {
      if (!isPrefixRaw(bare.slice(0, n)) || !needsSourceNameMark(bare.slice(n), book)) continue;
      const len = rawPrefixLength(word.raw, n), raw = word.raw.slice(0, len);
      if (!raw.includes('ـ')) continue;
      const authored = original.slice(0, rawPrefixLength(original, n));
      const at = dst.offsets[word.start], end = dst.offsets[word.start + len - 1] + 1;
      if (raw !== authored && raw.replace(/ـ/g, '') === authored.replace(/ـ/g, '') && end - at === len) {
        const wholeEnd = dst.offsets[word.end - 1] + 1;
        if (approvedWhole && wholeEnd - at === word.raw.length &&
            !dst.pairs.some(p => i >= p.first && i <= p.last)) {
          put(at, word.raw.length, '"' + authored + word.raw.slice(len) + '"');
        } else {
          put(at, len, authored);
        }
      }
      break;
    }
  }

  const sourcePrefix = p => {
    const prev = src.words[p.first - 1], first = src.words[p.first];
    if (!prev || p.left === '(' || p.left === ')' || !isPrefixRaw(prev.raw)) return null;
    const gap = src.visible.slice(prev.end, first.start);
    return /^[ 	]*["“”«»„]$/.test(gap) ? prev : null;
  };
  const splitFromSource = (p, q) => {
    if (q.first !== p.start + 1 || q.last !== p.end || left[p.first][1] < q.first) return false;
    const first = src.words[p.first], prefix = dst.words[p.start];
    const direct = book?.map.get(first.key);
    if (direct || standsAlone(first.key, first.raw) || !isPrefixRaw(prefix.raw)) return false;
    return true;
  };
  // This is a boundary repair, not another vote for the author's marks.
  // Ask the existing name pass about a missing mark on the locally aligned
  // phrase. The old pass leaves unclassified multi-word spans alone.
  const authoredMarks = (p, q = null) => {
    const nested = src.pairs.some(other => other !== p &&
      (other.open < p.open && p.close < other.close || p.open < other.open && other.close < p.close));
    const words = src.words.slice(p.first, p.last + 1);
    const writable = !nested && words.length <= 3 && words.every(w => ONE_WORD.test(w.raw)) &&
      words.every((w, i) => !i || /^ +$/.test(src.visible.slice(words[i - 1].end, w.start)));
    const phrase = words.map(w => w.raw).join(' ');
    const parenthesized = p.left === '(';
    const fromSplit = q && splitFromSource(p, q);
    const entry = writable && ((fromSplit && book?.map.get(dst.words[q.first].key)) || book?.map.get(bookKey(phrase)));
    if (!q && !sourcePrefix(p)) {
      if (p.nestedExplicit && writable && (!book || !entry)) {
        const marked = '"' + phrase + '"';
        return stripNotNames(marked + out.slice(dst.offsets[dst.words[p.end].end - 1] + 1)).startsWith(marked)
          ? ['"', '"'] : null;
      }
      if (!writable || !book || (!entry && words.length !== 1)) return null;
      if (book.size && words.length === 1) {
        // Test the proposed mark in the corrected cue's context. Include
        // pending boundary edits: an orphan closer may sit before كذلك.
        const last = dst.words[p.end];
        const end = dst.offsets[last.end - 1] + 1;
        let tail = out.slice(end);
        for (const [at, { len, value }] of [...edits].sort((a, b) => b[0] - a[0])) {
          if (at < end) break;
          const i = at - end;
          tail = tail.slice(0, i) + value + tail.slice(i + len);
        }
        const marked = '"' + phrase + '"';
        if (!stripNotNames(marked + tail).startsWith(marked)) return null;
      }
      if (!entry && !individuallyMarked(words[0])) return null;
    }
    if (!writable || !book) {
      if (!q) return [p.left, p.right]; // source-proven prefix normalization
      return (q.left === '(') === parenthesized ? [p.left, p.right] : [q.left, q.right];
    }
    const resolved = entry?.kind === 'person' ? 'q' : entry?.kind === 'entity' ? 'p'
      : words.length === 1 ? sourceWordMark(parenthesized ? 2 : 1, nameKey(phrase), kinds?.get(nameKey(phrase))) : null;
    if (!resolved) return q && (q.left === '(') !== parenthesized ? [q.left, q.right] : [p.left, p.right];
    if ((resolved === 'p') === parenthesized) return [p.left, p.right];
    return resolved === 'p' ? ['(', ')'] : ['"', '"'];
  };
  const restoreWhole = p => {
    const w = src.words[p.first], startWord = dst.words[p.start], endWord = dst.words[p.end];
    if (p.first !== p.last || p.end !== p.start + 1 ||
        !isPrefixRaw(startWord.raw) || rawNorm(w.raw) !== rawNorm(startWord.raw + endWord.raw)) return false;
    const from = dst.offsets[startWord.start], until = dst.offsets[endWord.end - 1] + 1;
    const local = out.slice(from, until);
    if (!/^[ء-ۓ \t"“”«»()„]+$/.test(local)) return false;
    const [leftMark, rightMark] = authoredMarks(p) || [p.left, p.right];
    put(from, until - from, leftMark + w.raw);
    put(until, 0, rightMark);
    return true;
  };
  for (const q of dst.pairs) {
    const owners = pairs.filter(p => (p.start === q.first && p.end === q.last) || splitFromSource(p, q));
    // The outer quote and inner parentheses can cover the same tokens.
    const owner = owners.find(p => (p.left === '(') === (q.left === '(')) || owners[0];
    if (owner) {
      editedPairs.add(owner);
      const [leftMark, rightMark] = authoredMarks(owner, q);
      if (leftMark !== q.left || q.openLen !== 1) put(q.open, q.openLen, leftMark);
      if (rightMark !== q.right || q.closeLen !== 1) put(q.close, q.closeLen, rightMark);
      continue;
    }
    const words = dst.words.slice(q.first, q.last + 1);
    const phrase = words.map(w => w.raw).join(' ');
    const overlaps = pairs.filter(p => q.first <= p.end && q.last >= p.start);
    // The previous name pass already chose this mark inside the translator's
    // phrase. Distinguish containment from a mark crossing an authored boundary.
    if (insideSourcePhrase(overlaps, q, right, src, dst, book) && !overlaps.some(p =>
      book?.map.has(bookKey(src.words.slice(p.first, p.last + 1).map(w => w.raw).join(' '))))) continue;
    const overlap = overlaps.length > 0;
    // The legacy book lookup ignores non-Arabic tokens. Do not let a match on
    // just 'علي' approve the wider, unlicensed span 'علي 123'.
    const knownCompound = words.length > 1 && (book?.map.has(bookKey(phrase)) ||
      (words.every(w => ONE_WORD.test(w.raw)) && book?.lookup(phrase)));
    const protect = needsSourceNameMark(phrase, book) ||
      (words.length > 1 && !knownCompound && words.some(w => needsSourceNameMark(w.raw, book)));
    if ((overlap || (protect && !sourceMaddaName(src, dst, q, right))) && !authorizedBySource(q)) {
      const matched = q.first === q.last && right[q.first];
      const w = matched && matched[0] === matched[1] && src.words[matched[0]];
      const x = w && left[matched[0]];
      if (!overlap && x && x[0] + 1 === q.first && x[1] === q.first &&
          isPrefixRaw(dst.words[x[0]].raw) && rawNorm(w.raw) === rawNorm(dst.words[x[0]].raw + dst.words[q.first].raw)) {
        const from = dst.offsets[dst.words[x[0]].start], end = dst.offsets[dst.words[q.first].end - 1] + 1;
        if (/^[ء-ۓ \t"“”«»()„]+$/.test(out.slice(from, end))) {
          put(from, end - from, w.raw);
          put(q.close, q.closeLen, '');
          removed.add(q);
          continue;
        }
      }
      remove(q);
    }
  }
  // The last unpaired run can be either a missing closer or a stray closer.
  // It does not authorize protection. Keep authored unmatched dialogue marks;
  // otherwise retire unattested marks next to protected or authored names.
  if (dst.orphan) {
    const { at, len, pos } = dst.orphan;
    const before = dst.words.findLastIndex(w => w.end <= pos);
    const after = before + 1;
    const neighbors = [
      [before, dst.visible.slice(dst.words[before]?.end ?? 0, pos)],
      [after, dst.visible.slice(pos + len, dst.words[after]?.start ?? pos + len)],
    ].filter(([i, gap]) => dst.words[i] && /^[ \t.…!؟?،,؛:\u200e\u200f]*$/u.test(gap));
    // When the source has an orphan, err on the side of keeping dialogue.
    if (!src.orphan && neighbors.some(([i]) => right[i] &&
        (needsSourceNameMark(dst.words[i].raw, book) || pairs.some(p => i >= p.start && i <= p.end)))) {
      put(at, len, '');
    }
  }
  for (const p of pairs) {
    if (editedPairs.has(p)) continue;
    const first = dst.words[p.start], last = dst.words[p.end];
    if (!first || !last || p.start > p.end) continue;
    // Removed overlapping pairs no longer block restoration at the original boundaries.
    if (dst.pairs.some(q => q.first <= p.end && q.last >= p.start && !removed.has(q))) continue;
    const start = dst.offsets[first.start], end = dst.offsets[last.end - 1] + 1;
    if (p.first === p.last && p.start !== p.end &&
        (standsAlone(src.words[p.first].key, src.words[p.first].raw) || book?.map.has(src.words[p.first].key)) &&
        restoreWhole(p)) {
      for (const at of edits.keys()) if (at > start && at < end) edits.delete(at);
      continue;
    }
    const marks = authoredMarks(p);
    if (!marks) continue;
    const [leftMark, rightMark] = marks;
    // A damaged outer delimiter can hide a tight inner pair from the parser.
    // Account for pending removals before deciding whether both marks survive.
    const opening = out[start - 1], closing = out[end];
    if (!edits.has(start - 1) && !edits.has(end) && (leftMark === '('
      ? opening === '(' && closing === ')'
      : NAME_QUOTE.test(opening || '') && NAME_QUOTE.test(closing || ''))) continue;
    const prefix = sourcePrefix(p);
    const outPrefix = dst.words[p.start - 1];
    if (prefix && outPrefix && rawNorm(prefix.raw) === rawNorm(outPrefix.raw) &&
      /^[ 	]*$/.test(out.slice(dst.offsets[outPrefix.end - 1] + 1, start))) {
      const at = dst.offsets[outPrefix.start];
      put(at, start - at, shapePrefix(outPrefix.raw) + leftMark);
    } else if (prefix && exact && left[p.first - 1]?.[0] === p.start &&
      rawNorm(first.raw).startsWith(rawNorm(prefix.raw))) {
      const cut = rawPrefixLength(first.raw, rawNorm(prefix.raw).length);
      const at = dst.offsets[first.start], stop = dst.offsets[first.start + cut];
      if (stop !== undefined && stop > at) put(at, stop - at, shapePrefix(first.raw.slice(0, cut)) + leftMark);
      else put(start, 0, leftMark);
    } else {
      put(start, 0, leftMark);
    }
    put(end, 0, rightMark);
  }
  // The formatter may consume space after a damaged quote run. Restore only
  // an authored separator between uniquely aligned words at a repaired boundary.
  for (let i = 1; i < dst.words.length; i++) {
    const a = right[i - 1], b = right[i];
    if (!a || !b || a[1] + 1 !== b[0]) continue;
    const lo = dst.offsets[dst.words[i - 1].end - 1] + 1, hi = dst.offsets[dst.words[i].start];
    const gap = out.slice(lo, hi);
    if (isPrefixRaw(dst.words[i - 1].raw) && pairs.some(p => p.start === i && sourcePrefix(p))) continue;
    if (!/^["“”„«»]+$/u.test(gap)) continue;
    const originalGap = src.visible.slice(src.words[a[1]].end, src.words[b[0]].start);
    if (!/^["“”„«» \t]+$/u.test(originalGap)) continue;
    const space = originalGap.match(/[ \t]+/)?.[0];
    if (!space) continue;
    const changed = [...edits].filter(([at]) => at >= lo && at <= hi);
    if (changed.some(([, e]) => /^[ \t]/.test(e.value))) continue;
    if (!changed.length) {
      // A stacked run can already have been collapsed before this pass.
      // A source-aligned paired mark and matching glyph count prove the gap.
      if (!pairs.some(p => p.end === i - 1 || p.start === i) ||
          originalGap.replace(/[ \t]/g, '') !== gap) continue;
      put(lo + originalGap.indexOf(space), 0, space);
    } else {
      const owner = dst.pairs.some(q => q.first === i && q.open === lo && !removed.has(q));
      const at = owner && /^[ \t]/.test(originalGap) ? lo : hi;
      const insertion = edits.get(at);
      if (insertion) insertion.value = space + insertion.value;
      else put(at, 0, space);
    }
  }
  for (const [pos, { len, value }] of [...edits].sort((a, b) => b[0] - a[0])) {
    out = out.slice(0, pos) + value + out.slice(pos + len);
  }
  return straightVisibleQuotes(out);
}
// An unwrapping pass (including exclusions) may have already consumed the
// marks. Restore only the prefix boundary proven by the same authored token.
function restoreBarePrefixSpacing(orig, text) {
  if (orig === text || !/(?:^|[^\p{L}\p{M}])[وفبلكأ][ً-ٰٟـ]*(?:[بلك][ً-ٰٟـ]*)?[ \t]+[ء-ي]/u.test(text.replace(TAG_RE, ''))) return text;
  const src = nameMarkSpans(orig, true), dst = nameMarkSpans(text, true);
  const { left } = alignNameTokens(src.words.map(w => nameKey(w.raw)), dst.words.map(w => nameKey(w.raw)));
  for (let j = left.length - 1; j >= 0; j--) {
    const range = left[j];
    if (!range || range[1] !== range[0] + 1) continue;
    const prefix = dst.words[range[0]], stem = dst.words[range[1]], original = src.words[j].raw;
    if (!isPrefixRaw(prefix.raw) || rawNorm(original) !== rawNorm(prefix.raw + stem.raw)) continue;
    const start = dst.offsets[prefix.start], end = dst.offsets[stem.start];
    const gapStart = dst.offsets[prefix.end - 1] + 1;
    // Never consume markup, line breaks, punctuation or a surviving delimiter.
    const gap = text.slice(gapStart, end);
    if (!/^[ \t]+$/u.test(gap.replace(TAG_RE, '')) || gapStart - start !== prefix.raw.length) continue;
    const authored = original.slice(0, rawPrefixLength(original, rawNorm(prefix.raw).length));
    if (authored.replace(/ـ/g, '') !== prefix.raw.replace(/ـ/g, '')) continue;
    const tags = gap.match(TAG_RE) || [];
    text = text.slice(0, start) + authored + tags.join('') + text.slice(end);
  }
  return text;
}

function straightVisibleQuotes(text) {
  if (!/[“”„«»]/u.test(text)) return text;
  return text.replace(/\{[^}]*\}|<[^>]*>|[“”„«»]/gu, part => part.length === 1 ? '"' : part);
}
const JOIN_INNER = /^[ء-ٰٟ-ۓ ]+$/;
// Reuse source positions after a model or the line cache split an originally glued token.
function joinSplitPrefixes(orig, out, book, stats = null, kinds = null) {
  if (typeof out !== 'string' || !/["“”„«»()ـ]/.test(orig + out)) return out;
  const entries = book?.map;
  out = collapseQuoteRuns(out);
  const { masked, tags } = maskTags(out);
  const toks = [...masked.matchAll(ARW_G)];
  if (!toks.length) return keepSourceNameMarks(orig, out, book, kinds);
  const om = maskTags(orig).masked;
  const source = scanTranslator(orig);
  const origRaw = [...om.matchAll(ARW_G)].map(m => rawNorm(m[0]));
  const raw = toks.map(m => rawNorm(m[0]));
  if (origRaw.join('') !== raw.join('')) return keepSourceNameMarks(orig, out, book, kinds);
  const proven = gluedAfterPrefix(source, om);
  const at = new Map();
  let pos = 0;
  const originStart = [];
  origRaw.forEach((w, i) => { originStart[i] = pos; at.set(pos, i); pos += w.length; });
  const sourceQuoteAt = i => {
    if (i < 1 || !source.toks[i] || !isPrefixRaw(origRaw[i - 1])) return false;
    const gap = om.slice(source.toks[i - 1].b, source.toks[i].a);
    return /^[ \t]*["“”„«»]$/.test(gap) && [1, 3].includes(source.flags[i]);
  };
  const start = [];
  raw.reduce((n, k, i) => { start[i] = n; return n + k.length; }, 0);
  const marks = [...masked.matchAll(/["“”„«»]/g)];
  const opening = new Map();
  for (let i = 1; i < marks.length; i += 2) opening.set(marks[i - 1].index, marks[i].index);
  const edits = [];
  let repairs = 0;
  // The normal unwrapping pass may already have removed a fabricated quote, leaving only its tatweel.
  for (let i = 0; i < toks.length; i++) {
    const token = toks[i];
    if (!token[0].includes('ـ')) continue;
    const src = at.get(start[i]);
    if (src === undefined || source.flags[src] !== 0 || origRaw[src] !== raw[i]) continue;
    const original = om.slice(source.toks[src].a, source.toks[src].b);
    if (entries?.has(bookKey(raw[i])) && !needsSourceNameMark(raw[i], book)) continue;
    for (const n of [1, 2]) {
      const prefix = raw[i].slice(0, n);
      const key = bookKey(raw[i].slice(n));
      if (!isPrefixRaw(prefix)) continue;
      const e = entries?.get(key);
      if (e?.kind === 'entity' || !(prefix === 'أ' || e?.ambig || NO_BARE.has(key))) continue;
      const len = rawPrefixLength(token[0], n);
      const pre = token[0].slice(0, len);
      if (!pre.includes('ـ')) continue;
      const authoredPre = original.slice(0, rawPrefixLength(original, n));
      if (authoredPre !== pre && authoredPre.replace(/ـ/g, '') === pre.replace(/ـ/g, '')) {
        edits.push([token.index, token.index + len, authoredPre]); repairs++;
      }
      break;
    }
  }
  for (let i = 0; i < toks.length - 1; i++) {
    const P = toks[i], N = toks[i + 1];
    if (!isPrefixRaw(P[0])) continue;
    const pEnd = P.index + P[0].length;
    const gap = masked.slice(pEnd, N.index);
    const before = P.index - 1;
    const ownQuote = /^[ 	]*["“”„«»]$/.test(gap) && opening.has(N.index - 1);
    const sharedQuote = /^[ 	]+$/.test(gap) && opening.has(before);
    if (!ownQuote && !sharedQuote) continue;
    const open = ownQuote ? N.index - 1 : before;
    const close = opening.get(open);
    if (close < N.index) continue;
    const inner = masked.slice(N.index, close).replace(/[.,،؛…!؟?:\s]+$/, '');
    if (!JOIN_INNER.test(inner) || (inner.match(TOKEN_RE) || []).length > 3) continue;
    const key = bookKey(inner);
    const e = entries?.get(key);
    const src = at.get(start[i]);
    if (src === undefined) continue;
    const rawWhole = raw[i] + raw[i + 1];
    const wholeKey = bookKey(raw[i] + inner);
    const full = entries?.get(wholeKey);
    const glued = origRaw[src] === rawWhole && !at.has(start[i + 1]);
    const sourceQuote = at.get(start[i + 1]) === src + 1 && sourceQuoteAt(src + 1);
    const explicit = proven.has(start[i + 1]) || sourceQuote;
    const marked = glued && (source.flags[src] === 1 || source.flags[src] === 2 ||
      (source.flags[src] === 3 && inner.includes(' ')));
    const protectedName = needsSourceNameMark(inner, book);
    const originalMadda = glued && maddaSplit(origRaw[src]) === raw[i].length &&
      origRaw[src].slice(raw[i].length) === rawNorm(inner);
    const blockedShape = !explicit && (full || standsAlone(bookKey(rawWhole), rawWhole) || (raw[i] === 'أ' && !marked));
    if (glued && marked && blockedShape && !inner.includes(' ') && source.pairs.has(src)) {
      const [left, right] = source.pairs.get(src);
      const word = source.toks[src];
      const tail = masked.slice(N.index + inner.length, close);
      edits.push([sharedQuote ? before : P.index, close + 1, left + om.slice(word.a, word.b) + tail + right]);
      repairs++;
      continue;
    }
    if (glued && !marked && !originalMadda && (protectedName || blockedShape)) {
      // A generated/cached split cannot grant permission at an originally bare position.
      if (!inner.includes(' ')) {
        const origWord = om.slice(source.toks[src].a, source.toks[src].b);
        const tail = masked.slice(N.index + inner.length, close);
        const restore = full?.kind === 'person' && !full.ambig && !needsSourceNameMark(raw[i] + inner, book)
          ? '"' + origWord + '"' : origWord;
        edits.push([sharedQuote ? before : P.index, close + 1, restore + tail]);
        repairs++;
      }
      continue;
    }
    if (blockedShape || (protectedName && !marked && !explicit && !originalMadda) || e?.kind === 'entity') continue;
    if (!explicit && !glued) continue;
    if (!sourceQuote && e?.kind !== 'person') continue;
    const newP = shapePrefix(P[0]);
    const from = sharedQuote ? before : P.index;
    const shape = newP + masked[open];
    const editStart = edits.length;
    if (masked.slice(from, N.index) !== shape) edits.push([from, N.index, shape]);
    for (let j = i + 1; j < toks.length && toks[j].index < close; j++) {
      const mergedFirst = j === i + 1 && glued;
      const authoredIndex = mergedFirst ? src : at.get(start[j]);
      if (authoredIndex === undefined) continue;
      const w = source.toks[authoredIndex];
      const original = om.slice(w.a, w.b);
      const stem = mergedFirst ? original.slice(rawPrefixLength(original, raw[i].length)) : original;
      const actual = toks[j][0];
      if (stem !== actual && stem.includes('ـ') && stem.replace(/ـ/g, '') === actual.replace(/ـ/g, '')) {
        edits.push([toks[j].index, toks[j].index + actual.length, stem]);
      }
    }
    if (edits.length !== editStart) repairs++;
  }
  if (!edits.length) return keepSourceNameMarks(orig, out, book, kinds);
  let res = masked;
  for (const [a, b, value] of edits.sort((x, y) => y[0] - x[0])) res = res.slice(0, a) + value + res.slice(b);
  if (stats) stats.split += repairs;
  return keepSourceNameMarks(orig, unmaskTags(res, tags), book, kinds);
}
const MADDA_NAMES = new Set('آنا آمي آبي آلي آدم آليس آلان آشر آيا آري آدي آرن آلف آلا'.split(' '));
const MADDA_PRE = /^(?:[وف][بلك]?|[بلك])$/;
function maddaSplit(rawTok) {
  const t = rawTok.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
  if (MADDA_NAMES.has(t)) return 0;
  for (let n = 1; n <= 2 && n < t.length; n++) {
    if (MADDA_PRE.test(t.slice(0, n)) && MADDA_NAMES.has(t.slice(n))) return n;
  }
  return -1;
}
function wrapMaddaNames(orig, out, stats = null) {
  if (!/\u0622/.test(orig)) return out;
  const o = scanTranslator(orig);
  const om = maskTags(orig).masked;
  const hits = [];
  let pos = 0;
  [...om.matchAll(ARW_G)].forEach((m, j) => {
    const start = pos;
    pos += o.toks[j].k.length;
    if (!m[0].includes('\u0622')) return;
    if (o.flags[j] !== 0 && o.flags[j] !== 4) return;
    const n = maddaSplit(m[0]);
    if (n < 0) return;
    hits.push({ ls: start + n, le: start + o.toks[j].k.length, n });
  });
  if (!hits.length) return out;
  const { masked, tags } = maskTags(out);
  const ftoks = [...masked.matchAll(ARW_G)];
  if (ftoks.map(m => nameKey(m[0])).join('') !== o.toks.map(t => t.k).join('')) return out;
  const posOf = [];
  for (const m of ftoks) {
    for (let c = 0; c < m[0].length; c++) if (!DIACRITIC_CHAR.test(m[0][c])) posOf.push(m.index + c);
  }
  let res = masked;
  for (const h of hits.sort((a, b) => b.ls - a.ls)) {
    if (h.le <= h.ls || h.le > posOf.length) continue;
    const a = posOf[h.ls];
    let b = posOf[h.le - 1] + 1;
    while (b < res.length && DIACRITIC_CHAR.test(res[b])) b++;
    const before = res[a - 1] || '', after = res[b] || '';
    if (before === '"' || before === '(' || after === '"' || after === ')') continue;
    const ps = h.n > 0 ? posOf[h.ls - h.n] : -1;
    if (ps >= 0 && !/[\p{L}\p{N}]/u.test(res[ps - 1] || '')) {
      // The prefix stays outside the quotes, joined to the opening quote.
      res = res.slice(0, ps) + shapePrefix(res.slice(ps, a)) + '"' + res.slice(a, b) + '"' + res.slice(b);
      if (stats) stats.split++;
      continue;
    }
    res = res.slice(0, a) + (/[\p{L}\p{N}]/u.test(before) ? ' ' : '') + '"' + res.slice(a, b) + '"' + res.slice(b);
  }
  return unmaskTags(res, tags);
}
function collectNameCandidatesT(texts, eligible, flagsArr, max = 300, book = null) {
  const seen = new Map();
  for (const want of [[1, 2]]) {
    texts.forEach((t, i) => {
      const fl = flagsArr[i];
      if (!eligible[i] || !fl) return;
      const { masked } = maskTags(t);
      [...masked.matchAll(ARW_G)].forEach((m, j) => {
        if (!want.includes(fl[j])) return;
        const w = m[0], k = nameKey(w);
        if (k.length < NAME_MIN_LEN || KNOWN_MARK_ENTITIES.has(k) || SOURCE_MARK_HARD.has(k) || seen.has(k)) return;
        if (book && book.lookup(w, fl.rawAlef?.has(j))) return;
        const ex = masked.replace(PH_RE, '').replace(/["()]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
        seen.set(k, { w, ex });
      });
    });
  }
  return [...seen.values()].slice(0, max);
}
function propagateNamesT(texts, eligible, kinds, book, flagsArr) {
  if (!book) return texts;
  const allowUnwrap = book.complete !== false;
  const tw = new Set();
  texts.forEach((t, i) => {
    const fl = flagsArr[i];
    if (!eligible[i] || !fl) return;
    [...maskTags(t).masked.matchAll(ARW_G)].forEach((m, j) => { if (fl[j] === 1 || fl[j] === 2) tw.add(nameKey(m[0])); });
  });
  return texts.map((t, i) => {
    if (!eligible[i]) return t;
    const fl = flagsArr[i];
    const { masked, tags } = maskTags(t);
    let idx = 0;
    const updated = masked.replace(AR_TOKEN, (all, q, p, bare, offset) => {
      const inner = bare != null ? bare : (q != null ? q : p);
      const start = idx;
      idx += (inner.match(ARW_G) || []).length;
      const word = bare || ((q != null && ONE_WORD.test(q)) ? q : (p != null && ONE_WORD.test(p)) ? p : null);
      if (!word || book.lookup(word)) return all;
      if (bare != null && /[«“„]/.test(masked[offset - 1] || '') && /[»”]/.test(masked[offset + all.length] || '')) return all;
      const k = nameKey(word);
      const excl = HARD.has(k) || needsSourceNameMark(word, book);
      const kind = kinds.get(k);
      const f = fl ? fl[start] : -1;
      const wordLevel = f >= 0 && !excl && k.length >= NAME_MIN_LEN && tw.has(k);
      let t2;
      if (f === 1 || f === 2) t2 = sourceWordMark(f, k, kind);
      else if (wordLevel && kind === 'person') t2 = 'q';
      else if (wordLevel && kind === 'entity') t2 = 'p';
      else if (f === 0 && (allowUnwrap || (excl && !fl?.innerMarks?.has(start + ':' + start)))) t2 = null;
      else return all;
      return t2 === null ? word : (t2 === 'q' ? '"' + word + '"' : '(' + word + ')');
    });
    return unmaskTags(updated, tags);
  });
}
const CLASSIFY_BATCH = 80;
const CLASSIFY_CONC = 3;
async function classifyNames(cands, keysArray, modelName, deps) {
  const out = new Map();
  if (!cands || !cands.length) return out;
  const { axios, delay, acquireKey, deadKeys, keyCooldowns, cooldownForStatus, isGeminiAuthFailure,
    normalizeGeminiModelId, SAFETY_SETTINGS_OFF, DEFAULT_GEMINI_API_URL, GEMINI_CLIENT_HEADER,
    MAX_AI_RESPONSE_BYTES, httpAgent, httpsAgent } = deps;
  const model = normalizeGeminiModelId(modelName || 'gemini-3.1-flash-lite');
  const parts = [];
  const batch = deps.mistralText ? deps.mistralClassifyBatch : CLASSIFY_BATCH;
  const workers = deps.mistralText ? deps.mistralClassifyWorkers : CLASSIFY_CONC;
  for (let i = 0; i < cands.length; i += batch) parts.push(cands.slice(i, i + batch));
  let nextPart = 0, noKeys = false;
  const tCls = Date.now();
  let okParts = 0;
  const runPart = async part => {
    const prompt = `You will receive a JSON array of Arabic words taken from the subtitles of a film or TV episode: [{"w": "<word>", "ex": "<a line where it appears>"}].
Each word was marked as a possible proper name. Classify each word by how it is used in its line:
- "person": the name of a person, a character, an animal character or a nickname.
- "entity": a city, country, region, place, building, company, brand, institution, organization, school, team, dish, food product or product name.
- "none": not a proper name at all (a common word, a sound cue, an adjective, etc.).
Return ONLY a JSON array: [{"w": "<same word>", "k": "person" | "entity" | "none"}] with one object per input word. No explanations.

Words:
${JSON.stringify(part)}`;
    const expected = new Set(part.map(x => nameKey(x.w)));
    function acceptLabels(arr) {
      if (!Array.isArray(arr)) return false;
      for (const it of arr) {
        if (!it || typeof it.w !== 'string' || !['person', 'entity', 'none'].includes(it.k)) continue;
        const word = nameKey(it.w);
        if (expected.has(word)) out.set(word, it.k);
      }
      return [...expected].every(word => out.has(word));
    }
    if (deps.mistralText) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await deps.mistralText(prompt, { temperature: 0, expectedOutputTokens: Math.max(256, part.length * 24) });
        if (r.status === 'too_large') {
          if (part.length <= 1) return false;
          const mid = Math.ceil(part.length / 2);
          const a = await runPart(part.slice(0, mid));
          const b = await runPart(part.slice(mid));
          return a && b;
        }
        if (r.status === 'no_keys') { noKeys = true; return false; }
        if (r.status === 'config_error' || r.status === 'api_exhausted') return false;
        if (r.status !== 'ok') continue;
        try {
          const arr = JSON.parse(r.text.replace(/```json|```/g, '').trim());
          if (acceptLabels(arr)) {
            console.log(`[Mistral Classify ✅] ${part.length} names | ...${r.keySuffix}`);
            return true;
          }
        } catch {}
      }
      return false;
    }
    let partOk = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const activeKey = await acquireKey(keysArray);
      if (!activeKey) { noKeys = true; return; }
      const cleanKey = String(activeKey).trim();
      try {
        const r = await axios.post(`${DEFAULT_GEMINI_API_URL}/models/${model}:generateContent`, {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
          safetySettings: SAFETY_SETTINGS_OFF
        }, {
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey, 'x-goog-api-client': GEMINI_CLIENT_HEADER },
          timeout: 60000, httpAgent, httpsAgent, maxContentLength: MAX_AI_RESPONSE_BYTES
        });
        const txt = (r.data?.candidates?.[0]?.content?.parts || []).map(p => p?.text || '').join('');
        const arr = JSON.parse(txt.replace(/```json|```/g, '').trim());
        if (!acceptLabels(arr)) continue;
        partOk = true;
        break;
      } catch (e) {
        const status = e.response?.status || 0;
        if (isGeminiAuthFailure(e)) { deadKeys.add(activeKey); continue; }
        if (status) keyCooldowns.set(activeKey, Date.now() + cooldownForStatus(status));
        if (attempt < 2) await delay(1500 + Math.random() * 1500);
      }
    }
    if (partOk) okParts++;
    else console.log(`\u200F[تصنيف الأسماء ⚠] دفعة فشلت (${part.length} كلمة)`);
  };
  await Promise.all(Array.from({ length: Math.min(workers, parts.length) }, async () => {
    while (!noKeys && nextPart < parts.length) {
      const part = parts[nextPart++];
      const ok = await runPart(part);
      if (deps.mistralText && ok) okParts++;
    }
  }));
  out.complete = okParts === parts.length;
  console.log(`\u200F[تصنيف الأسماء 🏷] كلمات=${cands.length} | دفعات=${parts.length} | نجحت=${okParts} | فشلت=${parts.length - okParts} | الزمن=${((Date.now() - tCls) / 1000).toFixed(1)} ثانية`);
  return out;
}

// User-defined word replacements.
const DIAC_STRIP = /[ً-ٰٟـ]/g;
const OPTIONAL_DIACRITICS = '[\\u064B-\\u065F\\u0670\\u0640]*';
const LETTER_CLASS = {
  'ا': '[اأإآٱ]', 'أ': '[اأإآٱ]', 'إ': '[اأإآٱ]', 'آ': '[اأإآٱ]', 'ٱ': '[اأإآٱ]',
  'ى': '[ىي]', 'ي': '[يى]', 'ة': '[ةه]', 'ه': '[هة]'
};
const escapeChar = ch => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordPattern = w => [...w].map(ch => (LETTER_CLASS[ch] || escapeChar(ch)) + OPTIONAL_DIACRITICS).join('');
const clean = s => String(s == null ? '' : s).replace(DIAC_STRIP, '').replace(/\s+/g, ' ').trim();

const wordGap = '(?:[ \\t]+|[ \\t\\u200e\\u200f]*(?:\\r?\\n|\\\\[Nn])[ \\t\\u200e\\u200f]*)';

function compileRule(from, to) {
  const f = clean(from);
  const t = clean(to);
  if (!f || !t) return null;
  const body = f.split(' ').map(wordPattern).join(wordGap);
  const left = '(?<![' + AR + '])';
  const right = '(?![' + AR + '])';
  const patterns = [{ re: new RegExp(left + '([وف]?[بكل]?)' + body + right, 'gu'), fn: (m, pre) => pre + t }];
  if (f.startsWith('ال') && f.length > 4) {
    const rest = f.slice(2).split(' ').map(wordPattern).join(wordGap);
    const lamLam = t.startsWith('ال') && t.length > 4 ? 'لل' + t.slice(2) : 'ل' + t;
    patterns.push({ re: new RegExp(left + '([وف]?)لل' + rest + right, 'gu'), fn: (m, pre) => pre + lamLam });
  }
  return patterns;
}

const compiled = new Map();
function compiledFor(rule) {
  const key = rule[0] + '\u0001' + rule[1];
  if (!compiled.has(key)) compiled.set(key, compileRule(rule[0], rule[1]));
  return compiled.get(key);
}

function applyReplaceRules(text, rules) {
  if (typeof text !== 'string' || !Array.isArray(rules) || !rules.length) return text;
  let out = text;
  for (const rule of rules) {
    if (!Array.isArray(rule) || typeof rule[0] !== 'string' || typeof rule[1] !== 'string') continue;
    const patterns = compiledFor(rule);
    if (!patterns) continue;
    for (const p of patterns) out = out.replace(p.re, p.fn);
  }
  return out;
}

// /best receives an exact name span, rather than generating candidate splits.
const evidenceFunctionWords = new Set(EXCLUDE_EXTRA_RAW.split(/\s+/).map(rawNorm));
function acceptsNamePrefix(prefix, word, before, after) {
  const bare = rawNorm(prefix);
  if (!(PRE_OK.test(bare) || bare === 'أ') || !/^[وفبلكأ]/u.test(prefix)) return false;
  const firstWord = word.split(/\s/u)[0];
  const raw = rawNorm(word), key = bookKey(word);
  if (evidenceFunctionWords.has(raw) || FUNC_RAW.has(raw) || NEVER.has(key) || TANWEEN_OR_END_SHADDA_YA.test(word)) return false;
  if (needsSourceNameMark(word) && nameGuardAmbiguousContext(before, after, key)) return false;
  const combined = prefix + firstWord;
  if (standsAlone(bookKey(combined), combined) || evidenceFunctionWords.has(rawNorm(combined))) return false;
  if (bare.length === 2) {
    const inner = combined.slice(rawPrefixLength(prefix, 1));
    if (standsAlone(bookKey(inner), inner) || evidenceFunctionWords.has(rawNorm(inner))) return false;
  }
  return true;
}

// Read-only name policy for the additive AI guard; ARA's book and source flags
// retain their own author-mark policy, including its interrogative-alef rule.
const AI_NAME_HARD = new Set(EXCLUDE_EXTRA_RAW.split(/\s+/).map(bookKey));
function nameGuardForms(raw) {
  const key = bookKey(raw);
  if (!key) return [];
  const [first, ...rest] = key.split(' ');
  const firstRaw = raw.match(TOKEN_RE)?.[0] || '';
  const out = [{ key, offset: 0, glue: '' }];
  for (const sp of splits(first).slice(1)) {
    if (sp.elided || standsAlone(first, firstRaw) ||
        (sp.n > 1 && standsAlone(first.slice(1), firstRaw.slice(rawPrefixLength(firstRaw, 1))))) continue;
    const base = [sp.base, ...rest].join(' '), len = base.replace(/ /g, '').length;
    if (len < 3 || (len === 3 && !SHORT_PRE_ALWAYS.has(sp.pre) &&
        !(SHORT_PRE_UNAMBIG.has(sp.pre) && !NO_BARE.has(base)))) continue;
    const offset = rawPrefixLength(firstRaw, sp.n);
    const prefix = firstRaw.slice(0, offset);
    const shaped = shapePrefix(prefix);
    // Add only the missing kashida; the guard is not allowed to delete existing glyphs.
    out.push({ key: base, offset, glue: shaped === prefix + 'ـ' ? 'ـ' : '' });
  }
  if (firstRaw[0] === 'أ' && first.length >= 5 && !standsAlone(first, firstRaw) &&
      !FUNC_RAW.has(rawNorm(firstRaw).slice(1))) {
    out.push({ key: [first.slice(1), ...rest].join(' '), offset: rawPrefixLength(firstRaw, 1),
      glue: '', interrogative: true });
  }
  return out.map(f => ({ ...f,
    blocked: AI_NAME_HARD.has(f.key) || NEVER.has(f.key) || FUNC_RAW.has(rawNorm(raw.slice(f.offset))) ||
      TANWEEN_OR_END_SHADDA_YA.test(raw.slice(f.offset)),
    ambiguous: needsSourceNameMark(raw.slice(f.offset)),
    entity: KNOWN_SET.has(f.key) || ENTITY_HEADS.has(f.key.split(' ')[0])
  }));
}

function nameGuardAmbiguousContext(before, after, key) {
  const prev = (before.match(new RegExp(TOKEN_RE.source + '[ \t]+$'))?.[0] || '').trim();
  const next = (after.match(new RegExp('^[ \t]+' + TOKEN_RE.source))?.[0] || '').trim();
  const p = bookKey(prev), n = bookKey(next);
  if (VOC.has(p)) return false;
  return CTX_BEFORE_AMBIG.has(p) || CTX_BEFORE_AMBIG.has(p.replace(/^ال/, '')) ||
    CTX_AFTER_AMBIG.has(n) || (key === 'سام' && /^(?:ال)?(?:غاز|سايل|سائل)$/.test(p));
}

module.exports = {
  acceptsNamePrefix, nameGuardForms, nameMarkSpans, nameGuardAmbiguousContext,
  applyPins, applyNameExclusions, keepSplitEntity, keepSplitPerson, buildNameBook, applyNameBook, makeBook, bookKey, EXCLUDE_RAW, describeBook,
  updateSeriesMemory, mergeSeriesMemory, seriesInfoFromTarget, mergeSeriesNames,
  applyReplaceRules,
  collapseQuoteRuns, finishWholeDialogue, straightVisibleQuotes, restoreBarePrefixSpacing, fixMarks, propagateNames, collectNameCandidates, classifyNames, nameKey, tidyQuotes, tidyParens, TRANSLATOR_MODE, translatorFlags, splitGluedPrefixes, joinSplitPrefixes, wrapMaddaNames, collectNameCandidatesT, propagateNamesT
};
