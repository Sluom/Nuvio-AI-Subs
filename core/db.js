const { MongoClient } = require('mongodb');
const crypto = require('crypto');

const MONGODB_URI = String(process.env.MONGODB_URI || '').trim();
const MONGO_URI_TRACKS = String(process.env.MONGO_URI_TRACKS || '').trim();

const MONGODB_DB = 'nuvio_ai_subs';
const TRACKS_DB = 'nuvio_tracks';

const CACHE_VERSION = 'v1';
const TTL_DAYS = 120;
const TRACKS_TTL_DAYS = 90;
const LISTS_TTL_DAYS = 7;
const LISTS_COLL = 'lists';
const RAW_NS = 'rawsrt';
const DAY_SECONDS = 24 * 60 * 60;
const RETRY_AFTER_MS = 30000;

let primaryDb = null;
let tracksDb = null;
let connectingPrimary = null;
let connectingTracks = null;
let retryAtPrimary = 0;
let retryAtTracks = 0;
let announcing = false;

const docId = (ns, key) => crypto.createHash('sha1').update(`${CACHE_VERSION}|${ns}|${key}`).digest('hex');

async function ensureTtlIndex(d, collName, indexName, seconds, partialFilter) {
  const options = { name: indexName, expireAfterSeconds: seconds };
  if (partialFilter) options.partialFilterExpression = partialFilter;
  try {
    await d.collection(collName).createIndex({ updatedAt: 1 }, options);
    return true;
  } catch (e) {
    const conflict = e && (e.code === 85 || e.code === 86 || e.codeName === 'IndexOptionsConflict' || e.codeName === 'IndexKeySpecsConflict');
    if (!conflict) {
      console.log(`[MongoDB] تعذر إنشاء فهرس الانتهاء ${indexName} لمجموعة ${collName}: ${e.message}`);
      return false;
    }
    try {
      await d.command({ collMod: collName, index: { name: indexName, expireAfterSeconds: seconds } });
      console.log(`[MongoDB] تم تحديث مدة فهرس ${indexName} في ${collName} إلى ${Math.round(seconds / DAY_SECONDS)} يوم.`);
      return true;
    } catch (e2) {
      console.log(`[MongoDB] تعذر ضبط فهرس الانتهاء ${indexName} لمجموعة ${collName}: ${e2.message}.`);
      return false;
    }
  }
}

async function getPrimaryDb() {
  if (!MONGODB_URI) return null;
  if (primaryDb) return primaryDb;
  if (Date.now() < retryAtPrimary) return null;

  if (!connectingPrimary) {
    connectingPrimary = (async () => {
      try {
        const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000, maxPoolSize: 10 });
        await client.connect();
        const d = client.db(MONGODB_DB);
        const ttlSeconds = TTL_DAYS * DAY_SECONDS;
        await ensureTtlIndex(d, 'docs', 'updatedAt_1', ttlSeconds);
        await ensureTtlIndex(d, 'maps', 'updatedAt_1', ttlSeconds);
        primaryDb = d;
        if (!announcing) console.log(`[MongoDB] متصل ✅ أساسية ${TTL_DAYS} يوم`);
        return d;
      } catch (e) {
        retryAtPrimary = Date.now() + RETRY_AFTER_MS;
        console.log(`[MongoDB] فشل الاتصال بالأساسية: ${e.message}. إعادة المحاولة لاحقاً.`);
        return null;
      } finally {
        connectingPrimary = null;
      }
    })();
  }
  return connectingPrimary;
}

async function getTracksDb() {
  if (!MONGO_URI_TRACKS) return null;
  if (tracksDb) return tracksDb;
  if (Date.now() < retryAtTracks) return null;

  if (!connectingTracks) {
    connectingTracks = (async () => {
      try {
        const client = new MongoClient(MONGO_URI_TRACKS, { serverSelectionTimeoutMS: 8000, maxPoolSize: 10 });
        await client.connect();
        const d = client.db(TRACKS_DB);
        const ttlSeconds = TRACKS_TTL_DAYS * DAY_SECONDS;
        await ensureTtlIndex(d, 'docs', 'updatedAt_1', ttlSeconds);
        await ensureTtlIndex(d, LISTS_COLL, 'updatedAt_1', LISTS_TTL_DAYS * DAY_SECONDS);
        tracksDb = d;
        if (!announcing) console.log(`[MongoDB] متصل ✅ تراكات ${TRACKS_TTL_DAYS} يوم`);
        return d;
      } catch (e) {
        retryAtTracks = Date.now() + RETRY_AFTER_MS;
        console.log(`[MongoDB] فشل الاتصال بقاعدة التراكات: ${e.message}. إعادة المحاولة لاحقاً.`);
        return null;
      } finally {
        connectingTracks = null;
      }
    })();
  }
  return connectingTracks;
}

