# TDD 05: Validation rules and fix engine

Status: draft (sonnet, 2026-12-11)

Code: `packages/hdl` (catalog, values, mapper, validate, fixes), `packages/files-mcp/src/tools.js` (`hdl_catalog`, `validate_files`, `apply_fixes`), `packages/store-mcp/src/tools.js` (`save_issues`, `list_issues`, `resolve_issue`, `check_gate`), `packages/core/src/gates.js`.

## 1. Purpose and scope

Pre-verification answers one question before any HDL is written: can every record become valid HDL for its Oracle business object? It runs in the `verify` stage, produces findings (error, warning, info), each with a recommended fix and a flag saying whether the agent can apply it automatically, and re-checks after fixes are applied.

- Deterministic. `validate()` is a pure function of (catalog, files, context); the LLM only rewords or explains findings (header comment of `validate.js`).
- Read-only toward the legacy data. Fixes produce corrected copies; originals are never changed.
- Not in scope: HDL file writing and escaping (`hdlEscape` exists in `values.js` but is used by the transform stage), the final approved mapping (P4 refines the provisional mapping with tenant memory and the LLM), upload and Oracle-side loader errors.
- Scope of the rules is the core-HR catalog v0: Location, Grade, Job, Department, Worker, Salary, PersonalPaymentMethod. Catalog attribute names must be verified against the target pod before production use (`_about` in `objects.json`).

Data flow: `validate_files` (files-mcp) -> user reads findings -> `save_issues` (store-mcp) -> user chooses fixes -> `apply_fixes` (files-mcp) -> `resolve_issue` (store-mcp) -> person approves the `fixes` gate.

## 2. Catalog format

`packages/hdl/catalog/objects.json` (`objects` map, keyed by DataWiz object name) and `lookups.json`. `Catalog` (`catalog.js`) loads both; keys starting with `_` in lookups are dropped.

### 2.1 Object fields

