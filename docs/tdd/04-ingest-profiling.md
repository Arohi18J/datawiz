# TDD 04: Ingest and profiling
Summary: files-mcp reads one tenant's legacy folder through a path sandbox, parses CSV/fixed-width/JSON/XML/XLSX fully into memory as string tables, and profiles every column (type, date format, keys, PII class, HDL hints).
It then infers cross-file key relationships and suggests Oracle HCM objects with load waves; all seven tools are read-only and mask PII unless `DATAWIZ_ALLOW_RAW_PII=true`.
Limits today: 200 MB per file, 2,000,000 rows, no streaming, no tests; several heuristics have known gaps (section 10).

Status: draft (sonnet, 2026-12-11). Code: `packages/files-mcp/src/` (`sandbox.js`, `readers.js`, `profile.js`, `infer.js`, `tools.js`, `server.js`). Describes the code as written, not the target design.

## 1. Process model
`server.js` starts one stdio MCP server (`datawiz-legacy-files` 0.1.0) per tenant. The tenant comes from `DATAWIZ_TENANT_ID` (a missing or invalid id exits with code 2). Every tool is registered with `readOnlyHint: true`. Input is validated with zod twice (SDK, then `callFileTool`). Errors return `isError` text; zod issues are reported as `invalid input: ...`. Results are pretty-printed JSON text. All file I/O is synchronous, so a long parse blocks the process; there are no timeouts.

## 2. Tenant sandbox (`sandbox.js`)
| Rule | Behaviour |
|---|---|
| Tenant id | Must match `^[0-9a-f-]{36}$` (case-insensitive); lower-cased and joined to `DATAWIZ_DATA_ROOT`. Missing root throws |
| Root | `<root>/<tenant_id>`; created with `mkdirSync` if absent; stored as `realpathSync` |
| Accepted paths | Relative to the tenant root only. Backslash and slash both accepted; `.` is the default |
| Rejected lexically | Non-string, NUL byte, absolute path, drive prefix (`C:`), UNC (`\\`, `//`), any `..` segment |
| Containment | `path.resolve(root, rel)` must equal the root or start with `root + sep` |
| Link escape | When `mustExist` (the default), the target must exist and its `realpathSync` must also be inside the root; a symlink or junction pointing outside fails with "escapes the tenant folder (link)" |
| Size cap | `checkSize` stats the file and rejects it above `DATAWIZ_MAX_FILE_BYTES` (default 200 MiB). Called before every read in `tools.js` |
| Output paths | `rel()` converts back to forward-slash, root-relative paths; tools never return absolute paths |

Relation to `docs/kb/isolation.md` rule 6: the code resolves under `<root>/<tenant_id>/` and rejects `..` and absolute paths, as required. It does not add a `<run_id>` level (TDD 01 describes `/data/<tenant>/<run>/`); callers pass run-relative paths such as `<run>/in/employees.csv`.

## 3. Readers (`readers.js`)
`readTable(abs, {sheet, widths, format})` returns `{format, encoding, columns, rows, meta}`. Every cell is a string or `null`; empty and whitespace-only cells become `null` (`norm`). Duplicate or blank headers are renamed (`name_2`, `column_3`).

### 3.1 Format detection (`detectFormat`)
| Order | Test | Result |
|---|---|---|
| 1 | Extension `.xlsx`/`.xlsm` | `xlsx` |
| 2 | Extension `.xls` | `xls`, which then throws "save it as .xlsx or CSV" |
| 3 | `.json`/`.ndjson`/`.jsonl`; `.xml` | `json`; `xml` |
| 4 | First 4,096 bytes (as UTF-8) start with `<` / start with `[` or `{` | `xml` / `json` |
| 5 | Delimiter sniff succeeds | `delimited` |
| 6 | Otherwise | `fixed_width` |

`opts.format` can force a format but no tool exposes it. Listed as supported by `list_folder`: `.csv .tsv .txt .dat .prn .psv .xlsx .xlsm .json .ndjson .jsonl .xml`.

### 3.2 Encoding fallback (`decode`)
Decode as UTF-8; if the text contains U+FFFD, re-decode the bytes as Node `latin1` and report `encoding: "latin1 (not valid UTF-8)"`. A leading BOM (U+FEFF) is stripped. XLSX reports `encoding: "n/a"`. UTF-16 is not detected.

