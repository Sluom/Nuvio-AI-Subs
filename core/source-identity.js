const TSUBDL = 'tsubdl';
const TSUBDL_LABEL = 'TSubDL';
const LEGACY_TSUBDL = 'subdl-top';

function sourceId(value) {
  const key = typeof value === 'string' ? value.toLowerCase() : value;
  return key === LEGACY_TSUBDL || key === TSUBDL ? TSUBDL : value;
}

const sourceLabel = value => sourceId(value) === TSUBDL ? TSUBDL_LABEL : value;

// Keep existing list shards and previously issued pin buttons valid.
const pinKeySite = value => sourceId(value) === TSUBDL ? LEGACY_TSUBDL : value;
const slotCacheKey = value => typeof value === 'string'
  ? value.split(/([\s,;|]+)/).map(token => token.toLowerCase() === TSUBDL ? LEGACY_TSUBDL : token).join('') : value;

const topPrefix = new RegExp('^(trans-)?(?:' + LEGACY_TSUBDL + '|' + TSUBDL + ')(?=-|$)', 'i');
function sourceTrackName(value, replacement) {
  if (typeof value !== 'string') return value;
  const match = topPrefix.exec(value);
  return match ? (match[1] || '') + replacement + value.slice(match[0].length) : value;
}

function renameTopTrack(track) {
  if (track.source) track.source = sourceId(track.source);
  if (track.site) track.site = sourceLabel(track.site);
  track.id = sourceTrackName(track.id, TSUBDL);
  track.title = sourceTrackName(track.title, TSUBDL_LABEL);
  if (track.player) {
    const player = track.player;
    track.player = { ...player, id: sourceTrackName(player.id, TSUBDL_LABEL),
      title: sourceTrackName(player.title, TSUBDL_LABEL), site: sourceLabel(player.site) };
  }
  return track;
}

module.exports = { TSUBDL, TSUBDL_LABEL, sourceId, sourceLabel, pinKeySite, slotCacheKey, sourceTrackName, renameTopTrack };