| Field | Meaning |
|---|---|
| `file` | HDL file name, e.g. `Worker.dat`. |
| `hdl_object` | Only when it differs from the key (Department -> `Organization`). |
| `wave` | Load wave: 1 Location, Grade; 2 Job, Department; 3 Worker; 4 Salary, PersonalPaymentMethod. Findings are sorted by wave. |
| `key` | Business key attribute paths (used for duplicate checks, parent key sets, finding key column). |
| `parent` | `{object, via, parent_date?, child_date?}`: child object links to a parent through attribute `via`; optional date rule (child date must not precede the parent's start date). |
| `date_order` | List of `[earlierAttr, laterAttr, message]` (Worker: date of birth before start date). |
| `percent_total` | `{group_by, value, total}` (PersonalPaymentMethod: percentages per assignment total 100). |
| `hierarchy` | `{child, parent}` attribute paths for self-referencing objects (Department). |

### 2.2 Attribute fields

`path` (HDL component-qualified, e.g. `PersonName.LegislationCode`, `Assignment.JobCode`, `Organization.Name`), `type` (`key | text | date | number | lookup | email | percent | flag`), `required`, `max` (length), `default` (constant used when no column maps; e.g. SetCode `COMMON`, EffectiveStartDate `1951/01/01`, WorkerType `E`), `derive` (text description of a derivation, e.g. `E + PersonNumber` for AssignmentNumber), `lookup` (lookup name), `ref` (`{object, attribute}` pointing at another object's attribute), `pii` (`national_id` is the only value the rules act on), `aliases` (legacy column names, compared after `normName`: lower case, non-alphanumerics removed). `Catalog` precomputes `aliasSet` per attribute.

### 2.3 Lookups

`lookups.json` holds seed lookups: `{ NAME: { codes: [...], synonyms: { legacy value (lower case): code } } }` for SEX, MAR_STATUS, ACTIVE_STATUS, WORKER_TYPE, ORG_CLASSIFICATION, COUNTRY, LEGISLATION, CURRENCY, SALARY_REASON.

`Catalog.lookupCode(type, value)`: trim; case-insensitive match against `codes` first (returns the canonical code); else `synonyms[lowercase]`; else `null` ("no safe match", left for the user to decide). Unknown lookup type or null value gives `null`.

`withPodLookups({ SEX: ['M','F','X'] })` returns a derived catalog (`Object.create(this)`) whose lookups are replaced by the pod codes while keeping the seed synonyms for that name. Synonyms that point at a code the pod does not have are not filtered (see section 8). Nothing in the files-mcp calls this yet: `createFileTools` takes a `catalog` argument, default `new Catalog()`, so seed lookups are in force until `oracle-hcm-mcp get_lookups` output is wired in.

`hdl_catalog` tool: no argument lists objects with file, wave and required attribute paths; with `object` it returns key, parent object and each attribute's path, type, required, lookup, ref attribute, default and max. It does not expose aliases, derive or pii.

## 3. Provisional mapping

`mapFile(catalog, objectName, profiles)` in `mapper.js`. Pre-verification needs to know which column will become which attribute. A person approves the real mapping at the mapping gate.

**Scoring** (`score(col, attr)`), column name normalised with `normName`:

| Condition | Score |
|---|---|
| Normalised name equals an alias | 0.95 |
| Else, alias of 4+ chars contained in the name, or name (4+ chars) contained in the alias | 0.72 |
| No alias relation | 0 (dropped) |
| Column's inferred type is wrong for the attribute type | minus 0.35 |
| Date attribute and a date-typed column | plus 0.03 |

Type checks: date needs `date*`, number and percent need integer or decimal, email needs `email*`; key, text, lookup and flag accept anything.

**Selection:** candidates with score >= 0.6 are sorted by score descending and assigned greedily; one column maps to at most one attribute and one attribute takes at most one column. Output per mapping: `source_field`, `target_attribute`, `transform` text (for dates the parse format or "format must be confirmed"), `confidence` (score x 100, rounded), `origin: 'auto'`.

Effects of the thresholds: a fuzzy (0.72) match with the wrong type falls to 0.37 and is dropped; an exact alias with the wrong type is 0.60 and kept, which is how a text column named like a date attribute is surfaced later as `DATE_INVALID`.

**Constants and derivations:** for each attribute with no column: if it has `default`, a mapping `(constant)` with confidence 80; else if it has `derive`, a mapping `(derived)` with confidence 70. Both are excluded from the column maps used by the rules.

**Missing required:** a required attribute with no column, default or derive goes into `missing`, which becomes `REQUIRED_MISSING` errors.

## 4. Rule catalog

All rules live in `validate.js`. Rules run per file in this order: ENCODING, REQUIRED_MISSING, then per mapped attribute (REQUIRED_BLANK, DUPLICATE_KEY, LOOKUP_VALUE, date rules, NUMBER_FORMAT, EMAIL_FORMAT, MAX_LENGTH, reference rules, PII_NONPROD), then WHITESPACE, HDL_DELIMITER, DATE_ORDER, ORPHAN_RECORD / DATE_BEFORE_PARENT, PERCENT_TOTAL, HIERARCHY_CYCLE. Fix specs are applied by `fixes.js` (section 6). "Auto" means `auto_fixable: true`.

| rule_id | Severity | Trigger | Recommendation | Auto-fix |
|---|---|---|---|---|
| `ENCODING` | warning | `table.encoding` is set and does not match `/^utf-8\|n\/a/` (reader reports `latin1 (not valid UTF-8)`) | Re-encode to UTF-8 when writing the HDL file | Yes: `reencode` (no-op in `applyFixes`; output CSV is always UTF-8) |
| `REQUIRED_MISSING` | error | Required attribute has no mapped column, default or derivation | Map a column, or set a constant at the mapping step | No |
| `REQUIRED_BLANK` | error | Required attribute's mapped column has null values | If the attribute is a lookup and all non-blank values map to one code: fill blanks with it. Otherwise enter values or exclude records | Yes only in the single-code lookup case: `fill_blank {column, value}` |
| `DUPLICATE_KEY` | error | A key attribute's values repeat (compared without trimming) | Keep one (usually latest), merge, or give a new key | No |
| `LOOKUP_VALUE` | error | Lookup column has values that are not codes (after trim); `lookupCode` finds either a synonym/case variant or no match | Map `a -> B` pairs; for values with no code, choose a code or leave blank (not allowed when required) | Yes only when every distinct value maps (`unknown_values` empty): `value_map {column, map}` |
| `DATE_AMBIGUOUS` | error | Profile type `date:slash` with no resolved format (DD/MM vs MM/DD undecided); `affected_rows` = non-null count | Confirm the order | No |
| `DATE_AMBIGUOUS` | warning | Format resolved, but the profile counted dates that fit both orders; rows are the ones with both parts <= 12 and different | Read the whole column in the resolved format and convert to YYYY/MM/DD | Yes: `date_format {column, from}` |
| `DATE_INVALID` | error | Format known and some values do not parse or are impossible (31/02, year outside 1900..2100); or the column is not date-typed at all (`affected_rows` = whole column) | Correct in source; or check the mapping / give the format | No |
| `NUMBER_FORMAT` | error | Number or percent attribute has values `parseNumber` rejects (strips `$ € £ ₹`, commas, spaces, currency prefix) | Correct in source | No |
| `EMAIL_FORMAT` | warning | Email attribute with values that have spaces or capitals (fixable) or fail the `EMAIL` regex (invalid) | Trim and lower-case; invalid addresses are left out of PersonEmail | Yes: `email_clean` (invalid values become null) |
| `MAX_LENGTH` | error | Profile `max_length` exceeds the attribute `max` | Shorten, or truncate | Yes: `truncate {column, max}` |
| `REFERENCE_UNVERIFIED` | info | Attribute has `ref` and neither the target object's file is in the load nor `reference_data` has that attribute | Values must exist in Oracle; checked against the pod before submission | No |
| `REFERENCE_MISSING` | error | Reference target key set (load file keys plus `reference_data`) is known and some values are absent; closest match (edit similarity >= 0.6) is suggested for up to 5 values | Map each to an existing value, or add the records to this load | No |
| `PII_NONPROD` | info | National-id attribute has values and target environment is not `production` | Mask national IDs, keep last 4 | Yes: `mask {column, keep_last: 4}` |
| `WHITESPACE` | warning | Profile hint "leading or trailing spaces" on any mapped non-email column (one finding per file listing the columns) | Trim | Yes: `trim {columns}` |
| `HDL_DELIMITER` | info | Mapped column's profile hint mentions the HDL delimiter or line breaks | Escaped automatically when the HDL file is written | Yes: `none` (acknowledgement only) |
| `DATE_ORDER` | error | Object `date_order` pair: both columns have a known format and earlier >= later (equal counts as a violation) | Correct in source (the agent cannot know which date is wrong) | No |
| `ORPHAN_RECORD` | warning | Object has a `parent`; the parent key set (parent file plus `reference_data`) is known and a child's `via` value is not in it | Exclude the records, or add the parents | Yes: `exclude_rows {rows}` |
| `DATE_BEFORE_PARENT` | error | Parent has `child_date` and `parent_date`; child date precedes the parent's start (for example salary before hire); all four columns have known formats | Move the dates to the parent's start date, or exclude the records | Yes: `cell_edits` setting the child date to the parent date (ISO) |
| `PERCENT_TOTAL` | error | `percent_total`: per `group_by` value the percentages (non-numbers count 0) do not add to the total within 0.001 | Put the remainder on the primary account, or correct per person | No |
| `HIERARCHY_CYCLE` | error | `hierarchy`: following child -> parent links returns to a visited node (self-parent included) | Choose a different parent for one member | No |

Notes on trigger details:
- Findings are only produced for attributes that have a mapped column; rules never run on constants or derivations.
- A reference or parent check on a file whose target object is not part of the same `validate_files` call (and not in `reference_data`) is silently skipped for parent links, and reported as `REFERENCE_UNVERIFIED` info for ordinary references (the parent link attribute itself is excluded from the reference rule: `obj.parent.via !== attr.path`).
- `reference_data` keys are attribute paths, for example `{"Job.JobCode": ["J-100"]}`; its values are unioned with keys from the load.

## 5. Finding shape

`validate()` returns `{ issues, mappings }`; `mappings` is `{ [path]: { object, mappings, missing } }`.

| Field | Notes |
|---|---|
| `code` | `V-001`, `V-002`, ... assigned after sorting, per call (1-based, zero-padded to 3). |
| `rule_id`, `severity` | Section 4. |
| `object_name`, `file_path`, `wave` | Added by `add()`. `file_path` is the path as `load()` reports it (sandbox relative). |
| `column` | Source column, comma-joined for multi-column rules, or null. |
| `title`, `detail`, `recommendation` | Human text with counts formatted by `plural()`. |
| `affected_rows` | Number of rows (from the rule's row list; whole-file or profile counts for column-level findings). |
| `sample` | Up to 5 entries `{ record, key, value }`; `record` is the 1-based data row (header excluded). |
| `auto_fixable`, `fix` | Fix spec (section 6). `compactIssue` in files-mcp removes `fix` and returns `fix_type` instead. |
| `unknown_values`, `missing_values` | Extra data on `LOOKUP_VALUE` and `REFERENCE_MISSING`. |

**Ordering:** `wave`, then `file_path` (locale compare), then severity (error, warning, info), then `rule_id` (alphabetical). Codes follow that order, so they are only stable for the same inputs and files (section 8).

**Masked samples:** `key` is the value of the object's first key attribute column (fallbacks: `<Object>.AssignmentNumber` column, then the first column); `value` is the finding's column value. Both go through `context.mask(value, pii_class)`. In files-mcp (`runValidation`) the mask returns the raw value if the tenant allows raw PII to the LLM or the profile has no `pii_class`, otherwise `mask()` from `profile.js`. The default mask in `validate()` is `***` for any classified column. Masking applies to `sample` only (see review notes).

**Persistence:** `save_issues` stores `code, rule_id, object_name, severity, file_path (resolved to source_file id), column_name, affected_rows, title, detail, recommendation, auto_fixable` in `dw.validation_issue` (upsert on `(run_id, code)`). It does not store `sample`, `fix`, `unknown_values` or `missing_values`. `list_issues` filters by status, severity, object.

## 6. Fix engine

`applyFixes(table, fixes)` in `fixes.js`; `fixes` is `[{ code, fix }]`. Returns `{ table, log: [{code, type, changed}], date_columns, excluded_rows }`.

| Fix type | Spec | Effect |
|---|---|---|
| `value_map` | `{column, map}` | Replace exact (trimmed) values found in `map`. |
| `date_format` | `{column, from}` | Parse with the format `from`; rewrite as `YYYY-MM-DD`; unparseable values are left. Column recorded in `date_columns`. |
| `email_clean` | `{column}` | Trim and lower-case valid addresses; invalid addresses become null. |
| `truncate` | `{column, max}` | Cut longer values to `max` characters. |
| `mask` | `{column, keep_last}` (default 4) | Replace letters and digits before the last `keep_last` characters with `X`. |
| `trim` | `{columns}` | Trim; empty after trim becomes null. |
| `fill_blank` | `{column, value}` | Fill nulls. |
| `cell_edits` | `{edits:[{row, column, value}]}` | Set cells by 0-based original row index; `''` becomes null; out-of-range row throws. Used by `DATE_BEFORE_PARENT` and by user-typed edits (code `manual`). |
| `exclude_rows` | `{rows}` | Drop rows by original index at the end. |
| `reencode`, `none` | | No cell changes (the output is UTF-8; `none` only acknowledges). |

Properties:
- **Ordering.** Fixes run in the order given, except that all `exclude_rows` are moved after the others (stable sort). Row indexes in specs always refer to the original table, so cell edits and exclusions never shift each other.
- **Originals unchanged.** Rows are shallow-copied (`{...r}`); the returned table has `encoding: 'utf-8'`. Unknown columns throw (`need()`), unknown fix types throw.
- **Output.** In `apply_fixes`, per file with at least one fix: `toCsv` (RFC 4180, CRLF, UTF-8) is written to `work/<run_id>/fixed/<basename without extension>.csv`; response lists `source, output, sha256, rows_in, rows_out, applied (log)`. Files without fixes are passed through unchanged as the original path in `files_for_next_step`.
- **Re-validation.** After writing, `runValidation` runs over `files_for_next_step` (fixed copies plus untouched originals) with the same `target_environment` and `reference_data`. The result returns `remaining` counts and `remaining_issues` (errors and warnings; info is omitted) with fresh codes.

## 7. Approval flow and server-side enforcement

1. `validate_files` returns findings; the agent shows them. Nothing is changed.
2. The agent saves findings with `save_issues` (status `open`).
3. The user chooses fixes in the UI: finding codes to apply, and/or typed cell edits (`{path, record, column, value}`, `record` is the 1-based data row shown in samples).
4. `apply_fixes(files, run_id, codes, cell_edits, ...)` re-runs validation on the same inputs and then enforces:
   - every code must exist in that fresh validation, else `unknown finding codes ... run validate_files again with the same inputs`;
   - every code must be `auto_fixable`, else `... have no automatic fix; use cell_edits or fix the source`;
   - fixes are built only from the server-held fix spec of the matching finding (the caller cannot supply a spec), plus `cell_edits` converted to one `cell_edits` fix per file.
5. The agent records what happened with `resolve_issue(run_id, code, kind)`: `auto` (requires `auto_fixable`), `manual` (user edits), `ignore` (refused for errors: "errors cannot be ignored"). It writes a `dw.fix_action` row (payload encrypted per tenant with `tx.enc`) and sets the issue status `auto_fixed | manual_fixed | ignored`, `resolved_by`, `resolved_at`.
6. `fixes` gate: only a person can approve (`recordApproval` is not an agent tool; `check_gate` is read-only). `recordApproval` for `fixes` throws `OPEN_ERRORS` while any `dw.validation_issue` of the run has `severity = 'error'` and `status = 'open'`. The approval is inserted with `decided_by`, an optional `artifact_sha256`, and audit-logged. `set_stage` into `map` requires the approved `fixes` gate (`STAGE_REQUIRES`).

Terminology: the user-facing "record_fix" is the `resolve_issue` tool; "gate status" is `check_gate` / `gateStatus`.

## 8. Known limitations and proposed improvements

| Limitation | Proposal |
|---|---|
| Whole file in memory: `load()` reads and profiles the full table, `validate` builds per-column and key sets and `similar()` is O(n x m) per missing value against all target keys. | Stream and chunk large files; cap or index (n-gram) the suggestion search; share the profile `sets` already computed. |
| No per-fix approval row: the DB records `fix_action` per resolved issue and one `fixes` gate approval, but not which fix spec ran, the output file hash, or the user's selection. | Add `dw.applied_fix` (run_id, code, fix type, spec hash, output path, output sha256, rows_in/out, approved_by) written by a server-side hook, and tie `artifact_sha256` of the gate to the fixed files. |
| Seed lookups until the pod is queried; `withPodLookups` is not wired and keeps seed synonyms even if the pod lacks the code. | Call `oracle-hcm-mcp get_lookups` at run start; drop synonyms whose target is not a pod code; report `LOOKUP_SOURCE: seed` as info. |
| References to objects outside the load are `info` only until `reference_data` is supplied. Parent-link checks produce no finding at all in that case. | Have the orchestrator call `oracle-hcm-mcp` for reference data before `validate_files`, and emit an info finding for unverifiable parent links. |
| Alias-based mapping only: no value-level evidence, no tenant memory, fuzzy substring on 4+ char aliases. | P4: pgvector memory (no PII in embeddings) and LLM proposals; use value overlap with reference keys as extra evidence. |
| Finding codes are positional and unstable across runs. | Derive a stable id (hash of rule_id, file, column, fix spec) and keep `V-nnn` as a display label. |
| `apply_fixes` is not tied to the findings the user saw (no `sha256` or validation id is checked). | Require the file `sha256` list and a validation id from `validate_files`; reject if files changed. |
| Only one fix per finding; no per-key choice for `DUPLICATE_KEY` or per-value choice for unknown lookup values. | Allow user-supplied `value_map` entries for `LOOKUP_VALUE` (validated against lookup codes) as a typed fix. |
| Some rules need data the catalog does not model (currency vs country, salary ranges, assignment overlap, effective-dated history). | Extend catalog with rule hooks per object, versioned with the catalog. |
| Excel serial dates are supported by `parseDate` but never selected (see review notes). | Profile numeric 5-digit columns mapped to date attributes as `EXCEL_SERIAL` candidates. |

## Review notes

Bugs and risks found while reading the code (file:line, current as of this draft). Severity is my judgment.

- **High: two files for the same object corrupt each other.** `validate.js:35` stores `byObject[f.object]` (last file wins), and `validate.js:46-47`, `56`, `40` read column map, profiles and rows from that entry instead of from the current file `f`. With two Worker files (or a split extract), the first file is validated against the second file's mapping and key column. Fix: key `byObject` by `f.path`, and resolve the parent/reference sets by merging all files of an object.
- **High: unmasked values leak past the mask.** Only `sample` is masked (`validate.js:49`). `detail`, `recommendation`, `unknown_values`, `missing_values` and the cycle list carry raw values (`validate.js:104-108`, `166-169`, `244`; `tools.js:66` `compactIssue` returns them to the agent). If a lookup or reference column is mis-mapped onto a PII column, or contains IDs, they reach the LLM even when `allow_raw_pii_to_llm` is false. Apply `safeValues`-style filtering (as `files-mcp` already does for relationships) or mask via `context.mask`.
- **High: `save_issues` upsert can attach new text to an old finding.** `store-mcp/src/tools.js:112-125`: `on conflict (run_id, code) do update` refreshes `affected_rows, detail, recommendation` but not `severity, title, rule_id, auto_fixable`, and keeps `status`. Because codes are positional (`validate.js:250`) and `apply_fixes` re-validation renumbers them (`tools.js:190-193`), saving post-fix findings overwrites a different finding's detail while keeping its old severity and a possibly `auto_fixed` status. This can hide an open error from the `fixes` gate (`gates.js:20`). Use a stable fingerprint as the conflict key (and update all fields), or store each validation round separately.
- **High: gate trusts `resolve_issue` without evidence.** `gates.js:20` only counts rows with `status = 'open'`. `resolve_issue` (`store-mcp/src/tools.js` ~135-152) accepts `auto` or `manual` with no check that `apply_fixes` ran or that re-validation is clean (payload is optional). The fixes-gate enforcement is therefore only as strong as the agent's discipline. Require that the latest saved validation round has zero errors, or verify against the fixed file hashes. Also the count and the insert in `recordApproval` are not locked (TOCTOU): use `select ... for update` on the run row.
- **Medium: `list_issues` ordering is wrong.** `store-mcp/src/tools.js` ~131-133 uses `order by severity` on a text column, giving error, info, warning. Order by a CASE expression.
- **Medium: `apply_fixes` output name collision.** `tools.js:182` names output by basename without extension, so `a/Worker.csv` and `b/Worker.xlsx` (or `Salary.csv` in two folders) overwrite one another. Include a short path hash or the object name.
- **Medium: cell edits for unknown paths are dropped silently.** `tools.js:178` filters `cell_edits` per file in `r.files`; an edit with a mistyped `path` never matches and no error is raised. Validate that every edit path is in `files`.
- **Medium: ISO edits in a non-ISO date column.** `validate.js:213` (DATE_BEFORE_PARENT edit values) and user cell edits write `YYYY-MM-DD` into a column that may be `DD/MM/YYYY`. The profile needs 95% of values in one format (`profile.js:73`), so after enough edits the column profiles as `text`, and re-validation reports "does not look like a date column" (`validate.js:126`) or `DATE_INVALID` rows for the untouched values. `date_format` fix has the same effect if only some values parse. Convert the whole column when editing dates, or write edits in the column's own format.
- **Medium: parent-link check silently skipped.** `validate.js:201` (`if (via && pKeys)`): a Salary or PersonalPaymentMethod file validated without the Worker file and without `reference_data` gets no ORPHAN_RECORD and no info finding, unlike ordinary references (`validate.js:158-160`). Emit `REFERENCE_UNVERIFIED` for the parent link too.
- **Medium: whitespace inconsistency in key checks.** `validate.js:88` compares keys untrimmed (so `J1` and ` J1` are not duplicates), but key sets (`validate.js:40`) and the orphan check (`202`) trim. The `trim` fix is a separate finding, so after trimming a new `DUPLICATE_KEY` can appear only on the re-validation. Trim in `val()` for key attributes.
- **Medium: truncation can create duplicate keys.** `MAX_LENGTH` is auto-fixable for key columns (`validate.js:149-152`), for example JobCode over 30 characters. Mark it non-auto for `type: key` or re-check after fix (the re-validation will show it, but the recommendation is misleading).
- **Low: float-boundary mapping.** `mapper.js:15-16`: an exact alias with a type mismatch scores `0.95 - 0.35`, which equals 0.6 only by IEEE rounding and passes `>= 0.6` at `mapper.js:35`. It works (and probably is intended), but make it explicit with a named constant or rounded score.
- **Low: dead `EXCEL_SERIAL` format.** `values.js:5` and `values.js:38` support it, but `formatFromProfile` (`values.js:9-18`) never returns it and the profiler types serials as `integer`, so Excel date serials mapped to a date attribute surface as "does not look like a date column" (`validate.js:126`).
- **Low: wrong path for assignment key fallback.** `validate.js:47` looks up `<Object>.AssignmentNumber` (`Worker.AssignmentNumber`), but the catalog path is `Assignment.AssignmentNumber`; for Worker it falls through to `PersonNumber`/first column, so only Salary-type objects benefit.
- **Low: prototype keys in lookup map.** `validate.js:100` uses `v in map`; a legacy value such as `constructor` or `toString` is treated as mapped. Use `Object.hasOwn`.
- **Low: encoding regex is case sensitive and loosely anchored.** `validate.js:59` `/^utf-8|n\/a/` (alternation precedence): `UTF-8`, `utf8` or `ascii` raise a spurious ENCODING warning, and any string containing `n/a` passes. Use `/^(utf-?8|ascii|n\/a)/i`.
- **Low: `cell_edits` change count.** `fixes.js:34` counts a change when an existing null is "edited" to `''` (value `''` differs from null by `!==`, result stays null). Cosmetic, but the log feeds `applied`.
- **Low: unused/ignored spec data.** `ORPHAN_RECORD` fix carries `column` that `applyFixes` ignores; `date_columns` returned by `applyFixes` is not used by `apply_fixes` (`tools.js:187`). Either use it to set formats for the next validation or remove.
- **Low: row numbering differs between tools.** Samples and `cell_edits` use 1-based data rows (`validate.js:49`, `tools.js:179`); the files-mcp row-query tool (`tools.js:116`) reports `i + 2` (sheet row). Document or align to avoid user edits landing on the wrong record.
- **Low: `HIERARCHY_CYCLE` duplicates.** `validate.js:236` builds the parent map with last-wins on duplicate child ids, so a Department with a duplicate key is checked against only one parent; and `DUPLICATE_KEY` is the only signal.