### 3.3 Per-format behaviour
| Format | What it does | Meta returned |
|---|---|---|
| Delimited | Sniff over the first 20 non-blank lines for `,` `;` tab `\|`: the delimiter whose per-line count is constant and highest wins. If counts vary (quoted fields), use the header-line delimiter with the most occurrences if at least 2. Parsed with `csv-parse/sync` (`relax_column_count`, `relax_quotes`, `skip_empty_lines`). Row 1 is always the header. Extra fields past the header are dropped | `delimiter`, `ragged_rows` (rows whose field count differs from the header) |
| Fixed width, inferred | Boundaries are character positions that are blank on every non-blank line (header included). Runs of non-blank positions are fields; each field is then extended to the start of the next, so right-aligned values keep their padding; the last field runs to the longest line. Header text is cut with the same boundaries | `layout` (column, start, width), `layout_source: "inferred"` |
| Fixed width, `widths` override | `widths: [w1, w2, ...]` are consecutive widths from character 0 (positive integers); no gaps are possible. Used for files where inference merges or splits columns | same, `layout_source: "given"` |
| JSON | Parse whole text. Failure means NDJSON (one object per non-blank line). Top-level array: records. Object: the largest array of objects found anywhere (path in `records_at`); no such array: one row. Nested objects flatten to dotted columns (`a.b.c`); arrays become JSON strings. Columns are the union of keys in first-seen order | `shape` (`array`, `nested`, `ndjson`, `single object`), `records_at` |
| XML | `fast-xml-parser` with attributes kept as `@name` columns, all values as strings, every element wrapped in an array so shape is uniform, then single-item arrays are unwrapped. Record discovery: the largest array of objects in the tree (ties keep the first), found by `largestRecordArray`, which descends only into the first 3 items of each array. Then flattened like JSON | `record_element`, `records_at` |
| XLSX | `exceljs` loads the whole buffer in memory (nothing is extracted to disk). Sheet: the requested `sheet`, else the first sheet with more than 1 row, else the first. Header row: the first row with at least 2 non-empty cells (so title banners above the header are skipped); columns with an empty header cell are dropped. Dates become `YYYY-MM-DD`; formulas use their cached result; rich text is joined; other objects are JSON-stringified | `sheet`, `sheets` (name, rows), `header_row` |

XML entity safety: the parser is built with `processEntities: false`, so DOCTYPE/entity definitions are never expanded (no entity-bomb or entity-based file disclosure); `parseTagValue` and `parseAttributeValue` are off, so numbers and dates stay text. A side effect is that ordinary entities such as `&amp;` are not decoded either (see section 10).

## 4. In-memory model and limits
`table = {columns: string[], rows: object[]}`, one object per row keyed by column name. Profiling adds, per column, a `Map` of every distinct value with counts (cap 200,000 distinct values per column).

| Limit | Default | Env var | Enforced where | On breach |
|---|---|---|---|---|
| File size | 200 MiB | `DATAWIZ_MAX_FILE_BYTES` | `Sandbox.checkSize`, before reading | Error naming size and limit |
| Rows | 2,000,000 | `DATAWIZ_MAX_ROWS` | In each reader (`to:` for CSV, `slice` for fixed width, JSON and XML records, a loop guard for XLSX) | Rows are silently truncated; no flag in `meta` |
| Distinct values per column | 200,000 | none (constant) | `profileColumn` | `distinct_capped: true` |

Cache: `createFileTools` keeps a per-process `Map` keyed by absolute path, holding `{table, prof, sha256}`; an entry is reused when `size:mtimeMs:JSON(opts)` matches, so one entry per path (changing `sheet` or `widths` evicts it). It is never trimmed. `sha256` hashes the raw file bytes (the file is read a second time for this).

Future work, streaming plan (not implemented): (1) replace `readFileSync` with a streaming CSV/fixed-width/NDJSON reader that yields row batches; (2) make profiling incremental (counters, a bounded sketch for distinct counts such as HyperLogLog, exact sets only for key candidates); (3) keep a spill-to-disk or sqlite row index for `sample_rows` and `find_rows`; (4) a streaming SAX path for XML and a streaming XLSX reader; (5) run large files as worker jobs (TDD 01 section 1) with the 200 MB cap lifted per tenant; (6) report truncation in `meta`. TDD 01 describes profiling a 2 GB file in chunks; today's code cannot do that.

## 5. Column profiling (`profile.js`)
`profileColumn(name, values, rowCount)` returns a profile plus the distinct-value map used later for relationships.

