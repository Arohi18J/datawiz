// Offline demo: stands in for the DataWiz server by replaying a recorded run on fictional data (recording.json).
// Loaded before app.js; the web app itself is unchanged. Nothing leaves the page.
(() => {
  // Some viewers block storage; the app reads it at start, so give it an in-memory one.
  const mem = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
  for (const name of ['localStorage', 'sessionStorage']) {
    try { window[name].getItem('x'); } catch { try { Object.defineProperty(window, name, { value: mem(), configurable: true }); } catch { /* keep going */ } }
  }
  try { localStorage.setItem('dw.token', 'demo'); } catch { /* signed out start */ }

  const realFetch = window.fetch.bind(window);
  const rec = realFetch('recording.json').then(r => r.json());
  const json = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const key = (method, path) => `${method} ${path}`;

  let ready = null;
  const load = () => ready || (ready = rec.then(d => {
    const log = d.log.filter(e => e.path !== '/api/session/local');
    const steps = log.filter(e => e.method !== 'GET' && e.status < 400 && e.path !== '/api/session/end');
    const gets = new Map(); // key -> [{state, body}] in recorded order
    for (const e of log) if (e.method === 'GET' && e.status < 400) { const k = key('GET', e.path); if (!gets.has(k)) gets.set(k, []); gets.get(k).push(e); }
    return { steps, gets, state: steps.length ? steps[0].state - 1 : 0, next: 0, served: new Map(), name: (d.log.find(e => e.path === '/api/me' && e.status === 200) ? JSON.parse(d.log.find(e => e.path === '/api/me' && e.status === 200).body).name : 'Demo user') };
  }));

  // A GET answers with what the server said at the latest recorded point not after the current one; repeated calls step
  // through the answers recorded at that point (so progress moves), then keep the last.
  const answerGet = (R, path) => {
    const list = R.gets.get(key('GET', path));
    if (!list) return json(404, { error: 'This part is not in the recorded demo' });
    const upto = list.filter(e => e.state <= R.state);
    const at = upto.length ? upto[upto.length - 1].state : list[0].state;
    const same = list.filter(e => e.state === at);
    const k = `${path}@${at}`, i = R.served.get(k) || 0;
    R.served.set(k, i + 1);
    return json(200, same[Math.min(i, same.length - 1)].body);
  };

  // A change plays the next recorded change of the same kind, skipping any the viewer left out.
  const answerChange = (R, method, path) => {
    for (let k = R.next; k < R.steps.length; k += 1) {
      const s = R.steps[k];
      if (s.method === method && s.path === path) { R.next = k + 1; R.state = s.state; return json(200, s.body); }
    }
    const hint = R.steps[R.next];
    return json(409, { error: hint ? 'This demo replays one recorded run, so it follows the suggested buttons. Use Restart demo to go again' : 'The recorded run is finished. Use Restart demo to go again' });
  };

  // The live feed: every event recorded so far in the replay, a few at a time so the panel moves as it did.
  const answerLive = async (R, path) => {
    const base = path.split('?')[0], since = Number(new URLSearchParams(path.split('?')[1] || '').get('since')) || 0;
    const seen = new Map();
    for (const [k, list] of R.gets) if (k.startsWith(`GET ${base}?`)) for (const e of list) if (e.state <= R.state) for (const ev of JSON.parse(e.body).events || []) seen.set(ev.seq, ev);
    const all = [...seen.values()].sort((a, b) => a.seq - b.seq), fresh = all.filter(ev => ev.seq > since).slice(0, 3);
    await new Promise(r => setTimeout(r, fresh.length ? 260 : 1500));
    return json(200, { seq: fresh.length ? fresh[fresh.length - 1].seq : since, events: fresh });
  };

  // Uploads are not replayed: the demo works on the recorded sample folder.
  window.XMLHttpRequest = class {
    constructor() { this.upload = {}; this.status = 0; this.responseText = ''; }
    open() {} setRequestHeader() {}
    send() { setTimeout(() => { this.status = 409; this.responseText = JSON.stringify({ error: 'uploads are not part of the offline demo. To try it, open "Use files you added before" below and pick the sample files' }); this.onload?.(); }, 700); }
  };

  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (!url.pathname.includes('/api/')) return realFetch(input, init);
    const path = url.pathname.slice(url.pathname.indexOf('/api/')) + url.search;
    const method = (init.method || 'GET').toUpperCase();
    const R = await load();
    await new Promise(r => setTimeout(r, method === 'GET' ? 120 : 450)); // a little server time
    if (path === '/api/session/local') return method === 'GET' ? json(200, { available: true, name: R.name }) : json(200, { token: 'demo', name: R.name, expires_in_hours: 12 });
    if (path === '/api/session/end') return json(200, { ended: true });
    if (path === '/api/me' && !(localStorage.getItem('dw.token') || sessionStorage.getItem('dw.token'))) return json(401, { error: 'Signed out' });
    if (method === 'GET' && /^\/api\/runs\/[^/]+\/live\?/.test(path)) return answerLive(R, path);
    if (method !== 'GET' && path.startsWith('/api/projects')) return json(409, { error: 'switching and creating projects works in the real app; this demo replays one project' });
    return method === 'GET' ? answerGet(R, path) : answerChange(R, method, path);
  };

  addEventListener('DOMContentLoaded', () => {
    document.getElementById('demo-restart')?.addEventListener('click', () => { location.hash = ''; location.reload(); });
  });
})();
