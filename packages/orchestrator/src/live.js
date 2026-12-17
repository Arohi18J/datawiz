// Live feed of what a run is doing, step by step, for the screens. In memory for this process: events are numbered per run,
// the last few hundred are kept, and a reader waits (long poll) until something new happens. Events carry stage names,
// file paths and counts only, never record values.
export function createLive({ keep = 400 } = {}) {
  const runs = new Map();
  const of = key => {
    if (!runs.has(key)) runs.set(key, { seq: 0, events: [], waiters: new Set() });
    return runs.get(key);
  };
  return {
    emit(key, ev) {
      const r = of(key);
      r.seq += 1;
      r.events.push({ seq: r.seq, at: new Date().toISOString(), ...ev });
      if (r.events.length > keep) r.events.splice(0, r.events.length - keep);
      for (const w of [...r.waiters]) w();
    },
    /** Events after `since`; waits up to waitMs for the first new one. A `since` beyond the current count (server restarted) starts over. */
    async since(key, since = 0, waitMs = 0) {
      const r = of(key);
      if (since > r.seq) since = 0;
      if (r.seq <= since && waitMs > 0) {
        await new Promise(resolve => {
          const done = () => { clearTimeout(t); r.waiters.delete(done); resolve(); };
          const t = setTimeout(done, waitMs);
          r.waiters.add(done);
        });
      }
      return { seq: r.seq, events: r.events.filter(e => e.seq > since) };
    }
  };
}
