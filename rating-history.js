// Read-only view of the archive and device history. Never use this for ranking.
// Suppress exact copies across sources, not repeated laps within one source.
export function personalLaps(archive, device) {
  const key = lap => [lap.at, lap.ms].join(':');
  const recorded = new Set(archive.map(key));
  const local = (Array.isArray(device) ? device : [])
    .filter(l => l && Number.isFinite(l.ms) && l.ms > 0 && !recorded.has(key(l)))
    .map(l => ({ ...l, localOnly: true }));
  return [...archive, ...local].sort((a, b) => (a.at || 0) - (b.at || 0));
}
