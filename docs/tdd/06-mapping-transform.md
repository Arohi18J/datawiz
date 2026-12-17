# TDD 06: Mapping and Transform (to HDL)

Status: draft (sonnet, 2026-12-11)

Sources of truth: `packages/hdl/catalog/{objects,components,lookups}.json`, `packages/hdl/src/{mapper,writer,zip,values,catalog}.js`, `packages/files-mcp/src/{tools,runstore}.js` (`propose_mappings`, `write_hdl`), `packages/core/src/gates.js`, `db/migrations/006_mapping.sql`, `packages/store-mcp/src/tools.js` (mapping tools). HDL background: `docs/kb/oracle-hdl.md`. File:line references in section 9 are to the code as read on 2026-12-11.

## 1. Purpose and scope

This stage turns profiled legacy tables into Oracle HCM Data Loader (HDL) `.dat` files. It has two halves separated by a human gate.

| Half | Runs in | What it does | Output |
|---|---|---|---|
| Proposal | `files-mcp.propose_mappings` (pure; reads files only) | Scores each source column against catalog attribute aliases, adds constants and derivations, applies tenant memory | A mapping list per file (not persisted by the tool) |
| Storage and gate | `store-mcp.save_mappings`, `core.recordApproval`, DB triggers | Persists one row per mapping, lets a person edit, approve, and freezes the set under a digest | `dw.field_mapping` rows, `dw.approval` row with `artifact_sha256` |
| Transform and write | `files-mcp.write_hdl` -> `hdl.writeHdl` | Re-checks the gate and digest, applies each transform per record, rejects unwritable records, writes `.dat` files and one zip | `work/<run_id>/hdl/*`, `dw.hdl_file` rows, audit entry, zip sha256 |

In scope: mapping proposal, the mapping gate, transform semantics, HDL file layout, record rejection, and the output zip. Out of scope: validation rules (`validate.js`), fixes (`fixes.js`), upload and Oracle credentials (`oracle-hcm-mcp`), the submit gate itself (it must name the zip sha256 produced here).

The catalog is explicitly "v0 (core HR)" and must be verified against the target pod (decision D-017). Seven objects exist: Location, Grade, Job, Department (written to `Organization.dat`), Worker, Salary, PersonalPaymentMethod.

## 2. Mapping proposal

`proposeMappings(catalog, objectName, profiles, memory)` = `mapFile` (alias scoring) + tenant memory + constants/derivations (`mapper.js:52-102`).

### 2.1 Alias scoring (`mapper.js:15-24`)

Names are normalised with `normName` (lower case, strip non-alphanumerics). The alias set of an attribute is its `aliases` plus the last path segment.

| Condition | Base score |
|---|---|
| normalised column name equals an alias | 0.95 |
| fuzzy: alias length >= 4 and (column contains alias, or alias contains column with column length >= 4) | 0.72 |
| type disagrees with the attribute type (`TYPE_OK`) | minus 0.30 |
| attribute type `date` and column profile type starts with `date` | plus 0.03 |

Candidates with score >= 0.6 are sorted by score and assigned greedily: each column and each attribute is used at most once. Confidence stored is `round(score*100)`. An exact alias still maps when the type disagrees (0.65), a fuzzy match with a type mismatch (0.42) is dropped. Type checks: `date` needs `date*`, `number` and `percent` need integer or decimal, `email` needs `email*`, the rest accept anything.

### 2.2 Constants and derivations (`mapper.js:64-71`, `95-99`)

For every attribute not mapped to a column, in this order: if the catalog has a `default`, emit a constant mapping (`source_field: "(constant)"`, spec `{type:'constant', value}`, confidence 80); else if it has `derive_fn`, emit a derive mapping (`source_field: "(derived)"`, spec `{type:'derive', fn}`, confidence 70); else if `required`, list the path in `missing`. `missing` is returned as `missing_required`, together with `unmapped_columns` (source columns with no mapping).

