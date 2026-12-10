'use strict';

const AI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
const supported = model => AI_MODELS.includes(String(model || '').replace(/^models\//, '').trim());
const alternate = model => model === AI_MODELS[0] ? AI_MODELS[1] : model === AI_MODELS[1] ? AI_MODELS[0] : null;
function selectAiModel(enabled, original, selected, batch) {
  if (!enabled || !(batch || selected || original)) return { model: original };
  const chosen = String(batch || selected || original).replace(/^models\//, '').trim();
  return supported(chosen) ? { model: chosen } : { model: AI_MODELS[0], unsupported: chosen };
}

// Only this coordinator passes accepted race results to the line-cache owner.
async function raceTranslation(items, primary, recover, onHedge = () => {}, onAccept = () => {}) {
  const other = alternate(primary);
  if (!other) return recover(items, primary, {});
  const controllers = [new AbortController(), new AbortController()];
  const wanted = new Set(items.map(it => it.id));
  const collected = new Map();
  let failures = 0, hedge = null, lastModel = null;
  const accept = (delta, model) => {
    const fresh = new Map();
    for (const [id, text] of delta) if (wanted.has(id) && text && !collected.has(id)) {
      collected.set(id, text);
      fresh.set(id, text);
      lastModel = model;
    }
    if (fresh.size) onAccept(fresh, model);
  };
  const run = async (batch, model, idx, onFailure) => {
    if (!batch.length || controllers[idx].signal.aborted) return;
    try {
      const map = await recover(batch, model, {
        signal: controllers[idx].signal, onFailure,
        onProgress: delta => {
          if (controllers[idx].signal.aborted) return;
          accept(delta, model);
          if (collected.size === wanted.size) controllers[1 - idx].abort();
        }
      });
      if (!controllers[idx].signal.aborted) accept(map, model);
    } catch (e) {
      if (!controllers[idx].signal.aborted) throw e;
    }
  };
  try {
    await run(items, primary, 0, () => {
      if (++failures !== 2 || hedge || controllers[0].signal.aborted || collected.size === wanted.size) return;
      onHedge(primary, other);
      hedge = run(items.filter(it => !collected.has(it.id)), other, 1).then(() => null, error => error);
    });
    if (collected.size === wanted.size) controllers[1].abort();
    if (hedge) {
      const error = await hedge;
      if (error && collected.size < wanted.size) throw error;
    }
    return Object.assign(collected, { lastModel });
  } finally {
    controllers.forEach(c => c.abort());
  }
}

const bothModelsFailed = (result, attempted) =>
  !!result && !result.failed && result.missing > 0 && AI_MODELS.every(model => attempted.has(model));
module.exports = { AI_MODELS, supported, bothModelsFailed, selectAiModel, alternate, raceTranslation };
