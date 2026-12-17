#!/usr/bin/env node
// `npm start`: the database (waits through crash recovery after a restart), then the DataWiz app on 127.0.0.1.
// If the app is already running, says so and stops.
import '../../core/src/env.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const db = spawnSync(process.execPath, ['db/pg.js', 'start'], { cwd: root, stdio: 'inherit' });
if (db.status !== 0) process.exit(db.status ?? 1);

const port = Number(process.env.DATAWIZ_API_PORT || 8787);
const up = await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok, () => false);
if (up) { console.log(`DataWiz is already running: http://127.0.0.1:${port}`); process.exit(0); }
await import('../src/server.js');
console.log(`Open http://127.0.0.1:${port} in your browser. Keep this window open; Ctrl+C stops DataWiz.`);
