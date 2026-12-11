'use strict';
process.env.MONGODB_URI = 'mongodb://fake-primary';
process.env.MONGO_URI_TRACKS = 'mongodb://fake-tracks';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

const collections = new Map();
const indexes = [];
const coll = name => {
  if (!collections.has(name)) collections.set(name, { docs: [], findOne: async q => collections.get(name).docs.find(d => d._id === q._id || (q.fin && d.fin === q.fin)) || null, createIndex: async (key, options) => { indexes.push({ coll: name, key, options }); return 'ok'; } });
  return collections.get(name);
};
class FakeClient {
  async connect() {}
  db() { return { collection: coll, command: async () => ({}) }; }
}
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'mongodb') return { MongoClient: FakeClient };
  return load.call(this, request, ...rest);
};
const db = require('../../core/core').database;

test('a saved list comes back with the time it was saved', async () => {
  const savedAt = new Date('2026-12-01T10:00:00Z');
  const id = require('crypto').createHash('sha1').update('v1|list|tt1:1:2|abc').digest('hex');
  coll('lists').docs.push({ _id: id, ep: 'tt1:1:2', fin: 'tt1:1:2', kh: 'abc', value: { v: 1, subs: [{ id: 'a' }] }, updatedAt: savedAt });
  const list = await db.loadList('tt1:1:2', 'abc');
  assert.equal(list.finalTargetId, 'tt1:1:2');
  assert.equal(list.savedAt, savedAt.getTime());
  assert.deepEqual(list.subs, [{ id: 'a' }]);
});

test('pins come back with their last change time, and 0 when the document has none', async () => {
  const changed = new Date('2026-12-02T08:00:00Z');
  coll('srcpins').docs.push({ _id: 'tt9', value: { pins: [] }, updatedAt: changed }, { _id: 'tt8', value: { pins: [] } });
  const a = await db.loadSrcPins('tt9');
  assert.equal(a.ok, true);
  assert.equal(a.at, changed.getTime());
  assert.deepEqual(a.value, { pins: [] });
  assert.equal((await db.loadSrcPins('tt8')).at, 0);
  const none = await db.loadSrcPins('tt7');
  assert.equal(none.ok, true);
  assert.equal(none.value, null);
  assert.equal(none.at, 0);
});

test('saved track lists live for 90 days', async () => {
  assert.equal(db.LISTS_TTL_DAYS, 90);
  await db.init();
  const lists = indexes.find(i => i.coll === 'lists' && i.options && i.options.name === 'updatedAt_1');
  assert.ok(lists, 'lists expiry index created');
  assert.equal(lists.options.expireAfterSeconds, 90 * 24 * 60 * 60);
});
