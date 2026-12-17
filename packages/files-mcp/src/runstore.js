// Database hooks for files-mcp tools that need a person's approval first. They run inside the tenant's
// RLS context, so the agent cannot pass mappings of its own or reach another tenant's run.
import { gateStatus, mappingDigest, loadMappings, audit } from '@datawiz/core';

export function runHooks(store, tenantId, actor = 'files-mcp') {
  return {
    /** The mappings a person approved for this run; refused if the gate is not approved or the mappings changed since. */
    approvedMappings: runId => store.withTenant(tenantId, async tx => {
      const g = await gateStatus(tx, runId, 'mapping');
      if (!g.approved) throw new Error('the mapping gate is not approved; a person must approve the mapping first');
      const rows = await loadMappings(tx, runId);
      if (!rows.length) throw new Error('no mappings saved for this run');
      if (g.artifact_sha256 !== mappingDigest(rows)) throw new Error('mappings changed after approval; a person must approve them again');
      return rows;
    }),
    recordHdl: (runId, files, detail = {}) => store.withTenant(tenantId, async tx => {
      await tx.query('update dw.hdl_file set superseded_at = now() where run_id = $1 and superseded_at is null', [runId]);
      for (const f of files)
        await tx.query('insert into dw.hdl_file (tenant_id, run_id, object_name, file_name, line_count, sha256, storage_path) values ($1,$2,$3,$4,$5,$6,$7)',
          [tenantId, runId, f.object_name, f.file_name, f.line_count, f.sha256, f.storage_path]);
      await audit(tx, actor, 'hdl.written', runId, { ...detail, files: files.map(f => ({ file: f.file_name, sha256: f.sha256 })) });
    })
  };
}