| Field | Rule |
|---|---|
| `inferred_type` | Count a type per trimmed non-null value, then take the first type, in the order below, that covers at least 95% of non-null values. Else `text`; if at least 50% are emails, `email (with invalid values)` |
| Type order | `integer`, `decimal` (integers also count toward decimal; decimals allow `1,234.50` and `1,234`), `date:YYYY-MM-DD` (ISO, optional time), `date:YYYY/MM/DD`, `date:YYYYMMDD` (8-digit integer that is a plausible 19xx/20xx date), `date:slash` (`d/m/yyyy`, `d-m-yyyy`, `d.m.yyyy`), `date:DD-Mon-YYYY`, `email` |
| `null_pct`, `non_null`, `distinct_count`, `min_length`, `max_length` | Direct counts; lengths are string lengths |
| `is_key` | No nulls and every value distinct |
| `key_with_duplicates` + `duplicate_values` | Not a key, but distinct/non-null is at least 0.97 and below 1 (likely a key with data errors); `duplicate_values` counts values seen more than once |
| `top_values` | Only when distinct count is at most 20 and the column has no PII class: `{value, count}` list |
| `pii_class` | Section 6 |
| `hints` | Human-readable strings, below |

Date format evidence (`date:slash` only): for each value, if the first part is over 12 it is day-first; if the second part is over 12 it is month-first; if both are 12 or less and differ it is ambiguous (equal parts count as nothing). `date_format` is `DD/MM/YYYY` or `MM/DD/YYYY` when only one direction is seen, `mixed DD/MM and MM/DD` when both are seen, else `ambiguous (DD/MM or MM/DD)`. `date_evidence` carries the three counts, and an ambiguity hint is added when any ambiguous values exist (so a day-first column can still carry the hint). The other date types get a fixed `date_format`. Dates are not range- or calendar-validated.

HDL-relevant hints: leading/trailing spaces (count); values containing `|` (HDL delimiter, needs escaping); values containing line breaks; invalid email count and upper-case email count (email columns); blank-row count when nulls are between 0% and 5%; date ambiguity (above). Downstream rules (TDD 05) and the mapping/HDL writer (TDD 06) decide the actual fixes; for example, HDL date columns expect `YYYY/MM/DD`, which the writer must convert from `date_format`.

## 6. PII classification and masking
Classification (`piiClass`) runs on every column, by name first (first match wins), then by value shape on up to the first 200 non-null values.

| Class | Name regex (case-insensitive) | Value test |
|---|---|---|
| `national_id` | ssn, nid, national id, nin, aadhaar, pan, sin, tax id, ni number, `nationalidentifier` | More than 90% match `ddd-dd-dddd` and at least one value has a dash |
| `dob` | `birth`, `dob` | none |
| `email` | `e-?mail` | More than 80% match an email |
| `phone` | phone, mobile, tel | none |
| `bank_account` | iban, account no/num, bank acc, routing, sort code, acct | More than 90% match an IBAN shape |
| `salary` | salary, annual_rt, pay rate, comp amount, wage | none |
| `name` | first/last/middle/given/family/sur + `name`/`nm` (as the final word), `firstname`, `lastname`, or exactly `name` | none |
| `address` | address, street, addr line | none |

Masking (`mask`) is by class: email `j***@domain`; dob `****-<year>`; name first letter + `***`; salary `#####`; address `*** (address)`; every other class shows up to 8 asterisks plus the last 4 characters (`****` when 4 or shorter); nulls stay null; values with no class are not touched.

Policy: `DATAWIZ_ALLOW_RAW_PII` (the string `true`, read on each call, so it is effectively per MCP process and therefore per tenant when the launcher sets it). It changes only what `sample_rows` and `find_rows` display (`sample_rows` returns `masked: true/false`). It does not change profiling: PII-class columns never get `top_values`, with or without the flag.

| Tool output | Raw values appear? |
|---|---|
| `profile_file`, `analyze_folder` | Only `top_values` for non-PII columns with at most 20 distinct values |
| `sample_rows`, `find_rows` (`key`, `value`) | Masked by class unless the flag is `true` |
| `infer_relationships` | `unmatched_values` (up to 5 distinct raw ids per relationship), never masked; columns with a PII class are excluded from relationship inference |
| `suggest_objects` | None (names and counts only) |

## 7. Relationship inference and object suggestion (`infer.js`)
### 7.1 Relationships
Input: per file, the profiles and distinct maps. Candidate key columns are those with `is_key` or `key_with_duplicates`, a type of `integer` or `text`, no PII class, `max_length <= 40` and more than 1 distinct value. A referencing column must satisfy the same type/PII/length test and have at least 2 distinct values.

