'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const modulePath = require.resolve('../ai/genderRules');
const resOK = value => ({ status: 'ok', text: JSON.stringify(value) });
const throttled = { status: 'rate_limited', text: '' };

function reloaded() {
  delete require.cache[modulePath];
  return require(modulePath).analyzeSubtitlesGender;
}
function waitFor() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function fixture(n = 24) {
  return Array.from({ length: n }, (_, i) => ({
    text: 'A neutral line number ' + i + '.',
    start: '0:00:01.00',
    end: '0:00:01.05',
    actor: i === 1 ? 'Dana' : ''
  }));
}
function fakeDB() {
  const docs = new Map(), maps = new Map();
  return {
    docs, maps,
    async loadDoc(ns, key) { return docs.get(ns+':'+key) ?? null; },
    async saveDoc(ns, key, value) { docs.set(ns+':'+key, structuredClone(value)); return true; },
    async loadMap(ns, key) { return new Map(maps.get(ns+':'+key)); },
    async saveMap(ns, key, entries) {
      const data = maps.get(ns+':'+key) || new Map();
      for (const [id, code] of entries) data.set(id, code);
      maps.set(ns+':'+key, data);
      return true;
    }
  };
}
const registry = [{ name: 'Dana', gender: 'F', aliases: ['Dee'] }, { name: 'Chris', gender: 'M', aliases: [] }];
function parseRows(prompt) {
  return JSON.parse(prompt.slice(prompt.lastIndexOf('Lines:\n') + 'Lines:\n'.length));
}
function roster(rows) {
  return resOK({
    people: [{ id:'P1', name:'Chris', gender:'M' },{ id:'P2', name:'Dana', gender:'F' }],
    lines: rows.filter(r=>!r.ctx).map(r=>r.id+':P1>P2')
  });
}
function harness(cues, db, cacheKey, callGeminiText) {
  const calls = [];
  const deps = {
    db, needsTranslation: text => /[A-Za-z]/.test(text),
    runConcurrentPool: async fns => { for (const fn of fns) await fn(); },
    normalizeGeminiModelId: s => s, isGemini3Model: () => false, aliveKeyCount: () => 1,
    secs: n => n+'ms',
    async callGeminiText(o) { calls.push(o.prompt); return callGeminiText(o); }
  };
  return { calls, analyze: async (analyze, ids, extra = {}) => {
    const toDo = ids.map(id => ({ id, text:cues[id].text }));
    const result = await analyze({ cues, toDo, cacheKey, keysArray:['fake-test-key'], modelName:'gemini-3.1-flash-lite',
      deps, ...extra });
    return { toDo, ...result };
  } };
}

test('first-run gender persists started before Gemini and complete after both existing stages', async () => {
  const cues = fixture();
  const db = fakeDB(), key = 'gender-first-run';
  const h = harness(cues, db, key, ({prompt}) => {
    assert.deepEqual(db.docs.get('gender-progress:'+key), { v:1, phase:'started' });
    if (prompt.includes('Build a list of the CHARACTERS')) return resOK({characters:registry});
    return roster(parseRows(prompt));
  });
  const r = await h.analyze(reloaded(), cues.map((_,i)=>i));
  assert.equal(h.calls.length, 2, 'normal registry and initial annotation run');
  assert.deepEqual(db.docs.get('gender-progress:'+key), { v:1, phase:'complete' });
  assert.deepEqual(db.docs.get('registry:'+key), registry);
  assert.equal(db.maps.get('annot:'+key).size, cues.length);
  assert.equal(r.toDo[0].g, 'MF');
});

test('resuming a partial gender run after reloading modules does not replay failed slices or registry', async () => {
  const cues = fixture();
  const db = fakeDB(), key = 'gender-partial-deploy';
  const h = harness(cues, db, key, ({prompt}) => {
    if (prompt.includes('Build a list of the CHARACTERS')) return resOK({characters:registry});
    if (prompt.includes('only a valid roster') || prompt.includes('"people"')) return roster([{id:0}]);
    return throttled;
  });
  const first = await h.analyze(reloaded(), cues.map((_,i)=>i));
  assert.ok(h.calls.length > 2, 'first request still attempts its usual fallback');
  assert.equal(first.toDo[0].g, 'MF');
  assert.equal(db.docs.get('gender-progress:'+key).phase, 'partial');
  const before = h.calls.length;
  const r = await h.analyze(reloaded(), [0,1,4], {resume:true});
  assert.equal(h.calls.length, before);
  assert.equal(r.toDo[0].g, 'MF');
  assert.match(r.toDo[1].g, /^F/, 'resume can use cached registry/local ASS actor evidence even with no cached code');
  assert.equal(r.toDo[2].g, undefined);
  assert.match(r.enhancedCastPrompt, /Dana/);
  assert.match(r.annotationSummary,/استعادة/);
});