function getTargetDb(ns) {
  return (ns === RAW_NS) ? getTracksDb() : getPrimaryDb();
}

async function init() {
  if (!MONGODB_URI) console.log('[MongoDB] MONGODB_URI غير موجود للأساسية.');
  if (!MONGO_URI_TRACKS) console.log('[MongoDB] MONGO_URI_TRACKS غير موجود للتراكات.');
  
  announcing = true;
  let p = null, t = null;
  try {
    [p, t] = await Promise.all([getPrimaryDb(), getTracksDb()]);
  } finally {
    announcing = false;
  }
  const parts = [];
  if (p) parts.push(`أساسية ${TTL_DAYS} يوم`);
  if (t) parts.push(`تراكات ${TRACKS_TTL_DAYS} يوم`);
  if (parts.length) console.log(`[MongoDB] متصل ✅ ${parts.join(' | ')}`);
  return !!(p || t);
}

async function loadDoc(ns, key) {
  const d = await getTargetDb(ns);
  if (!d) return null;
  try {
    const doc = await d.collection('docs').findOne({ _id: docId(ns, key) });
    return doc ? doc.value : null;
  } catch (e) {
    console.log(`[MongoDB] فشلت القراءة (${ns}): ${e.message}`);
    return null;
  }
}

async function saveDoc(ns, key, value) {
  const d = await getTargetDb(ns);
  if (!d) return false;
  try {
    await d.collection('docs').updateOne(
      { _id: docId(ns, key) },
      { $set: { ns, value, updatedAt: new Date() } },
      { upsert: true }
    );
    return true;
  } catch (e) {
    console.log(`[MongoDB] فشل الحفظ (${ns}): ${e.message}`);
    return false;
  }
}

async function loadMap(ns, key) {
  const out = new Map();
  const d = await getPrimaryDb();
  if (!d) return out;
  try {
    const doc = await d.collection('maps').findOne({ _id: docId(ns, key) });
    if (doc && doc.data) {
      for (const [k, v] of Object.entries(doc.data)) {
        const id = Number(k);
        if (Number.isInteger(id) && v != null) out.set(id, v);
      }
    }
  } catch (e) {
    console.log(`[MongoDB] فشلت قراءة الخريطة (${ns}): ${e.message}`);
  }
  return out;
}

async function saveMap(ns, key, entries) {
  if (!entries || entries.length === 0) return false;
  const d = await getPrimaryDb();
  if (!d) return false;
  const set = { ns, updatedAt: new Date() };
  for (const [id, value] of entries) set[`data.${id}`] = value;
  try {
    await d.collection('maps').updateOne({ _id: docId(ns, key) }, { $set: set }, { upsert: true });
    return true;
  } catch (e) {
    console.log(`[MongoDB] فشل حفظ الخريطة (${ns}): ${e.message}`);
    return false;
  }
}

async function deleteDoc(ns, key) {
  const d = await getTargetDb(ns);
  if (!d) return -1;
  try {
    const r = await d.collection('docs').deleteOne({ _id: docId(ns, key) });
    return (r && r.deletedCount) || 0;
  } catch (e) {
    console.log(`[MongoDB] فشل الحذف (${ns}): ${e.message}`);
    return -1;
  }
}

async function deleteMap(ns, key) {
  const d = await getPrimaryDb();
  if (!d) return -1;
  try {
    const r = await d.collection('maps').deleteOne({ _id: docId(ns, key) });
    return (r && r.deletedCount) || 0;
  } catch (e) {
    console.log(`[MongoDB] فشل حذف الخريطة (${ns}): ${e.message}`);
    return -1;
  }
}

async function existingDocKeys(ns, keys) {
  const d = await getTargetDb(ns);
  if (!d) return null;
  const byId = new Map();
  for (const k of keys) byId.set(docId(ns, k), k);
  const ids = [...byId.keys()];
  const found = new Set();
  try {
    for (let i = 0; i < ids.length; i += 800) {
      const rows = await d.collection('docs').find({ _id: { $in: ids.slice(i, i + 800) } }, { projection: { _id: 1 } }).toArray();
      for (const r of rows) found.add(byId.get(r._id));
    }
    return found;
  } catch (e) {
    console.log(`[MongoDB] فشل فحص وجود المستندات (${ns}): ${e.message}`);
    return null;
  }
}