| Step | Rule |
|---|---|
| Containment | Share of the referencing column's rows (weighted by occurrence) whose value exists in the key column; pairs under 0.6 are dropped |
| Name similarity | Tokenise (camelCase and separators), map aliases (`emp`, `emplid`, `person`, `worker` to employee; `mgr` to manager; `dept`, `org` to department; `loc` to location; and so on), drop `id cd code no num nbr key ref`; score is the token overlap divided by the smaller token set (1 if both are empty and the raw names are equal) |
| Accept (cross-file) | Name similarity at least 0.5, or containment at least 0.95 |
| Accept (self-reference, same file) | Containment at least 0.9, or name similarity at least 0.5; and unless similarity is at least 0.5 the column name must match `mgr\|manager\|supervisor\|parent\|report` |
| Skip | A key column is not matched to a key set under half its size (cross-file only); a column to itself |
| Choice | Per referencing column, the key with the highest `score = 0.7 * containment + 0.3 * similarity`; the reverse direction of a pair is dropped |
| Output | `from {path, column}`, `to {path, column}`, `match_pct`, `name_similarity`, `cardinality` (`1:1` if the source is a key, `N:1 (self)`, else `N:1`), `unmatched_rows`, `unmatched_values` (up to 5), `unmatched_distinct`, `confidence = round(score * 100)` |

Confidence is a heuristic rank, not a probability: a pair with 100% containment and no name match scores 70.

### 7.2 Object suggestion
`suggestObjects` builds a bag of tokens from all column names and the file path (same tokenising and aliasing as above) and scores each catalog object as matched signature weight divided by total signature weight. It returns the top 3 with a score above 0: `object_name`, `load_wave`, `matched` (evidence tokens) and `confidence = min(99, round(35 + 120 * score))`. The catalog is a hard-coded constant (`OBJECTS`), to be replaced by the HDL catalog.

| Wave | Objects | Typical signature tokens |
|---|---|---|
| 1 | Location, Grade | location/address/city/country/postal/zip; grade/step/ceiling |
| 2 | Job, Department, Position | job/title/family; department/parent/cost/center; position/headcount/fte |
| 3 | Worker | first/last/birth/hire/gender/email/national/manager/employee |
| 4 | Salary, PersonalPaymentMethod, ElementEntry, AbsenceRecord | salary/annual/currency; bank/iban/account/routing; element/entry/earning; absence/leave |

Waves express load order for the orchestrator (TDD 08): lower waves must load first.

## 8. MCP tools
All paths are tenant-relative. `opts` means optional `sheet` (string) and `widths` (array of positive ints).

| Tool | Input | Output |
|---|---|---|
| `list_folder` | `folder?` | Array of `{path, size_bytes, supported}`. Recursive to depth 3; dot-entries and symlinks are skipped |
| `profile_file` | `path`, `opts` | File summary (`path, format, encoding, sha256, size_bytes, row_count, col_count, meta`) plus `columns` (the full profile of every column) |
| `sample_rows` | `path`, `n` (1-25, default 10), `offset` (default 0), `columns?`, `opts` | `{masked, columns, rows}`; unknown column names are ignored |
| `find_rows` | `path`, `column`, `condition` (`blank`, `duplicate`, `equals`, `not_in`), `value?`, `other_path?`, `other_column?`, `key_column?`, `limit` (1-200, default 50), `opts` | `{count, rows: [{row, key, value}]}`; `key` is the `key_column`, else the first key candidate, else column 1; both shown masked unless the flag is on. `not_in` loads `other_path` with default options |
| `infer_relationships` | `paths` (1-50) | Relationship array (7.1). Loads each file with default options |
| `suggest_objects` | `paths` (1-50) | Per file `{path, row_count, candidates}` (7.2) |
| `analyze_folder` | `folder?` | One call: loads every supported file (failures go to `skipped` with the reason), then `{files, relationships, skipped}`. Each file entry is the summary plus `key_columns`, `pii_columns` (`name:class`), `hints` (`column: text`) and `objects` |

`row` in `find_rows` is `index + 2`, which assumes a header on line 1.

## 9. Hand-off to store-mcp
files-mcp has no database access; the orchestrator carries tool output to store-mcp (tenant bound per call, TDD 01 section 1). The store-mcp side (signatures, columns, encryption) is specified in TDD 02 and 03, not here; this table states what files-mcp can supply.

