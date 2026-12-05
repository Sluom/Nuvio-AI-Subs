'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { seriesPlan, nextInSeries } = require('../telegram/tgbot')._t;

const imdb = 'tt12345';
const meta = { all: new Map([[1, 3], [2, 60], [3, 2]]), airedEpisodes: new Set(['1:1', '1:2', '1:3', '3:1']) };
for (let e = 1; e <= 60; e++) if (e !== 2) meta.airedEpisodes.add('2:' + e);

test('whole series starts at the selected episode and crosses season and catalog gaps', async () => {
  const plan = seriesPlan({ imdb, season: 1, episode: 3 }, meta);
  assert.equal(plan.count, 61);
  assert.deepEqual(plan.ids.slice(0,3), [imdb+':1:3', imdb+':2:1', imdb+':2:3']);
  assert.equal(plan.ids.at(-1), imdb+':3:1');
  assert.ok(seriesPlan({ imdb, season: 3, episode: 2 }, meta).error);
  assert.equal((await nextInSeries(plan.ids,0)).id, imdb+':2:1');
  const nx = await nextInSeries(plan.ids,0,async () => ({targetId:imdb+':2:3',skipped:1}));
  assert.deepEqual(nx.fillerIds,[imdb+':2:1']);
  assert.equal(nx.id,plan.ids[nx.consumed]);
  assert.ok((await nextInSeries(plan.ids,plan.count-1)).end);
});

test('absolute numbering stays absolute past fifty episodes', async () => {
  const plan = seriesPlan({ imdb, season: 1, episode: 4 }, meta);
  assert.equal(plan.count,60);
  assert.equal(plan.ids[0],imdb+':1:4');
  assert.equal(plan.ids.at(-1),imdb+':1:64');
  assert.equal((await nextInSeries(plan.ids,49)).id,plan.ids[50]);
  assert.ok((await nextInSeries(plan.ids,59)).end);
});
