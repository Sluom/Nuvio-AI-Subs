'use strict';
const { TSUBDL, sourceId, pinKeySite } = require('./source-identity');

const database = (() => {
  const { MongoClient } = require('mongodb');
  const crypto = require('crypto');

  const MONGODB_URI = String(process.env.MONGODB_URI || '').trim();
  const MONGO_URI_TRACKS = String(process.env.MONGO_URI_TRACKS || '').trim();

  const MONGODB_DB = 'nuvio_ai_subs';
  const TRACKS_DB = 'nuvio_tracks';

  const CACHE_VERSION = 'v1';
  const TTL_DAYS = 200;
  const TRACKS_TTL_DAYS = 90;
  const LISTS_TTL_DAYS = 90;
  const LISTS_COLL = 'lists';
  const RAW_NS = 'rawsrt';
  const SUBDL_EXTENDED_NAMESPACES = new Set(['subdl-extended-raw', 'subdl-extended-list', 'subdl-extended-done', 'subdl-extended-receipt']);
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
          void Promise.resolve(d.collection('telegramBatches').createIndex({ jobUntil: 1 }, {
            name: 'episode_lease_ttl', expireAfterSeconds: 0
          })).catch(e => console.log('[MongoDB] batch episode lease index: ' + e.message));
          void Promise.resolve(d.collection('telegramBatches').createIndex({ chat: 1, pending: 1 }, {
            name: 'pending_batch_reports', partialFilterExpression: { pending: true }
          })).catch(e => console.log('[MongoDB] batch report index: ' + e.message));
          void Promise.resolve(d.collection('docs').createIndex({ 'value.ai.id': 1 }, {
            name: 'ai_job_episode_lookup', partialFilterExpression: { 'value.ai.id': { $exists: true } }
          })).catch(e => console.log('[MongoDB] AI job index: ' + e.message));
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
          void Promise.all(['ep', 'fin'].map(k => d.collection(LISTS_COLL).createIndex({ [k]: 1 }, { name: 'ai_list_' + k })))
            .catch(e => console.log('[MongoDB] AI list index: ' + e.message));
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
    return (ns === RAW_NS || SUBDL_EXTENDED_NAMESPACES.has(ns)) ? getTracksDb() : getPrimaryDb();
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

  async function aiJobsByEpisode(ids) {
    const d = await getTargetDb('job');
    if (!d) return null;
    try {
      const find = { ns: 'job', 'value.ai.id': { $in: ids }, 'value.content': { $exists: true } };
      const docs = await d.collection('docs').find(find, { projection: { 'value.ai': 1 } }).limit(6000).toArray();
      return docs.map(row => row.value.ai);
    } catch { return null; }
  }
  async function savedListsForEpisodes(ids) {
    const d = await getTracksDb();
    if (!d) return null;
    try {
      const out = [];
      for (let i = 0; i < ids.length; i += 100) {
        const group = ids.slice(i, i + 100).filter(id => require('./core-support').aiJobs.validId(id));
        const slots = group.map(id => new RegExp('^ai-slots:' + id + ':(?:srt|ass):[0-9a-f]{24}$'));
        const result = await d.collection(LISTS_COLL).find({
          $or: [{ ep: { $in: [...group, ...slots] } }, { fin: { $in: group } }]
        }, { projection: { ep: 1, kh: 1, 'value.subs': 1, 'value.slots': 1, 'value.repairs': 1, 'value.pool': 1 } }).limit(1200).toArray();
        out.push(...result);
      }
      return out;
    } catch { return null; }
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

  const araVoiceBookRef = key => docId('names', key);
  async function loadAraVoiceBook(ref, id, generation, exactLegacyUrl = false) {
    const d = await getPrimaryDb();
    if (!d || !/^[a-f0-9]{40}$/.test(ref || '')) return null;
    const scope = { 'ara.id': id, 'ara.generation': generation || null };
    const row = await d.collection('maps').findOne({
      _id: ref, ns: 'names',
      ...(exactLegacyUrl && !generation ? { $or: [scope, { ara: { $exists: false } }] } : scope)
    }, { projection: { 'data.1': 1 }, maxTimeMS: 600 });
    return row?.data?.[1] || null;
  }

  async function araVoiceSourceLists(id) {
    const d = await getTracksDb();
    if (!d) return [];
    const rows = await d.collection(LISTS_COLL).find({
      $or: [{ ep: id }, { fin: id }], 'value.v': 1
    }, { projection: { 'value.subs': 1 }, maxTimeMS: 400 }).limit(33).toArray();
    return rows.length <= 32 ? rows.flatMap(row => Array.isArray(row.value?.subs) ? row.value.subs : []) : [];
  }

  async function existingLineMaps(candidates) {
    const d = await getPrimaryDb();
    if (!d) return new Set();
    const ids = new Map(candidates.map(c => [docId('line', c.key), c]));
    const rows = await d.collection('maps').find({ _id: { $in: [...ids.keys()] } }, { projection: { ara: 1 } }).toArray();
    const found = new Set();
    for (const row of rows) {
      const c = ids.get(row._id);
      if (c && (row.ara?.generation || null) === (c.generation || null)) found.add(c.key);
    }
    return found;
  }

  async function saveMap(ns, key, entries, ara = null) {
    if (!entries || entries.length === 0) return false;
    const d = await getPrimaryDb();
    if (!d) return false;
    const set = { ns, updatedAt: new Date(), ...(ara ? { ara } : {}) };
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

  async function markAraCleared(ids, generation) {
    const d = await getPrimaryDb();
    if (!d) return false;
    const docs = d.collection('docs');
    const result = await docs.bulkWrite(ids.map(id => ({
      updateOne: { filter: { _id: docId('ara-clear', id) },
        update: { $set: { ns: 'ara-clear', value: { generation } } }, upsert: true }
    })), { writeConcern: { w: 'majority' } });
    return result.isOk() && result.matchedCount + result.upsertedCount === ids.length;
  }

  async function araClearGeneration(id) {
    if (!MONGODB_URI) return null;
    const d = await getPrimaryDb();
    if (!d) throw Error('ARA reset state not available');
    const row = await d.collection('docs').findOne({ _id: docId('ara-clear', id) });
    if (!row) return null;
    if (!row.value?.generation) throw Error('ARA reset state is invalid');
    return row.value.generation;
  }

  async function deleteAraCorrections(ids, keys) {
    const d = await getPrimaryDb();
    if (!d) return { corrected: -1, lines: -1, names: -1 };
    const remove = async (coll, ns, items, ownerField) => {
      try {
        const c = d.collection(coll);
        const filter = { ns, $or: [
          { _id: { $in: [...items].map(key => docId(ns, key)) } },
          { [ownerField]: { $in: ids } }
        ] };
        const r = await c.deleteMany(filter, { writeConcern: { w: 'majority' } });
        if (!r.acknowledged || await c.findOne(filter, { projection: { _id: 1 } })) return -1;
        return r.deletedCount;
      } catch (e) {
        console.log(`[MongoDB] ARA clear: ${ns} failed (${e?.code || e?.name || 'unknown'})`);
        return -1;
      }
    };
    const [corrected, lines, names] = await Promise.all([
      remove('docs', 'job', keys.jobs, 'value.ara.id'),
      remove('maps', 'line', keys.lines, 'ara.id'),
      remove('maps', 'names', keys.names, 'ara.id')
    ]);
    return { corrected, lines, names };
  }

  async function prepareAraMaps(keys, generation) {
    const d = await getPrimaryDb();
    if (!d) return false;
    const r = await d.collection('maps').deleteMany({
      _id: { $in: [docId('line', keys.line), docId('names', keys.names)] },
      ns: { $in: ['line', 'names'] }, 'ara.generation': { $ne: generation }
    }, { writeConcern: { w: 'majority' } });
    return r.acknowledged === true;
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

  async function araCorrectionSources(keys) {
    if (!keys.length) return new Map();
    const d = await getTargetDb('job');
    if (!d) return null;
    const byId = new Map(keys.map(key => [docId('job', key), key]));
    const ids = [...byId.keys()];
    const found = new Map();
    try {
      for (let i = 0; i < ids.length; i += 800) {
        const rows = await d.collection('docs').find({ _id: { $in: ids.slice(i, i + 800) } },
          { projection: { 'value.ara.source': 1 } }).toArray();
        for (const row of rows) found.set(byId.get(row._id), row.value?.ara?.source);
      }
      return found;
    } catch { return null; }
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
    if (external) filter.owner = externalTracks.owner;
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
    yield* d.collection('externalTracks').find({ owner: externalTracks.owner, 'nameEdit.id': id },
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

  return { getPrimaryDb, setNameEdit, writeNameTrack, nameEditedTracks, withSimklState, LISTS_TTL_DAYS, init, loadDoc, saveDoc, loadMap, araVoiceBookRef, loadAraVoiceBook, araVoiceSourceLists, existingLineMaps, saveMap, deleteDoc, deleteMap, markAraCleared, araClearGeneration, deleteAraCorrections, prepareAraMaps, existingDocKeys, araCorrectionSources, aiJobsByEpisode, savedListsForEpisodes, stats, saveLink, loadLink, purgeRange, savePins, loadPins, loadList, saveList, deleteLists, saveSrcPins, loadSrcPins, listSrcPins, deleteSrcPins };
})();

const externalTracks = (() => {
  const crypto = require('node:crypto');
  const db = database;
  const digest = v => crypto.createHash('sha256').update(v).digest('hex');
  const token = () => crypto.randomBytes(12).toString('hex');
  const owner = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  async function collection(name) {
    const d = await db.getPrimaryDb();
    if (!d) throw new Error('تعذرت قراءة قاعدة البيانات');
    return d.collection(name);
  }
  async function binding() {
    return (await collection('externalBindings')).findOne({ _id: owner });
  }
  async function bind(link) {
    if (!/^x[\w-]{22}$/.test(link) || !(await db.loadLink(link)).value) throw new Error('رابط تثبيت الإضافة غير معروف');
    await (await collection('externalBindings')).updateOne({ _id: owner }, { $set: { link } }, { upsert: true });
  }
  async function authorized(link) {
    if (!owner || !link) return false;
    return (await binding())?.link === link;
  }
  async function list(filter) {
    if (!owner) return [];
    return (await collection('externalTracks')).find({ owner, ...filter }, {
      projection: { name: 1, target: 1, series: 1, 'value.ext': 1, 'value.lang': 1, 'value.ai': 1, rev: 1 }
    }).toArray();
  }
  async function get(id) {
    return (await collection('externalTracks')).findOne({ _id: id, owner });
  }
  async function change(track, set, unset = {}) {
    const result = await (await collection('externalTracks')).updateOne({ _id: track._id, owner, rev: track.rev },
      { $set: set, $inc: { rev: 1 }, ...(Object.keys(unset).length ? { $unset: unset } : {}) });
    if (!result.matchedCount) throw new Error('التراك تغيّر. افتح آخر نسخة وجرّب بعدها');
  }
  async function save(draft, value, prior) {
    const snapshot = { value, source: draft.source, signature: draft.signature };
    if (prior) {
      await change(prior, { ...snapshot, previous: { value: prior.value, source: prior.source, signature: prior.signature } }, { nameEdit: '' });
      return prior._id;
    }
    const id = draft._id;
    await (await collection('externalTracks')).updateOne({ _id: id, owner }, { $setOnInsert: {
      owner, target: draft.target, series: draft.target?.split(':')[0], name: draft.name, ...snapshot, rev: 1
    } }, { upsert: true });
    return id;
  }
  async function blob(bytes) {
    const id = digest(owner + '|' + digest(bytes));
    await (await collection('externalOriginals')).updateOne({ _id: id, owner }, { $setOnInsert: { bytes: bytes.toString('base64') } }, { upsert: true });
    return id;
  }
  async function original(source) {
    const row = await (await collection('externalOriginals')).findOne({ _id: source.hash, owner });
    if (!row) throw new Error('تعذرت قراءة الملف الأصلي');
    return Buffer.from(row.bytes, 'base64');
  }
  return { owner, digest, token, collection, binding, bind, authorized, list, get, change, save, blob, original };
})();

// An episode without results is re-requested as tt:1:<absolute number>; its pins still belong to the original season.
const pinSeasonRemaps = (() => {
  const known = new Map();
  const keyOf = id => 'pin_season_' + id;
  const form = /^(tt\d+):(\d+):\d+$/;
  function note(remapped, original) {
    const to = form.exec(String(remapped || '')), from = form.exec(String(original || ''));
    if (!to || !from || to[1] !== from[1] || Number(to[2]) !== 1 || Number(from[2]) <= 1) return;
    const season = Number(from[2]);
    if (known.get(remapped) === season) return;
    known.set(remapped, season);
    if (known.size > 500) known.delete(known.keys().next().value);
    Promise.resolve().then(() => database.saveDoc('job', keyOf(remapped), { season })).catch(() => {});
  }
  async function load(id) {
    if (known.has(id)) return;
    let timer;
    const doc = await Promise.race([
      Promise.resolve().then(() => database.loadDoc('job', keyOf(id))),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 1500); })
    ]).catch(() => null).finally(() => clearTimeout(timer));
    if (Number.isInteger(doc?.season)) known.set(id, doc.season);
  }
  return { note, load, get: id => known.get(id) };
})();

const createSourcePins = (engine = 'ara') => {
  const keyOf = imdb => engine === 'ai' ? 'ai:' + imdb : imdb;
  const { releaseName } = require('./core-support').aiJobs;
  const crypto = require('crypto');
  const db = database;

  const MAX_PINS_PER_SERIES = 8;
  const FRESH_MS = 60 * 1000;
  const READ_MS = 1500;

  const mem = new Map();
  const listeners = [];
  let pending = Promise.resolve();

  function onChange(fn) { if (typeof fn === 'function') listeners.push(fn); }
  function fire() { for (const f of listeners) { try { f(); } catch (e) { } } }

  const imdbOf = id => { const m = /^(tt\d+)/.exec(String(id || '')); return m ? m[1] : ''; };
  const kindOf = k => (k === 'a' || k === 'ass' ? 'ass' : (k === 's' || k === 'srt' ? 'srt' : ''));
  // A pin without `season` covers every season; a pin with `season` covers that season only.
  const validSeason = v => Number.isInteger(v) && v >= 0;
  const seasonOf = id => {
    const m = /^tt\d+:(\d+):\d+/.exec(String(id || ''));
    return m ? pinSeasonRemaps.get(String(id)) ?? Number(m[1]) : null;
  };
  const seasonArg = (id, season) => season === undefined ? seasonOf(id)
    : (season !== null && /^\d+$/.test(String(season)) ? Number(season) : null);

  // The season's own pins replace the all-season pins of the same kind (SRT or ASS).
  function forSeason(pins, season) {
    const own = season === null ? [] : pins.filter(p => p.season === season);
    const owned = new Set(own.map(p => p.kind));
    return own.concat(pins.filter(p => p.season === undefined && !owned.has(p.kind)));
  }

  function packOf(url) {
    const u = String(url || '').trim();
    if (!u) return '';
    let path = '';
    try {
      const parsed = new URL(u);
      if (parsed.hostname === 'subdl-extended.invalid') return require('../sources/subdl-extended').parseRef(u)?.pack || '';
      path = parsed.pathname;
    } catch (e) { path = u.split('?')[0]; }
    const segs = path.split('/').filter(Boolean);
    if (!segs.length) return '';
    let last = segs[segs.length - 1].toLowerCase();
    if (last === 'download' && segs.length > 1) last = segs[segs.length - 2];
    last = last.replace(/\.(zip|srt|ass|ssa|gz|rar|7z)$/i, '').slice(0, 40);
    return (last.length >= 4 && /\d/.test(last)) ? last : '';
  }

  const normName = s => engine === 'ai' ? releaseName(s) : String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const nameOfItem = x => String((x && (x.name || x.fileName || x.title || x.origName)) || '').trim();
  const siteOfItem = x => sourceId(String((x && (x._site || x._source)) || '').toLowerCase());
  const sameRelease = (a, b) => sourceId(a.site) === sourceId(b.site) && (engine !== 'ai' || a.lang === b.lang) && (a.pack && b.pack
    ? a.pack === b.pack
    : !!(a.name && b.name && normName(a.name) === normName(b.name)));

  function tokenOf(pin) {
    return crypto.createHash('sha256')
      .update(JSON.stringify([pin.kind, pin.track, pinKeySite(pin.site), pin.pack, pin.name, pin.at, pin.revision, ...(engine === 'ai' ? [pin.lang] : []),
        ...(pin.season === undefined ? [] : ['s' + pin.season])]))
      .digest('hex').slice(0, 16);
  }

  function matches(pin, item) {
    if (!pin || !item || !item.url) return false;
    const s = siteOfItem(item);
    if (pin.site && s && sourceId(pin.site) !== s) return false;
    if (engine === 'ai' && (!s || pin.lang !== item.lang)) return false;
    const pack = engine === 'ai' ? (item.pack || '') : packOf(item.url);
    if (pin.pack && pack) {
      if (pin.pack === pack) return true;
      if (pin.strictPack) return false;
    }
    const n = normName(nameOfItem(item));
    return !!(pin.name && n && n === normName(pin.name));
  }

  const sigOf = x => (x && x._sig && !/^wyzie:/.test(String(x._sig))) ? String(sourceId(x._site)) + '|' + String(x._sig) : '';

  function applyPins(list, pins, kind, matchesPin = matches) {
    const mine = (pins || []).filter(p => p && p.kind === kind && p.track >= 1).sort((a, b) => a.track - b.track);
    const none = { list, placed: [], missing: mine };
    if (!mine.length || !Array.isArray(list) || !list.length) return none;
    const locked = new Map();
    const lockedItems = new Set();
    const missing = [];
    const lockedBy = new Map();
    for (const p of mine) {
      const idx = p.track - 1;
      if (locked.has(idx)) { missing.push(p); continue; }
      const hit = list.find(x => x && !lockedItems.has(x) && matchesPin(p, x));
      if (!hit) { missing.push(p); continue; }
      locked.set(idx, hit);
      lockedItems.add(hit);
      lockedBy.set(hit, p);
    }
    if (!locked.size) return { list, placed: [], missing };
    const lockedSigs = new Set([...lockedItems].map(sigOf).filter(Boolean));
    const rest = [];
    const dups = [];
    for (const x of list) {
      if (lockedItems.has(x)) continue;
      const sg = sigOf(x);
      (sg && lockedSigs.has(sg) ? dups : rest).push(x);
    }
    const maxIdx = Math.max(...locked.keys());
    const out = [];
    const fill = dups.slice();
    for (let i = 0; i <= maxIdx || rest.length; i++) {
      if (locked.has(i)) out.push(locked.get(i));
      else if (rest.length) out.push(rest.shift());
      else if (i < maxIdx && fill.length) out.push(fill.shift());
    }
    const final = [...out, ...fill];
    const placed = [...lockedItems].map(item => ({ pin: lockedBy.get(item), track: final.indexOf(item) + 1, item }));
    return { list: final, placed, missing };
  }

  function firstSlots(pins) {
    return ['srt', 'ass'].flatMap(kind => {
      const ordered = pins.filter(pin => pin.kind === kind).sort((a, b) => a.track - b.track);
      if (!ordered.length) return [];
      const [first, ...rest] = ordered;
      return [{ ...first, track: 1, strictPack: true }, ...rest.filter(pin => !sameRelease(pin, first))];
    });
  }

  const clean = v => {
    const arr = v && Array.isArray(v.pins) ? v.pins : [];
    return arr.filter(p => p && kindOf(p.kind) && Number.isInteger(p.track) && p.track >= 1 && p.track <= 4 &&
        (p.season === undefined || validSeason(p.season)))
      .map(p => sourceId(p.site) === p.site ? p : { ...p, site: sourceId(p.site) });
  };

  async function forSeries(id, season) {
    const pins = await allFor(id);
    if (!pins.some(p => p.season !== undefined)) return pins;
    if (season === undefined) await loadRemap(id);
    return forSeason(pins, seasonArg(id, season));
  }

  async function loadRemap(id) {
    if (/^tt\d+:1:\d+$/.test(String(id || ''))) await pinSeasonRemaps.load(String(id));
  }

  async function hasSeasonPins(id) {
    return (await allFor(id)).some(p => p.season !== undefined);
  }

  async function allFor(id) {
    const imdb = imdbOf(id);
    if (!imdb) return [];
    const hit = mem.get(imdb);
    if (hit && Date.now() - hit.at < FRESH_MS) return hit.pins.slice();
    let timer;
    const r = await Promise.race([
      db.loadSrcPins(keyOf(imdb)),
      new Promise(res => { timer = setTimeout(() => res(null), READ_MS); })
    ]).catch(() => null).finally(() => clearTimeout(timer));
    if (r && r.ok) {
      const pins = clean(r.value);
      mem.set(imdb, { at: Date.now(), pins });
      return pins.slice();
    }
    return hit ? hit.pins.slice() : [];
  }

  const stamps = new Map();
  const NEVER_SAFE = Number.MAX_SAFE_INTEGER;

  async function changedAt(id) {
    const imdb = imdbOf(id);
    if (!imdb) return null;
    const hit = stamps.get(imdb);
    if (hit && Date.now() - hit.at < FRESH_MS) return hit.value;
    let timer;
    const r = await Promise.race([
      db.loadSrcPins(keyOf(imdb)),
      new Promise(res => { timer = setTimeout(() => res(null), READ_MS); })
    ]).catch(() => null).finally(() => clearTimeout(timer));
    if (!r || !r.ok) return null;
    const value = (engine === 'ai' ? !!r.value : clean(r.value).length) ? (r.at || NEVER_SAFE) : 0;
    stamps.set(imdb, { at: Date.now(), value });
    return value;
  }

  async function changedSince(id, savedAt) {
    const at = await changedAt(id);
    if (at === null) return true;
    return at > 0 && (!savedAt || at > savedAt);
  }

  function peek(id, season) {
    const hit = mem.get(imdbOf(id));
    return hit ? forSeason(hit.pins, seasonArg(id, season)) : [];
  }

  function serialized(fn) {
    const run = pending.then(fn, fn);
    pending = run.catch(() => {});
    return run;
  }

  async function readFresh(imdb) {
    const r = await db.loadSrcPins(keyOf(imdb));
    if (!r.ok) return null;
    return clean(r.value);
  }

  async function save(imdb, pins) {
    const ok = (pins.length || engine === 'ai') ? await db.saveSrcPins(keyOf(imdb), { pins }) : await db.deleteSrcPins(keyOf(imdb));
    if (!ok) return false;
    stamps.delete(imdb);
    mem.set(imdb, { at: Date.now(), pins: pins.slice() });
    fire();
    return true;
  }

  function pinSnapshot(value) {
    if (typeof value !== 'string') return value;
    try {
      const pin = JSON.parse(value);
      return pin && sourceId(pin.site) !== pin.site ? JSON.stringify({ ...pin, site: sourceId(pin.site) }) : value;
    } catch { return value; }
  }

  async function add(id, pin, options = {}) {
    const imdb = imdbOf(id);
    const kind = kindOf(pin && pin.kind);
    if (!imdb || !kind || !(pin.track >= 1 && pin.track <= 4) ||
        (pin.season !== undefined && !validSeason(pin.season))) return { ok: false, reason: 'bad' };
    return serialized(async () => {
      const cur = await readFresh(imdb);
      if (cur === null) return { ok: false, reason: 'db' };
      const sameScope = p => p.season === pin.season;
      const old = cur.find(p => sameScope(p) && p.kind === kind && p.track === pin.track) || null;
      if (options.expectedPin !== undefined && (old ? JSON.stringify(old) : null) !== pinSnapshot(options.expectedPin)) {
        return { ok: false, reason: 'changed', current: old };
      }
      if (!options.moveToFirst) {
        const identity = { ...pin, site: sourceId(String(pin.site || '').toLowerCase()), name: String(pin.name || '').slice(0, 200) };
        const existing = cur.find(p => sameScope(p) && p.kind === kind && sameRelease(p, identity));
        if (existing) {
          mem.set(imdb, { at: Date.now(), pins: cur });
          return { ok: true, already: true, pin: existing };
        }
      }
      const next = cur.filter(p => {
        if (p.kind !== kind || !sameScope(p)) return true;
        if (p.track === pin.track) return false;
        return !options.moveToFirst || !sameRelease(p, pin);
      });
      const rec = {
        kind, track: pin.track,
        site: sourceId(String(pin.site || '').toLowerCase()),
        pack: String(pin.pack || ''),
        name: String(pin.name || '').slice(0, 200),
        title: String(pin.title || '').slice(0, 80),
        ...(pin.origin ? { origin: pin.origin } : {}),
        ...(pin.season === undefined ? {} : { season: pin.season }),
        at: new Date().toISOString(),
        ...(engine === 'ai' ? { lang: String(pin.lang || ''),
          ...(/^\d+-\d+$/.test(pin.rescuePack || '') ? { rescuePack: pin.rescuePack } : {}) } : {}),
        revision: crypto.randomBytes(8).toString('hex')
      };
      if (!rec.pack && !rec.name) return { ok: false, reason: 'noid' };
      next.push(rec);
      if (next.filter(sameScope).length > MAX_PINS_PER_SERIES) return { ok: false, reason: 'full' };
      next.sort((a, b) => (a.season ?? -1) - (b.season ?? -1) ||
        (a.kind === b.kind ? a.track - b.track : (a.kind < b.kind ? -1 : 1)));
      const ok = await save(imdb, next);
      return ok ? { ok: true, replaced: old, pin: rec } : { ok: false, reason: 'db' };
    });
  }

  async function remove(id, k, track, expectedToken) {
    const imdb = imdbOf(id);
    const kind = kindOf(k);
    if (!imdb || !kind) return { ok: false, reason: 'bad' };
    return serialized(async () => {
      const cur = await readFresh(imdb);
      if (cur === null) return { ok: false, reason: 'db' };
      const gone = cur.find(p => p.kind === kind && p.track === track && tokenOf(p) === expectedToken) || null;
      if (!gone) return { ok: false, reason: 'changed' };
      const ok = await save(imdb, cur.filter(p => p !== gone));
      return ok ? { ok: true, removed: gone } : { ok: false, reason: 'db' };
    });
  }

  async function listAll(snapshot) {
    const r = snapshot || await db.listSrcPins();
    if (!r.ok) return null;
    const rows = [];
    for (const row of r.rows) {
      if (row.imdb.startsWith('ai:') !== (engine === 'ai')) continue;
      const imdb = row.imdb.replace(/^ai:/, '');
      const pins = clean(row.value);
      if (!pins.length) continue;
      mem.set(imdb, { at: Date.now(), pins });
      rows.push({ imdb, pins });
    }
    return rows;
  }

  function statusFor(id, k, track, item) {
    const kind = kindOf(k);
    const candidates = peek(id).filter(p => p.kind === kind);
    if (candidates.length && !siteOfItem(item)) return { state: 'off', pin: null };
    const pin = candidates.find(p => p.track === Number(track));
    const match = p => matches({ ...p, strictPack: true }, item) ||
      require('../sources/pin-continuity').matchesReceipt(p, item, { tokenOf });
    if (pin && match(pin)) return { state: 'on', pin };
    const moved = candidates.find(p => p.site && match(p));
    if (moved) return { state: 'on', pin: moved };
    return pin ? { state: 'missing', pin } : { state: 'none', pin: null };
  }

  return { onChange, forSeries, allFor, hasSeasonPins, seasonOf, loadRemap, noteRemap: pinSeasonRemaps.note, changedAt, changedSince, peek, add, remove, listAll, statusFor, applyPins, firstSlots, matches, tokenOf, packOf, imdbOf, kindOf, MAX_PINS_PER_SERIES };
};
const sourcePins = createSourcePins();
const aiSourcePins = createSourcePins('ai');

const settings = (() => {
  const NS = 'cfg';
  const KEY = 'settings';
  const TOUCH_MS = 7 * 24 * 60 * 60 * 1000;

  const ASS_SLOT_CHOICES = ['subdl', TSUBDL, 'subsource', 'wyzie', 'org', 'any'];
  const SRT_SLOT_CHOICES = ['subdl', TSUBDL, 'subsource', 'os', 'com', 'org', 'wyzie', 'any'];
  const ASS_SLOT_ALIASES = { subs: 'subsource', wyz: 'wyzie', wiz: 'wyzie', legacy: 'org', os_legacy: 'org', oscom: 'com', mirror: 'os', opensubtitles: 'os', '*': 'any' };
  const ASS_SLOTS_MAX = 4;

  const trimEnv = v => String(v == null ? '' : v).trim();

  const DEFS = {
    ass_slots: { env: 'ASS_SLOTS', fromEnv: trimEnv, def: '' },
    srt_slots: { env: 'SRT_SLOTS', fromEnv: trimEnv, def: '' },
    search_model: { env: 'SEARCH_GEMINI_MODEL', fromEnv: trimEnv, def: '' },
    corrector_model: { env: null, fromEnv: trimEnv, def: '' },
    serpapi_key: { env: 'SERPAPI_KEY', fromEnv: trimEnv, def: '' },
    show_ai_always: { env: 'SHOW_AI_ALWAYS', fromEnv: v => v === '1', def: false }
  };

  let overrides = {};
  let loaded = false;
  let touchTimer = null;
  const listeners = [];

  function normalizeSlots(raw, choices = ASS_SLOT_CHOICES) {
    const toks = String(raw == null ? '' : raw).split(/[\s,;|]+/).filter(Boolean);
    if (!toks.length) return { ok: true, value: '' };
    const out = [];
    const bad = [];
    for (const t0 of toks.slice(0, ASS_SLOTS_MAX)) {
      const t = String(t0).toLowerCase();
      const name = sourceId(ASS_SLOT_ALIASES[t] || t);
      if (choices.includes(name)) out.push(name); else bad.push(t0);
    }
    if (bad.length) return { ok: false, bad };
    return { ok: true, value: out.every(x => x === 'any') ? '' : out.join(',') };
  }

  function validate(key, value) {
    const d = DEFS[key];
    if (!d) return { ok: false };
    if (key === 'ass_slots') return normalizeSlots(value);
    if (key === 'srt_slots') return normalizeSlots(value, SRT_SLOT_CHOICES);
    if (key === 'corrector_model') {
      const v = trimEnv(value);
      return ['', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'mistral', 'gemini-helium', 'gemini-3.7-flash'].includes(v) ? { ok: true, value: v } : { ok: false };
    }
    if (key === 'search_model') {
      const v = trimEnv(value);
      return /^[A-Za-z0-9._\-\/]{0,80}$/.test(v) ? { ok: true, value: v } : { ok: false };
    }
    if (key === 'serpapi_key') {
      const v = trimEnv(value);
      return /^[A-Za-z0-9_\-]{0,128}$/.test(v) ? { ok: true, value: v } : { ok: false };
    }
    return { ok: true, value: !!value };
  }

  function envRaw(key) {
    const d = DEFS[key];
    return d && d.env ? process.env[d.env] : undefined;
  }

  function get(key) {
    const d = DEFS[key];
    if (!d) return undefined;
    if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
    const raw = envRaw(key);
    if (raw === undefined) return d.def;
    return d.fromEnv(raw);
  }

  function source(key) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) return 'tg';
    const raw = envRaw(key);
    return raw !== undefined && trimEnv(raw) !== '' ? 'env' : 'def';
  }

  function getDb() {
    try { return database; } catch (e) { return null; }
  }

  async function persist() {
    const db = getDb();
    if (!db) return false;
    try { return !!(await db.saveDoc(NS, KEY, overrides)); } catch (e) { return false; }
  }

  function emit(key, value) {
    for (const fn of listeners) { try { fn(key, value); } catch (e) {} }
  }

  async function set(key, value) {
    const v = validate(key, value);
    if (!v.ok) return { ok: false, bad: v.bad || [] };
    overrides[key] = v.value;
    const saved = await persist();
    emit(key, v.value);
    return { ok: true, value: v.value, saved };
  }

  async function clear(key) {
    if (!DEFS[key]) return { ok: false };
    delete overrides[key];
    const saved = await persist();
    emit(key, get(key));
    return { ok: true, value: get(key), saved };
  }

  async function load() {
    const ok = await loadOnce();
    for (const ms of [45000, 300000]) {
      const t = setTimeout(() => { if (!Object.keys(overrides).length) loadOnce().catch(() => {}); }, ms);
      if (t.unref) t.unref();
    }
    return ok;
  }

  async function loadOnce() {
    const db = getDb();
    if (!db) return false;
    try {
      const doc = await db.loadDoc(NS, KEY);
      if (doc && typeof doc === 'object') {
        const next = {};
        for (const k of Object.keys(doc)) {
          if (!DEFS[k]) continue;
          const v = validate(k, doc[k]);
          if (v.ok) next[k] = v.value;
        }
        overrides = { ...next, ...overrides };
      }
      loaded = true;
      if (Object.keys(overrides).length) {
        persist().catch(() => {});
        console.log('[إعدادات 🎛] محمّلة من تلغرام: ' + Object.keys(overrides).join(', '));
      }
      if (!touchTimer) {
        touchTimer = setInterval(() => { if (Object.keys(overrides).length) persist().catch(() => {}); }, TOUCH_MS);
        if (touchTimer.unref) touchTimer.unref();
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function onChange(fn) { if (typeof fn === 'function') listeners.push(fn); }

  return {
    get, set, clear, load, source, onChange,
    ASS_SLOT_CHOICES, SRT_SLOT_CHOICES, ASS_SLOTS_MAX,
    _t: { normalizeSlots, validate, DEFS, reset: () => { overrides = {}; loaded = false; }, isLoaded: () => loaded, dump: () => ({ ...overrides }) }
  };
})();

const prefetch = (() => {
  const axios = require('axios');
  const { skipFillerAhead } = require('../meta/metadata').filler;

  const NEXT_EP_DELAY_MS = 3 * 60 * 1000;
  const MAX_PREFETCHED_SET = 1000;

  const nextEpTimers = new Map();
  const prefetchedNextSet = new Set();

  const LABEL_TO_STREAM_PATH = {
      'ARA-SRT': '/stream-ara.srt',
      'ARA-ASS': '/stream-ara.ass',
      'SRT': '/stream-ai.srt',
      'ASS': '/stream-ai.ass'
  };

  function getNextEpisodeTargetId(targetId) {
      if (!targetId) return null;
      const parts = String(targetId).split(':');
      if (parts.length >= 3 && (parts[0].startsWith('tt') || parts[0] === 'kitsu')) {
          const ep = parseInt(parts[2], 10);
          if (!isNaN(ep) && ep >= 1) {
              return parts[0] + ':' + parts[1] + ':' + (ep + 1);
          }
      }
      return null;
  }

  const SEASON_COUNTS_TTL_MS = 6 * 3600 * 1000;
  const MAX_SEASON_COUNTS = 200;
  const seasonCountsCache = new Map();

  async function getSeasonCounts(imdbId) {
      const e = await getSeasonInfo(imdbId);
      return e ? e.counts : null;
  }

  async function getReleaseMs(imdbId, season, ep) {
      const e = await getSeasonInfo(imdbId);
      if (!e || !e.rel) return null;
      const v = e.rel.get(season + ':' + ep);
      return Number.isFinite(v) ? v : null;
  }

  async function getSeasonInfo(imdbId) {
      const hit = seasonCountsCache.get(imdbId);
      if (hit && Date.now() - hit.at < SEASON_COUNTS_TTL_MS) return hit;
      try {
          const res = await axios.get('https://v3-cinemeta.strem.io/meta/series/' + imdbId + '.json', { timeout: 5000 });
          const videos = (res.data && res.data.meta && Array.isArray(res.data.meta.videos)) ? res.data.meta.videos : [];
          const counts = new Map();
          const rel = new Map();
          const episodes = new Map();
          for (const v of videos) {
              const vs = parseInt(v.season, 10);
              const ve = parseInt(v.episode != null ? v.episode : v.number, 10);
              if (Number.isInteger(vs) && vs > 0 && Number.isInteger(ve) && ve > 0) {
                  if (ve > (counts.get(vs) || 0)) counts.set(vs, ve);
                  if (!episodes.has(vs)) episodes.set(vs, new Set());
                  episodes.get(vs).add(ve);
              }
              if (!isNaN(vs) && vs > 0 && !isNaN(ve) && ve > 0 && v.released) {
                  const t = Date.parse(v.released);
                  if (!isNaN(t)) rel.set(vs + ':' + ve, t);
              }
          }
          if (!counts.size) return null;
          if (seasonCountsCache.size >= MAX_SEASON_COUNTS) {
              const oldest = seasonCountsCache.keys().next().value;
              if (oldest) seasonCountsCache.delete(oldest);
          }
          const entry = { counts, rel, episodes, at: Date.now() };
          seasonCountsCache.set(imdbId, entry);
          return entry;
      } catch (e) {
          return null;
      }
  }

  async function alternateEpisodeListId(targetId) {
      const match = /^(tt\d+):([1-9]\d*):([1-9]\d*)$/.exec(String(targetId));
      if (!match) return null;
      const [, imdb, s, e] = match;
      const season = Number(s), episode = Number(e);
      if (!Number.isSafeInteger(season) || !Number.isSafeInteger(episode)) return null;
      const info = await getSeasonInfo(imdb);
      if (!info || info.counts.size < 2 || !info.counts.has(1)) return null;
      const first = info.counts.get(1);
      if (season === 1 && episode <= first) return null;
      if (season > 1 && !info.episodes.get(season)?.has(episode)) return null;
      let before = 0;
      for (let n = 1; n <= info.counts.size; n++) {
          const count = info.counts.get(n);
          if (!count || info.episodes.get(n)?.size !== count) return null;
          if (season > 1 && n === season) return imdb + ':1:' + (before + episode);
          if (season === 1 && n > 1 && episode <= before + count) return imdb + ':' + n + ':' + (episode - before);
          before += count;
      }
      return null;
  }

  function episodeExists(counts, season, ep) {
      const max = counts.get(season);
      if (max !== undefined && ep <= max) return true;
      if (season === 1 && counts.size > 1) {
          let total = 0;
          for (const n of counts.values()) total += n;
          return ep <= total;
      }
      return false;
  }

  async function resolveNextEpisodeTargetId(targetId) {
      const simple = getNextEpisodeTargetId(targetId);
      if (!simple) return null;
      const parts = String(targetId).split(':');
      if (!parts[0].startsWith('tt')) return simple;
      const season = parseInt(parts[1], 10);
      const ep = parseInt(parts[2], 10);
      if (isNaN(season) || isNaN(ep) || season < 1) return simple;
      const counts = await getSeasonCounts(parts[0]);
      if (!counts) return simple;
      if (ep === counts.get(season) && counts.has(season + 1)) {
          console.log('[تجهيز تلقائي] ' + targetId + ' هي آخر حلقة بالموسم ' + season + ' ⟵ أجهز بداية الموسم ' + (season + 1));
          return parts[0] + ':' + (season + 1) + ':1';
      }
      return simple;
  }

  function cancelNextEpisodePrefetch(targetId, reason = '') {
      if (!targetId) return;
      const existing = nextEpTimers.get(targetId);
      if (existing) {
          if (existing.timer) clearTimeout(existing.timer);
          nextEpTimers.delete(targetId);
      }
  }

  async function runNextEpisodePrefetch(info) {
      const { targetId, label, trackNum, rawConfig, kitsuId, kitsuEp, proto, host, port } = info;
      nextEpTimers.delete(info.extendedScope ? targetId + ':' + info.extendedScope : targetId);
      let nextTargetId = await resolveNextEpisodeTargetId(targetId);
      if (!nextTargetId) return;

      try {
          const skip = await skipFillerAhead(targetId, kitsuId, kitsuEp);
          if (skip) {
              console.log('[تجهيز تلقائي] الحلقة ' + skip.from + ' وما بعدها حشو ⟵ تجاوز ' + skip.skipped
                  + ' حلقة، وأجهز الحلقة ' + skip.to + ' (' + skip.kind + ') ⟵ ' + skip.targetId
                  + ' [فحص الحشو: ' + skip.ms + ' ms]');
              nextTargetId = skip.targetId;
          }
      } catch (e) {
          console.error('[تجهيز تلقائي] فحص الحشو فشل (' + e.message + ') ⟵ أكمل بالحلقة التالية العادية.');
      }

      try {
          const np = String(nextTargetId).split(':');
          if (np[0].startsWith('tt') && np.length >= 3) {
              const relMs = await getReleaseMs(np[0], parseInt(np[1], 10), parseInt(np[2], 10));
              if (relMs != null && relMs > Date.now()) {
                  console.log('[تجهيز تلقائي] ' + nextTargetId + ' لم تُعرض بعد (' + new Date(relMs).toISOString().slice(0, 10) + ') ⟵ لا أجهّزها.');
                  return;
              }
          }
      } catch (e) {}

      try {
          const np = String(nextTargetId).split(':');
          if (np[0].startsWith('tt') && np.length >= 3) {
              const info = await getSeasonInfo(np[0]);
              const s = parseInt(np[1], 10);
              const e = parseInt(np[2], 10);
              if (info && info.counts && !isNaN(s) && !isNaN(e) && s >= 1 && !episodeExists(info.counts, s, e)) {
                  console.log('[تجهيز تلقائي] ' + nextTargetId + ' غير موجودة بـ Cinemeta (' + targetId + ' آخر حلقة معروفة) ⟵ لا أجهّزها.');
                  return;
              }
          }
      } catch (e) {}

      const prefetchKey = [nextTargetId, label, 'track' + trackNum, ...(info.extendedScope ? [info.extendedScope] : [])].join('_');
      if (prefetchedNextSet.has(prefetchKey)) {
          console.log('[تجهيز] ' + nextTargetId + ' مجهّزة مسبقاً (' + label + ' مسار ' + trackNum + ')');
          return;
      }

      const expectedStreamPath = LABEL_TO_STREAM_PATH[label];
      if (!expectedStreamPath) return;

      const serverPort = port || process.env.PORT || 7000;
      const mediaType = nextTargetId.startsWith('kitsu') ? 'anime' : 'series';
      const subsPath = (rawConfig ? '/' + encodeURIComponent(rawConfig) : '')
          + '/subtitles/' + mediaType + '/' + encodeURIComponent(nextTargetId).replace(/%3A/gi, ':') + '.json?prefetch=1';

      console.log('[تجهيز] 3 دقائق على ' + targetId + ' ⟵ أجهز ' + nextTargetId + ' (' + label + ' مسار ' + trackNum + ')');

      try {
          const r = await axios.get('http://127.0.0.1:' + serverPort + subsPath, {
              headers: {
                  'x-forwarded-host': host || ('127.0.0.1:' + serverPort),
                  'x-forwarded-proto': proto || 'https'
              },
              timeout: 240000,
              validateStatus: () => true
          });

          const subs = (r.data && Array.isArray(r.data.subtitles)) ? r.data.subtitles : [];
          const candidates = subs.flatMap(s => {
              if (!s?.url) return [];
              try {
                  const url = new URL(s.url);
                  if (!url.pathname.toLowerCase().endsWith(expectedStreamPath)) return [];
                  if (info.extendedTrack && !label.startsWith('ARA-') && !require('../sources/subdl-extended').parseRef(url.searchParams.get('url'))) return [];
                  return [{ s, track: url.searchParams.get('track') }];
              } catch {
                  return [];
              }
          });
          const chosen = candidates.find(c => c.s.sourcePinned === true) || candidates.find(c => c.track === String(trackNum));
          let matched = chosen?.s;

          if (!matched && !label.startsWith('ARA-') && (info.extendedTrack || settings.get('show_ai_always'))) {
              const closest = require('./core-support').aiJobs.chooseTrack(candidates, Number(trackNum), c => c.s.sourcePinned === true);
              matched = closest?.s;
          }
          if (!matched && label.startsWith('ARA-')) {
              const want = parseInt(trackNum, 10);
              let nearest = 0;
              for (const { s } of candidates) {
                  if (!s || !s.url) continue;
                  try {
                      const u = new URL(s.url);
                      if (!u.pathname.toLowerCase().endsWith(expectedStreamPath)) continue;
                      const n = parseInt(u.searchParams.get('track'), 10);
                      if (n >= 1 && n < want && n > nearest) { nearest = n; matched = s; }
                  } catch {}
              }
              if (matched) console.log('[تجهيز تلقائي] ما لقيت ' + label + ' مسار ' + trackNum + ' للحلقة القادمة ' + nextTargetId + ' ⟵ أجهز مسار ' + nearest + ' (أقرب تراك)');
          }

          if (!matched) {
              console.log('[تجهيز تلقائي] لم يتم العثور على ' + label + ' مسار ' + trackNum + ' للحلقة القادمة ' + nextTargetId);
              return;
          }

          const u = new URL(matched.url);
          u.searchParams.set('prefetch', '1');
          if (kitsuId && !u.searchParams.get('kitsu')) {
              u.searchParams.set('kitsu', kitsuId);
          }

          prefetchedNextSet.add(prefetchKey);
          if (prefetchedNextSet.size > MAX_PREFETCHED_SET) {
              const firstKey = prefetchedNextSet.values().next().value;
              if (firstKey) prefetchedNextSet.delete(firstKey);
          }

          await axios.get('http://127.0.0.1:' + serverPort + u.pathname + u.search, {
              headers: {
                  'x-forwarded-host': host || ('127.0.0.1:' + serverPort),
                  'x-forwarded-proto': proto || 'https'
              },
              timeout: 20000,
              validateStatus: () => true
          });
      } catch (e) {
          console.error('[تجهيز تلقائي] خطأ أثناء تجهيز الحلقة القادمة ' + nextTargetId + ':', e.message);
      }
  }

  function scheduleNextEpisodePrefetch(info) {
      const { targetId, label, trackNum, isReady } = info;
      const nextTargetId = getNextEpisodeTargetId(targetId);
      if (!nextTargetId) return;

      const prefetchKey = [nextTargetId, label, 'track' + trackNum, ...(info.extendedScope ? [info.extendedScope] : [])].join('_');
      if (prefetchedNextSet.has(prefetchKey)) return;

      const timerKey = info.extendedScope ? targetId + ':' + info.extendedScope : targetId;
      const existing = nextEpTimers.get(timerKey);
      if (existing) {
          if (existing.timer) clearTimeout(existing.timer);
          if (existing.label !== label || String(existing.trackNum) !== String(trackNum)) {
              console.log('[تجهيز] تغيّر المسار على ' + targetId + ': ' + existing.label + ' ' + existing.trackNum + ' ⟵ ' + label + ' ' + trackNum + ' (أُعيد المؤقت)');
          }
      }

      const entry = { ...info, timer: null };
      if (isReady) {
          entry.timer = setTimeout(() => {
              runNextEpisodePrefetch(entry).catch(() => {});
          }, NEXT_EP_DELAY_MS);
          console.log('[تجهيز] بدأ مؤقت 3 دقائق على ' + targetId + ' ⟵ لتجهيز ' + nextTargetId + ' (' + label + ' مسار ' + trackNum + ')');
      }
      nextEpTimers.set(timerKey, entry);
  }

  function activatePendingNextEpTimer(targetId, label, trackNum, extendedScope) {
      if (!targetId) return;
      const existing = nextEpTimers.get(extendedScope ? targetId + ':' + extendedScope : targetId);
      if (!existing || existing.timer) return;

      if (existing.label === label && String(existing.trackNum) === String(trackNum)) {
          const nextTargetId = getNextEpisodeTargetId(targetId);
          if (!nextTargetId) return;
          existing.timer = setTimeout(() => {
              runNextEpisodePrefetch(existing).catch(() => {});
          }, NEXT_EP_DELAY_MS);
          console.log('[تجهيز] بدأ مؤقت 3 دقائق على ' + targetId + ' ⟵ لتجهيز ' + nextTargetId + ' (' + label + ' مسار ' + trackNum + ')');
      }
  }

  return {
      episodeExists,
      alternateEpisodeListId,
      getReleaseMs,
      getNextEpisodeTargetId,
      resolveNextEpisodeTargetId,
      cancelNextEpisodePrefetch,
      scheduleNextEpisodePrefetch,
      activatePendingNextEpTimer,
      _t: { runNextEpisodePrefetch }
  };
})();

module.exports = { database, externalTracks, sourcePins, aiSourcePins, settings, prefetch };
