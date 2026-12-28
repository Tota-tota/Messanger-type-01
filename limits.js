export function fixedWindow({ maxKeys = 5000, now = Date.now } = {}) {
  const windows = new Map();
  let sweepAfter = 0;
  return (key, limit, duration) => {
    const time = now();
    if (time >= sweepAfter) {
      for (const [id, entry] of windows) if (entry.until <= time) windows.delete(id);
      sweepAfter = time + 10000;
    }
    let entry = windows.get(key);
    if (!entry || entry.until <= time) {
      if (!entry && windows.size >= maxKeys) return false;
      entry = { used: 0, until: time + duration };
      windows.set(key, entry);
    }
    if (entry.used >= limit) return false;
    entry.used++;
    return true;
  };
}
