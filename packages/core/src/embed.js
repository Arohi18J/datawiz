// Embeddings for schema-level text (column names, descriptions, mapping decisions). Never pass row values here.
// Dev/offline: deterministic feature hashing (char trigrams + word tokens) into 1024 dims, L2-normalised.
// Production: set DATAWIZ_EMBEDDINGS=voyage and VOYAGE_API_KEY to use voyage-3 (1024 dims, same column size).
import { createHash } from 'node:crypto';

export const EMBED_DIM = 1024;

function hashEmbed(text) {
  const v = new Float64Array(EMBED_DIM);
  const norm = String(text).toLowerCase().replace(/[_\-.:/()]+/g, ' ').replace(/\s+/g, ' ').trim();
  const feats = [...norm.split(' ').filter(Boolean).map(w => 'w:' + w)];
  const s = ` ${norm} `;
  for (let i = 0; i + 3 <= s.length; i++) feats.push('c:' + s.slice(i, i + 3));
  for (const f of feats) {
    const h = createHash('sha256').update(f).digest();
    v[h.readUInt32LE(0) % EMBED_DIM] += (h[4] & 1 ? 1 : -1) * (f.startsWith('w:') ? 2 : 1);
  }
  const n = Math.hypot(...v) || 1;
  return Array.from(v, x => x / n);
}

async function voyage(text) {
  const r = await fetch('https://api.voyageai.com/v1/embeddings', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.VOYAGE_API_KEY}` },
    body: JSON.stringify({ input: [text], model: 'voyage-3' })
  });
  if (!r.ok) throw new Error(`voyage embeddings: HTTP ${r.status}`);
  return (await r.json()).data[0].embedding;
}

export async function embed(text) {
  return process.env.DATAWIZ_EMBEDDINGS === 'voyage' ? voyage(text) : hashEmbed(text);
}
export const toVector = arr => `[${arr.join(',')}]`;