async function saveLink(id, value) {
  const d = await getPrimaryDb();
  if (!d) return false;
  try {
    await d.collection('links').updateOne(
      { _id: String(id) },
      { $set: { value: String(value), updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true }
    );
    return true;
  } catch (e) {
    console.log(`[MongoDB] فشل حفظ رابط الإعداد: ${e.message}`);
    return false;
  }
}

async function loadLink(id) {
  const d = await getPrimaryDb();
  if (!d) return { ok: false, value: null };
  try {
    const doc = await d.collection('links').findOne({ _id: String(id) });
    return { ok: true, value: doc ? doc.value : null };
  } catch (e) {
    console.log(`[MongoDB] فشلت قراءة رابط الإعداد: ${e.message}`);
    return { ok: false, value: null };
  }
}

async function stats() {
  const read = async d => {
    if (!d) return null;
    try {
      const s = await d.command({ dbStats: 1 });
      return { usedMB: ((s.dataSize || 0) + (s.indexSize || 0)) / 1048576 };
    } catch (e) {
      return null;
    }
  };
  const [p, t] = await Promise.all([getPrimaryDb(), getTracksDb()]);
  const [primary, tracks] = await Promise.all([read(p), read(t)]);
  return primary || tracks ? { primary, tracks } : null;
}

async function savePins(sid, value) {
  const d = await getPrimaryDb();
  if (!d) return false;
  try {
    await d.collection('pins').updateOne(
      { _id: String(sid) },
      { $set: { value, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true }
    );
    return true;
  } catch (e) {
    console.log(`[MongoDB] فشل حفظ الأسماء المثبّتة: ${e.message}`);
    return false;
  }
}

async function setNameEdit(sid, expected, value, undo, previousId) {
  const d = await getPrimaryDb();
  if (!d) return false;
  const filter = { _id: String(sid), value: expected };
  if (previousId) filter['nameUndo.id'] = previousId;
  const update = { $set: { value, updatedAt: new Date() } };
  if (undo) update.$set.nameUndo = undo;
  else update.$unset = { nameUndo: '' };
  try {
    const result = await d.collection('pins').updateOne(filter, update, { upsert: expected === null && !previousId });
    return !!(result.matchedCount || result.upsertedCount);
  } catch (e) {
    if (e.code === 11000) return false;
    throw e;
  }
}

async function writeNameTrack(key, before, after, edit, undoId) {
  const d = await getPrimaryDb();
  if (!d) throw new Error('Database unavailable');
  const external = key.startsWith('external:');
  const filter = { _id: external ? key.slice(9) : docId('job', key), 'value.content': before };
  if (external) filter.owner = require('./external').owner;
  const update = { $set: { 'value.content': after, updatedAt: new Date() } };
  if (edit) update.$set.nameEdit = edit;
  else {
    filter['nameEdit.id'] = undoId;
    update.$unset = { nameEdit: '' };
  }
  if (external) { update.$inc = { rev: 1 }; update.$set.signature = null; }
  const result = await d.collection(external ? 'externalTracks' : 'docs').updateOne(filter, update);
  return result.matchedCount > 0;
}

async function* nameEditedTracks(id) {
  const d = await getPrimaryDb();
  if (!d) throw new Error('Database unavailable');
  yield* d.collection('externalTracks').find({ owner: require('./external').owner, 'nameEdit.id': id },
    { projection: { 'value.content': 1, nameEdit: 1 } });
  yield* d.collection('docs').find({ ns: 'job', 'nameEdit.id': id },
    { projection: { 'value.content': 1, nameEdit: 1 } });
}

async function loadPins(sid) {
  const d = await getPrimaryDb();
  if (!d) return { ok: false, value: null };
  try {
    const doc = await d.collection('pins').findOne({ _id: String(sid) });
    return { ok: true, value: doc ? doc.value : null, undo: doc?.nameUndo };
  } catch (e) {
    console.log(`[MongoDB] فشلت قراءة الأسماء المثبّتة: ${e.message}`);
    return { ok: false, value: null };
  }
}

async function purgeRange(kind, from, to, dryRun) {
  const range = { $gte: from, $lt: to };
  const out = { docs: 0, maps: 0 };
  const run = async (coll, filter) => {
    if (dryRun) return await coll.countDocuments(filter);
    const r = await coll.deleteMany(filter);
    return (r && r.deletedCount) || 0;
  };
  try {
    if (kind === 'tracks') {
      const d = await getTracksDb();
      if (!d) return null;
      out.docs = await run(d.collection('docs'), { ns: RAW_NS, updatedAt: range });
    } else {
      const d = await getPrimaryDb();
      if (!d) return null;
      out.docs = await run(d.collection('docs'), { ns: 'job', 'value.content': { $exists: true }, updatedAt: range });
      out.maps = await run(d.collection('maps'), { ns: 'line', updatedAt: range });
    }
    return out;
  } catch (e) {
    console.log(`[MongoDB] فشل المسح بالتاريخ (${kind}): ${e.message}`);
    return null;
  }
}

const listId = (ep, keyHash) => crypto.createHash('sha1').update(`${CACHE_VERSION}|list|${ep}|${keyHash}`).digest('hex');

async function loadList(ep, keyHash) {
  const d = await getTracksDb();
  if (!d) return null;
  try {
    const coll = d.collection(LISTS_COLL);
    let doc = await coll.findOne({ _id: listId(ep, keyHash) });
    if (!doc) doc = await coll.findOne({ fin: String(ep), $or: [{ kh: String(keyHash) }, { kh: { $exists: false } }] });
    return doc ? { ...doc.value, finalTargetId: doc.fin, savedAt: doc.updatedAt ? new Date(doc.updatedAt).getTime() : 0 } : null;
  } catch (e) {
    console.log(`[MongoDB] فشلت قراءة القائمة المحفوظة: ${e.message}`);
    return null;
  }
}

async function saveList(ep, keyHash, fin, value) {
  const d = await getTracksDb();
  if (!d) return false;
  try {
    await d.collection(LISTS_COLL).updateOne(
      { _id: listId(ep, keyHash) },
      { $set: { ep: String(ep), fin: String(fin || ep), kh: String(keyHash), value, updatedAt: new Date() } },
      { upsert: true }
    );
    return true;
  } catch (e) {
    console.log(`[MongoDB] فشل حفظ القائمة: ${e.message}`);
    return false;
  }
}

async function deleteLists(ids) {
  const arr = [...new Set((ids || []).map(String).filter(Boolean))];
  if (!arr.length) return 0;
  const d = await getTracksDb();
  if (!d) return -1;
  try {
    const r = await d.collection(LISTS_COLL).deleteMany({ $or: [{ ep: { $in: arr } }, { fin: { $in: arr } }] });
    return (r && r.deletedCount) || 0;
  } catch (e) {
    console.log(`[MongoDB] فشل حذف القوائم المحفوظة: ${e.message}`);
    return -1;
  }
}

async function saveSrcPins(imdb, value) {
  const d = await getPrimaryDb();
  if (!d) return false;
  try {
    await d.collection('srcpins').updateOne(
      { _id: String(imdb) },
      { $set: { value, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true }
    );
    return true;
  } catch (e) {
    console.log(`[MongoDB] فشل حفظ تثبيت المصدر: ${e.message}`);
    return false;
  }
}

async function loadSrcPins(imdb) {
  const d = await getPrimaryDb();
  if (!d) return { ok: false, value: null };
  try {
    const doc = await d.collection('srcpins').findOne({ _id: String(imdb) });
    return { ok: true, value: doc ? doc.value : null, at: doc && doc.updatedAt ? new Date(doc.updatedAt).getTime() : 0 };
  } catch (e) {
    console.log(`[MongoDB] فشلت قراءة تثبيت المصدر: ${e.message}`);
    return { ok: false, value: null };
  }
}

async function listSrcPins() {
  const d = await getPrimaryDb();
  if (!d) return { ok: false, rows: [] };
  try {
    const docs = await d.collection('srcpins').find({}).limit(200).toArray();
    return { ok: true, rows: docs.map(x => ({ imdb: String(x._id), value: x.value })) };
  } catch (e) {
    console.log(`[MongoDB] فشلت قراءة قائمة تثبيت المصادر: ${e.message}`);
    return { ok: false, rows: [] };
  }
}

async function deleteSrcPins(imdb) {
  const d = await getPrimaryDb();
  if (!d) return false;
  try {
    await d.collection('srcpins').deleteOne({ _id: String(imdb) });
    return true;
  } catch (e) {
    console.log(`[MongoDB] فشل حذف تثبيت المصدر: ${e.message}`);
    return false;
  }
}

async function withSimklState(chat, work) {
  const database = await getPrimaryDb();
  if (!database) throw new Error('simkl storage unavailable');
  const collection = database.collection('simkl');
  const _id = String(chat);
  const owner = crypto.randomUUID();
  try {
    await collection.updateOne({ _id }, { $setOnInsert: { state: {} } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  const doc = await collection.findOneAndUpdate({
    _id, $or: [{ lease: { $exists: false } }, { lease: { $lt: new Date() } }]
  }, { $set: { owner, lease: new Date(Date.now() + 180000) } }, { returnDocument: 'after', includeResultMetadata: false });
  if (!doc) return false;
  const save = async () => {
    const result = await collection.updateOne({ _id, owner }, { $set: { state: doc.state } });
    if (!result.matchedCount) throw new Error('simkl lease expired');
  };
  try {
    await work(doc.state, save);
    return true;
  } finally {
    await collection.updateOne({ _id, owner }, { $unset: { owner: '', lease: '' } });
  }
}

module.exports = { getPrimaryDb, setNameEdit, writeNameTrack, nameEditedTracks, withSimklState, LISTS_TTL_DAYS, init, loadDoc, saveDoc, loadMap, saveMap, deleteDoc, deleteMap, existingDocKeys, stats, saveLink, loadLink, purgeRange, savePins, loadPins, loadList, saveList, deleteLists, saveSrcPins, loadSrcPins, listSrcPins, deleteSrcPins };
