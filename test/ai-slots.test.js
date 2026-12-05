'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAiSlots } = require('../core/ai-slots');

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