Catalog defaults: `SetCode=COMMON`, `EffectiveStartDate=1951/01/01`, `ActiveStatus=A`, `ClassificationCode=DEPARTMENT`, `WorkerType=E`. Derivations: `Assignment.AssignmentNumber` = `assignment_number:Worker.PersonNumber`; `PersonName.LegislationCode` = `legislation_from_location:Assignment.LocationCode`.

### 2.3 Tenant memory (pgvector)

| Aspect | Behaviour |
|---|---|
| Store | `store-mcp.remember_approved_mappings`, only after the mapping gate is approved. One `dw.mapping_memory` row per mapping: `source_signature = "<object> <source_field>"`, `target_attribute`, `transform` (the description text), embedding of the signature. Upsert on (tenant, object, signature, target): `approved_count + 1` |
| Search | `store-mcp.search_similar_mappings(object_name, source_field, k=5)`: cosine similarity `1 - (embedding <=> query)`, tenant rows only via RLS, ordered best first; no object filter, no threshold |
| Use | caller passes `memory` per file path to `propose_mappings`. An entry is used when `similarity >= 0.9` (`mapper.js:84`), the entry's `source_field` is a column of this file, and its target attribute exists in this object |
| Effect | any mapping on that column or that attribute is dropped, the remembered pair is added with a fresh spec from `specFor`, `origin: 'recalled'`, confidence `min(99, 90 + approved_count)`. Attributes left without a column get their constant or derivation back |
| Privacy | the embedded text is the object name plus a column name only; no values, so no PII in embeddings |

Mapping rows carry `origin` in `auto | user | recalled`. Final list is sorted in catalog attribute order.

### 2.4 Transform specs produced

`specFor` (`mapper.js:27-33`) by attribute type: `date` -> `{type:'date', from}` where `from` comes from the profile (`formatFromProfile`; null when the profile says `date:slash`, i.e. ambiguous); `lookup` -> `{type:'lookup', lookup}`; `email` -> `{type:'email'}`; `number` and `percent` -> `{type:'number'}`; all others -> `{type:'trim'}`. `describeSpec` makes the human text stored in `transform` (shown in the mapping editor). Spec types known to the writer: `trim` (default), `date`, `lookup`, `email`, `number`, `constant`, `derive`.

## 3. Mapping storage and the mapping gate

### 3.1 Rows (`006_mapping.sql`, `store-mcp save_mappings`)

| Column | Meaning |
|---|---|
| `run_id`, `object_name`, `source_path` | scope of the mapping; `source_path` is the file path (default `''`) |
| `source_field`, `target_attribute` | one row per column-to-attribute pair; `(constant)` and `(derived)` are used as `source_field` for constants and derivations |
| `transform` (text), `transform_spec` (jsonb) | description for people; structured spec for the writer |
| `confidence`, `origin`, `updated_by` | 0-100, `auto/user/recalled`, actor |

Unique key: `(run_id, object_name, source_path, source_field, target_attribute)` (migration drops the old 4-column constraint). `save_mappings` semantics: refused when the gate is approved; with `replace = true` (default) it first deletes all rows for the same run, object and source_path, so the submitted list is the complete mapping of that file; then upserts each row. `get_mappings` reads them back; mutating calls are audited (`tool.save_mappings`, argument names only).

### 3.2 Gate and digest

| Step | Code | Detail |
|---|---|---|
| Approve | `recordApproval(gate='mapping')` `gates.js:21` | computes `mappingDigest(loadMappings(run))` itself and stores it in `approval.artifact_sha256`; a caller cannot supply the digest. Only the human-facing API calls it, never an agent tool |
| Digest | `mappingDigest` `gates.js:39-42` | sha256 of the sorted lines `object_name, source_path, source_field, target_attribute, JSON(transform_spec)` joined with `\u0001`. Confidence, origin and the `transform` text are not covered |
| DB check | trigger `mapping_gate_check` | an approved mapping approval without `artifact_sha256` is rejected |
| Freeze | trigger `mapping_locked` (before insert/update/delete on `field_mapping`) | if the latest mapping decision for the run is `approved`, any change raises `check_violation`. Revoking (a later non-approved decision) unfreezes |
| Tool check | `save_mappings` | same test in the tool, for a clear error |
| Writer check | `runHooks.approvedMappings` `runstore.js:8-15` | refuses unless the gate is approved, mappings exist, and `artifact_sha256 === mappingDigest(current rows)` |

