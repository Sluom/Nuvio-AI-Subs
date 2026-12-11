'use strict';

// Read-only AI Name Guard and BEST helpers, preserved from e146eab before ARA rollback.

const AR = '\\u0621-\\u065F\\u0670-\\u06D3';

const TOKEN_RE = new RegExp('[' + AR + ']+', 'g');

const DIAC = /[\u064B-\u065F\u0670\u0640]/g;
const bookKey = s => String(s)
  .replace(DIAC, '')
  .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
  .replace(/\s+/g, ' ').trim();
const rawNorm = s => String(s).replace(DIAC, '');
const TANWEEN_OR_END_SHADDA_YA = /[\u064B-\u064D]|[\u064A\u0649]\u0651$/;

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

const nameKey = w => String(w).replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا');

const HARD = new Set(EXCLUDE_RAW.split(/\s+/).filter(Boolean).map(nameKey));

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

module.exports = { acceptsNamePrefix, nameGuardForms, nameMarkSpans, nameGuardAmbiguousContext };

