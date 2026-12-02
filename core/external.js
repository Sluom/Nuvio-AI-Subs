'use strict';
const crypto = require('node:crypto');
const db = require('./db');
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
    projection: { name: 1, target: 1, series: 1, 'value.ext': 1, 'value.lang': 1, rev: 1 }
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
module.exports = { owner, digest, token, collection, binding, bind, authorized, list, get, change, save, blob, original };