`advance_stage` to `transform` also requires the mapping gate (`STAGE_REQUIRES`). `write_hdl` takes mappings only from the DB; the agent cannot pass its own.

## 4. Transform semantics

Per record, `valuesOf` (`writer.js:22-49`) walks the file's mappings and produces values keyed by catalog path. The raw cell is trimmed; empty becomes null; null values are not stored. Then the spec applies:

| Spec | Behaviour | On failure |
|---|---|---|
| `constant` | uses `value` as is; no source column read | n/a |
| `trim` (default and unknown types) | trimmed string | n/a |
| `date` | `parseDate(v, from)`, calendar-checked (years 1900-2100), output `YYYY/MM/DD` | problem: `<col> "<v>" is not a <from or 'confirmed'> date`; record rejected. A null `from` fails every non-empty cell |
| `lookup` | `catalog.lookupCode`: case-insensitive code match, else synonym; seed lookups from `lookups.json` | problem `... is not a <LOOKUP> code`; record rejected |
| `email` | must match `^[^\s@]+@[^\s@]+\.[^\s@]+$`; lower-cased | invalid becomes null silently (no problem raised) |
| `number` | `parseNumber`: strips currency symbols, `,` and spaces and an `USD/EUR/GBP/INR` prefix; plain decimal only | problem `... is not a number`; record rejected |
| `derive` | evaluated after all direct values, only if the attribute is still empty; `fn` is `name:<catalog path>` | unknown name throws (aborts the whole write) |

Date formats: `YYYY-MM-DD` (time suffix tolerated), `YYYY/MM/DD`, `YYYYMMDD`, `DD/MM/YYYY`, `MM/DD/YYYY` (separators `/ . -`), `DD-Mon-YYYY` (two-digit years pivot at 50), `EXCEL_SERIAL` (only when a person selects it).

Derivation functions (`derive`, `writer.js:59-69`):

| fn | Result |
|---|---|
| `assignment_number` | `"E" + v` |
| `work_terms_number` | `"ET" + v` with a leading `E` removed |
| `legislation_from_location` | country code of that location code, from Location files in the same load (`ctx.locCountry`); null if the location is not in this load |
| `department_name` | name of the Department with that id in this load (`ctx.deptName`); falls back to the id itself when not found (`opts.departmentNames` is never set by the tool) |
| `national_id_type` | `US->SSN, CA->SIN, GB->NI`, else null |
| `ppm_code` | `"PPM" + (priority ?? 1)` |

The same functions are used in two places: in mapping specs (`derive` type, from the catalog `derive_fn`) and in layout fields (`fn:<name>:<path>` in `components.json`).

## 5. HDL layout

Defined in `components.json`. A component line is `MERGE|<Component>|<SourceSystemOwner>|<SourceSystemId>|<fields...>`; a `METADATA` line (component name, `SourceSystemOwner`, `SourceSystemId`, field names) precedes each component's block. Field sources: `attr:<path>`, `const:<v>`, `ssid:<Component>` (that component's id in the same record), `fn:<name>:<path>`. A trailing `!` marks a required field. `when:<path>` writes the component only if that attribute has a value. `{#}` in a template is the 1-based record number in its file. `SourceSystemOwner` is the `source_system_owner` argument (default `DATAWIZ`, `^[A-Z0-9_]{1,30}$`). In template values, `/`, `|` and whitespace are removed.

