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
const MAX_NAME_WORDS = 6;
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
const TANWEEN_IN_SPAN = /["(][^"()\n]*[\u064B-\u064D\u0651][^"()\n]*[")]/u;
const NOT_NAME_RE = /"([\u0621-\u065F\u0670-\u06D3]+)"|\(([\u0621-\u065F\u0670-\u06D3]+)\)/g;
function stripNotNames(text, source = null, onlyBareDiacritics = false) {
  if (!/["(]/.test(text)) return text;
  let sourceMarked, words;
  const isBareHere = (word, at, requireLexicalEvidence = false) => {
    if (source == null) return false;
    // Use the same visible spans as the exclusions, not a word-level vote from another occurrence.
    sourceMarked ??= /[()"“”„«»<{]/u.test(source) ? nameMarkSpans(source) : {
      visible: source, pairs: [],
      words: [...source.matchAll(TOKEN_RE)].map(m => ({raw:m[0], start:m.index, end:m.index + m[0].length}))
    };
    words ??= [...text.matchAll(TOKEN_RE)];
    if (words.length !== sourceMarked.words.length) return false;
    const index = words.findIndex(m => m.index === at + 1);
    if (index < 0) return false;
    const src = sourceMarked.words[index];
    if ((src.key ?? bookKey(src.raw)) !== bookKey(word)) return false;
    // A glyph immediately adjacent to the source token is not proof of a bare
    // occurrence, even when the larger quotation has ambiguous nesting.
    if (/[()"“”„«»]/u.test((sourceMarked.visible[src.start - 1] || '') + (sourceMarked.visible[src.end] || '')) ||
        sourceMarked.pairs.some(p => p.first <= index && p.last >= index)) return false;
    if (!requireLexicalEvidence) return true;
    // Do not demote a confirmed whole name just because its spelling starts
    // like a prefix. Require a literal word mention or a clear interrogative
    // boundary in the source, so the same proof survives a cache replay.
    const prev = sourceMarked.words[index - 1], next = sourceMarked.words[index + 1];
    if (prev && (prev.key ?? bookKey(prev.raw)) === 'لفظ' && /^[ \t]+$/.test(sourceMarked.visible.slice(prev.end, src.start))) return true;
    return index === 0 && rawNorm(src.raw).startsWith('أ') && next && HARD.has(nameKey(next.raw)) &&
      /^[ \t]+$/.test(sourceMarked.visible.slice(src.end, next.start)) && /[؟?]\s*$/.test(sourceMarked.visible);
  };
  return text.replace(NOT_NAME_RE, (all, q, p, off, str) => {
    const w = q != null ? q : p;
    if (onlyBareDiacritics) return TANWEEN_OR_END_SHADDA_YA.test(w) && isBareHere(w, off) ? w : all;
    if (TANWEEN_OR_END_SHADDA_YA.test(w)) return w;
    if (source != null) {
      const k = bookKey(w), raw = rawNorm(w);
      // Leave the historical standalone madda rule alone. It handles its own
      // source-marked repetitions below.
      if (!raw.includes('آ') || maddaSplit(raw) < 0) {
        const direct = NO_BARE.has(k);
        const prefixed = !direct && !DENY_COMBINED.has(k) &&
          NAME_PREFIXES.some(pre => raw.startsWith(pre) && NO_BARE.has(bookKey(raw.slice(pre.length))));
        if ((direct || prefixed) && isBareHere(w, off, prefixed)) return w;
      }
    }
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
const geminiMediumThinking = model => {
  if (!/^gemini(?:-|$)/i.test(model)) return {};
  const isFlash = /^gemini-(?:\d+(?:\.\d+)*-)?flash(?:$|-(?!lite(?:-|$)))/i.test(model);
  return { thinkingConfig: { thinkingLevel: isFlash || /^gemini-4-hydrogen$/i.test(model) ? 'LOW' : 'MEDIUM' } };
};
// ARA opts in to the shared rescue order; other name-book callers keep one model.
const nameModels = (model, deps) => deps.nameRescueModels || [model];
const validNameBookReply = value => !!value && ['persons', 'entities', 'ambiguous'].every(field => Array.isArray(value[field]));
async function callJson(prompt, keysArray, model, d) {
  let previous;
  for (const activeModel of nameModels(model, d)) {
    if (previous) console.log(`[Names rescue] ${previous} -> ${activeModel}`);
    previous = activeModel;
    for (let attempt = 0; attempt < 3; attempt++) {
      const activeKey = await d.acquireKey(keysArray);
      if (!activeKey) return null;
      const key = String(activeKey).trim();
      try {
        const r = await d.axios.post(`${d.DEFAULT_GEMINI_API_URL}/models/${activeModel}:generateContent`, {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0, responseMimeType: 'application/json',
            ...geminiMediumThinking(activeModel)
          },
          safetySettings: d.SAFETY_SETTINGS_OFF
        }, {
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key, 'x-goog-api-client': d.GEMINI_CLIENT_HEADER },
          timeout: 90000, httpAgent: d.httpAgent, httpsAgent: d.httpsAgent, maxContentLength: d.MAX_AI_RESPONSE_BYTES
        });
        const txt = (r.data?.candidates?.[0]?.content?.parts || []).map(p => p?.text || '').join('');
        const value = JSON.parse(txt.replace(/```json|```/g, '').trim());
        if (validNameBookReply(value)) return value;
        break;
      } catch (e) {
        const status = e.response?.status || 0;
        if (d.isGeminiAuthFailure(e)) { d.deadKeys.add(activeKey); continue; }
        if (status) d.keyCooldowns.set(activeKey, Date.now() + d.cooldownForStatus(status));
        if (attempt < 2) await d.delay(1500 + Math.random() * 1500);
      }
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
2. A full name of 2-6 words is ONE entry. If the first name also appears alone somewhere, list it as its own entry too.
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
      if (words.length > MAX_NAME_WORDS || k.replace(/ /g, '').length < 3 || NEVER.has(k) || VOC.has(words[0])) continue;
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
      if (!validNameBookReply(r) || (mistralResult && !mistralResult.complete)) {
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
  let size = -1, limit = 3;
  const longStarts = new Set();
  function wordLimit() {
    // Keep the historical search window for books without long names.
    if (size !== map.size) {
      size = map.size;
      limit = 3;
      longStarts.clear();
      for (const key of map.keys()) {
        if (!/^(?:\S+ ){3}/.test(key)) continue;
        const words = key.split(' ');
        if (words.length > MAX_NAME_WORDS) continue;
        limit = Math.max(limit, words.length);
        longStarts.add(words[0]);
      }
    }
    return limit;
  }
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
    const max = wordLimit();
    for (let i = 0; i < toks.length;) {
      let hit = null;
      if (!inRange(prot, toks[i].a)) {
        const key = toks[i].k;
        const long = max > 3 && (longStarts.has(key) ||
          (PRE_OK.test(key[0]) && (longStarts.has(key.slice(1)) || longStarts.has(key.slice(2)) ||
            (key[1] === 'ل' && longStarts.has('ا' + key.slice(1))) ||
            (key[2] === 'ل' && longStarts.has('ا' + key.slice(2))))));
        for (let n = Math.min(long ? max : 3, toks.length - i); n >= 1 && !hit; n--) {
          let ok = true, crossesLine = false, nonBreaking = false;
          for (let j = i + 1; j < i + n; j++) {
            const gap = s.slice(toks[j - 1].b, toks[j].a);
            if (LINE_GAP.test(gap.replace(PH_RE, ''))) crossesLine = true;
            else if (!GAP_OK.test(gap)) {
              if (/^[ \t\u00a0]+$/.test(gap)) nonBreaking = true;
              else { ok = false; break; }
            }
            if (inRange(prot, toks[j].a)) { ok = false; break; }
          }
          if (!ok) continue;
          if (n === 1 && FUNC_RAW.has(rawNorm(toks[i].t))) continue;
          const marked = inRange(unw, toks[i].a);
          const keys = toks.slice(i, i + n).map(x => x.k);
          const exact = nonBreaking ? keys.join(' ') : null;
          const r = nonBreaking ? (map.has(exact) ? { key: exact, e: map.get(exact) } : null) : lookupKeys(keys, marked);
          if (!r || (crossesLine && !(n <= 3 && r.e.pinned && r.e.kind === 'entity'))) continue;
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
      const nonBreaking = inner.includes('\u00a0');
      if (!inner.trim() || !INNER_OK.test(nonBreaking ? inner.replaceAll('\u00a0', ' ') : inner) ||
          (nonBreaking && !map.has(bookKey(inner)))) return all;
      const toks = [...inner.matchAll(TOKEN_RE)].map(m => ({ k: bookKey(m[0]), a: m.index + 1 }));
      if (!toks.length || toks.length > wordLimit()) return all;
      if (toks.length > 3) {
        // A longer marked span needs an exact name, not a collection of short hits.
        const whole = map.get(toks.map(t => t.k).join(' '));
        if (!whole || (q != null && whole.kind === 'entity')) return all;
      }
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
  function apply(text, fl = null, allowUnwrap = true, original = text, blocked) {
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
    const corrected = stripNotNames(out.replace(MARK_RE, ''), fl && allowUnwrap ? original : null).replace(PH_RE, (_, i) => tags[+i]);
    return markSplitNames(original, text, corrected, map, blocked, wordLimit(), longStarts);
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
    if (!toks || toks.length > wordLimit()) return null;
    const r = lookupKeys(toks.map(bookKey), true);
    return r && r.e;
  };
  return { map, lookup, apply, prime, wordLimit, size: map.size, complete: true, get strong() { return strong; } };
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
function applyNameBook(texts, eligible, book, flagsArr = null, cues = null, blocked) {
  if (!book) return texts;
  if (!book.size) {
    if (book.complete !== false || !cues) return texts;
    return texts.map((t, i) => {
      if (!eligible[i] || !flagsArr?.[i] || !TANWEEN_IN_SPAN.test(t)) return t;
      const { masked, tags } = maskTags(t);
      return unmaskTags(stripNotNames(masked, cues[i].text, true), tags);
    });
  }
  if (!TRANSLATOR_MODE) book.prime(texts, eligible);
  const allowUnwrap = book.complete !== false;
  return texts.map((t, i) => (eligible[i] ? book.apply(t, flagsArr ? flagsArr[i] : null, allowUnwrap, cues?.[i]?.text ?? t, blocked) : t));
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

// Only exact, dictionary-confirmed compounds may cross a line. Leave the
// historical per-line matcher, prefix inference and translator flags alone.
function markSplitNames(original, draft, corrected, map, blocked, limit = MAX_NAME_WORDS, longStarts) {
  const lineBreak = /\r?\n|\\[Nn]/;
  const sourceSplit = lineBreak.test(String(original));
  if (!map.size || !lineBreak.test(corrected) || (limit <= 3 && !sourceSplit)) return corrected;
  const bidi = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const scanMarks = text => nameMarkSpans(String(text).replace(bidi, '\u200f'));
  const clean = s => s.replace(bidi, '');
  const source = scanMarks(original);
  if (!sourceSplit && longStarts && !source.words.some(w => longStarts.has(w.key))) return corrected;
  const out = scanMarks(corrected);
  const visible = clean(source.visible);
  // Do not infer or change whole-quote/dash dialogue handling, including Telegram.
  if (/^\s*["“”„«»]|["“”„«»][.!؟?،,؛…\s]*$|(?:^|\n|\\[Nn])[ \t]*[-–—]/u.test(visible)) return corrected;
  const input = draft === original ? source : scanMarks(draft);
  const sameWords = scan => scan.words.length === source.words.length &&
    scan.words.every((w, i) => w.key === source.words[i].key);
  if (!sameWords(out) || !sameWords(input)) return corrected;

  function span(scan, first, last, requireBreak) {
    const a = scan.words[first].start, b = scan.words[last].end;
    const inside = scan.visible.slice(a, b);
    if ((requireBreak && !lineBreak.test(inside)) || /[\p{L}\p{N}]/u.test(scan.visible[a - 1] || '') ||
        /[\p{L}\p{N}]/u.test(scan.visible[b] || '')) return null;
    const pairs = scan.pairs.filter(p => p.first <= last && p.last >= first)
      .sort((x, y) => x.first - y.first);
    if (pairs.some((p, i) => p.first < first || p.last > last || (i && pairs[i - 1].last >= p.first))) return null;
    const endpoints = new Set(pairs.flatMap(p => [p.open, p.close]));
    const exact = pairs.find(p => p.first === first && p.last === last);
    // Reject unsupported punctuation, unpaired marks, different speakers and blank lines.
    for (let j = first; j < last; j++) {
      const from = scan.words[j].end, to = scan.words[j + 1].start;
      const gap = clean(scan.visible.slice(from, to).split('')
        .filter((_, k) => !endpoints.has(scan.offsets[from + k])).join(''));
      if (!/^[ \t]+$|^[ \t]*(?:\r?\n|\\[Nn])[ \t]*$/.test(gap)) return null;
    }
    const left = scan.visible.slice(0, a), right = scan.visible.slice(b);
    if (left.lastIndexOf('[') > left.lastIndexOf(']') ||
        /^[ \t]*\]/.test(right) ||
        (/[("“”„«»]$/.test(left) && !endpoints.has(scan.offsets[a - 1])) ||
        (/^[)"“”„«»]/.test(right) && !endpoints.has(scan.offsets[b]))) return null;
    return { pairs, exact, open: scan.offsets[a], close: scan.offsets[b - 1] + 1 };
  }

  const edits = [];
  for (let first = 0; first < out.words.length; first++) {
    const max = !longStarts || longStarts.has(source.words[first].key) ? limit : 3;
    for (let last = Math.min(first + max - 1, out.words.length - 1); last > first; last--) {
      const words = source.words.slice(first, last + 1);
      const key = words.map(w => w.key).join(' ');
      const entry = map.get(key);
      if (!entry || blocked?.has(key) || !['person', 'entity'].includes(entry.kind)) continue;
      // Long names may also be split by the existing line wrapper after correction.
      const short = last - first < 3;
      const authored = span(source, first, last, short);
      const proposed = span(input, first, last, short);
      const result = span(out, first, last, true);
      if (!authored || !proposed || !result) continue;
      if ((entry.ambig || NO_BARE.has(key) || (!entry.pinned && words.some(w => NO_BARE.has(w.key)))) &&
          !authored.exact) continue;
      // City/entity quote conversion is not part of this change.
      if (entry.kind === 'entity' && [authored, proposed, result].some(s => s.pairs.some(p => p.left !== '('))) continue;
      const [open, close] = entry.kind === 'person' ? '""' : '()';
      if (result.exact) {
        const p = result.exact;
        if (p.left !== open) edits.push([p.open, 1, open]);
        if (p.right !== close) edits.push([p.close, 1, close]);
      } else {
        for (const p of result.pairs) edits.push([p.open, 1, ''], [p.close, 1, '']);
        edits.push([result.open, 0, open], [result.close, 0, close]);
      }
      first = last;
      break;
    }
  }
  for (const [at, length, value] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) {
    corrected = corrected.slice(0, at) + value + corrected.slice(at + length);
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
    for (let j = i; j < out.words.length && j < i + MAX_NAME_WORDS; j++) {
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
      if (!k || k.split(' ').length > MAX_NAME_WORDS) continue;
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
// The caller already identified a whole voice-over with the historical hint.
function restoreWholeVoice(original, text, book = null, speakerLine = false) {
  const body = s => (speakerLine ? s.replace(DASH_LEAD, '') : s).trim();
  const plain = s => s.replace(TAG_RE, '').replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  const paired = s => /^"[^"“”„«»]*"[.…!؟?،,؛]*$/s.test(body(s));
  const srcText = plain(original), outText = plain(text);
  if (!paired(srcText) || !/(?:[.!؟?…]"|"[.!؟?…])$/.test(body(srcText))) return text;
  if (speakerLine && (!/^-\s/.test(srcText) || !/^-\s/.test(outText))) return text;
  const hasEnvelope = paired(outText);
  if (hasEnvelope && !/[()]/.test(srcText + outText)) return text;
  const source = nameMarkSpans(original);
  // The existing hint also covers some long quoted titles; don't rewrite those.
  if (book?.map?.has(bookKey(body(srcText).replace(/[".!؟?…،,؛]/g, '')))) return text;
  const aligned = out => out.words.length === source.words.length &&
    out.words.every((w, i) => w.key === source.words[i].key);
  let out = nameMarkSpans(text);
  if (!aligned(out)) return text;
  if (!hasEnvelope) {
    // Old cached cues skipped fixMarks. Restore only their established envelope;
    // don't run the general cue normalizer or change the cached words/spacing.
    if (/[“”„«»]/u.test(outText)) return text;
    const restored = fixMarks(text, speakerLine ? ['whole'] : 'whole');
    if (!paired(plain(restored)) || restored.replace(/"/g, '') !== text.replace(/"/g, '')) return text;
    text = restored;
    out = nameMarkSpans(text);
  }
  if (!/[()]/.test(source.visible) && !/[()]/.test(out.visible)) return text;
  // Leave bracketed descriptions and nested/malformed parentheses to their existing policy.
  if (/[\[\]]/.test(source.visible + out.visible)) return text;
  function internal(scan) {
    const pairs = scan.pairs.filter(p => p.left === '(').sort((a, b) => a.first - b.first);
    if ((scan.visible.match(/[()]/g) || []).length !== 2 * pairs.length ||
        pairs.some((p, i) => i && pairs[i - 1].last >= p.first)) return null;
    return pairs;
  }
  const authored = internal(source), corrected = internal(out);
  if (!authored || !corrected) return text;
  const overlaps = (a, b) => a.first <= b.last && b.first <= a.last;
  const plainName = (scan, p) => {
    const a = p.open == null ? scan.words[p.first].start : scan.offsets.indexOf(p.open) + 1;
    const b = p.close == null ? scan.words[p.last].end : scan.offsets.indexOf(p.close);
    return b > a && /^[\p{Script=Arabic}\p{M}\s\u200e\u200f]+$/u.test(scan.visible.slice(a, b).replace(/\\[Nn]/g, ' '));
  };
  const edits = [];
  for (const p of authored) {
    if (corrected.some(q => overlaps(p, q)) || !plainName(source, p) || !plainName(out, { first:p.first, last:p.last })) continue;
    const a = out.offsets[out.words[p.first].start], b = out.offsets[out.words[p.last].end - 1];
    edits.push([a, 0, '('], [b + 1, 0, ')']);
  }
  for (const p of corrected) {
    if (authored.some(q => overlaps(p, q)) || !plainName(out, p)) continue;
    const key = out.words.slice(p.first, p.last + 1).map(w => w.key).join(' ');
    if (!book?.map?.has(key)) continue; // Not every parenthetical phrase is an invented name mark.
    edits.push([p.open, 1, ''], [p.close, 1, '']);
  }
  for (const [at, len, value] of edits.sort((a, b) => b[0] - a[0])) text = text.slice(0, at) + value + text.slice(at + len);
  return text;
}

// Only repair a two-level wrapper whose complete name is confirmed. An
// unlisted child can be part of that exact name, but is never classified by this pass.
function fixConfirmedVoiceParens(text, book, blocked = new Set(), bare = false) {
  if (!book?.map?.size || !text.includes('(')) return text;
  const { masked, tags } = maskTags(text);
  const visible = masked.replace(PH_RE, '').replace(/[؜‎‏‪-‮⁦-⁩]/gu, '').trim();
  if (!bare && !/^"[^"]*"[.…!؟?،,؛\s]*$/u.test(visible)) return text;
  if (/[\[\]“”„«»]/u.test(visible) || /(?:^|\n|\\[Nn])[\t ]*[-–—]/u.test(visible.replace(/^"/, ''))) return text;
  const phrase = value => value.replace(PH_RE, ' ').replace(/[؜‎‏‪-‮⁦-⁩]/gu, '')
    .replace(/\\[Nn]/g, ' ').replace(/\s+/g, ' ').trim();
  const validSpan = (value, requireEntry) => {
    const clean = phrase(value);
    if (!/^[ء-ٰٟ-ۓـ]+(?: [ء-ٰٟ-ۓـ]+)*$/u.test(clean)) return false;
    const key = bookKey(clean), entry = book.map.get(key);
    if (NO_BARE.has(key) || blocked.has(key) || NEVER.has(key)) return false;
    if (entry && (!['person', 'entity'].includes(entry.kind) || entry.ambig)) return false;
    return (!requireEntry || !!entry) && clean.split(' ').length <= (book.wordLimit?.() || MAX_NAME_WORDS);
  };
  const stack = [], groups = [];
  for (let at = 0; at < masked.length; at++) {
    if (masked[at] === '(') stack.push({ at, children: [] });
    if (masked[at] !== ')') continue;
    const group = stack.pop();
    if (!group) return text;
    group.end = at;
    if (stack.length) stack[stack.length - 1].children.push(group);
    else groups.push(group);
  }
  if (stack.length) return text;
  const edits = [];
  for (const { at, end, children } of groups) {
    if (!children.length || children.some(c => c.children.length || !validSpan(masked.slice(c.at + 1, c.end), false))) continue;
    const marked = masked.slice(at + 1, end);
    const full = marked.replace(/[()]/g, '');
    // Distinct words must stay distinct, even across adjacent pairs or tags.
    if (!validSpan(full, true) || phrase(marked.replace(/[()]/g, ' ')) !== phrase(full)) continue;
    for (const c of children) edits.push(c.at, c.end);
  }
  if (!edits.length) return text;
  let result = masked;
  for (const at of edits.sort((a,b) => b-a)) result = result.slice(0, at) + result.slice(at + 1);
  return unmaskTags(result, tags);
}

// Carry only established names from the saved work dictionary; no votes or writes.
function storedVoiceBook(entries, series, targetId, pins) {
  const map = new Map(Array.isArray(entries) ? entries.filter(x => Array.isArray(x) &&
    typeof x[0] === 'string' && x[1] && ['person','entity'].includes(x[1].kind)) : []);
  const info = seriesInfoFromTarget(targetId), memory = memFromWire(series);
  if (info && memValid(memory)) {
    const voted = new Map();
    mergeSeriesMemory(voted, memory, info.epId);
    for (const [key, entry] of voted) if (!map.has(key)) map.set(key, entry);
    if (memory.order.includes(info.epId)) for (const [key, record] of Object.entries(memory.names)) {
      const code = record?.[info.epId];
      if (!map.has(key) && (code === 1 || code === 2) && !ALWAYS_AMBIG.has(key) && !NEVER.has(key))
        map.set(key, { kind: code === 1 ? 'person' : 'entity', ambig: false });
    }
  }
  return applyPins(makeBook(map), pins);
}

// Voice-over envelope that carries nested name marks, e.g.  "وصل "بسام" في الصباح."  or  "رحل (ساسكي)."
// The historical hint cannot classify these (inner quotes / two-word envelope), so the line was handled as
// ordinary text. Rebuild the envelope only when every inner mark is a confirmed, non-ambiguous book name.
// Default scope: name marks written as parentheses only (the corrector path). opts.quotedNames also accepts names
// written as nested straight quotes; only the external-file paths (marks / manual pin) pass it.
function restoreNestedVoice(original, text, book, blocked = new Set(), opts = {}) {
  if (!book?.map?.size || !original || !text) return text;
  // Cue text keeps line breaks as a literal \N while corrected text uses real breaks: compare them as breaks.
  const litO = /\\[Nn]/.test(original), litT = /\\[Nn]/.test(text);
  if (litO || litT) {
    if (litT && /\n/.test(text)) return text;
    const t2 = String(text).replace(/\\[Nn]/g, '\n');
    const r = restoreNestedVoice(String(original).replace(/\\[Nn]/g, '\n'), t2, book, blocked, opts);
    if (r === t2) return text;
    return litT ? r.replace(/\n/g, String(text).match(/\\[Nn]/)[0]) : r;
  }
  const LETTERS = /[\p{L}\p{M}\p{N}]+/gu, bidi = /[؜‎‏‪-‮⁦-⁩]/g;
  const src = maskTags(String(original)), out = maskTags(String(text));
  const s = src.masked;
  if (/[\[\]“”„«»]/u.test(s) || /[\[\]“”„«»]/u.test(out.masked)) return text;
  if (/(^|\n)[ \t]*[-–—]/.test(s)) return text;
  const ENV = /^([\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069 \t\r\n\d]*?)"([\s\S]*)"([.…!؟?،,؛\s\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*)$/;
  const m = s.match(ENV);
  if (!m) return text;
  const lead = m[1], inner = m[2], tail = m[3];
  if (/[^\d\s\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(lead.replace(PH_RE, ''))) return text;
  const wordsOf = str => (str.replace(PH_RE, ' ').replace(bidi, '').match(LETTERS) || []).map(bookKey);
  const nameOk = content => {
    if (!/^[ء-ٰٟ-ۓـ][ء-ٰٟ-ۓـ \t]*[ء-ٰٟ-ۓـ]$|^[ء-ٰٟ-ۓ]$/.test(content)) return false;
    const key = bookKey(content), e = book.map.get(key);
    if (!e || !['person', 'entity'].includes(e.kind) || e.ambig || NO_BARE.has(key) || blocked.has(key)) return false;
    return wordsOf(content).length <= (book.wordLimit?.() || MAX_NAME_WORDS);
  };
  // --- locate name marks in the source envelope (straight quotes or parentheses, single level)
  const spans = [];
  const quotes = [];
  for (let i = 0; i < inner.length; i++) if (inner[i] === '"') quotes.push(i);
  if (quotes.length % 2) return text;
  // Name marks written as nested straight quotes are handled only when the caller asks for them (external-file paths).
  if (quotes.length && !opts.quotedNames) return text;
  for (let k = 0; k < quotes.length; k += 2) {
    const a = quotes[k], b = quotes[k + 1];
    const prev = inner[a - 1], next = inner[b + 1];
    if (prev !== undefined && !/[\s(]/.test(prev)) return text;
    if (next !== undefined && !/[\s.…!؟?،,؛)]/.test(next)) return text;
    if (!nameOk(inner.slice(a + 1, b))) return text;
    spans.push([a, b]);
  }
  const noQuotes = inner.replace(/"[^"]*"/g, m2 => ' '.repeat(m2.length));
  let depth = 0, open = -1;
  for (let i = 0; i < noQuotes.length; i++) {
    const ch = noQuotes[i];
    if (ch === '(') { if (depth) return text; depth = 1; open = i; }
    else if (ch === ')') {
      if (!depth) return text;
      depth = 0;
      if (nameOk(noQuotes.slice(open + 1, i))) spans.push([open, i]);
    }
  }
  if (depth) return text;
  if (!spans.length) return text;
  spans.sort((x, y) => x[0] - y[0]);
  const innerWords = wordsOf(inner);
  const nameWords = spans.reduce((n, [a, b]) => n + wordsOf(inner.slice(a + 1, b)).length, 0);
  if (innerWords.length <= nameWords) return text;
  // word-index ranges of the name spans
  const ranges = spans.map(([a, b]) => {
    const lo = wordsOf(inner.slice(0, a)).length;
    return [lo, lo + wordsOf(inner.slice(a + 1, b)).length - 1];
  });
  // --- the corrected text must carry exactly the same words
  const seqSrc = wordsOf(s).join('\u0000'), seqOut = wordsOf(out.masked).join('\u0000');
  if (seqSrc !== seqOut) return text;
  // Do not rewrite outputs whose marks already form some other shape (for example a split envelope
  // such as: قال "ساسكي" "لي ذلك."): only an envelope-with-name-marks, an intact envelope or bare name marks qualify.
  {
    const te = out.masked.match(ENV);
    const rest = te ? te[2] : out.masked;
    const q = [...rest.matchAll(/"/g)].map(x => x.index);
    if (q.length % 2) return text;
    for (let k = 0; k < q.length; k += 2) if (!nameOk(rest.slice(q[k] + 1, q[k + 1]))) return text;
  }
  // --- rebuild from the corrected text: retain an existing compound wrapper instead
  // of restoring a smaller source mark over the same words.
  let t = maskTags(fixConfirmedVoiceParens(String(text), book, blocked, true)).masked.replace(/"/g, '');
  const base = wordsOf(lead).length;
  const covered = new Set(), keep = new Set();
  if (t.includes('(')) {
    const marks = [...t.replace(PH_RE, x => '\u0001'.repeat(x.length)).matchAll(LETTERS)];
    const stack = [], groups = [];
    let word = 0, balanced = true;
    for (let at = 0; at < t.length; at++) {
      while (word < marks.length && marks[word].index < at) word++;
      if (t[at] === '(') stack.push({ at, lo: word, children: [] });
      if (t[at] !== ')') continue;
      const group = stack.pop();
      if (!group) { balanced = false; break; }
      Object.assign(group, { end: at, hi: word - 1 });
      if (stack.length) stack[stack.length - 1].children.push(group);
      else groups.push(group);
    }
    if (balanced && !stack.length) for (const group of groups) {
      const { at, end, lo, hi, children } = group;
      const inside = ranges.map(([a, b], k) => ({ a: base + a, b: base + b, k }))
        .filter(r => r.a <= hi && r.b >= lo);
      if (!inside.length || inside.some(r => r.a < lo || r.b > hi ||
          (r.a === lo && r.b === hi) || inner[spans[r.k][0]] !== '(')) continue;
      // Never unwrap a note or other nested markup; every child must match a
      // confirmed source mark exactly and be removable by the existing rule.
      if (children.some(c => c.children.length ||
          !inside.some(r => r.a === c.lo && r.b === c.hi) ||
          !nameOk(t.slice(c.at + 1, c.end)))) continue;
      const full = t.slice(at + 1, end).replace(/[()]/g, '').replace(/[\r\n]+/g, ' ');
      if (!/^[ء-ٰٟ-ۓـ]+(?:[ \t]+[ء-ٰٟ-ۓـ]+)+$/u.test(full)) continue;
      const key = bookKey(full);
      const confirmed = nameOk(full);
      if (blocked.has(key) || NO_BARE.has(key) || (!confirmed && (children.length || book.map.has(key)))) continue;
      // With an incomplete book this only retains punctuation already present
      // in the corrected text; it never discovers or marks an unknown name.
      keep.add(at);
      for (const r of inside) covered.add(r.k);
    }
  }
  t = t.replace(/\(([^()\n]*)\)/g, (all, c, at) =>
    (!keep.has(at) && nameOk(c.trim()) && c === c.trim() ? c : all));
  if (wordsOf(t).join('\u0000') !== seqOut) return text;
  const blank = t.replace(PH_RE, x => '\u0001'.repeat(x.length));
  const w = [...blank.matchAll(LETTERS)].map(x => [x.index, x.index + x[0].length]);
  if (w.length !== innerWords.length + wordsOf(lead).length + wordsOf(tail).length) return text;
  // rank decides the order of insertions that land on the same offset
  const edits = [];
  for (const [k, [i, j]] of ranges.entries()) {
    if (covered.has(k)) continue;
    if (!w[base + i] || !w[base + j]) return text;
    edits.push([w[base + i][0], '(', 2], [w[base + j][1], ')', 1]);
  }
  // envelope: after leading tags/space/bidi marks, and at the very end (after the terminal punctuation)
  const SKIP = '(?:\\uE000\\d+\\uE001|\\s|[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069])';
  const lead2 = t.match(new RegExp('^' + SKIP + '*'))[0].length;
  const end = t.length - t.match(new RegExp(SKIP + '*$'))[0].length;
  if (end <= lead2) return text;
  edits.push([lead2, '"', 3], [end, '"', 0]);
  edits.sort((a, b) => b[0] - a[0] || a[2] - b[2]);
  for (const [at, v] of edits) t = t.slice(0, at) + v + t.slice(at);
  const result = t.replace(PH_RE, (_, n) => out.tags[+n]);
  const strip = x => x.replace(/["()\s]/g, '');
  return strip(result) === strip(text) ? result : text;
}

// A lone prefix letter that the source glued to an opening mark (و(لندن)  بـ"ساسكي") keeps that glue.
// The model sometimes inserts a space there; the name book may not know the name (empty/absent dictionary),
// so rely on the source spelling only.
function regluePrefixMarks(original, text) {
  if (!original || !text || !/[("]/.test(original)) return text;
  if (/\\[Nn]/.test(original) || /\\[Nn]/.test(text)) {   // cue text keeps \N, corrected text real breaks: compare as breaks
    const t2 = String(text).replace(/\\[Nn]/g, '\n'), r = regluePrefixMarks(String(original).replace(/\\[Nn]/g, '\n'), t2);
    return r === t2 ? text : /\\[Nn]/.test(text) ? r.replace(/\n/g, String(text).match(/\\[Nn]/)[0]) : r;
  }
  const LETTERS = /[\p{L}\p{M}\p{N}]+/gu, PREFIX = /^[وفبلك]ـ?$/u;
  const scan = s => { const m = maskTags(String(s)); return { m, blank: m.masked.replace(PH_RE, x => '\u0001'.repeat(x.length)) }; };
  const o = scan(original), t = scan(text);
  const ow = [...o.blank.matchAll(LETTERS)], tw = [...t.blank.matchAll(LETTERS)];
  if (ow.length !== tw.length || ow.some((w, k) => bookKey(w[0]) !== bookKey(tw[k][0]))) return text;
  const glued = new Set();
  ow.forEach((w, k) => {
    if (PREFIX.test(w[0]) && /[("]/.test(o.blank[w.index + w[0].length] || '') && (w.index === 0 || /[\s("\u0001\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(o.blank[w.index - 1]))) glued.add(k);
  });
  if (!glued.size) return text;
  // edits are applied from the end of the text backwards, so earlier offsets stay valid
  const edits = [];
  tw.forEach((w, k) => {
    if (!glued.has(k)) return;
    const end = w.index + w[0].length, gap = /^[ \t]+(?=[("])/.exec(t.blank.slice(end));
    const tatweel = /ـ$/.test(ow[k][0]) && !/ـ$/.test(w[0]) ? 'ـ' : '';
    if (gap || tatweel) edits.push([end, gap ? gap[0].length : 0, tatweel]);
  });
  if (!edits.length) return text;
  let out = t.m.masked;
  for (const [at, del, ins] of edits.reverse()) out = out.slice(0, at) + ins + out.slice(at + del);
  return out.replace(PH_RE, (_, n) => t.m.tags[+n]);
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
const arabicPhrase = max => ARW + '(?: ' + ARW + '){0,' + (max - 1) + '}';
const QCH = '["\\u201C\\u201D\\u00AB\\u00BB]';
const translatorSpan = ARP => new RegExp('(?<![\\p{L}\\p{N}])' + QCH + '(' + ARP + ')[.,\\u060C\\u061B\\u2026!\\u061F?:]{0,3}' + QCH + '(?![\\p{L}\\p{N}])|\\((' + ARP + ')\\)|\\)(' + ARP + ')\\(', 'gu');
const T_SPAN = translatorSpan(arabicPhrase(3));
const T_SPAN_LONG = translatorSpan(arabicPhrase(MAX_NAME_WORDS));
function scanTranslator(text, book) {
  const { masked } = maskTags(text);
  const toks = [...masked.matchAll(ARW_G)].map(m => ({ k: nameKey(m[0]), a: m.index, b: m.index + m[0].length }));
  const flags = new Array(toks.length).fill(0);
  const marks = [];
  const scan = book?.wordLimit?.() > 3 ? T_SPAN_LONG : T_SPAN;
  for (const m of masked.matchAll(scan)) {
    const a = m.index, b = a + m[0].length;
    const inside = [];
    toks.forEach((t, j) => { if (t.a >= a && t.b <= b) inside.push(j); });
    if (!inside.length || (inside.length > 3 && !book.map.has(inside.map(j => bookKey(masked.slice(toks[j].a, toks[j].b))).join(' ')))) continue;
    marks.push(m);
    const code = inside.length > 1 ? 3 : (m[1] != null ? 1 : 2);
    inside.forEach(j => { flags[j] = code; });
  }
  const covered = new Set();
  for (const m of marks) for (let p = m.index; p < m.index + m[0].length; p++) covered.add(p);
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
function translatorFlags(orig, fin, book) {
  const o = scanTranslator(orig, book);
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
  const originalWords = [...om.matchAll(ARW_G)];
  const markedAmbiguous = new Set();
  originalWords.forEach((m, j) => {
    if (o.flags[j] < 1 || o.flags[j] > 3 || !m[0].includes('\u0622')) return;
    const n = maddaSplit(m[0]), raw = rawNorm(m[0]).slice(n);
    if (n >= 0 && ALWAYS_AMBIG.has(bookKey(raw))) markedAmbiguous.add(raw);
  });
  originalWords.forEach((m, j) => {
    const start = pos;
    pos += o.toks[j].k.length;
    if (!m[0].includes('\u0622')) return;
    if (o.flags[j] !== 0 && o.flags[j] !== 4) return;
    const n = maddaSplit(m[0]);
    if (n < 0) return;
    const nameRaw = m[0].replace(/[\u064B-\u065F\u0670\u0640]/g, '').slice(n);
    if (o.flags[j] === 0 && markedAmbiguous.has(nameRaw)) return;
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
      if (!word) return all;
      const f = fl ? fl[start] : -1;
      const entry = book.lookup(word);
      const wholeKey = entry?.kind === 'person' && (f === 1 || f === 2) ? bookKey(word) : '';
      const authoredWhole = wholeKey && DENY_COMBINED.has(wholeKey) && !book.map.has(wholeKey);
      if (entry && !authoredWhole) return all;
      const k = nameKey(word);
      const excl = HARD.has(k);
      const kind = kinds.get(k);
      const wordLevel = !excl && k.length >= NAME_MIN_LEN && tw.has(k);
      let t2;
      if (wordLevel && kind === 'person') t2 = 'q';
      else if (wordLevel && kind === 'entity') t2 = 'p';
      else if (f === 1) t2 = 'q';
      else if (f === 2) t2 = (excl || kind === 'person' || (authoredWhole && kind !== 'entity')) ? 'q' : 'p';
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
    let previous;
    for (const activeModel of nameModels(model, deps)) {
      if (previous) console.log(`[Classify rescue] ${previous} -> ${activeModel} | ${part.length} words`);
      previous = activeModel;
      for (let attempt = 0; attempt < 3; attempt++) {
        const activeKey = await acquireKey(keysArray);
        if (!activeKey) { noKeys = true; return; }
        const cleanKey = String(activeKey).trim();
        try {
          const r = await axios.post(`${DEFAULT_GEMINI_API_URL}/models/${activeModel}:generateContent`, {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0, responseMimeType: 'application/json',
              ...geminiMediumThinking(activeModel)
            },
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
      if (partOk) break;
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

// Format only proven name prefixes; do not change dictionary recognition.
const NAME_PREFIXES = ['وب', 'ول', 'وك', 'فب', 'فل', 'فك', 'و', 'ب', 'ل', 'ك', 'ف', 'س', 'ت', 'ن', 'ي', 'أ', 'إ', 'ا'];
const ORDINARY_NAME_PREFIX = new Set(['و', 'ب', 'ل', 'ك', 'ف', 'وب', 'ول', 'وك', 'فب', 'فل', 'فك']);
const PREFIX_MARK = /["“”„«»(]/u;
function isolateNamePrefixes(original, corrected, book, blocked = new Set(), wholeVoice = false) {
  if (!book?.map?.size || !corrected || !original || (!PREFIX_MARK.test(original) && !PREFIX_MARK.test(corrected))) return corrected;
  const wholeProtected = w => DENY_COMBINED.has(bookKey(w)) || NO_BARE.has(bookKey(w)) ||
    FUNC_RAW.has(rawNorm(w)) || /^(?:باري|الآن|والآن|فالآن)$/u.test(rawNorm(w));
  const bidi = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const visibleText = text => text.replace(bidi, '');
  const scan = text => {
    // Keep view offsets aligned with the actual ASS controls and the original tags.
    const p = nameMarkSpans(String(text).replace(/\\[Nn]/g, ' \n').replace(bidi, '\u200f'));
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
  const src = scan(original), dst = scan(corrected);
  const outer = scan => {
    const v = visibleText(scan.visible).trim();
    if (!/^"[^"]*"$/s.test(v)) return null;
    return scan.pairs.find(p => p.left === '"' && p.first === 0 && p.last === scan.words.length - 1);
  };
  const sourceOuter = wholeVoice ? outer(src) : null;
  const destOuter = wholeVoice ? outer(dst) : null;
  if (wholeVoice && (!sourceOuter || !destOuter)) return corrected;
  // Do not decide whether an unconfirmed quotation is voice-over.
  if (!wholeVoice && /^\s*["“”„«»]/u.test(src.visible) && /["“”„«»][.!؟?،؛…\s]*$/u.test(src.visible) &&
      ((src.visible.match(/["“”„«»]/gu)||[]).length>2 || /[()]/.test(src.visible))) return corrected;
  if (src.key !== dst.key || src.key.length !== src.letters.length || dst.key.length !== dst.letters.length) return corrected;
  const explicit = (p, i, j) => p.pairs.find(q => q !== sourceOuter && q.first === i && q.last === j);
  const gap = (p, a, b) => visibleText(p.visible.slice(a.end, b.start));
  const isNameGap = g => /^(?:[ \t]+|[ \t]*\r?\n[ \t]*)$/.test(g);
  const isJoinedMark = g => /^["“”«»(]$/.test(g);
  const formatPrefix = (prefix, pre) => prefix + (/^[وأإا]$/.test(pre) ? '' : 'ـ');
  const edits = [];
  const max = book.wordLimit?.() || MAX_NAME_WORDS;
  for (let i = 0; i < src.words.length; i++) {
    const first = src.words[i];
    const raw = rawNorm(first.raw);
    if (TANWEEN_OR_END_SHADDA_YA.test(first.raw)) continue;
    let chosen = null;
    if (!/^[وبلكفستنيأإا]/.test(raw) || wholeProtected(first.raw)) continue;
    const joined = src.words[i + 1] && isJoinedMark(gap(src, first, src.words[i + 1]));
    for (let j = Math.min(i + max - (joined ? 0 : 1), src.words.length - 1); j >= i && !chosen; j--) {
      const end = src.words[j];
      if (src.words.slice(i + 1, j + 1).some((w, k) =>
        !isNameGap(gap(src, src.words[i + k], w)) && !(k === 0 && joined))) continue;
      const tail = src.words.slice(i+1,j+1).map(w => w.raw);
      const phrase = [first.raw,...tail].join(' ');
      // Whole-name evidence wins over any inferred prefix, even for ambiguous entries.
      if (book.map.has(bookKey(phrase))) {
        if (j - i >= 3) break;
        continue;
      }
      for (const pre of NAME_PREFIXES) {
        const separated = raw === pre && j > i && joined;
        if (j - i + 1 - Number(separated) > max || (!separated && (!raw.startsWith(pre) || raw.length <= pre.length))) continue;
        const base = separated ? tail.join(' ') : [raw.slice(pre.length), ...tail].join(' ');
        const key = bookKey(base), e = book.map.get(key);
        if (!e || !['person', 'entity'].includes(e.kind) || blocked.has(key) || blocked.has(bookKey(phrase))) continue;
        const authored = separated ? explicit(src,i+1,j) : explicit(src,i,j);
        if (wholeVoice && authored?.left !== '(') continue;
        // Leave historically normalized typographic entity quotes to the glyph policy.
        if (e.kind === 'entity' && authored && !['(', '"'].includes(authored.left)) continue;
        const ambiguous = e.ambig || NO_BARE.has(key);
        if ((!ORDINARY_NAME_PREFIX.has(pre) || ambiguous || rawNorm(base).replace(/\s/g,'').length < 3) && !authored) continue;
        if (!separated && pre.length > 1 && (book.map.has(bookKey([raw.slice(1),...tail].join(' '))) || wholeProtected(raw.slice(1)))) continue;
        const lo=first.lo, mid=lo+pre.length, hi=end.hi;
        const ws=dst.words.filter(w=>w.lo<hi && w.hi>lo);
        if (!ws.length || ws[0].lo!==lo || ws.at(-1).hi!==hi) continue;
        const di=dst.words.indexOf(ws[0]), dj=dst.words.indexOf(ws.at(-1));
        const pairs=dst.pairs.filter(q=>q !== destOuter && q.first<=dj && q.last>=di);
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
        const special = wholeVoice || e.kind === 'entity' || /[<>{}\r\n\\]/.test(chunk) ||
          visibleText(chunk) !== chunk || j - i >= 3;
        if (/[\[\]]/.test(chunk)) continue;
        if (special) {
          const covering = pairs.find(p => p.last === dj && (p.first === di || dst.words[p.first].lo === mid));
          if ((pairs.length && !covering) || (wholeVoice && covering?.left !== '(')) continue;
          const retained = covering && dst.words[covering.first].lo === mid;
          const viewStop = right;
          const marks = new Set(pairs.flatMap(p => [p.open, p.close]));
          const read = (a, b) => dst.visible.slice(a, b).split('')
            .filter((_, k) => !marks.has(dst.offsets[a + k])).join('');
          const head = visibleText(read(left, split));
          const stem = visibleText(read(split, viewStop)).replace(/\r?\n/g, ' ');
          if (!/^[\u0621-\u065F\u0670-\u06D3 \t]+$/.test(head) ||
              rawNorm(head).replace(/[ \t]/g, '') !== pre ||
              !/^[\u0621-\u065F\u0670-\u06D3 \t]+$/.test(stem) || bookKey(stem) !== key) continue;
          // Only expected delimiters and one confirmed line boundary may touch a name.
          if (dst.visible.lastIndexOf('[', left) > dst.visible.lastIndexOf(']', left) ||
              src.visible.lastIndexOf('[', first.start) > src.visible.lastIndexOf(']', first.start)) continue;
          const open = wholeVoice || e.kind === 'entity' ? (covering || authored)?.left : '"';
          const close = wholeVoice || e.kind === 'entity' ? (covering || authored)?.right : '"';
          if (!open || !close) continue;
          const lastLetter = dst.letters[mid - 1];
          let headEnd = lastLetter + 1;
          while (headEnd < split && DIACRITIC_CHAR.test(dst.visible[headEnd])) headEnd++;
          if (dst.offsets[headEnd - 1] - dst.offsets[left] + 1 !== headEnd - left) continue;
          const actions = [];
          for (const p of pairs) {
            actions.push([p.open, 1, retained && p === covering ? open : '']);
            actions.push([p.close, 1, p === covering ? close : '']);
          }
          if (!retained) actions.push([dst.offsets[split], 0, open]);
          if (!covering) actions.push([dst.offsets[right - 1] + 1, 0, close]);
          // Keep HTML/ASS tags and bidi controls at their original offsets.
          for (let k = left; k < split; k++) {
            if (/[ \tـ]/.test(dst.visible[k])) actions.push([dst.offsets[k], 1, '']);
          }
          if (!/^[وأإا]$/.test(pre)) actions.push([dst.offsets[headEnd - 1] + 1, 0, 'ـ']);
          chosen = { actions, last: j };
          break;
        }
        const prefix=corrected.slice(dst.offsets[left],dst.offsets[split]).replace(/["“”«»()\sـ]/g,'');
        const stem=corrected.slice(dst.offsets[split],dst.offsets[right-1]+1).replace(/["“”«»()]/g,'');
        if (rawNorm(prefix)!==pre || !INNER_OK.test(stem) || bookKey(stem)!==key) continue;
        // Do not consume punctuation inside a name or move surrounding punctuation.
        if (!/^[\u0621-\u065F\u0670-\u06D3 \t"“”«»()]+$/u.test(chunk)) continue;
        const shape=formatPrefix(prefix, pre);
        chosen={start,stop,value:shape+'"'+stem+'"',last:j};
        break;
      }
    }
    if (chosen) {
      edits.push(...(chosen.actions || [[chosen.start, chosen.stop - chosen.start, chosen.value]]));
      i = chosen.last;
    }
  }
  for (const [at, count, value] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) {
    corrected = corrected.slice(0, at) + value + corrected.slice(at + count);
  }
  return corrected;
}

module.exports = {
  geminiMediumThinking,
  isolateNamePrefixes, restoreNestedVoice, fixConfirmedVoiceParens, storedVoiceBook, regluePrefixMarks, markSplitNames, restoreWholeVoice, MAX_NAME_WORDS,
  applyPins, applyNameExclusions, keepSplitEntity, buildNameBook, applyNameBook, makeBook, bookKey, EXCLUDE_RAW, describeBook,
  updateSeriesMemory, mergeSeriesMemory, seriesInfoFromTarget, mergeSeriesNames,
  applyReplaceRules,
  fixMarks, propagateNames, collectNameCandidates, classifyNames, nameKey, tidyQuotes, tidyParens, TRANSLATOR_MODE, translatorFlags, splitGluedPrefixes, wrapMaddaNames, collectNameCandidatesT, propagateNamesT
};
