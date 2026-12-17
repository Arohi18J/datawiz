import { createHash } from 'node:crypto';
import { checkMappings, upgradeMappings } from '@datawiz/hdl';
import { catalogFor } from './templates.js';

// Approval gates. recordApproval is for the human-facing API only; it is never exposed as an agent tool.
export const GATES = ['scope', 'fixes', 'mapping', 'submit'];
export const STAGES = ['ingest', 'discover', 'scope', 'verify', 'fix', 'map', 'transform', 'upload', 'results', 'closed'];
// Entering a stage requires the gate shown to be approved (latest decision).
export const STAGE_REQUIRES = { verify: 'scope', map: 'fixes', transform: 'mapping', upload: 'submit' };

export async function gateStatus(tx, runId, gate) {
  const r = await tx.query(
    'select id, decision, decided_by, created_at, artifact_sha256 from dw.approval where run_id = $1 and gate = $2 order by created_at desc, id desc limit 1',
    [runId, gate]);
  const a = r.rows[0];
  return a ? { gate, approved: a.decision === 'approved', decision: a.decision, approval_id: a.id, decided_by: a.decided_by, at: a.created_at, artifact_sha256: a.artifact_sha256 }
           : { gate, approved: false, decision: null };
}

export async function recordApproval(tx, { run_id, gate, decision = 'approved', decided_by, comment = null, artifact_sha256 = null }) {
  if (!GATES.includes(gate)) throw new Error(`unknown gate ${gate}`);
  if (!decided_by) throw new Error('decided_by is required');
  if (gate === 'mapping' && decision === 'approved') {
    await tx.query('select 1 from dw.migration_run where id = $1 for update', [run_id]); // no mapping edit between check and approval
    const rows = await loadMappings(tx, run_id);
    if (!rows.length) throw Object.assign(new Error('no mappings to approve'), { code: 'MAPPING_INCOMPLETE' });
    const problems = checkMappings(await catalogFor(tx), upgradeMappings(rows), { complete: true });
    if (problems.length) throw Object.assign(new Error(`mapping is not ready: ${problems.slice(0, 5).join('; ')}`), { code: 'MAPPING_INCOMPLETE', problems });
    artifact_sha256 = mappingDigest(rows); // what the person approved
  }
  if (gate === 'fixes' && decision === 'approved') {
    await tx.query('select 1 from dw.migration_run where id = $1 for update', [run_id]);
    const open = await tx.query("select count(*)::int n from dw.validation_issue where run_id = $1 and severity = 'error' and status = 'open'", [run_id]);
    if (open.rows[0].n) throw Object.assign(new Error(`${open.rows[0].n} errors are still open`), { code: 'OPEN_ERRORS' });
  }
  const r = await tx.query('insert into dw.approval (tenant_id, run_id, gate, decision, decided_by, comment, artifact_sha256) values ($1,$2,$3,$4,$5,$6,$7) returning id',
    [tx.tenantId, run_id, gate, decision, decided_by, comment, artifact_sha256]);
  await tx.query("update dw.migration_run set status = 'active', updated_at = now() where id = $1 and status = 'waiting_approval'", [run_id]);
  await audit(tx, decided_by, `approval.${decision}`, `${run_id}/${gate}`, { comment, artifact_sha256 });
  return r.rows[0].id;
}

export async function audit(tx, actor, action, target, detail = {}) {
  await tx.query('insert into dw.audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5)', [tx.tenantId, actor, action, target, detail]);
}

/** Digest of a run's mapping set; the mapping approval stores it and the HDL writer checks it. */
export function mappingDigest(rows) {
  const norm = rows.map(m => [m.object_name || '', m.source_path || '', m.source_field, m.target_attribute, JSON.stringify(m.transform_spec || {})].join('\u0001')).sort();
  return createHash('sha256').update(norm.join('\n')).digest('hex');
}

export async function loadMappings(tx, runId) {
  return (await tx.query('select object_name, source_path, source_field, target_attribute, transform, transform_spec, confidence::float8 as confidence, origin from dw.field_mapping where run_id = $1 order by object_name, source_path, source_field', [runId])).rows;
}