| Object (load wave) | File | Components in order | Key fields and SourceSystemId template | Parent reference |
|---|---|---|---|---|
| Location (1) | `Location.dat` | Location | SetCode, LocationCode, LocationName, EffectiveStartDate, AddressLine1, TownOrCity, Country required. Id `{LocationCode}` | none |
| Grade (1) | `Grade.dat` | Grade | SetCode, GradeCode, GradeName, EffectiveStartDate. Id `{GradeCode}` | none |
| Job (2) | `Job.dat` | Job; ValidGrade (when `ValidGrade.GradeCode`) | Job: SetCode, JobCode, Name, EffectiveStartDate, JobFamilyName. Ids `{JobCode}` and `{JobCode}_VG_{GradeCode}` | ValidGrade `JobId(SourceSystemId)` = Job id; GradeCode by code |
| Department (2) | `Organization.dat` (hdl_object Organization) | Organization; OrgUnitClassification | Name, EffectiveStartDate, LocationCode; classification: ClassificationCode, SetCode. Ids `{SourceSystemId}` and `{SourceSystemId}_CLASS` | `OrganizationId(SourceSystemId)` = Organization id. `ParentDepartment` not written (section 8) |
| Worker (3) | `Worker.dat` | Worker; PersonName; PersonLegislativeData; PersonEmail (when email); PersonNationalIdentifier (when NID); WorkRelationship; WorkTerms; Assignment; AssignmentSupervisor (when manager) | Ids: `{PersonNumber}`, `_NAME`, `_LEG`, `_EMAIL`, `_NID`, `_WR`, `_WT`, `_ASG`, `_SUP` suffixes. Worker: PersonNumber, StartDate (also used as EffectiveStartDate everywhere), ActionCode `HIRE`. PersonName: LegislationCode, LastName, NameType `GLOBAL`. WorkRelationship: LegalEmployerName, WorkerType. WorkTerms: AssignmentNumber `ET<n>`, BusinessUnitShortCode. Assignment: AssignmentNumber, BusinessUnitShortCode, `DepartmentName` from `department_name`, JobCode, LocationCode, GradeCode | all child components point to Worker via `PersonId(SourceSystemId)`; WorkTerms to WorkRelationship via `PeriodOfServiceId(SourceSystemId)`; Assignment to WorkTerms via `WorkTermsAssignmentId(SourceSystemId)`; AssignmentSupervisor to Assignment via `AssignmentId(SourceSystemId)`, manager by assignment number `E<ManagerPersonNumber>`, ManagerType `LINE_MANAGER` |
| Salary (4) | `Salary.dat` | Salary | AssignmentNumber (`E<n>`), SalaryBasisName, DateFrom, SalaryAmount. Id `{AssignmentNumber}_SAL_{DateFrom}` (date without slashes). Not written: CurrencyCode, ActionReasonCode | by `AssignmentNumber`, not by SourceSystemId |
| PersonalPaymentMethod (4) | `PersonalPaymentMethod.dat` | PersonalPaymentMethod | AssignmentNumber (`E<n>`), PersonalPaymentMethodCode (`PPM<priority>`), OrganizationPaymentMethodCode, Percentage, ProcessingOrder; EffectiveStartDate const `1951/01/01`, PaymentAmountType `P`. Id `{AssignmentNumber}_PPM_{#}`. Not written: ExternalBankAccount.*, BankName | by `AssignmentNumber` |

Constants in Worker components: EmailType `W1`, PrimaryFlag `Y`, AssignmentType `ET` (WorkTerms) and `E` (Assignment), AssignmentStatusTypeCode `ACTIVE_PROCESS`, PersonTypeCode `Employee`, EffectiveSequence `1`, EffectiveLatestChange `Y`.

All HDL values use `MERGE`; there is no `DELETE` support. Values are escaped by `hdlEscape` (backslash doubled, `|` escaped, line breaks become a space; null becomes an empty field).

