export function groupMedia(items, frames) {
  const parents = new Map(items.map(item => [item.url, item.url]));
  const masters = new Set();
  const root = url => {
    let parent = parents.get(url);
    while (parent !== parents.get(parent)) parent = parents.get(parent);
    parents.set(url, parent);
    return parent;
  };
  const join = (from, to) => parents.set(root(to), root(from));

  for (const [frameId, frame] of Object.entries(frames)) {
    const local = new Map(items.filter(item => item.frameId === Number(frameId) &&
      (!frame.documentId || item.documentId === frame.documentId)).map(item => [item.url, item]));
    const players = new Map();
    for (const item of local.values()) {
      if (!item.player) continue;
      if (players.has(item.player)) join(players.get(item.player), item.url);
      else players.set(item.player, item.url);
    }

    const claims = new Map();
    const segmentOwners = new Map();
    for (const [url, variants, segments] of frame.playlists || []) {
      if (local.get(url)?.kind !== 'hls') continue;
      if (variants.length) masters.add(url);
      for (const child of variants) {
        if (child === url || local.get(child)?.kind !== 'hls') continue;
        if (!claims.has(child)) claims.set(child, new Set());
        claims.get(child).add(url);
      }
      for (const segment of segments) {
        if (!segmentOwners.has(segment)) segmentOwners.set(segment, new Set());
        segmentOwners.get(segment).add(url);
      }
    }

    for (const [child, owners] of claims) {
      if (owners.size === 1) join(owners.values().next().value, child);
    }
    for (const [blob, pieces] of frame.pieces || []) {
      if (local.get(blob)?.kind !== 'blob') continue;
      const groups = new Set(pieces.flatMap(piece => [...(segmentOwners.get(piece) || [])].map(root)));
      if (groups.size === 1) join(groups.values().next().value, blob);
    }
  }

  const groups = new Map();
  for (const item of items) {
    const key = root(item.url);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()].flatMap(group => {
    group.sort((a, b) => Number(masters.has(b.url)) - Number(masters.has(a.url)));
    return group.map(item => ({ ...item, group: group[0].url }));
  });
}
