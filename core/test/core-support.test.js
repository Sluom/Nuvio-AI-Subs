'use strict';

const { describe } = require('node:test');

describe('saved-list-pins.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { database, sourcePins: srcpins } = require('../../core/core');
const state = { doc: null, ok: true, reads: 0 };
const fakeDb = {
  loadSrcPins: async () => { state.reads++; return state.ok ? { ok: true, value: state.doc ? state.doc.value : null, at: state.doc ? state.doc.at : 0 } : { ok: false, value: null }; },
  saveSrcPins: async (imdb, value) => { state.doc = { value, at: Date.now() }; return true; },
  deleteSrcPins: async () => { state.doc = null; return true; }
};
for (const [name, implementation] of Object.entries(fakeDb)) test.mock.method(database, name, implementation);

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
});

describe('ai-slots.test.js', () => {
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAiSlots } = require('../core-support').aiSlots;

function fixture() {
  const docs = new Map();
  const db = {
    loadList: async key => structuredClone(docs.get(key)),
    saveList: async (key, hash, fin, value) => docs.set(key, structuredClone(value))
  };
  const open = () => createAiSlots({ db, limit: 4, maxCandidates: 15, searchMs: 15000,
    itemMs: 5000, raceMs: promise => promise,
    validate: async item => item.url.includes('empty') ? '' : 'valid subtitle'
  });
  return { open, items: ['one', 'two', 'three', 'four', 'empty', 'six']
    .map(name => ({ url: 'https://example.com/' + name, lang: 'eng' })) };
}

test('repair preserves slot, skips corrupt and occupied candidates and survives reopening', async () => {
  const { open, items } = fixture();
  const slots = open();
  const urls = rows => rows.map(row => row?.url);
  assert.deepEqual(urls(await slots.list('episode', items)), urls(items.slice(0, 4)));
  const alt = await slots.replace('episode', 1, items[1].url, {});
  assert.equal(alt.item.url, items[5].url);
  const reopened = open();
  assert.deepEqual(urls(await reopened.list('episode', items)), urls([items[0], items[5], items[2], items[3]]));
  assert.equal((await reopened.resolve('episode', 1, items[1].url)).url, items[5].url);
});

test('without a valid spare only the failed slot becomes empty', async () => {
  const { open, items } = fixture();
  const slots = open();
  const pool = items.slice(0, 5);
  await slots.list('episode', pool);
  assert.equal(await slots.replace('episode', 1, items[1].url, {}), null);
  const listed = await slots.list('episode', pool);
  assert.equal(listed[1], null);
  assert.equal(listed[2].url, items[2].url);
});
});
