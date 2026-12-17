// files-mcp tools: read-only analysis of the tenant's legacy folder.
import { z } from 'zod';
import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, extname, basename, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Catalog, validate, applyFixes, toCsv, proposeMappings, writeHdl, zip, unzip, parseDate, formatDate } from '@datawiz/hdl';
import { readTable, describesColumns } from './readers.js';
import { profileTable, mask } from './profile.js';
import { inferRelationships, suggestObjects, templateSignature, catalogSignatures } from './infer.js';

const SUPPORTED = new Set(['.csv', '.tsv', '.txt', '.dat', '.prn', '.psv', '.xlsx', '.xlsm', '.json', '.ndjson', '.jsonl', '.xml']);

/** policy.allowRawPii comes from the tenant's settings (allow_raw_pii_to_llm); default is masked. */
/** hooks: database checks for steps behind a gate (see runstore.js); without them those tools refuse to run. */
export function createFileTools(sandbox, policy = { allowRawPii: false }, catalog = new Catalog(), hooks = null) {
  const allowRawPii = () => policy.allowRawPii === true;
  const PII_VALUE = /@|^\d{3}-?\d{2}-?\d{4}$|^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$|^\d{9,}$/;
  // Unmatched key values help the user fix references (e.g. job J-998), but values that look personal are withheld.
  const safeValues = vals => (allowRawPii() ? vals : vals.filter(v => !PII_VALUE.test(String(v).trim())));
  const scrubRels = rels => rels.map(r => ({ ...r, unmatched_values: safeValues(r.unmatched_values) }));
  const cache = new Map(); // abs path -> { key, table, prof, sha256 }
  const templateSigs = Object.fromEntries(Object.entries(catalog.objects).filter(([, o]) => o.template)
    .map(([n, o]) => [n, { wave: o.wave, sig: templateSignature(n, o.attributes.map(a => a.path.split('.').slice(1).join('.'))) }]));

  async function load(rel, opts = {}) {
    const abs = sandbox.resolve(rel);
    const st = sandbox.checkSize(abs);
    const key = `${st.size}:${st.mtimeMs}:${JSON.stringify(opts)}`;
    const c = cache.get(abs);
    if (c && c.key === key) return c;
    const table = await readTable(abs, opts);
    const prof = profileTable(table);
    const sha256 = createHash('sha256').update(readFileSync(abs)).digest('hex');
    const entry = { key, table, prof, sha256, size: st.size, rel: sandbox.rel(abs) };
    cache.set(abs, entry);
    return entry;
  }

  // The files and mappings a person approved for a run (write_hdl and corrections use exactly these).
  async function approvedFiles(runId) {
    if (!hooks) throw new Error('this needs the database; it is not available in this server');
    const rows = await hooks.approvedMappings(runId);
    // One entry per (file, object): a file may feed several objects. Paths are used exactly as they were saved.
    const pairs = [...new Map(rows.filter(m => m.source_path).map(m => [`${m.source_path}\u0001${m.object_name}`, [m.source_path, m.object_name]])).values()];
    if (!pairs.length) throw new Error('approved mappings have no source_path; save them per file');
    const files = [], pii = {};
    for (const [p, object] of pairs) {
      const e = await load(p);
      files.push({ path: p, object, table: e.table });
      pii[p] = Object.fromEntries(e.prof.profiles.map(x => [x.name, x.pii_class]));
    }
    return { rows, files, pii };
  }

  function listFiles(folder) {
    const base = sandbox.resolve(folder || '.');
    const out = [];
    const walk = (dir, depth) => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (d.name.startsWith('.') || d.name.startsWith('~$') || d.name.endsWith('.part')) continue; // also unfinished uploads // hidden files and Office lock files (~$name.xlsx while open)
        const p = join(dir, d.name);
        if (d.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (d.isFile()) out.push({ path: sandbox.rel(p), size_bytes: statSync(p).size, supported: SUPPORTED.has(extname(d.name).toLowerCase()) });
      }
    };
    walk(base, 0);
    return out;
  }

  const summary = e => ({ path: e.rel, format: e.table.format, encoding: e.table.encoding, sha256: e.sha256, size_bytes: e.size,
    row_count: e.table.rows.length, col_count: e.table.columns.length, meta: e.table.meta });

  const opts = { sheet: z.string().optional(), widths: z.array(z.number().int().positive()).optional() };

  const fileList = z.array(z.object({ path: z.string(), object: z.enum(Object.keys(catalog.objects)) })).min(1);
  const valInput = { files: fileList, target_environment: z.enum(['test', 'dev', 'production']).default('test'),
    reference_data: z.record(z.string(), z.array(z.string())).optional(),
    instance_values: z.record(z.string(), z.array(z.string().max(240)).max(5000)).optional(),
    instance_dates: z.record(z.string(), z.record(z.string(), z.array(z.string().max(30).nullable()).max(2))).optional(),
    instance_sets: z.record(z.string(), z.record(z.string(), z.array(z.string().max(80)).max(20))).optional(),
    mappings: z.array(z.object({ source_path: z.string(), object_name: z.string(), source_field: z.string(), target_attribute: z.string(), transform_spec: z.any() }).passthrough()).max(2000).optional() };
  async function runValidation(a) {
    const files = [];
    for (const f of a.files) { const e = await load(f.path); files.push({ path: e.rel, object: f.object, table: e.table, profiles: e.prof.profiles, sha256: e.sha256 }); }
    const res = validate(catalog, files, { targetEnvironment: a.target_environment, referenceData: a.reference_data, instanceValues: a.instance_values, instanceSets: a.instance_sets, instanceDates: a.instance_dates, mappings: a.mappings,
      mask: (v, cls) => (allowRawPii() || !cls ? v : mask(v, cls)) });
    return { files, ...res };
  }
  const compactIssue = i => { const { fix, ...rest } = i; return { ...rest, fix_type: fix?.type ?? null }; };

  return {
    list_folder: {
      description: 'List files in the tenant legacy folder (relative path), with size and whether the format is supported.',
      input: { folder: z.string().optional() },
      run: a => listFiles(a.folder)
    },

    profile_file: {
      description: 'Read one legacy file (CSV/TSV/pipe, Excel, JSON, XML, fixed width) and profile every column: type, date format, nulls, distinct values, key candidates, duplicates, PII class, HDL hints. No row values are returned except value counts for small non-PII code columns.',
      input: { path: z.string(), ...opts },
      run: async a => { const e = await load(a.path, { sheet: a.sheet, widths: a.widths }); return { ...summary(e), columns: e.prof.profiles }; }
    },

    sample_rows: {
      description: 'Return up to 25 rows of a file. Personal data (names, dates of birth, IDs, emails, bank and salary) is masked unless the tenant setting allow_raw_pii_to_llm is on.',
      input: { path: z.string(), n: z.number().int().min(1).max(100).default(10), offset: z.number().int().min(0).default(0), columns: z.array(z.string()).optional(),
        records: z.array(z.number().int().positive()).max(100).optional(), ...opts },
      run: async a => {
        const e = await load(a.path, { sheet: a.sheet, widths: a.widths });
        const cls = Object.fromEntries(e.prof.profiles.map(p => [p.name, p.pii_class]));
        const cols = a.columns?.length ? a.columns.filter(c => c in cls) : e.table.columns;
        const raw = allowRawPii();
        // Record numbers (1 = first data record) go with each row, so edits name the right record.
        const nums = a.records?.length ? a.records.filter(n => n <= e.table.rows.length) : e.table.rows.slice(a.offset, a.offset + a.n).map((_, k) => a.offset + k + 1);
        return { masked: !raw, total: e.table.rows.length, columns: cols, pii: cols.filter(c => cls[c]), records: nums,
          rows: nums.map(n => e.table.rows[n - 1]).map(r => Object.fromEntries(cols.map(c => [c, raw ? r[c] : mask(r[c], cls[c])]))) };
      }
    },

    find_rows: {
      description: 'Count and locate rows where a column matches a condition (blank, duplicate, not_in another file column, value). Returns record numbers (1 = first data record, as in cell_edits) and the masked key column, for building fix lists.',
      input: { path: z.string(), column: z.string(), condition: z.enum(['blank', 'duplicate', 'equals', 'not_in']), value: z.string().optional(),
        other_path: z.string().optional(), other_column: z.string().optional(), key_column: z.string().optional(), limit: z.number().int().min(1).max(200).default(50), ...opts },
      run: async a => {
        const e = await load(a.path, { sheet: a.sheet, widths: a.widths });
        if (!e.table.columns.includes(a.column)) throw new Error(`no column ${a.column}`);
        const rows = e.table.rows;
        let test;
        if (a.condition === 'blank') test = r => r[a.column] === null;
        else if (a.condition === 'equals') test = r => r[a.column] === (a.value ?? null);
        else if (a.condition === 'duplicate') { const s = e.prof.sets[a.column]; test = r => r[a.column] !== null && s.get(r[a.column]) > 1; }
        else {
          if (!a.other_path || !a.other_column) throw new Error('not_in needs other_path and other_column');
          const o = await load(a.other_path); const s = o.prof.sets[a.other_column];
          if (!s) throw new Error(`no column ${a.other_column} in ${a.other_path}`);
          test = r => r[a.column] !== null && !s.has(r[a.column]);
        }
        const cls = Object.fromEntries(e.prof.profiles.map(p => [p.name, p.pii_class]));
        const keyCol = a.key_column || e.prof.profiles.find(p => p.is_key || p.key_with_duplicates)?.name || e.table.columns[0];
        const hits = [];
        rows.forEach((r, i) => { if (test(r)) hits.push(i); });
        const show = (c, v) => (allowRawPii() ? v : mask(v, cls[c]));
        return { count: hits.length, rows: hits.slice(0, a.limit).map(i => ({ record: i + 1, key: show(keyCol, rows[i][keyCol]), value: show(a.column, rows[i][a.column]) })) };
      }
    },

    infer_relationships: {
      description: 'Find how files link: for each column, the key column in any file that contains its values, with match % and unmatched rows.',
      input: { paths: z.array(z.string()).min(1).max(50) },
      run: async a => {
        const files = [];
        for (const p of a.paths) { const e = await load(p); files.push({ path: e.rel, profiles: e.prof.profiles, sets: e.prof.sets }); }
        return scrubRels(inferRelationships(files));
      }
    },

    suggest_objects: {
      description: 'Suggest which Oracle HCM business objects each file maps to, with confidence, the evidence tokens and the load wave.',
      input: { paths: z.array(z.string()).min(1).max(50) },
      run: async a => {
        const out = [];
        for (const p of a.paths) { const e = await load(p); out.push({ path: e.rel, row_count: e.table.rows.length, candidates: suggestObjects({ path: e.rel, profiles: e.prof.profiles }, templateSigs, catalogSignatures(catalog.objects)) }); }
        return out;
      }
    },

    hdl_catalog: {
      description: 'List the Oracle HDL business objects DataWiz can load, with load wave, keys and attributes (required, type, lookup, reference). Pass object for one object in full.',
      input: { object: z.string().optional() },
      run: a => {
        const show = (n, o) => ({ object: n, file: o.file, wave: o.wave, key: o.key, parent: o.parent?.object,
          attributes: o.attributes.map(x => ({ path: x.path, type: x.type, required: !!x.required, ...(x.lookup ? { lookup: x.lookup } : {}), ...(x.ref ? { ref: x.ref.attribute } : {}),
            ...(x.default !== undefined ? { default: x.default } : {}), ...(x.max ? { max: x.max } : {}) })) });
        if (a.object) return show(a.object, catalog.object(a.object));
        return Object.entries(catalog.objects).map(([n, o]) => ({ object: n, file: o.file, wave: o.wave, required: o.attributes.filter(x => x.required).map(x => x.path) }));
      }
    },

    validate_files: {
      description: 'Pre-verification: check whether each file can become valid HDL for its Oracle object. Returns findings (error, warning, info) ordered by load wave, each with affected rows, masked samples, a recommended fix and whether it can be applied automatically; plus the provisional column mapping. reference_data adds existing Oracle keys, e.g. {"Job.JobCode": ["J-100"]}. Save the findings with store-mcp save_issues.',
      input: valInput,
      run: async a => {
        const r = await runValidation(a);
        const count = s => r.issues.filter(i => i.severity === s).length;
        return { summary: { errors: count('error'), warnings: count('warning'), info: count('info'), auto_fixable: r.issues.filter(i => i.auto_fixable).length },
          files: r.files.map(f => ({ path: f.path, object: f.object, rows: f.table.rows.length, sha256: f.sha256 })),
          issues: r.issues.map(compactIssue), mappings: r.mappings };
      }
    },

    apply_fixes: {
      description: 'Apply the fixes the user chose: codes are finding codes from validate_files (same inputs), cell_edits are values the user typed, exclude_records are records the user decided not to migrate (record numbers as in find_rows), constants are one value for every record of a file (for a required attribute with no source, e.g. the legal employer name). Never changes the original files: writes corrected UTF-8 CSV copies under work/<run_id>/fixed/ and re-validates them; save that re-validation with store-mcp save_issues complete: true. Only call after the user has chosen the fixes; the fixes gate still needs a person to approve before mapping.',
      input: { ...valInput, run_id: z.uuid(), codes: z.array(z.string()).default([]),
        cell_edits: z.array(z.object({ path: z.string(), record: z.number().int().positive(), column: z.string(), value: z.string() })).default([]),
        constants: z.array(z.object({ path: z.string(), attribute: z.string(), value: z.string().min(1) })).default([]),
        exclude_records: z.array(z.object({ path: z.string(), records: z.array(z.number().int().positive()).min(1).max(100000) })).default([]) },
      run: async a => {
        const r = await runValidation(a);
        const byCode = new Map(r.issues.map(i => [i.code, i]));
        const unknown = a.codes.filter(c => !byCode.has(c));
        if (unknown.length) throw new Error(`unknown finding codes ${unknown.join(', ')}; run validate_files again with the same inputs`);
        const notAuto = a.codes.filter(c => !byCode.get(c).auto_fixable);
        if (notAuto.length) throw new Error(`${notAuto.join(', ')} have no automatic fix; use cell_edits or fix the source`);
        const known = new Set(r.files.map(f => f.path));
        for (const x of [...a.cell_edits, ...a.constants, ...a.exclude_records]) if (!known.has(sandbox.rel(sandbox.resolve(x.path)))) throw new Error(`${x.path} is not one of the files being fixed`);
        const out = [], outFiles = [], written = new Set();
        for (const f of r.files) {
          const fixes = a.codes.map(c => byCode.get(c)).filter(i => i.file_path === f.path).map(i => ({ code: i.code, fix: i.fix }));
          const edits = a.cell_edits.filter(e => sandbox.rel(sandbox.resolve(e.path)) === f.path).map(e => ({ row: e.record - 1, column: e.column, value: e.value }));
          if (edits.length) fixes.push({ code: 'manual', fix: { type: 'cell_edits', edits } });
          const drop = a.exclude_records.filter(x => sandbox.rel(sandbox.resolve(x.path)) === f.path).flatMap(x => x.records.map(r => r - 1));
          if (drop.length) fixes.push({ code: 'excluded', fix: { type: 'exclude_rows', rows: drop } });
          for (const k of a.constants.filter(k => sandbox.rel(sandbox.resolve(k.path)) === f.path)) {
            if (!catalog.attribute(f.object, k.attribute)) throw new Error(`${k.attribute} is not an attribute of ${f.object}`);
            fixes.push({ code: 'constant', fix: { type: 'add_column', column: k.attribute.split('.').pop(), value: k.value } });
          }
          if (!fixes.length) { outFiles.push({ path: f.path, object: f.object }); continue; }
          const res = applyFixes(f.table, fixes);
          // Mirror the source path so files with the same name in different folders do not collide.
          const rel = `work/${a.run_id}/fixed/${f.path.replace(/^work\/[^/]+\/fixed\//, '').replace(/\.[^./]+$/, '')}.csv`;
          if (written.has(rel)) throw new Error(`${f.path} and another file would both be written to ${rel}; rename one`);
          written.add(rel);
          const abs = sandbox.resolve(rel, { mustExist: false });
          mkdirSync(dirname(abs), { recursive: true });
          const csv = toCsv(res.table);
          writeFileSync(abs, csv, 'utf8');
          out.push({ source: f.path, output: rel, sha256: createHash('sha256').update(csv).digest('hex'), rows_in: f.table.rows.length, rows_out: res.table.rows.length, applied: res.log });
          outFiles.push({ path: rel, object: f.object });
        }
        const after = await runValidation({ ...a, files: outFiles });
        const count = s => after.issues.filter(i => i.severity === s).length;
        return { outputs: out, files_for_next_step: outFiles, remaining: { errors: count('error'), warnings: count('warning'), info: count('info') },
          remaining_issues: after.issues.filter(i => i.severity !== 'info').map(compactIssue) };
      }
    },

    propose_mappings: {
      description: 'Propose how each column maps to Oracle HDL attributes (with transform and confidence) for the files to load, usually the fixed copies from apply_fixes. memory gives mappings this tenant approved before, per path, from store-mcp search_similar_mappings. Save each file\'s list with store-mcp save_mappings (source_path = the file path) for the person to review and approve.',
      input: { files: fileList, memory: z.record(z.string(), z.array(z.object({ source_field: z.string(), target_attribute: z.string(), similarity: z.number(), approved_count: z.number().optional() }))).optional() },
      run: async a => {
        const out = [];
        for (const f of a.files) {
          const e = await load(f.path);
          const p = proposeMappings(catalog, f.object, e.prof.profiles, a.memory?.[f.path] || []);
          out.push({ source_path: e.rel, object_name: f.object, mappings: p.mappings, missing_required: p.missing,
            unmapped_columns: e.table.columns.filter(c => !p.mappings.some(m => m.source_field === c)) });
        }
        return out;
      }
    },

    preview_hdl: {
      description: 'Read-only: the first lines of each .dat file inside the run\'s current HDL zip (exactly what would be sent to Oracle), with the zip sha256 checked. Sensitive attributes (national ids, bank accounts, birth dates, pay) are masked unless the tenant allows raw values.',
      input: { run_id: z.uuid(), sha256: z.string().regex(/^[0-9a-f]{64}$/), max_lines: z.number().int().min(1).max(200).default(30) },
      run: a => {
        const dir = `work/${a.run_id}/hdl`, absDir = sandbox.resolve(dir);
        const zipName = readdirSync(absDir).find(n => /\.zip$/i.test(n));
        if (!zipName) throw new Error('no HDL zip has been written for this run');
        const buf = readFileSync(join(absDir, zipName));
        if (createHash('sha256').update(buf).digest('hex') !== a.sha256) throw new Error('the zip on disk is not the one under review; refresh');
        const SENSITIVE = /NationalIdentifier|BankAccount|AccountNumber|IBAN|SortCode|RoutingNumber|DateOfBirth|Salary|Amount|Passport|TaxNumber|CardNumber/i;
        return { zip: `${dir}/${zipName}`, files: unzip(buf).map(f => {
          const lines = f.data.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
          let hidden = new Set();
          const shown = lines.slice(0, a.max_lines).map(line => {
            const cells = line.split('|');
            if (cells[0] === 'METADATA') { hidden = new Set(cells.map((c, i) => (i > 1 && SENSITIVE.test(c.split('(')[0]) && !/\(SourceSystemId\)$/.test(c) ? i : -1)).filter(i => i >= 0)); return line; } // cell 1 names the component, not a value
            return allowRawPii() ? line : cells.map((c, i) => (hidden.has(i) && c ? '•••' : c)).join('|');
          });
          return { name: f.name, total_lines: lines.length, lines: shown, masked_columns: hidden.size };
        }) };
      }
    },

    write_hdl: {
      description: 'Transform the files with the mappings a person approved (read from the database, not from this call) and write Oracle HDL .dat files plus one zip under work/<run_id>/hdl/. Refused unless the mapping gate is approved and unchanged. A rewrite replaces earlier output. Returns per-object written and rejected record counts (with reasons, personal values masked), grouped notes, and the zip sha256 that the submit approval must name.',
      input: { run_id: z.uuid(), source_system_owner: z.string().regex(/^[A-Z0-9_]{1,30}$/).default('HRC_SQLLOADER') },
      run: async a => {
        if (!hooks) throw new Error('write_hdl needs the database; it is not available in this server');
        const { rows, files, pii } = await approvedFiles(a.run_id);
        const maskValue = (v, path, colName) => (allowRawPii() || v == null ? v : colName ? mask(v, pii[path]?.[colName]) ?? v : '(value hidden)');
        const res = writeHdl(catalog, files, rows, { sourceSystemOwner: a.source_system_owner, mask: maskValue });
        const results = Object.fromEntries(Object.entries(res.results).map(([o, r]) => [o, { records: r.records, written: r.written, rejected_count: r.rejected.length, rejected: r.rejected.slice(0, 50) }]));
        if (!res.dat.length) return { zip: null, files: [], results, notes: res.notes, message: 'no records could be written; nothing was saved' };

        const dir = `work/${a.run_id}/hdl`, absDir = sandbox.resolve(dir, { mustExist: false });
        mkdirSync(absDir, { recursive: true });
        // A rewrite replaces the previous output entirely, so no stale .dat file can be picked up later.
        for (const old of readdirSync(absDir)) if (/\.(dat|zip)$/i.test(old)) rmSync(join(absDir, old));
        const sha = b => createHash('sha256').update(b).digest('hex');
        const recorded = res.dat.map(d => {
          writeFileSync(join(absDir, d.file_name), d.text, 'utf8');
          return { object_name: d.object, file_name: d.file_name, line_count: d.lines, sha256: sha(d.text), storage_path: `${dir}/${d.file_name}`, records: d.records };
        });
        const zipName = `DataWiz_${a.run_id.slice(0, 8)}.zip`, z = zip(res.dat.map(d => ({ name: d.file_name, data: d.text })));
        writeFileSync(join(absDir, zipName), z);
        recorded.push({ object_name: '(zip)', file_name: zipName, line_count: res.dat.reduce((n, d) => n + d.lines, 0), sha256: sha(z), storage_path: `${dir}/${zipName}` });
        await hooks.recordHdl(a.run_id, recorded, { source_system_owner: a.source_system_owner });
        return { zip: { path: `${dir}/${zipName}`, sha256: sha(z), bytes: z.length }, files: recorded.slice(0, -1), results, notes: res.notes.slice(0, 50) };
      }
    },

    correction_context: {
      description: 'Read-only: for record keys Oracle refused in this run, the source file and record each came from, and its values for code attributes (personal attributes are left out). Used to propose corrections.',
      input: { run_id: z.uuid(), keys: z.record(z.string(), z.array(z.string().max(300)).max(5000)) },
      run: async a => {
        const { files, rows, pii } = await approvedFiles(a.run_id);
        const index = {}; writeHdl(catalog, files, rows, { index });
        const out = {};
        for (const [object, keys] of Object.entries(a.keys)) {
          const obj = catalog.objects[object]; if (!obj) continue;
          const col = new Map(rows.filter(m => m.object_name === object).map(m => [`${m.source_path}\u0001${m.target_attribute}`, m.source_field]));
          for (const k of keys) {
            const recs = index[object]?.[k]; if (!recs) continue;
            (out[object] ||= {})[k] = recs.map(r => ({ path: r.path, record: r.record, values: Object.fromEntries(Object.entries(r.values).filter(([path]) => {
              const at = obj.attributes.find(x => x.path === path), c = col.get(`${r.path}\u0001${path}`);
              return at && !at.pii && at.type !== 'email' && !(c && pii[r.path]?.[c]); // personal attributes and columns stay out
            })) }));
          }
        }
        return { records: out };
      }
    },

    write_correction: {
      description: 'Write corrected copies of only the records Oracle refused, with the values a person chose, into a new upload set for a correction run. The run\'s own files are never changed.',
      input: { run_id: z.uuid(), changes: z.array(z.object({ object: z.string(), attribute: z.string(), value: z.string().min(1).max(240), keys: z.array(z.string().max(300)).min(1).max(5000) })).max(100).default([]),
        resend: z.array(z.string().max(80)).max(50).optional() },
      mutates: true,
      run: async a => {
        const { files, rows } = await approvedFiles(a.run_id);
        const index = {}; writeHdl(catalog, files, rows, { index });
        const tables = new Map(files.map(f => [f.path, f.table]));
        const picked = new Map(); // path -> Map(record -> row copy)
        let changed = 0;
        for (const ch of a.changes) {
          if (!catalog.objects[ch.object]?.attributes.some(x => x.path === ch.attribute)) throw new Error(`${ch.attribute} is not an attribute of ${ch.object}`);
          for (const k of ch.keys) for (const r of index[ch.object]?.[k] ?? []) {
            const t = tables.get(r.path); if (!t) continue;
            if (!picked.has(r.path)) picked.set(r.path, { columns: [...t.columns], rows: new Map() });
            const pk = picked.get(r.path);
            if (!pk.rows.has(r.record)) pk.rows.set(r.record, { ...t.rows[r.record - 1] });
            const m = rows.find(x => x.object_name === ch.object && x.source_path === r.path && x.target_attribute === ch.attribute);
            // A mapped column takes the new value; a constant or derived value becomes a column named after the attribute.
            const column = m && !m.source_field.startsWith('(') ? m.source_field : ch.attribute.split('.').pop();
            if (!pk.columns.includes(column)) pk.columns.push(column);
            // Dates arrive as YYYY/MM/DD; a mapped date column keeps the format the file already uses, so it reads back the same.
            let value = ch.value;
            const fmt = m?.transform_spec?.type === 'date' && m.transform_spec.from;
            if (fmt && column === m.source_field) { const d = parseDate(value, 'YYYY/MM/DD'); if (d) value = formatDate(d, fmt); }
            pk.rows.get(r.record)[column] = value; changed++;
          }
        }
        // Objects whose whole file Oracle refused (or held back): every record goes again, as it is.
        for (const o of a.resend || []) for (const list of Object.values(index[o] || {})) for (const r of list) {
          const t = tables.get(r.path); if (!t) continue;
          if (!picked.has(r.path)) picked.set(r.path, { columns: [...t.columns], rows: new Map() });
          const pk = picked.get(r.path); if (!pk.rows.has(r.record)) { pk.rows.set(r.record, { ...t.rows[r.record - 1] }); changed++; }
        }
        if (!changed) throw new Error('none of these records could be found in the run\'s files');
        const d = new Date(), stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
        const folder = `files-${stamp}-${randomBytes(2).toString('hex')}`;
        const absDir = sandbox.resolve(folder, { mustExist: false });
        mkdirSync(absDir, { recursive: true });
        const written = [];
        for (const [path, pk] of picked) {
          const name = `${basename(path).replace(/\.[^.]+$/, '').replace(/(-corrections)+$/, '').replace(/[^A-Za-z0-9 _-]/g, '_')}-corrections.csv`;
          const rowsOut = [...pk.rows.keys()].sort((x, y) => x - y).map(k => pk.rows.get(k));
          writeFileSync(join(absDir, name), toCsv({ columns: pk.columns, rows: rowsOut }), 'utf8');
          written.push({ path: `${folder}/${name}`, from: path, records: rowsOut.length });
        }
        return { folder, files: written, changed_values: changed };
      }
    },

    analyze_folder: {
      description: 'Discovery in one call: profile every supported file in the folder, infer relationships and suggest Oracle objects. Returns a compact summary; use profile_file for full column detail.',
      input: { folder: z.string().optional() },
      run: async a => {
        const files = listFiles(a.folder);
        const done = [], skipped = [];
        for (const f of files) {
          if (!f.supported) { skipped.push({ path: f.path, reason: /\.xls$/i.test(f.path) ? 'old Excel format (.xls): save it as .xlsx in Excel, then add it again' : 'not a data table DataWiz can read' }); continue; }
          // A workbook whose sheets were saved as separate files on upload ("<name> - <sheet>.csv") is read through those.
          const base = f.path.replace(/\.(xlsx|xlsm)$/i, '');
          if (base !== f.path && files.some(g => g.path.startsWith(`${base} - `) && /\.csv$/i.test(g.path))) { skipped.push({ path: f.path, reason: 'its sheets are read as separate files' }); continue; }
          try {
            const e = await load(f.path);
            if (describesColumns(e.table.columns)) { skipped.push({ path: f.path, reason: 'it describes columns (column names, data types, required or not), not records' }); continue; }
            done.push(e);
          } catch (err) { skipped.push({ path: f.path, reason: err.message }); }
        }
        const rels = scrubRels(inferRelationships(done.map(e => ({ path: e.rel, profiles: e.prof.profiles, sets: e.prof.sets }))));
        return {
          files: done.map(e => ({
            ...summary(e),
            key_columns: e.prof.profiles.filter(p => p.is_key || p.key_with_duplicates).map(p => p.name + (p.key_with_duplicates ? ` (${p.duplicate_values} duplicated)` : '')),
            pii_columns: e.prof.profiles.filter(p => p.pii_class).map(p => `${p.name}:${p.pii_class}`),
            hints: e.prof.profiles.flatMap(p => p.hints.map(h => `${p.name}: ${h}`)),
            objects: suggestObjects({ path: e.rel, profiles: e.prof.profiles }, templateSigs, catalogSignatures(catalog.objects))
          })),
          relationships: rels, skipped
        };
      }
    }
  };
}

export async function callFileTool(tools, name, args) {
  const t = tools[name];
  if (!t) throw new Error(`unknown tool ${name}`);
  return t.run(z.object(t.input).parse(args ?? {}));
}
