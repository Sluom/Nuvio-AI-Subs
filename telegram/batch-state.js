'use strict';

const { randomUUID, createHash } = require('node:crypto');

const LEASE_MS = 90_000;
const HEARTBEAT_MS = 15_000;
const WRITE = { writeConcern: { w: 'majority' } };
// Telegram commands are restricted to one chat. Its one active record is also
// the cross-instance lock; reports use separate, non-TTL records.
function createBatchState(db, chat, now = () => Date.now()) {
  const active = 'active:' + chat;
  const report = key => 'report:' + chat + ':' + key;
  const get = async () => (await db.getPrimaryDb())?.collection('telegramBatches');
  const free = () => ({ until: { $lte: new Date(now()) } });
  const deadline = () => new Date(now() + LEASE_MS);
  async function read() {
    const c = await get();
    return c ? c.findOne({ _id: active }) : null;
  }
  async function claim(state, resumeKey) {
    const c = await get();
    if (!c) {
      if (process.env.MONGODB_URI || resumeKey) throw new Error('batch storage unavailable');
      return { local: true };
    }
    const owner = randomUUID();
    const filter = resumeKey
      ? { _id: active, 'state.key': resumeKey, ...free() }
      : { _id: active, state: { $exists: false } };
    const set = { owner, until: deadline(), ...(resumeKey ? {} : { state }) };
    try {
      const doc = await c.findOneAndUpdate(filter, { $set: set, $unset: { notice: '', ...(!resumeKey ? { stopRequested: '' } : {}) } },
        { ...WRITE, upsert: !resumeKey, returnDocument: 'after' });
      return doc ? { owner, state: doc.state, stopped: !!doc.stopRequested } : null;
    } catch (e) {
      if (e.code === 11000 && !resumeKey) return null;
      throw e;
    }
  }
  async function save(owner, state) {
    const c = await get();
    const filter = { _id: active, owner, until: { $gt: new Date(now()) } };
    const doc = await c.findOneAndUpdate(filter, { $set: { until: deadline(), ...(state ? { state } : {}) } },
      { ...WRITE, projection: { stopRequested: 1 }, returnDocument: 'after' });
    if (!doc) throw new Error('batch lease lost');
    return !!doc.stopRequested;
  }
  async function finish(owner) {
    const c = await get();
    const r = await c.updateOne({ _id: active, owner, until: { $gt: new Date(now()) } }, {
      $unset: { state: '', owner: '', until: '', notice: '', stopRequested: '' }
    }, WRITE);
    if (!r.matchedCount) throw new Error('batch lease lost');
  }
  async function pause(owner) {
    const c = await get();
    await c?.updateOne({ _id: active, owner }, { $set: { until: new Date(now()) } }, WRITE);
  }
  async function requestStop(key) {
    const r = await (await get()).updateOne({ _id: active, 'state.key': key }, { $set: { stopRequested: true } }, WRITE);
    return !!r.matchedCount;
  }
  async function takeNotice(doc) {
    const c = await get();
    const token = randomUUID();
    const r = await c.updateOne({ _id: active, owner: doc.owner, ...free(),
      'notice.sent': { $ne: true },
      $or: [{ notice: { $exists: false } }, { 'notice.until': { $lte: new Date(now()) } }] },
      { $set: { notice: { token, until: deadline(), sent: false } } }, WRITE);
    return r.modifiedCount ? token : null;
  }
  async function confirmNotice(doc, token) {
    await (await get()).updateOne({ _id: active, owner: doc.owner, 'notice.token': token },
      { $set: { notice: { token, sent: true } } }, WRITE);
  }
  async function releaseNotice(doc, token) {
    await (await get()).updateOne({ _id: active, owner: doc.owner, 'notice.token': token },
      { $unset: { notice: '' } }, WRITE);
  }
  async function dispatchState(owner) {
    const c = await get();
    const row = await c?.findOne({ _id: active, owner, until: { $gt: new Date(now()) },
      stopRequested: { $ne: true }, 'state.batch.stopped': { $ne: true } },
      { projection: { 'state.batch.model': 1 } });
    return row ? { model: row.state?.batch?.model || '' } : null;
  }
  async function holdEpisode(cacheKey) {
    const c = await get();
    if (!c) throw new Error('batch storage unavailable');
    const _id = 'episode:' + createHash('sha256').update(chat + '\0' + cacheKey).digest('hex');
    const token = randomUUID();
    try {
      const doc = await c.findOneAndUpdate({ _id, jobUntil: { $lte: new Date(now()) } },
        { $set: { token, jobUntil: deadline() } }, { ...WRITE, upsert: true, returnDocument: 'after' });
      if (!doc) return null;
    } catch (e) {
      if (e.code === 11000) return null;
      throw e;
    }
    let renewing = false;
    let released = false;
    const alive = async () => {
      if (released) return false;
      const r = await c.updateOne({ _id, token, jobUntil: { $gt: new Date(now()) } },
        { $set: { jobUntil: deadline() } }, WRITE);
      return !!r.matchedCount;
    };
    const timer = setInterval(() => {
      if (renewing || released) return;
      renewing = true;
      alive().then(ok => { if (!ok) clearInterval(timer); }).catch(() => {}).finally(() => { renewing = false; });
    }, HEARTBEAT_MS);
    timer.unref?.();
    return { alive, async release() {
      released = true;
      clearInterval(timer);
      await c.deleteOne({ _id, token }, WRITE);
    } };
  }
  // A revision identifies the snapshot a writer actually read. A claim also
  // rotates the revision, so neither an older snapshot nor an expired
  // finalizer can overwrite a report, even after the lease has been cleared.
  const versionOf = version => version === '' ? { $exists: false } : version;
  const reportFrom = row => row?.report ? { ...row.report, reportVersion: row.reportVersion ?? '' } : null;
  async function loadReport(key) {
    const c = await get();
    return reportFrom(await c?.findOne({ _id: report(key) }));
  }
  async function pendingReports() {
    const c = await get();
    const rows = c ? await c.find({ chat, pending: true }).toArray() : [];
    return rows.map(row => ({ report: reportFrom(row) }));
  }
  async function saveReport(rep, previous, leased = false) {
    const c = await get();
    if (!c) throw new Error('batch report storage unavailable');
    const insert = previous == null;
    const reportVersion = randomUUID();
    const filter = {
      _id: report(rep.key),
      ...(insert ? { report: { $exists: false } } : { reportVersion: versionOf(previous) }),
      reportUntil: leased ? { $gt: new Date(now()) } : { $exists: false }
    };
    try {
      const r = await c.updateOne(filter, {
        $set: { chat, report: rep, reportVersion, pending: !rep.done },
        ...(rep.done ? { $unset: { reportUntil: '' } } : {})
      }, { ...WRITE, upsert: insert && !leased });
      if (r.matchedCount || r.upsertedCount) return reportVersion;
    } catch (e) {
      if (!insert || e.code !== 11000) throw e;
    }
    throw Object.assign(new Error('batch report ownership lost'), { code: 'REPORT_OWNERSHIP_LOST' });
  }
  async function claimReport(key, previous) {
    if (previous == null) return null;
    const c = await get();
    const reportVersion = randomUUID();
    const r = await c.updateOne({ _id: report(key), pending: true, reportVersion: versionOf(previous),
      $or: [{ reportUntil: { $exists: false } }, { reportUntil: { $lte: new Date(now()) } }] },
    { $set: { reportVersion, reportUntil: deadline() } }, WRITE);
    return r.modifiedCount ? reportVersion : null;
  }
  async function reportOwned(key, version) {
    const c = await get();
    return !!(await c?.findOne({ _id: report(key), reportVersion: version, reportUntil: { $gt: new Date(now()) } }));
  }
  return { read, claim, save, finish, pause, requestStop, takeNotice, confirmNotice, releaseNotice, dispatchState, holdEpisode, loadReport, pendingReports, saveReport, claimReport, reportOwned };
}