## 6. Record rejection rules

Records that cannot be written are never guessed at: they are left out and reported with a reason (`writer.js:78-114`). Each record is atomic: all its component lines are collected first and added only if every component succeeded. Rejection reasons (class `RecordError`):

| Rule | Reason text |
|---|---|
| a transform problem (bad date, lookup code, number) | the problems joined by `; ` |
| a component SourceSystemId template cannot be filled, is empty, starts or ends with `_`, contains `__`, or is longer than 120 characters | `<Component>: no key value for <template>` |
| a required `!` field is empty in the first component or in any component without `when` | `<Component>.<Field> has no value` |
| the first component's SourceSystemId was already used by an earlier record of that object (any file of the object) | `duplicate key <id>` |

A required field empty in a later component that has `when` does not reject the record: that component is left out and a note `<file> record <n>: <Component> left out (<Field> has no value)` is recorded (for example a national ID whose legislation has no ID type). Mapped attributes listed in `not_written` produce one note per file: `<attribute> is mapped but not written in <file> (loaded separately)`. Invalid emails are dropped without a note.

Reporting (`write_hdl` return value): per object `{records, written, rejected_count, rejected[0..49]}`; each rejection is `{file, record, key, reason}` (`key` = value of the object's first key attribute; Salary and PersonalPaymentMethod have no catalog key, so `key` is null). `notes` is capped at 50 unique entries. Masking: unless the tenant setting `allow_raw_pii_to_llm` is on, every `"..."` quoted substring in a reason becomes `(value hidden)` (`tools.js:248`), so source values quoted by the transform problems are hidden while column names stay. Rejections are not stored in the database; only the tool response carries them.

## 7. Output

| Item | Detail |
|---|---|
| Location | `work/<run_id>/hdl/` inside the tenant sandbox, created if missing |
| Files | one `.dat` per object that has at least one written record, in load-wave order (stable for equal waves, by file input order). A component block is omitted when it has no lines. UTF-8, `\n` line endings, trailing newline. Several source files of one object are merged into one `.dat` |
| Zip | `DataWiz_<first 8 chars of run_id>.zip`, entries = the `.dat` files in the same order, at the zip root |
| Determinism | `zip.js` writes raw deflate, fixed DOS timestamp 2020-01-01, no extra fields, entry names restricted to `[A-Za-z0-9_.-]`; identical input and Node zlib version give an identical zip and sha256 |
| `dw.hdl_file` | one row per `.dat` (object_name, file_name, `line_count` = METADATA plus MERGE lines, sha256, storage_path) plus one for the zip (`object_name '(zip)'`, line_count = sum of the files, zip sha256) |
| Audit | `hdl.written` with `{file, sha256}` for each recorded file (zip included), actor `files-mcp`; written in the same transaction as the `hdl_file` rows |
| Return | `zip {path, sha256, bytes}`, `files[]` (per-object path, sha256, line_count, records), `results`, `notes` |
| Submit gate | the sha256 in `zip.sha256` is the artifact the submit approval must name. This TDD only covers producing it; enforcing the match belongs to the submit gate and `oracle-hcm-mcp` |

`write_hdl` refuses to run (errors) when: no database hooks, gate not approved, no mappings, digest mismatch, no mapping has a `source_path`, or no record could be written for any object.

## 8. Known gaps

| Gap | Current behaviour | Direction |
|---|---|---|
| `not_written` attributes | Department `Organization.ParentDepartment`; Salary `CurrencyCode`, `ActionReasonCode`; PersonalPaymentMethod `BankName`, `ExternalBankAccount.Iban/AccountNumber/AccountHolderName`. Mapping them yields only a note | add the components or remove the attributes from the mapping UI |
| Organization tree | `ParentDepartment` is parsed in the catalog (`hierarchy`) but no OrganizationTreeNode/hierarchy file is written, so departments load flat | new object or component for the tree, written after Organization |
| ExternalBankAccount | listed in the load order of `oracle-hdl.md` but not a separate object here; its fields are folded into PersonalPaymentMethod and not written | separate object, wave 4, referenced by PersonalPaymentMethod |
| Salary currency | Oracle derives currency from the salary basis; the mapped `CurrencyCode` is ignored, yet it is `required` in the catalog so the mapper lists it as missing | drop `required`, or check the column against the basis currency |
| One zip | all waves go into one zip, ordered by wave; no per-wave zips, no per-wave submit | per-wave zips if the pod needs staged loads |
| Catalog names | all component, field and lookup names are v0 and unverified (D-017) | verify per pod in HDL Business Objects; override lookups with `Catalog.withPodLookups` from pod values |
| Memory in whole files | `load()` keeps each table, the `.dat` text and the zip fully in memory | stream lines for large tenants; cap sizes via the sandbox |
| Data not pinned | the mapping digest covers mappings only; the input CSVs (fixed copies) are not hash-checked at write time | record input sha256 in the approval or audit |
| Pod lookups | `write_hdl` uses the catalog passed to `createFileTools`, default seed lookups | pass a per-tenant catalog |

## 9. Review notes (code review, concrete bugs)

Severity: H = wrong data or broken guarantee, M = silent data loss or confusing result, L = hygiene.

| # | Sev | Location | Problem |
|---|---|---|---|
| 1 | H | `mapper.js:83-91` | The memory loop processes entries in the order given (best first from `search_similar_mappings`). Each entry removes earlier mappings on the same column, so when several entries qualify (>= 0.9) the least similar one wins. Sort by similarity ascending or skip columns already recalled |
| 2 | H | `mapper.js:84`, `store-mcp/tools.js:219`, `tools.js:210` | `propose_mappings` expects `memory[].source_field` and requires it to be an exact column of the current file, but `search_similar_mappings` returns `source_signature` (`"<object> <field>"`), not `source_field`. Even after translation, a recall only works when the column name is identical, so vector similarity adds nothing. The memory entry should map the queried column to the remembered target |
| 3 | H | `tools.js:231`, `writer.js:19` | One source file mapped to two objects (a wide HR extract feeding Worker and Salary) is not supported: `objOf` keeps the last object per path and `forFile` filters by path only, so the other object's mappings are silently ignored. The DB unique key allows it |
| 4 | H | `components.json` (Salary, PPM, Supervisor), `writer.js:61` | Salary, PersonalPaymentMethod and AssignmentSupervisor always reference `"E" + <key>`. If the Worker file maps `Assignment.AssignmentNumber` to a source column (the catalog aliases `emplrcd`, `asgno`) the Worker loads under a different number and the child records point to a non-existent assignment |
| 5 | H | `objects.json:76` | Alias `emplrcd` (PeopleSoft employment record number, 0,1,2) maps to `Assignment.AssignmentNumber` with 0.95 confidence; every worker would get assignment number `0` |
| 6 | H | `values.js:55` | `parseNumber` removes every comma, so a European `1.234,56` becomes `1.23456` and passes without a problem. Salary amounts can be off by three orders of magnitude, silently |
| 7 | M | `writer.js:64` | `department_name` falls back to the raw department id when the Department is not in this load or has no name (the `opts.departmentNames` switch is never set by `write_hdl`). An orphan department id is written to `DepartmentName`, no rejection, no note |
| 8 | M | `writer.js:36` | An invalid email becomes null, the PersonEmail component is skipped (`when`), and nothing is reported |
| 9 | M | `writer.js:7, 96-99` | `national_id_type` supports only US, CA, GB. For any other legislation the PersonNationalIdentifier component is dropped with only a capped note (and the note includes the record number, so one note per worker; only 50 survive in the response) |
| 10 | M | `writer.js:81`, `components.json` PPM id | PersonalPaymentMethod ids use `{#}`, the row number in the file. After a fix removes or reorders rows the same payment method gets another SourceSystemId, so a reload creates duplicates instead of merging. Also `ppm_code` defaults to `PPM1` for all rows with no priority, giving duplicate method codes per assignment |
| 11 | M | `writer.js:81` | Template values strip `/`, `|` and whitespace; keys `A B` and `AB` (or `A/1` and `A1`) become one SourceSystemId and the second is reported as `duplicate key` although the legacy keys differ |
| 12 | M | `writer.js:88` | The regex `/\{|^_|_$|__/` rejects any legitimate key containing `__` or starting or ending with `_` |
| 13 | M | `writer.js:25, 38, 67`; `store-mcp save_mappings` | Nothing validates `target_attribute` or `transform_spec` at save time. Unknown target attributes are ignored (`continue`), unknown spec types fall through to plain trim, and an unknown `derive` fn throws a plain `Error` and aborts the whole write for all objects. Two columns mapped to one attribute: the later row (ordered by `source_field`) wins silently |
| 14 | M | `writer.js:106`, `writer.js:112`, `tools.js:248-251` | Masking gap: `duplicate key <id>` is not quoted, so it is not masked, and the `key` field of each rejection is returned unmasked. The mask regex also breaks on values that contain a double quote. Keys such as PersonNumber go to the model even when raw PII is disallowed |
| 15 | M | `tools.js:235` | When nothing could be written, `write_hdl` throws `no records could be written` and drops the per-object rejection reasons, so the person cannot see why |
| 16 | M | `tools.js:233`, `writer.js:19` | `files` uses the normalised path `e.rel`, but mappings are matched on the saved `source_path`; if the saved path differs in spelling (`./`, backslashes), `forFile` finds no mappings and every record is rejected for missing required values. Use `p` as the key. Same issue for `memory?.[f.path]` at `tools.js:215` |
| 17 | M | `store-mcp/tools.js:206-209` | `remember_approved_mappings` is not idempotent: calling it twice doubles `approved_count`. It also stores `(constant)` and `(derived)` rows (never reusable, see 2) and drops `source_path`, merging same-named columns of different files |
| 18 | M | `tools.js:243-246`, `runstore.js:17-19` | Reruns only append `hdl_file` rows and leave stale `.dat` files from earlier runs in `work/<run_id>/hdl`; nothing marks which rows are current (the zip only contains the latest files) |
| 19 | M | `tools.js:225, 234`, `gates.js:39` | `source_system_owner` is a free argument not covered by the mapping digest or the audit entry; changing it between runs makes Oracle treat all records as new |
| 20 | M | `mapper.js:28`, `gates.js:21` | A date mapping with `from: null` (ambiguous slash dates) and missing required attributes can be approved; the gate does not check completeness, so the writer rejects every record later |
| 21 | L | `gates.js:21-28` | The mapping approval reads the mappings and inserts the approval without locking the run or the mapping rows (the `fixes` gate does take `for update`). A concurrent `save_mappings` fails closed (digest mismatch at write time), but the approval then names a set that no longer exists |
| 22 | L | `gates.js:18-28` | No code checks that a `submit` approval's `artifact_sha256` equals the zip row in `hdl_file`; confirm this is enforced in the submit path (`oracle-hcm-mcp`) |
| 23 | L | `006_mapping.sql:11-19` | The freeze trigger also blocks deletes, so cascade deletion of an approved run or tenant erasure will fail unless the approval is revoked first |
| 24 | L | `mapper.js:19` | Fuzzy match lets a longer column such as `JobCodeDescription` score 0.72 for `Job.JobCode`; it loses to an exact alias but is chosen when the real key column is absent. Operator precedence is correct (`||` over `&&`) but easy to misread |
| 25 | L | `writer.js:125` | `lines` counts `METADATA` plus `MERGE` lines, but is stored as `line_count` and called a record count in places; `records` is not persisted |
