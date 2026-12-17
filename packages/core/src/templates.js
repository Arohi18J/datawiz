// The project's catalog: DataWiz's built-in business objects plus the ones the project added from Oracle HDL templates.
import { Catalog } from '@datawiz/hdl';

const BASE = new Catalog();
export const baseCatalog = () => BASE;

/** tx: a tenant transaction (RLS limits the rows to this project). */
export async function catalogFor(tx) {
  const rows = (await tx.query('select name, file_name, components from dw.template_object order by name')).rows;
  // Fields Oracle refused for this project's pod, which a person agreed to leave out (D-071).
  const omit = (await tx.query('select hdl_omit from dw.tenant_settings').catch(() => ({ rows: [] }))).rows[0]?.hdl_omit ?? {};
  return BASE.withTemplates(rows.map(r => ({ name: r.name, file: r.file_name, components: r.components }))).withoutFields(omit);
}
