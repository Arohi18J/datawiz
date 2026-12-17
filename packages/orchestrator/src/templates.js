// Business objects a project adds from Oracle HDL file templates (D-049). Admins add and remove them; everyone sees the list.
import { createHash } from 'node:crypto';
import { audit, baseCatalog } from '@datawiz/core';
import { parseTemplate, unzip } from '@datawiz/hdl';
import { AccessError } from './access.js';

const MAX_TEMPLATE = 512 * 1024;
const summary = r => ({ name: r.name, file: r.file_name, components: r.components.map(c => ({ name: c.name, attributes: c.attributes.length })),
  attributes: r.components.reduce((n, c) => n + c.attributes.length, 0), added_at: r.created_at, added_by: r.added_by ?? null });

export async function listTemplates(store, user) {
  return store.withTenant(user.tenant_id, async tx => {
    const rows = (await tx.query(`select t.name, t.file_name, t.components, t.created_at, u.display_name as added_by from dw.template_object t
      left join dw.app_user u on 'user:' || u.id::text = t.created_by order by t.name`)).rows;
    const builtin = Object.entries(baseCatalog().objects).map(([name, o]) => ({ name, file: o.file, proven: o.verified !== false }));
    return { builtin, templates: rows.map(summary) };
  });
}

/** b: { file_name, content } for a .dat template, or { file_name, content_base64 } for a .dat or a zip of them. */
export async function addTemplates(store, user, b) {
  const fileName = String(b.file_name ?? '').trim();
  const buf = b.content_base64 != null ? Buffer.from(String(b.content_base64), 'base64') : Buffer.from(String(b.content ?? ''), 'utf8');
  if (!buf.length) throw new AccessError('the template file is empty', 400);
  if (buf.length > MAX_TEMPLATE) throw new AccessError('a template is a small .dat file (up to 512 KB); this one is larger, so it probably holds data rather than a layout', 413);
  let files;
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    try { files = unzip(buf).filter(e => /\.dat$/i.test(e.name)).map(e => ({ name: e.name.split('/').pop(), text: e.data.toString('utf8') })); }
    catch { throw new AccessError('the zip could not be read', 400); }
    if (!files.length) throw new AccessError('the zip holds no .dat template', 400);
  } else files = [{ name: fileName, text: buf.toString('utf8') }];
  const defs = files.map(f => { try { return parseTemplate(f.text, f.name); } catch (err) { throw new AccessError(err.message, 400); } });
  for (const d of defs) if (baseCatalog().objects[d.name])
    throw new AccessError(`DataWiz already has ${d.name} built in, so its template is not needed; upload templates for other objects`, 409);
  return store.withTenant(user.tenant_id, async tx => {
    const added = [];
    for (const d of defs) {
      const used = (await tx.query('select 1 from dw.object_scope where object_name = $1 limit 1', [d.name])).rowCount;
      const had = (await tx.query('select 1 from dw.template_object where name = $1', [d.name])).rowCount;
      if (had && used) throw new AccessError(`${d.name} is already used by a migration, so its layout is kept for that migration; to use a changed template, add it in a new project`, 409);
      if (had) await tx.query('delete from dw.template_object where name = $1', [d.name]);
      const sha = createHash('sha256').update(files.find(f => f.name.toLowerCase() === d.file.toLowerCase())?.text ?? '').digest('hex');
      await tx.query('insert into dw.template_object (tenant_id, name, file_name, components, template_sha256, created_by) values ($1,$2,$3,$4,$5,$6)',
        [user.tenant_id, d.name, d.file, JSON.stringify(d.components), sha, `user:${user.id}`]);
      await audit(tx, `user:${user.id}`, had ? 'template.replaced' : 'template.added', d.name, { file: d.file, components: d.components.length, sha256: sha });
      added.push({ name: d.name, file: d.file, components: d.components.map(c => ({ name: c.name, attributes: c.attributes.length })), replaced: !!had });
    }
    return { added };
  });
}

export async function removeTemplate(store, user, name) {
  if (!/^[A-Z][A-Za-z0-9]{1,79}$/.test(name)) throw new AccessError('no such template object', 404);
  return store.withTenant(user.tenant_id, async tx => {
    if ((await tx.query('select 1 from dw.object_scope where object_name = $1 limit 1', [name])).rowCount)
      throw new AccessError(`${name} is used by a migration, so it is kept for that migration's record`, 409);
    const r = await tx.query('delete from dw.template_object where name = $1', [name]);
    if (!r.rowCount) throw new AccessError('no such template object', 404);
    await audit(tx, `user:${user.id}`, 'template.removed', name, {});
    return { removed: name };
  });
}