| Store-mcp call | Data from files-mcp | Notes |
|---|---|---|
| `register_files` | Per file: `path`, `format`, `encoding`, `sha256`, `size_bytes`, `row_count`, `col_count`, `meta` (delimiter, layout, sheet, header row, records_at) | From `profile_file` or `analyze_folder` (`list_folder` gives only size and support). `sha256` lets a later stage detect a changed file. Parser options (`sheet`, `widths`) must be stored too, or a rerun will re-parse differently |
| `save_profile` (TDD 01 name) | The `columns` array of `profile_file` | PII-class columns carry no values; `top_values` appear only for non-PII columns |
| `save_scope` | Objects from `suggest_objects` / `analyze_folder` (`object_name`, `load_wave`, `confidence`, `matched`) and `relationships` | Heuristic proposals only. Opus refines them, and the user approves at gate 1 (scope); the stored scope is the approved list, not the raw heuristic output |

Note: TDD 01 lists `save_profile` but not `save_scope` among store-mcp tools; the section owner for TDD 02 should reconcile the names.

## 10. Known limitations and risks
| # | Area | Limitation or risk |
|---|---|---|
| 1 | Memory | Whole file, parsed rows and per-column value maps live in memory; the cache is never trimmed; `analyze_folder` holds every file at once. A 200 MB file can expand many times over |
| 2 | Row cap | Truncation at `MAX_ROWS` is silent; profiles then describe a partial file |
| 3 | Key detection | The 200,000-distinct cap makes `is_key` false for unique columns above 200,000 rows, and relationship containment uses the truncated sets |
| 4 | Key detection | A unique column with a few blanks is neither `is_key` nor `key_with_duplicates` |
| 5 | Fixed width | `Math.max(...lines.map(...))` spreads one argument per line and fails on large files (roughly above 100,000 lines); an empty file throws a TypeError |
| 6 | Fixed width | Used as the fallback for any file without a consistent delimiter, including single-column files; inference breaks on touching columns or all-blank positions inside a field |
| 7 | Encoding | `latin1` is not Windows-1252 (0x80-0x9F become control characters); UTF-16 is garbled; a file that legitimately contains U+FFFD is read as latin1 |
| 8 | Row numbers | `find_rows` reports `index + 2`, wrong when blank lines are skipped, the XLSX header is not on row 1, or the source is JSON or XML |
| 9 | XML | Entities are not decoded (`&amp;` stays literal); a file with one record can pick the wrapper element; null items would throw in `unwrap` |
| 10 | XLSX | Numeric cells lose leading zeros; dates are cut to a UTC date; only one sheet is read; header detection is "first row with 2 or more cells" |
| 11 | JSON | Integers above 2^53 lose precision in `JSON.parse`; a malformed non-NDJSON file reports a line-level error |
| 12 | Types | 8-digit integers that look like dates (for example `20190101` ids) are typed as dates; no boolean type (the `bool` regex is unused); European numbers (`1.234,56`) are text; dates are not validated |
| 13 | PII by name | `name` matches any file's `name` column (department or job names are masked); `salary_grade` and `birth_country` match; `full_name`, `fname` and `lname` do not. Value detection covers only dashed SSNs, IBANs and emails |
| 14 | PII leakage | `top_values` for an unclassified column with 20 or fewer distinct values (any column in a small file) and `unmatched_values` are returned raw regardless of the PII flag. `mask` keeps the birth year, email domain and last 4 characters |
| 15 | Options | `analyze_folder`, `infer_relationships`, `suggest_objects` and `not_in` ignore `sheet` and `widths`, so a manual override is not reflected in relationships, and alternating calls evict the cache entry |
| 16 | Relationships | Containment 0.95 or more passes without a name match, so small integer code columns can link to any larger id column; two columns both named `id` score name similarity 1; cost is columns x keys x distinct values |
| 17 | Objects | No stemming (`employees.csv` does not hit `employee`); the `org` token is aliased away before matching the Department signature; confidence is not calibrated; the catalog lacks Assignment, Contact and similar objects |
| 18 | Sandbox | `resolve(..., {mustExist:false})` checks only lexically (no link check; unused by the current tools); the check and the read are separate (TOCTOU); the constructor creates the tenant directory despite the read-only hint; the id check accepts any 36 hex or dash characters |
| 19 | Design drift | TDD 01 lists `apply_fix` and `write_hdl` in files-mcp and says files are streamed; the profiling code has neither |

## 11. Test coverage
`packages/files-mcp/test/` has no files, so there are no automated tests for this section yet. Minimum suite to add: sandbox escapes (`..`, absolute, UNC, symlink and junction out, oversize); one fixture per reader (BOM, latin1, ragged CSV, fixed width inferred and with `widths`, NDJSON, nested JSON, XML with a DOCTYPE entity, XLSX with a banner row); date ambiguity cases; the 95% threshold boundary; PII masking with the flag on and off; relationship and object golden files; and cross-tenant access (a tenant A server cannot open tenant B paths, per `docs/kb/isolation.md` rule 8).
