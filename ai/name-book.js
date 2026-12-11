'use strict';
const AR = '\\u0621-\\u065F\\u0670-\\u06D3';
const TOKEN_RE = new RegExp('[' + AR + ']+', 'g');
const INNER_OK = new RegExp('^[' + AR + ' ]+$');
const AR_ONLY = new RegExp('^[' + AR + ' ]+$');
const SPAN_RE = /"([^"\n]*)"|\(([^()\n]*(?:\n(?![ \t]*[-–—])[^()\n]*)*)\)/g;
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
      if (ALWAYS_AMBIG.has(k)) continue;
      const own = cur.own !== undefined ? cur.own : cur.ambig;
      let amb = (a + (own ? 1 : 0)) * 2 >= n + 1;
      if (!amb && own && n < MEM_LOWER_MIN_EPS) amb = true;
      if (amb !== cur.ambig) {
        map.set(k, { ...cur, ambig: amb, own });
        if (amb) st.raised++; else st.lowered++;
      }
    } else {
      if (NO_BARE.has(k) || k.split(' ').length > 3) continue;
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
    if (pre.endsWith('ل') && base[0] === 'ل') out.push({ n, pre, base: 'ا' + base });
  }
  return out;
}
function makeBook(map) {
  let strong = new Set();
  function lookupKeys(keys, marked) {
    const rest = keys.slice(1);
    for (const sp of splits(keys[0])) {
      const key = [sp.base, ...rest].join(' ');
      const e = map.get(key);
      if (!e) continue;
      if (sp.n && !marked) {
        if (DENY_COMBINED.has(keys[0])) continue;
        const len = key.replace(/ /g, '').length;
        if (len < 3) continue;
        if (len === 3) {
          const okShort = SHORT_PRE_ALWAYS.has(sp.pre) || (!e.ambig && SHORT_PRE_UNAMBIG.has(sp.pre));
          if (!okShort) continue;
        }
      }
      return { key, e, pre: sp.pre };
    }
    return null;
  }
  function findMatches(s) {
    const prot = [];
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
          const r = lookupKeys(toks.slice(i, i + n).map(x => x.k), marked);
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
          hit = { a: toks[i].a, b: toks[i + n - 1].b, n, key: r.key, e: r.e, marked, voc, badCtx };
        }
      }
      if (hit) { out.push(hit); i += hit.n; } else i++;
    }
    return out;
  }
  function prepare(text) {
    const { masked, tags } = maskTags(text);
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
  const allowedOld = m => !m.badCtx && (!m.e.ambig || m.marked || m.voc || strong.has(m.key));
  const allowedNew = (m, fl, i0, i1, allowUnwrap) => {
    if (m.badCtx) return false;
    if (!m.e.ambig && !NO_BARE.has(m.key)) return true;
    if (fl && i0 >= 0 && i1 >= i0) {
      let unknown = false;
      for (let j = i0; j <= i1; j++) {
        const f = fl[j];
        if (f > 0) return true;
        if (!(f === 0)) unknown = true;
      }
      if (!unknown) return allowUnwrap ? false : m.marked;
    }
    return m.marked;
  };
  function apply(text, fl = null, allowUnwrap = true) {
    const { s, tags } = prepare(String(text));
    const runs = TRANSLATOR_MODE && fl ? [...s.matchAll(TOKEN_RE)].map(r => [r.index, r.index + r[0].length]) : null;
    const idxAt = pos => (runs ? runs.findIndex(r => pos >= r[0] && pos < r[1]) : -1);
    let out = '', pos = 0;
    for (const m of findMatches(s)) {
      if (!(TRANSLATOR_MODE ? allowedNew(m, fl, idxAt(m.a), idxAt(m.b - 1), allowUnwrap) : allowedOld(m))) continue;
      out += s.slice(pos, m.a) + wrap(s.slice(m.a, m.b).replace(MARK_RE, ''), m.e.kind);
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
  const lookup = phrase => {
    const toks = String(phrase).match(TOKEN_RE);
    if (!toks || toks.length > 3) return null;
    const r = lookupKeys(toks.map(bookKey), true);
    return r && r.e;
  };
  return { map, lookup, apply, prime, size: map.size, complete: true, get strong() { return strong; } };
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
function applyNameBook(texts, eligible, book, flagsArr = null) {
  if (!book || !book.size) return texts;
  if (!TRANSLATOR_MODE) book.prime(texts, eligible);
  const allowUnwrap = book.complete !== false;
  return texts.map((t, i) => (eligible[i] ? book.apply(t, flagsArr ? flagsArr[i] : null, allowUnwrap) : t));
}
// Work in the visible text, but apply edits at the original positions so ASS and HTML tags survive.
function nameMarkSpans(text) {
  const offsets = [];
  let visible = '';
  for (const part of text.matchAll(/\{[^}]*\}|<[^>]*>|([^<{]+|[<{])/g)) {
    if (part[1] == null) continue;
    visible += part[0];
    for (let i = 0; i < part[0].length; i++) offsets.push(part.index + i);
  }
  const words = [...visible.matchAll(TOKEN_RE)].map(m => ({
    key: bookKey(m[0]), raw: m[0], start: m.index, end: m.index + m[0].length
  }));
  const pairs = [], parens = [];
  let quote = -1;
  function pair(open, close, left, right) {
    const inside = visible.slice(open + 1, close);
    if (!/^[\u0621-\u065F\u0670-\u06D3\s"'“”«»().،؛!؟…:,\u200e\u200f]+$/u.test(inside.replace(/\\[Nn]/g, ' '))) return;
    const first = words.findIndex(w => w.start > open && w.end <= close);
    if (first < 0) return;
    let last = first;
    while (last + 1 < words.length && words[last + 1].end <= close) last++;
    pairs.push({ open: offsets[open], close: offsets[close], left, right, first, last });
  }
  for (let i = 0; i < visible.length; i++) {
    const ch = visible[i];
    if (/["“”„«»]/u.test(ch)) {
      if (quote < 0) quote = i;
      else { pair(quote, i, visible[quote], ch); quote = -1; }
    } else if (ch === '(') parens.push(i);
    else if (ch === ')' && parens.length) pair(parens.pop(), i, '(', ')');
  }
  return { visible, words, pairs, offsets };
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
      book.map.set(k, { kind, ambig: false, pinned: true });
      if (!k.includes(' ')) {
        if (k.startsWith('ال')) { if (k.length - 2 >= 3) variants.push([k.slice(2), kind]); }
        else variants.push(['ال' + k, kind]);
      }
    }
  }
  for (const [vk, kind] of variants) {
    const ex = book.map.get(vk);
    if (ex && ex.pinned) continue;
    book.map.set(vk, { kind, ambig: false, pinned: true });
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
function fixMarks(text, q = null) {
  const { masked, tags } = maskTags(text);
  let lines = masked.split('\n');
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
const AR_TOKEN = /"([^"\n]*)"|\(([^()\n]*(?:\n(?![ \t]*[-–—])[^()\n]*)*)\)|([\u0621-\u065F\u0670-\u06D3]+)/g;
const ONE_WORD = /^[\u0621-\u065F\u0670-\u06D3]+$/;
const nameKey = w => String(w).replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا');
const KNOWN_MARK_ENTITIES = new Set(KNOWN_ENTITIES_RAW.split(/\s+/).filter(Boolean).map(nameKey));
const FALLBACK_NO_BARE = new Set(
  'الله الرب على إلى الى حتى متى لدى سوى عدا سعيد نور امل حياة سلام جميل غالي عزيز حبيب كريم صالح رحمة خير فرح ورد'
    .split(/\s+/).map(nameKey));
const HARD = new Set(EXCLUDE_RAW.split(/\s+/).filter(Boolean).map(nameKey));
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
const QCH = '["\\u201C\\u201D\\u00AB\\u00BB]';
const T_SPAN = new RegExp('(?<![\\p{L}\\p{N}])' + QCH + '(' + ARP + ')[.,\\u060C\\u061B\\u2026!\\u061F?:]{0,3}' + QCH + '(?![\\p{L}\\p{N}])|\\((' + ARP + ')\\)|\\)(' + ARP + ')\\(', 'gu');
function scanTranslator(text) {
  const { masked } = maskTags(text);
  const toks = [...masked.matchAll(ARW_G)].map(m => ({ k: nameKey(m[0]), a: m.index, b: m.index + m[0].length }));
  const flags = new Array(toks.length).fill(0);
  for (const m of masked.matchAll(T_SPAN)) {
    const a = m.index, b = a + m[0].length;
    const inside = [];
    toks.forEach((t, j) => { if (t.a >= a && t.b <= b) inside.push(j); });
    if (!inside.length) continue;
    const code = inside.length > 1 ? 3 : (m[1] != null ? 1 : 2);
    inside.forEach(j => { flags[j] = code; });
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
  return { toks, flags };
}
function translatorFlags(orig, fin) {
  const o = scanTranslator(orig);
  const ft = [...maskTags(fin).masked.matchAll(ARW_G)].map(m => nameKey(m[0]));
  if (o.toks.length === ft.length) return o.flags.map((f, j) => (o.toks[j].k === ft[j] ? f : -1));
  if (o.toks.map(t => t.k).join('') !== ft.join('')) return null;
  let pos = 0;
  const spans = o.toks.map(t => { const a = pos; pos += t.k.length; return [a, pos]; });
  pos = 0;
  return ft.map(k => {
    const a = pos, b = pos + k.length; pos = b;
    let f = 0;
    spans.forEach(([x, y], j) => { if (x < b && y > a) f = Math.max(f, o.flags[j]); });
    return f;
  });
}
const PRE_ONLY = /^(?:[وف][بلك]?|[بلك])$/;
const DIACRITIC_CHAR = /[\u064B-\u065F\u0670\u0640]/;
function splitGluedPrefixes(orig, fin) {
  const o = scanTranslator(orig);
  const { masked, tags } = maskTags(fin);
  const ftoks = [...masked.matchAll(ARW_G)];
  if (o.toks.length === ftoks.length) return fin;
  if (o.toks.map(t => t.k).join('') !== ftoks.map(m => nameKey(m[0])).join('')) return fin;
  const om = maskTags(orig).masked;
  const need = new Set();
  let pos = 0;
  o.toks.forEach((t, j) => {
    if (j > 0 && o.flags[j] >= 1 && o.flags[j] <= 3 && PRE_ONLY.test(o.toks[j - 1].k) && /^["(\u201C\u00AB]$/.test(om.slice(o.toks[j - 1].b, t.a))) need.add(pos);
    pos += t.k.length;
  });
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
const MADDA_NAMES = new Set('آنا آني آمي آبي آلي آدم آليس آلان آشر آيا آري آدي آرن آلف آلا'.split(' '));
const MADDA_PRE = /^(?:[وف][بلك]?|[بلك])$/;
function maddaSplit(rawTok) {
  const t = rawTok.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
  if (MADDA_NAMES.has(t)) return 0;
  for (let n = 1; n <= 2 && n < t.length; n++) {
    if (MADDA_PRE.test(t.slice(0, n)) && MADDA_NAMES.has(t.slice(n))) return n;
  }
  return -1;
}
function wrapMaddaNames(orig, out) {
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
    const nameRaw = m[0].replace(/[\u064B-\u065F\u0670\u0640]/g, '').slice(n);
    hits.push({ ls: start + n, le: start + o.toks[j].k.length, nameRaw });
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
    res = res.slice(0, a) + (/[\p{L}\p{N}]/u.test(before) ? ' ' : '') + '"' + h.nameRaw + '"' + res.slice(b);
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
        if (k.length < NAME_MIN_LEN || KNOWN_MARK_ENTITIES.has(k) || HARD.has(k) || seen.has(k)) return;
        if (book && book.lookup(w)) return;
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
    const updated = masked.replace(AR_TOKEN, (all, q, p, bare) => {
      const inner = bare != null ? bare : (q != null ? q : p);
      const start = idx;
      idx += (inner.match(ARW_G) || []).length;
      const word = bare || ((q != null && ONE_WORD.test(q)) ? q : (p != null && ONE_WORD.test(p)) ? p : null);
      if (!word || book.lookup(word)) return all;
      const k = nameKey(word);
      const excl = HARD.has(k);
      const kind = kinds.get(k);
      const f = fl ? fl[start] : -1;
      const wordLevel = !excl && k.length >= NAME_MIN_LEN && tw.has(k);
      let t2;
      if (wordLevel && kind === 'person') t2 = 'q';
      else if (wordLevel && kind === 'entity') t2 = 'p';
      else if (f === 1) t2 = 'q';
      else if (f === 2) t2 = (excl || kind === 'person') ? 'q' : 'p';
      else if (f === 0 && allowUnwrap) t2 = null;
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

// Format only proven person-name prefixes; do not change dictionary recognition.
function isolateNamePrefixes(original, corrected, book, blocked = new Set()) {
  if (!book?.map || !corrected || !original) return corrected;
  const prefixes = ['وب', 'ول', 'وك', 'فب', 'فل', 'فك', 'و', 'ب', 'ل', 'ك', 'ف', 'س', 'ت', 'ن', 'ي', 'أ', 'إ', 'ا'];
  const ordinary = new Set(['و', 'ب', 'ل', 'ك', 'ف', 'وب', 'ول', 'وك', 'فب', 'فل', 'فك']);
  const wholeProtected = w => DENY_COMBINED.has(bookKey(w)) || NO_BARE.has(bookKey(w)) ||
    FUNC_RAW.has(rawNorm(w)) || /^(?:باري|الآن|والآن|فالآن)$/u.test(rawNorm(w));
  const scan = text => {
    const p = nameMarkSpans(String(text).replace(/\\[Nn]/g, '\n'));
    let pos = 0;
    const letters = [];
    for (const w of p.words) {
      w.lo = pos;
      for (let i = w.start; i < w.end; i++) {
        if (DIACRITIC_CHAR.test(p.visible[i])) continue;
        letters.push(i); pos++;
      }
      w.hi = pos;
    }
    const key = p.words.map(w => w.key).join('');
    return { ...p, letters, key };
  };
  // Source offsets are not edited. Corrector passes LF-normalized drafts.
  if (/\\[Nn]/.test(corrected)) return corrected;
  const src = scan(original), dst = scan(corrected);
  // Leave possible nested whole-dialogue cues to the separate voice-over task.
  if (/^\s*["“”„«»]/u.test(src.visible) && /["“”„«»][.!؟?،؛…\s]*$/u.test(src.visible) &&
      ((src.visible.match(/["“”„«»]/gu)||[]).length>2 || /[()]/.test(src.visible))) return corrected;
  if (src.key !== dst.key || src.key.length !== src.letters.length || dst.key.length !== dst.letters.length) return corrected;
  const explicit = (p, i, j) => p.pairs.some(q => q.first === i && q.last === j);
  const edits = [];
  for (let i = 0; i < src.words.length; i++) {
    const first = src.words[i];
    const raw = rawNorm(first.raw);
    if (TANWEEN_OR_END_SHADDA_YA.test(first.raw)) continue;
    let chosen = null;
    for (let j = Math.min(i + 2, src.words.length - 1); j >= i && !chosen; j--) {
      const end = src.words[j];
      if (src.words.slice(i + 1, j + 1).some((w, k) => !/^[ \t]+$/.test(src.visible.slice(src.words[i+k].end, w.start)) && !(k === 0 && /^["“”«»(]$/.test(src.visible.slice(first.end,w.start))))) continue;
      const tail = src.words.slice(i+1,j+1).map(w => w.raw);
      const phrase = [first.raw,...tail].join(' ');
      // Whole-name evidence wins over any inferred prefix, even for ambiguous entries.
      if (book.map.has(bookKey(phrase)) || wholeProtected(first.raw)) continue;
      for (const pre of prefixes) {
        const separated = raw === pre && j > i && /^["“”«»(]$/.test(src.visible.slice(first.end,src.words[i+1].start));
        if (!separated && (!raw.startsWith(pre) || raw.length <= pre.length)) continue;
        const base = separated ? tail.join(' ') : [raw.slice(pre.length), ...tail].join(' ');
        const key = bookKey(base), e = book.map.get(key);
        if (e?.kind !== 'person' || blocked.has(key) || blocked.has(bookKey(phrase))) continue;
        const authored = separated ? explicit(src,i+1,j) : explicit(src,i,j);
        const ambiguous = e.ambig || NO_BARE.has(key);
        if ((!ordinary.has(pre) || ambiguous || rawNorm(base).replace(/\s/g,'').length < 3) && !authored) continue;
        if (!separated && pre.length > 1 && (book.map.has(bookKey([raw.slice(1),...tail].join(' '))) || wholeProtected(raw.slice(1)))) continue;
        const lo=first.lo, mid=lo+pre.length, hi=end.hi;
        const ws=dst.words.filter(w=>w.lo<hi && w.hi>lo);
        if (!ws.length || ws[0].lo!==lo || ws.at(-1).hi!==hi) continue;
        const di=dst.words.indexOf(ws[0]), dj=dst.words.indexOf(ws.at(-1));
        const pairs=dst.pairs.filter(q=>q.first<=dj && q.last>=di);
        if (pairs.some(q=>q.first<di || q.last>dj || q.left==='(' && !authored)) continue;
        // Do not mark a formerly bare word unless the old engine or the translator already identified it.
        if (!authored && !pairs.length) continue;
        if (pairs.length>1 && !pairs.every(q => {
          const a=dst.words[q.first], b=dst.words[q.last];
          return (a.lo===lo && b.hi===mid) || (a.lo===mid && b.hi===hi);
        })) continue;
        const left=dst.letters[lo], split=dst.letters[mid], right=ws.at(-1).end;
        if (left==null || split==null || split>=right) continue;
        const start=Math.min(dst.offsets[left],...pairs.map(q=>q.open));
        const stop=Math.max(dst.offsets[right-1]+1,...pairs.map(q=>q.close+1));
        const chunk=corrected.slice(start,stop);
        if (/[<>{}\[\]\r\n]/.test(chunk)) continue;
        const prefix=corrected.slice(dst.offsets[left],dst.offsets[split]).replace(/["“”«»()\sـ]/g,'');
        const stem=corrected.slice(dst.offsets[split],dst.offsets[right-1]+1).replace(/["“”«»()]/g,'');
        if (rawNorm(prefix)!==pre || !INNER_OK.test(stem) || bookKey(stem)!==key) continue;
        // Do not consume punctuation inside a name or move surrounding punctuation.
        if (!/^[\u0621-\u065F\u0670-\u06D3 \t"“”«»()]+$/u.test(chunk)) continue;
        const shape=prefix + (/^[وأإا]$/.test(pre)?'':'ـ');
        chosen={start,stop,value:shape+'"'+stem+'"',last:j};
        break;
      }
    }
    if (chosen) { edits.push(chosen); i=chosen.last; }
  }
  for (const e of edits.reverse()) corrected=corrected.slice(0,e.start)+e.value+corrected.slice(e.stop);
  return corrected;
}

module.exports = {
  isolateNamePrefixes,
  applyPins, applyNameExclusions, keepSplitEntity, buildNameBook, applyNameBook, makeBook, bookKey, EXCLUDE_RAW, describeBook,
  updateSeriesMemory, mergeSeriesMemory, seriesInfoFromTarget, mergeSeriesNames,
  applyReplaceRules,
  fixMarks, propagateNames, collectNameCandidates, classifyNames, nameKey, tidyQuotes, tidyParens, TRANSLATOR_MODE, translatorFlags, splitGluedPrefixes, wrapMaddaNames, collectNameCandidatesT, propagateNamesT
};