// Batch paths already point to the saved source. Do not duplicate the Nuvio
// configuration (which holds credentials) in every episode and report.
function pathRef(path) {
  return typeof path === 'string' ? /^\/(?:[^/]+\/)?(stream-(?:ai|ara)\.(?:srt|ass)\?[^#]+)$/.exec(path)?.[1] || '' : '';
}
function pathFor(ref, raw) {
  const path = pathRef('/' + ref);
  if (!path) return '';
  return (raw ? '/' + encodeURIComponent(raw) : '') + '/' + path;
}

const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj[k] !== undefined).map(k => [k, obj[k]]));
const BATCH_KEYS = ['messageId', 'targetId', 'title', 'head', 'ai', 'site', 'ext', 'track', 'pin', 'count', 'allMode',
  'remainingIds', 'gapMs', 'model', 'lines', 'final', 'nextAt', 'stopped', 'cur', 'left', 'started', 'skipRun', 'notes', 'pending'];
const REPORT_KEYS = ['key', 'runKey', 'ai', 'ext', 'track', 'allMode', 'title', 'head', 'startId', 'gapMs', 'count', 'model',
  'startedAt', 'final', 'ended', 'done', 'retrying', 'durationSec', 'slowText', 'text', 'entities', 'deadline'];
function reportSnapshot(rep) {
  return {
    ...pick(rep, REPORT_KEYS), chat: { id: rep.chat.id }, msg: rep.msg?.message_id ? { message_id: rep.msg.message_id } : null,
    eps: rep.eps.map(({ path, ...r }) => ({ ...r, ...(path ? { path: '/' + pathRef(path) } : {}) })),
    retryRun: rep.retryRun ? { stopped: rep.retryRun.stopped, indexes: rep.retryRun.recs.map(r => rep.eps.indexOf(r)) } : null
  };
}
function snapshot(b) {
  return {
    key: b.runKey, kind: b.retryIds ? 'retry' : 'batch',
    batch: { ...pick(b, BATCH_KEYS), chat: { id: b.chat.id }, firstRef: pathRef(b.firstPath) || b.firstRef || '',
      pending: b.pending || null, retryIds: b.retryIds || null, offset: b.offset || 0 },
    report: { ...reportSnapshot({ ...b.rep, runKey: b.runKey }), reportVersion: b.rep.reportVersion ?? null }
  };
}

module.exports = { createBatchState, snapshot, reportSnapshot, pathRef, pathFor, LEASE_MS, HEARTBEAT_MS };
