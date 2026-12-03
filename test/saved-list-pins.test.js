'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const dbPath = require.resolve('../core/db');
const state = { doc: null, ok: true, reads: 0 };
const fakeDb = {
  loadSrcPins: async () => { state.reads++; return state.ok ? { ok: true, value: state.doc ? state.doc.value : null, at: state.doc ? state.doc.at : 0 } : { ok: false, value: null }; },
  saveSrcPins: async (imdb, value) => { state.doc = { value, at: Date.now() }; return true; },
  deleteSrcPins: async () => { state.doc = null; return true; }
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
const srcpins = require('../core/srcpins');

const PIN = { kind: 'ass', track: 3, site: 'subsource', pack: '2310064', name: 'pack' };
const reset = () => { state.doc = null; state.ok = true; state.reads = 0; };

test('a series without pins never makes a saved list stale', async () => {
  reset();
  assert.equal(await srcpins.changedAt('tt2000001:1:1'), 0);
  assert.equal(await srcpins.changedSince('tt2000001:1:1', 1000), false);
});

test('pins older than the list keep it valid, newer pins make it stale', async () => {
  reset();
  state.doc = { value: { pins: [PIN] }, at: 5000 };
  assert.equal(await srcpins.changedSince('tt2000002:1:1', 6000), false);
  assert.equal(await srcpins.changedSince('tt2000002:1:1', 5000), false);
  assert.equal(await srcpins.changedSince('tt2000002:1:1', 4000), true);
});

test('missing list time or legacy pins without a time are treated as changed', async () => {
  reset();
  state.doc = { value: { pins: [PIN] }, at: 5000 };
  assert.equal(await srcpins.changedSince('tt2000003:1:1', 0), true);
  reset();
  state.doc = { value: { pins: [PIN] }, at: 0 };
  assert.equal(await srcpins.changedSince('tt2000004:1:1', 9e12), true);
});

test('unreadable pins or an id without imdb cannot be verified', async () => {
  reset();
  state.ok = false;
  assert.equal(await srcpins.changedAt('tt2000005:1:1'), null);
  assert.equal(await srcpins.changedSince('tt2000005:1:1', 9e12), true);
  assert.equal(await srcpins.changedAt('kitsu:55:3'), null);
  assert.equal(await srcpins.changedSince('kitsu:55:3', 9e12), true);
});

test('the timestamp is cached for a minute and refreshed after any pin write', async () => {
  reset();
  state.doc = { value: { pins: [PIN] }, at: 5000 };
  assert.equal(await srcpins.changedAt('tt2000006:1:1'), 5000);
  const reads = state.reads;
  assert.equal(await srcpins.changedAt('tt2000006:1:1'), 5000);
  assert.equal(state.reads, reads);
  const added = await srcpins.add('tt2000006:1:1', { kind: 'srt', track: 1, site: 'subdl', pack: '3296205', name: 'other' });
  assert.equal(added.ok, true);
  const fresh = await srcpins.changedAt('tt2000006:1:1');
  assert.ok(fresh > 5000, 'timestamp refreshed after saving a pin: ' + fresh);
});
