// store-mcp tool implementations. Each runs inside TenantStore.withTenant for the tenant bound at server start.
import { z } from 'zod';
import { embed, toVector, STAGES, STAGE_REQUIRES, GATES, gateStatus, audit, catalogFor } from '@datawiz/core';
import { checkMappings } from '@datawiz/hdl';



const uuid = z.string().uuid();
const objectName = z.string().min(2).max(60);

export const tools = {
  get_tenant: {
    description: 'Show the tenant this session is bound to (name, slug). The tenant cannot be changed from here.',
    input: {},
    run: async tx => (await tx.query('select id, slug, name, status from dw.tenant')).rows[0]
  },

  create_run: {
    description: 'Start a migration run for a legacy folder (path relative to the tenant sandbox).',
    input: { name: z.string().min(3).max(120), source_folder: z.string().min(1).max(400) },
    mutates: true,
    run: async (tx, a, ctx) => {
      if (a.source_folder.includes('..') || /^([a-z]:|\/|\\)/i.test(a.source_folder)) throw new Error('source_folder must be relative to the tenant sandbox');
      // The next number for this tenant; the lock keeps two migrations started at once from taking the same one.
      await tx.query("select pg_advisory_xact_lock(hashtext('dw.run_no:' || $1::text))", [tx.tenantId]);
      const r = await tx.query(`insert into dw.migration_run (tenant_id, name, source_folder, created_by, run_no)
        values ($1,$2,$3,$4, (select coalesce(max(run_no), 0) + 1 from dw.migration_run where tenant_id = $1)) returning id, run_no, current_stage, status`,
        [tx.tenantId, a.name, a.source_folder, ctx.actor]);
      for (const s of STAGES.slice(0, -1)) await tx.query("insert into dw.run_stage_state (run_id, tenant_id, stage, status) values ($1,$2,$3,$4)", [r.rows[0].id, tx.tenantId, s, s === 'ingest' ? 'running' : 'pending']);
      return r.rows[0];
    }
  },

  cancel_run: {
    description: 'Stop a migration that has not been sent to Oracle. It keeps its history and can no longer move on or be approved. Only on a person\'s request.',
    input: { run_id: uuid, reason: z.string().min(3).max(300) },
    mutates: true,
    run: async (tx, a, ctx) => {
      const run = (await tx.query('select id, status, current_stage from dw.migration_run where id = $1 for update', [a.run_id])).rows[0];
      if (!run) throw new Error('run not found');
      if (run.status === 'cancelled') return { run_id: run.id, status: 'cancelled', already: true };
      // Once a file went to Oracle the migration ends with its results, never as "stopped".
      if ((await tx.query('select 1 from dw.data_set_submission where run_id = $1 limit 1', [a.run_id])).rowCount) throw new Error('this migration was already sent to Oracle, so it closes with its results; it cannot be stopped');
      await tx.query("update dw.migration_run set status = 'cancelled', updated_at = now() where id = $1", [a.run_id]);
      await tx.query("update dw.run_stage_state set status = 'skipped', finished_at = now() where run_id = $1 and status in ('running', 'waiting_approval', 'pending')", [a.run_id]);
      await audit(tx, ctx.actor, 'run.cancelled', a.run_id, { reason: a.reason, stage: run.current_stage });
      return { run_id: run.id, status: 'cancelled', stage: run.current_stage };
    }
  },

  learn_layout: {
    description: 'Remember fields Oracle said its HDL file for an object does not have, so later files leave them out. Only called when a person accepts that fix.',
    input: { object: z.string().regex(/^[A-Z][A-Za-z0-9]{1,79}$/), fields: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}(\([A-Za-z]+\))?$/)).min(1).max(50), run_id: uuid },
    mutates: true,
    run: async (tx, a, ctx) => {
      const cur = (await tx.query('select hdl_omit from dw.tenant_settings for update')).rows[0]?.hdl_omit ?? {};
      const next = { ...cur, [a.object]: [...new Set([...(cur[a.object] || []), ...a.fields])].sort() };
      await tx.query('update dw.tenant_settings set hdl_omit = $1', [JSON.stringify(next)]);
      await audit(tx, ctx.actor, 'layout.learned', a.run_id, { object: a.object, fields: a.fields });
      return { object: a.object, omitted: next[a.object] };
    }
  },

  list_runs: {
    description: 'List migration runs for this tenant, newest first. q finds runs by number (DW-0042 or 42), name or business object (Position).',
    input: { limit: z.number().int().min(1).max(200).default(20), q: z.string().max(80).optional() },
    run: async (tx, a) => {
      const q = (a.q || '').trim();
      const num = q.match(/^(?:dw[-\s]?)?0*(\d{1,7})$/i);
      const params = [a.limit];
      let where = '';
      if (q) {
        params.push(`%${q.replace(/[\\%_]/g, c => '\\' + c)}%`);
        where = `where m.name ilike $2 or exists (select 1 from dw.object_scope s where s.run_id = m.id and s.object_name ilike $2)`;
        if (num) { params.push(+num[1]); where += ' or m.run_no = $3'; }
      }
      return (await tx.query(`select m.id, m.run_no, 'DW-' || lpad(m.run_no::text, 4, '0') as ref, m.name, m.current_stage, m.status, m.created_at,
          coalesce((select array_agg(s.object_name order by s.load_wave, s.object_name) from dw.object_scope s where s.run_id = m.id), '{}') as objects
        from dw.migration_run m ${where} order by ${num ? 'm.run_no = $3 desc, ' : ''}m.created_at desc limit $1`, params)).rows;
    }
  },

  get_run_state: {
    description: 'Everything needed to resume a run: current stage, stage states, gate approvals, open issue counts, mapping count.',
    input: { run_id: uuid },
    run: async (tx, a) => {
      const run = (await tx.query('select * from dw.migration_run where id = $1', [a.run_id])).rows[0];
      if (!run) throw new Error('run not found');
      const stages = (await tx.query('select stage, status, started_at, finished_at, detail from dw.run_stage_state where run_id = $1', [a.run_id])).rows;
      const gates = await Promise.all(GATES.map(g => gateStatus(tx, a.run_id, g)));
      const issues = (await tx.query("select severity, status, count(*)::int n from dw.validation_issue where run_id = $1 group by 1,2", [a.run_id])).rows;
      const mappings = (await tx.query('select object_name, count(*)::int n, round(avg(confidence),1) avg_conf from dw.field_mapping where run_id = $1 group by 1', [a.run_id])).rows;
      return { run, stages: stages.sort((x, y) => STAGES.indexOf(x.stage) - STAGES.indexOf(y.stage)), gates, issues, mappings };
    }
  },

  advance_stage: {
    description: 'Move a run forward to a stage. Refused unless every gate up to that stage has been approved by a person.',
    input: { run_id: uuid, stage: z.enum(STAGES), detail: z.record(z.string(), z.any()).optional() },
    mutates: true,
    run: async (tx, a) => {
      const cur = (await tx.query('select current_stage from dw.migration_run where id = $1 for update', [a.run_id])).rows[0];
      if (!cur) throw new Error('run not found');
      const from = STAGES.indexOf(cur.current_stage), to = STAGES.indexOf(a.stage);
      if (to < from) throw new Error(`a run moves forward only; it is in ${cur.current_stage}`);
      // Every gate between here and the target must be approved, so no stage can be skipped past its gate.
      for (const st of STAGES.slice(from + 1, to + 1)) {
        const need = STAGE_REQUIRES[st];
        if (!need) continue;
        const g = await gateStatus(tx, a.run_id, need);
        if (!g.approved) {
          await tx.query("update dw.migration_run set status = 'waiting_approval', updated_at = now() where id = $1", [a.run_id]);
          await tx.query("update dw.run_stage_state set status = 'waiting_approval' where run_id = $1 and stage = $2", [a.run_id, cur.current_stage]);
          return { moved: false, waiting_for_gate: need, message: `A person must approve the ${need} gate before ${st}.` };
        }
      }
      if (to === from) return { moved: false, stage: a.stage, message: 'already in this stage' };
      await tx.query("update dw.run_stage_state set status = 'done', finished_at = now() where run_id = $1 and stage = $2", [a.run_id, cur.current_stage]);
      await tx.query("update dw.run_stage_state set status = 'running', started_at = now(), detail = coalesce(detail, '{}'::jsonb) || coalesce($3::jsonb, '{}'::jsonb) where run_id = $1 and stage = $2", [a.run_id, a.stage, a.detail ? JSON.stringify(a.detail) : null]);
      await tx.query("update dw.migration_run set current_stage = $2, status = 'active', updated_at = now() where id = $1", [a.run_id, a.stage]);
      return { moved: true, stage: a.stage };
    }
  },

  register_files: {
    description: 'Record profiled legacy files and their columns. Profiles hold statistics only; sample values are encrypted.',
    input: { run_id: uuid, files: z.array(z.object({
      path: z.string(), format: z.string(), sha256: z.string(), size_bytes: z.number().int(), row_count: z.number().int().optional(),
      profile: z.record(z.string(), z.any()).optional(),
      columns: z.array(z.object({ name: z.string(), inferred_type: z.string(), null_pct: z.number().optional(), distinct_count: z.number().int().optional(),
        is_key: z.boolean().optional(), pii_class: z.string().optional(), samples: z.array(z.string()).max(20).optional() }))
    })).min(1) },
    mutates: true,
    run: async (tx, a) => {
      const out = [];
      for (const f of a.files) {
        const r = await tx.query(`insert into dw.source_file (tenant_id, run_id, path, format, sha256, size_bytes, row_count, col_count, profile)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (run_id, path) do update set sha256 = excluded.sha256, row_count = excluded.row_count, profile = excluded.profile returning id`,
          [tx.tenantId, a.run_id, f.path, f.format, f.sha256, f.size_bytes, f.row_count ?? null, f.columns.length, f.profile || {}]);
        const fid = r.rows[0].id;
        for (const [i, c] of f.columns.entries())
          await tx.query(`insert into dw.source_column (tenant_id, file_id, name, ordinal, inferred_type, null_pct, distinct_count, is_key, pii_class, samples_enc)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (file_id, name) do update set inferred_type = excluded.inferred_type, samples_enc = excluded.samples_enc`,
            [tx.tenantId, fid, c.name, i, c.inferred_type, c.null_pct ?? null, c.distinct_count ?? null, !!c.is_key, c.pii_class ?? null,
             c.samples ? await tx.enc(`source_column.samples:${fid}:${c.name}`, c.samples) : null]);
        out.push({ path: f.path, file_id: fid, columns: f.columns.length });
      }
      return out;
    }
  },

  save_scope: {
    description: 'Save the Oracle business objects detected for the run, with record counts and load wave.',
    input: { run_id: uuid, objects: z.array(z.object({ object_name: objectName, record_count: z.number().int(), confidence: z.number().min(0).max(100), load_wave: z.number().int(), source_path: z.string().optional() })) },
    mutates: true,
    run: async (tx, a) => {
      for (const o of a.objects)
        await tx.query(`insert into dw.object_scope (tenant_id, run_id, object_name, source_file_id, record_count, confidence, load_wave)
          values ($1,$2,$3,(select id from dw.source_file where run_id = $2 and path = $7),$4,$5,$6)
          on conflict (run_id, object_name) do update set record_count = excluded.record_count, confidence = excluded.confidence, load_wave = excluded.load_wave`,
          [tx.tenantId, a.run_id, o.object_name, o.record_count, o.confidence, o.load_wave, o.source_path ?? null]);
      return { saved: a.objects.length };
    }
  },

  save_issues: {
    description: 'Save pre-verification findings (error, warning, info) with a recommended fix for each. Pass complete: true with the full result of a validation (including the re-validation after apply_fixes): findings no longer present are marked resolved, findings still present are reopened unless ignored, and the run is marked validated. The fixes gate needs a complete save after the last fix.',
    input: { run_id: uuid, complete: z.boolean().default(false), issues: z.array(z.object({ code: z.string(), fingerprint: z.string(), rule_id: z.string(), object_name: objectName, severity: z.enum(['error', 'warning', 'info']),
      file_path: z.string().optional(), column_name: z.string().optional(), affected_rows: z.number().int().min(0), title: z.string(), detail: z.string(),
      recommendation: z.string(), auto_fixable: z.boolean() })) },
    mutates: true,
    run: async (tx, a) => {
      await tx.query('select 1 from dw.migration_run where id = $1 for update', [a.run_id]);
      for (const i of a.issues)
        await tx.query(`insert into dw.validation_issue (tenant_id, run_id, code, fingerprint, rule_id, object_name, severity, file_id, column_name, affected_rows, title, detail, recommendation, auto_fixable)
          values ($1,$2,$3,$14,$4,$5,$6,(select id from dw.source_file where run_id = $2 and path = $7),$8,$9,$10,$11,$12,$13)
          on conflict (run_id, fingerprint) do update set code = excluded.code, rule_id = excluded.rule_id, severity = excluded.severity, column_name = excluded.column_name,
            affected_rows = excluded.affected_rows, title = excluded.title, detail = excluded.detail, recommendation = excluded.recommendation, auto_fixable = excluded.auto_fixable,
            last_seen_at = now(),
            status = case when dw.validation_issue.status = 'ignored' and excluded.severity <> 'error' then 'ignored'
                          when $15 then 'open' else dw.validation_issue.status end,
            resolved_by = case when $15 and not (dw.validation_issue.status = 'ignored' and excluded.severity <> 'error') then null else dw.validation_issue.resolved_by end`,
          [tx.tenantId, a.run_id, i.code, i.rule_id, i.object_name, i.severity, i.file_path ?? null, i.column_name ?? null, i.affected_rows, i.title, i.detail, i.recommendation, i.auto_fixable, i.fingerprint, a.complete]);
      let resolved = 0;
      if (a.complete) {
        resolved = (await tx.query(`update dw.validation_issue set status = 'resolved', resolved_by = 'revalidation', resolved_at = now()
          where run_id = $1 and status <> 'resolved' and not (fingerprint = any($2::text[]))`, [a.run_id, a.issues.map(i => i.fingerprint)])).rowCount;
        await tx.query('update dw.migration_run set validated_at = clock_timestamp(), updated_at = now() where id = $1', [a.run_id]);
      }
      return { saved: a.issues.length, resolved };
    }
  },

  list_issues: {
    description: 'List findings for a run, optionally filtered by status, severity or business object.',
    input: { run_id: uuid, status: z.enum(['open', 'auto_fixed', 'manual_fixed', 'ignored', 'resolved']).optional(), severity: z.enum(['error', 'warning', 'info']).optional(), object_name: z.string().optional() },
    run: async (tx, a) => (await tx.query(`select code, object_name, severity, column_name, affected_rows, title, recommendation, auto_fixable, status from dw.validation_issue
      where run_id = $1 and ($2::text is null or status = $2) and ($3::text is null or severity = $3) and ($4::text is null or object_name = $4) order by case severity when 'error' then 0 when 'warning' then 1 else 2 end, code`,
      [a.run_id, a.status ?? null, a.severity ?? null, a.object_name ?? null])).rows
  },

  resolve_issue: {
    description: 'Record how a finding was resolved: auto (the agent applied its recommended fix after the user chose it), manual (user edits), or ignore (warnings and info only).',
    input: { run_id: uuid, code: z.string(), kind: z.enum(['auto', 'manual', 'ignore']), payload: z.any().optional() },
    mutates: true,
    run: async (tx, a, ctx) => {
      const i = (await tx.query('select id, severity, auto_fixable, status from dw.validation_issue where run_id = $1 and code = $2', [a.run_id, a.code])).rows[0];
      if (!i) throw new Error('issue not found');
      if (a.kind === 'ignore' && i.severity === 'error') throw new Error('errors cannot be ignored; fix them or exclude the rows');
      if (a.kind === 'auto' && !i.auto_fixable) throw new Error('this finding has no automatic fix');
      await tx.query('insert into dw.fix_action (tenant_id, issue_id, kind, payload_enc, applied_by) values ($1,$2,$3,$4,$5)',
        [tx.tenantId, i.id, a.kind, a.payload === undefined ? null : await tx.enc(`fix_action.payload:${i.id}`, a.payload), ctx.actor]);
      const status = { auto: 'auto_fixed', manual: 'manual_fixed', ignore: 'ignored' }[a.kind];
      await tx.query('update dw.validation_issue set status = $2, resolved_by = $3, resolved_at = now() where id = $1', [i.id, status, ctx.actor]);
      return { code: a.code, status };
    }
  },

  check_gate: {
    description: 'Check whether a person has approved a gate (scope, fixes, mapping, submit). Agents cannot approve gates.',
    input: { run_id: uuid, gate: z.enum(GATES) },
    run: (tx, a) => gateStatus(tx, a.run_id, a.gate)
  },

  save_mappings: {
    description: 'Save proposed field mappings for one business object. Refused once the mapping gate is approved (a person must revoke it first).',
    input: { run_id: uuid, object_name: objectName, source_path: z.string().default(''), replace: z.boolean().default(true),
      mappings: z.array(z.object({ source_field: z.string(), target_attribute: z.string(), transform: z.string().default('as is'),
      transform_spec: z.record(z.string(), z.any()).default({ type: 'trim' }), confidence: z.number().min(0).max(100), origin: z.enum(['auto', 'user', 'recalled']).default('auto') })) },
    mutates: true,
    run: async (tx, a, ctx) => {
      if ((await gateStatus(tx, a.run_id, 'mapping')).approved) throw new Error('mapping is approved and locked');
      const problems = checkMappings(await catalogFor(tx), a.mappings.map(m => ({ ...m, object_name: a.object_name, source_path: a.source_path })));
      if (problems.length) throw new Error(`mappings not saved: ${problems.join('; ')}`);
      // replace: the list is the whole mapping of this file (a removed row is a removed mapping).
      if (a.replace) await tx.query('delete from dw.field_mapping where run_id = $1 and object_name = $2 and source_path = $3', [a.run_id, a.object_name, a.source_path]);
      for (const m of a.mappings)
        await tx.query(`insert into dw.field_mapping (tenant_id, run_id, object_name, source_path, source_field, target_attribute, transform, transform_spec, confidence, origin, updated_by)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (run_id, object_name, source_path, source_field, target_attribute)
          do update set transform = excluded.transform, transform_spec = excluded.transform_spec, confidence = excluded.confidence, origin = excluded.origin, updated_by = excluded.updated_by, updated_at = now()`,
          [tx.tenantId, a.run_id, a.object_name, a.source_path, m.source_field, m.target_attribute, m.transform, m.transform_spec, m.confidence, m.origin, ctx.actor]);
      return { saved: a.mappings.length };
    }
  },

  get_mappings: {
    description: 'Get the field mappings for a run, optionally for one business object.',
    input: { run_id: uuid, object_name: z.string().optional() },
    run: async (tx, a) => (await tx.query('select object_name, source_path, source_field, target_attribute, transform, transform_spec, confidence, origin from dw.field_mapping where run_id = $1 and ($2::text is null or object_name = $2) order by object_name, source_path, source_field',
      [a.run_id, a.object_name ?? null])).rows
  },

  remember_approved_mappings: {
    description: 'After a person approves the mapping gate, store the run\'s mappings as reusable knowledge for this tenant.',
    input: { run_id: uuid },
    mutates: true,
    run: async (tx, a, ctx) => {
      const g = await gateStatus(tx, a.run_id, 'mapping');
      if (!g.approved) throw new Error('mapping gate is not approved');
      // Once per approval: repeating the call must not count the same approval twice.
      const done = await tx.query("select 1 from dw.audit_log where action = 'mapping.remembered' and target = $1", [`${a.run_id}/${g.approval_id}`]);
      if (done.rowCount) return { remembered: 0, already: true };
      const rows = (await tx.query(`select distinct m.object_name, m.source_field, m.target_attribute, m.transform from dw.field_mapping m
        where m.run_id = $1 and m.source_field not in ('(constant)', '(derived)')`, [a.run_id])).rows;
      for (const m of rows) {
        const sig = `${m.object_name} ${m.source_field}`;
        await tx.query(`insert into dw.mapping_memory (tenant_id, object_name, source_signature, target_attribute, transform, embedding) values ($1,$2,$3,$4,$5,$6::vector)
          on conflict (tenant_id, object_name, source_signature, target_attribute) do update set approved_count = dw.mapping_memory.approved_count + 1, transform = excluded.transform`,
          [tx.tenantId, m.object_name, sig, m.target_attribute, m.transform, toVector(await embed(sig))]);
      }
      await audit(tx, ctx.actor, 'mapping.remembered', `${a.run_id}/${g.approval_id}`, { count: rows.length });
      return { remembered: rows.length };
    }
  },

  search_similar_mappings: {
    description: 'Find mappings this tenant approved before for a column (vector search on the column name, same business object, this tenant only). Results carry source_field = the column you asked about, so they can be passed to files-mcp propose_mappings as memory.',
    input: { object_name: objectName, source_field: z.string(), k: z.number().int().min(1).max(20).default(5) },
    run: async (tx, a) => {
      const v = toVector(await embed(`${a.object_name} ${a.source_field}`));
      const rows = (await tx.query(`select source_signature, target_attribute, transform, approved_count, round((1 - (embedding <=> $1::vector))::numeric, 3)::float8 similarity
        from dw.mapping_memory where object_name = $3 order by embedding <=> $1::vector limit $2`, [v, a.k, a.object_name])).rows;
      return rows.map(r => ({ source_field: a.source_field, remembered_as: r.source_signature.slice(a.object_name.length + 1), target_attribute: r.target_attribute,
        transform: r.transform, approved_count: r.approved_count, similarity: r.similarity }));
    }
  },

  save_memory: {
    description: 'Save a decision or note for later sessions. summary must contain no personal data; full text is encrypted.',
    input: { run_id: uuid.optional(), kind: z.enum(['decision', 'note', 'summary']), summary: z.string().max(500), content: z.string().max(20000).optional() },
    mutates: true,
    run: async (tx, a) => {
      const r = await tx.query('insert into dw.conversation_memory (tenant_id, run_id, kind, summary, content_enc, embedding) values ($1,$2,$3,$4,$5,$6::vector) returning id',
        [tx.tenantId, a.run_id ?? null, a.kind, a.summary, a.content ? await tx.enc('conversation_memory.content', a.content) : null, toVector(await embed(a.summary))]);
      return { id: r.rows[0].id };
    }
  },

  recall_memory: {
    description: 'Semantic search over this tenant\'s saved decisions and notes.',
    input: { query: z.string().min(2), k: z.number().int().min(1).max(20).default(5), include_content: z.boolean().default(false) },
    run: async (tx, a) => {
      const rows = (await tx.query(`select id, run_id, kind, summary, content_enc, created_at, round((1 - (embedding <=> $1::vector))::numeric, 3) similarity
        from dw.conversation_memory order by embedding <=> $1::vector limit $2`, [toVector(await embed(a.query)), a.k])).rows;
      for (const r of rows) { r.content = a.include_content && r.content_enc ? await tx.dec('conversation_memory.content', r.content_enc) : undefined; delete r.content_enc; }
      return rows;
    }
  },

  append_audit: {
    description: 'Write an entry to the tenant\'s append-only, hash-chained audit log.',
    input: { action: z.string().max(80), target: z.string().max(200).optional(), detail: z.record(z.string(), z.any()).optional() },
    run: async (tx, a, ctx) => { await audit(tx, ctx.actor, a.action, a.target ?? null, a.detail || {}); return { ok: true }; }
  }
};

/** Run one tool for the bound tenant; mutating tools are audited in the same transaction. */
export async function callTool(store, ctx, name, args) {
  const t = tools[name];
  if (!t) throw new Error(`unknown tool ${name}`);
  const parsed = z.object(t.input).parse(args ?? {});
  return store.withTenant(ctx.tenantId, async tx => {
    const out = await t.run(tx, parsed, ctx);
    if (t.mutates) await audit(tx, ctx.actor, `tool.${name}`, parsed.run_id ?? null, { args: Object.keys(parsed) });
    return out;
  });
}
