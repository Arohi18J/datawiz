// Tenant file sandbox: every path is relative to DATAWIZ_DATA_ROOT/<tenant_id>/ and may not escape it,
// including through symlinks or junctions.
import { realpathSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { resolve, sep, isAbsolute, join, dirname } from 'node:path';

export const MAX_FILE_BYTES = +(process.env.DATAWIZ_MAX_FILE_BYTES || 200 * 1024 * 1024);

export class Sandbox {
  constructor(tenantId, dataRoot = process.env.DATAWIZ_DATA_ROOT) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId || '')) throw new Error('sandbox: tenant id must be a UUID');
    if (!dataRoot) throw new Error('sandbox: DATAWIZ_DATA_ROOT is not set');
    const dir = join(dataRoot, tenantId.toLowerCase());
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.root = realpathSync(dir);
  }

  /** Resolve a tenant-relative path to an absolute one inside the sandbox, or throw. */
  resolve(rel = '.', { mustExist = true } = {}) {
    if (typeof rel !== 'string' || rel.includes('\0')) throw new Error('invalid path');
    if (isAbsolute(rel) || /^[a-z]:/i.test(rel) || rel.startsWith('\\\\') || rel.startsWith('//')) throw new Error('path must be relative to the tenant folder');
    if (rel.split(/[\\/]+/).includes('..')) throw new Error('path may not contain ".."');
    const abs = resolve(this.root, rel);
    if (!this.#inside(abs)) throw new Error('path escapes the tenant folder');
    if (!mustExist) {
      // New file: its nearest existing ancestor must still resolve inside the sandbox (no link escape).
      let p = dirname(abs);
      while (!existsSync(p)) p = dirname(p);
      if (!this.#inside(realpathSync(p))) throw new Error('path escapes the tenant folder (link)');
      return abs;
    }
    if (!existsSync(abs)) throw new Error(`not found: ${rel}`);
    const real = realpathSync(abs);
    if (!this.#inside(real)) throw new Error('path escapes the tenant folder (link)');
    return real;
  }

  rel(abs) { return abs.slice(this.root.length + 1).split(sep).join('/'); }

  checkSize(abs) {
    const s = statSync(abs);
    if (s.size > MAX_FILE_BYTES) throw new Error(`file is ${s.size} bytes; limit is ${MAX_FILE_BYTES}`);
    return s;
  }

  #inside(p) { return p === this.root || p.startsWith(this.root + sep); }
}