test('in-flight analysis persists completed slice before the next API request ends and survives a simulated Deploy', async () => {
  // Keep the fixture long enough for two annotation slices (including the merged tail).
  const db = fakeDB(), cues = fixture(700), key = 'gender-active-deploy';
  const last = cues.length - 1;
  const blocked = waitFor(), entered = waitFor();
  let rosterCalls = 0;
  const h = harness(cues, db, key, async ({prompt}) => {
    if (prompt.includes('Build a list of the CHARACTERS')) return resOK({characters:registry});
    const rows = parseRows(prompt);
    if (++rosterCalls === 1) return roster(rows);
    entered.resolve();
    await blocked.promise;
    return roster(rows);
  });
  const first = h.analyze(reloaded(), cues.map((_,i)=>i));
  await entered.promise;
  try {
    assert.equal(db.docs.get('gender-progress:'+key).phase,'started');
    assert.equal(db.maps.get('annot:'+key).get(0),'MF');
    assert.equal(db.maps.get('annot:'+key).has(last),false);
    const replacement = harness(cues,db,key,()=>assert.fail('replacement instance must not replay gender'));
    const r = await replacement.analyze(reloaded(),[0,last]);
    assert.equal(r.toDo[0].g,'MF');
    assert.equal(r.toDo[1].g,undefined);
    assert.equal(replacement.calls.length,0);
  } finally {
    blocked.resolve();
    await first;
  }
});

test('legacy saved annotations are reused; explicit resume with no cache trusts no fabricated hints', async () => {
  const cues = fixture(4), db = fakeDB();
  db.maps.set('annot:gender-legacy', new Map([[2,'FG']]));
  const h = harness(cues, db, 'gender-legacy', () => assert.fail('unexpected analysis'));
  assert.equal((await h.analyze(reloaded(), [2])).toDo[0].g, 'FG');
  assert.equal(h.calls.length,0);
  const cold = harness(cues, db, 'gender-no-cached-evidence', () => assert.fail('unexpected analysis'));
  assert.equal((await cold.analyze(reloaded(), [2], {resume:true})).toDo[0].g, undefined);
  assert.equal(cold.calls.length,0);
  assert.equal(db.docs.has('gender-progress:gender-no-cached-evidence'), false);
});

test('disabled Hebrew/Hindi-style analysis does not access gender DB or invoke Gemini', async () => {
  const calls=[];
  const db={ loadDoc:()=>calls.push('doc'), loadMap:()=>calls.push('map'), saveDoc:()=>calls.push('write') };
  const h = harness(fixture(4), db, 'gender-disabled', () => assert.fail('unexpected analysis'));
  const r = await h.analyze(reloaded(), [2], {enableGender:false,resume:true});
  assert.equal(r.annotationSummary,'موقوف');
  assert.deepEqual(calls,[]);
  assert.equal(h.calls.length,0);
});

test('a failed first analysis with zero saved hints still records partial and does not replay', async () => {
  const db = fakeDB(), key = 'gender-zero-partial';
  const cues = fixture();
  const first = harness(cues, db, key, () => throttled);
  const r = await first.analyze(reloaded(), cues.map((_,i)=>i));
  assert.ok(first.calls.length > 0);
  assert.ok(r.toDo.every(row => row.g === undefined));
  assert.equal(db.docs.get('gender-progress:'+key).phase,'partial');
  assert.equal(db.maps.has('annot:'+key),false);

  const after = harness(cues,db,key,()=>assert.fail('empty prior progress is not a new request'));
  await after.analyze(reloaded(), [0, 7]);
  assert.equal(after.calls.length,0);
});
