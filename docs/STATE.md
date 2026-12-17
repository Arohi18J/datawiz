# State: read this first

**Phase:** P1–P8 done (2026-12-11). All tests pass (`npm test`: 19 isolation + 8 files + 1 store stdio + 12 hdl + 8 oracle against the mock + 13 orchestrator end to end). Try it: `npm run demo` (mock Oracle, scripted copilot, tokens printed).
**Next action:** Uploads no longer ask for a folder (D-045). The public demo (https://claude.ai/artifact/JPBc4wSSiZtKxVhXvRYLPG) was re-recorded on the latest screens and republished at the user's request on 2026-12-13 and again on 2026-12-16 with the plain-language, phone-friendly screens and Fix failed records (version 1797362935-2c99), then as a one-file demo (employees only, version 1797363592-3c0f). UI redesign done 2026-12-13 (D-041..043): project switcher (project = tenant, linked), drag-and-drop upload of any supported format, a live step feed and an 8-step rail, and steps that need no decision run by themselves. Tested end to end on the demo tenant (mock Oracle): 119 loaded, 1 planted failure. The rebuilt demo is in the scratchpad, waiting for the user's OK to update the public demo link. Earlier: Practice run (fictional data + real LE 'ABC India' / BU 'ABC Audit') was loaded into the TEST pod at the user's request on 2026-12-13 (request 4078894): 5 Jobs loaded (J-120, J-150, J-210, J-305, J-410, set COMMON, owner HRC_SQLLOADER); Grade failed (G1-G4 already exist in Common Set), Location failed (State required), Department failed (locations missing), Worker 109 failed (JobId/LocationId not found). Catalog fixes done (D-037): JobGrade discriminator, US State in Region2, reference start-date check. Not yet proven on the pod: JobGrade name and Region2 (next real Job/Location load). Next: the user's real Locations file. Turn four-eyes on before production; integration user instead of the personal login. Work is driven from chat (user's choice, no session tokens): `npm start` starts DB + app; `npm run dw -- run <list|start|show|continue|fixes|approve|progress|results|activity> <tenant> <user> …` works a run without the browser. Status dashboard: https://claude.ai/artifact/J38PXJhFLuPtMEBL3XADvV (data files from docs/status/make_status.py <repo>, refresh after loads).

**Wider data (2026-12-15, D-046 to D-048):** job/assignment history, terminations, positions, job families, addresses, phones, contacts, bank accounts, element entries and absences are written and load on the mock pod (`packages/orchestrator/test/objects.test.js`). None of the new layouts has been loaded into the real TEST pod yet. Any other HDL object can be added from the pod's file template in Settings (D-049, `packages/orchestrator/test/templates.test.js`). Load errors can be fixed from the results screen (D-051, `packages/orchestrator/test/resolution.test.js`): proposals use read-only lookups on the pod and a correction run carries only the refused records. Checked on TEST (D-052): the lookups work; the Position run failed because location 2001 and set IGT_IND_RDS are not on the pod. Next: the user decides between loading location 2001 first or choosing an existing location; jobs/grades/department lookups are still unproven on the pod.

**SSDLC paperwork (2026-12-14, drafts in `docs/ssdlc/`):** intake answers (.xlsx), AI accountability sheet (.docx), detailed architecture (.docx). Yellow fields wait for the user.
**Resume:** `npm start` (database, waits through crash recovery, then the app); sign in with the one-click button (D-039). Secrets are in `.env.local` (git-ignored, generated dev values). Oracle pod: deloitteindia-iadtgs-test (URL in decisions D-007). Credentials are entered by the user only; never ask for them in chat.

## Checklist
### Phase 0: Research & design
- [x] Research Oracle HDL format, load order, REST and SOAP load APIs (`docs/01-research-and-analysis.md`)
- [x] MCP vs SOAP decision (`docs/kb/decisions.md` D-001)
- [x] Five UX prototypes (`prototypes/index.html`)
- [x] Session continuity setup (CLAUDE.md, STATE, KB, TDD index)
- [x] UX direction: 3 Command center + 2 Copilot side panel + 5 Workbench for row edits (D-006)
- [ ] v1 business-object scope confirmed (proposed: core HR + Salary + PPM)
- [x] Oracle test pod URL received
- [ ] Dedicated HDL integration user (the user enters its credentials into the vault; not via chat). Guide: `docs/oracle-pod-setup.md`; CLI `tenant`, `oracle-connect` (hidden prompt, host allow-list checked first, audited `oracle.connection_set`), `oracle-test` (runs in oracle-hcm-mcp; read-only `dataLoadDataSets?limit=1`), tested against the mock. In-app: admin Settings screen (Oracle connection save/test, People add/token/end/disable), `npm run setup`, workspace folder picker; migration 011; tests 14-15
- [ ] Sample legacy files

### P1: Database and store MCP
- [x] PostgreSQL 16.15 + pgvector via micromamba (conda-forge), env `datawiz-pg`; cluster `C:/Users/Prathamesh/datawiz-pgdata`, 127.0.0.1:5433, scram
- [x] `db/migrations/001_core.sql` (21 tables, RLS forced on all), `002_app_role.sql`, `003_hardening.sql` (no tenant_key update, immutable audit, submit-gate trigger)
- [x] `packages/core`: env loader, AES-256-GCM envelope crypto (`crypto.js`), `TenantStore` (`db.js`), gates + audit (`gates.js`), embeddings (`embed.js`, offline hash; Voyage in prod)
- [x] `packages/store-mcp`: 18 tools, tenant bound at start (DATAWIZ_TENANT_ID); no approve tool for the agent
- [x] Tests: `packages/core/test/isolation.test.js` (13) + `packages/store-mcp/test/stdio.test.js` (1)
- [x] `004_security.sql`: P10 composite (tenant_id, id) FKs on all 19 child links; P6 `datawiz_oracle` role (only it reads Oracle secrets; app writes via `dw.set_oracle_connection`); P2 `tenant_dek` versions + `rotateDek` + `rewrapKeys` (KEK rotation), ciphertext v2 carries key version; P7 `tenant_settings` (raw-PII flag, production-load flag, retention) with audited changes; production loads blocked unless flagged
- [ ] Remaining TDD 02 items: P1 job queue table, P9 role naming, re-encrypt job for retired DEK versions, retention purge job
- [ ] Known minor: primary-key collisions reveal that a row id exists in another tenant (requires guessing a UUID); acceptable
- [x] Human approval API (web backend) that calls `recordApproval` (P6, `packages/orchestrator/src/access.js`)

### P2: Files MCP and profiling
- [x] Readers: delimited (sniffed , ; tab |), XLSX (exceljs, in memory, header-row detection), JSON (array/nested/NDJSON), XML (entities off), fixed width (inferred or given widths); latin1 fallback
- [x] Profiling: types (95% rule), date formats + DD/MM ambiguity, keys and near-keys, PII class, HDL hints (pipes, spaces, emails)
- [x] Relationships (containment + name similarity + hierarchy) and Oracle object suggestions with load waves
- [x] Sandbox: DATAWIZ_DATA_ROOT/<tenant>/, rejects .., absolute, UNC and junction escapes; 200 MB cap
- [x] `packages/files-mcp` (7 read-only tools incl. analyze_folder, find_rows); masked samples unless DATAWIZ_ALLOW_RAW_PII=true
- [ ] Streaming readers for files over the in-memory limits (MAX_ROWS 2M, 200 MB)
- [ ] Orchestrator glue: analyze_folder output → store-mcp register_files/save_scope
- [x] PII: tighter name rules, value counts only for repeating code columns, unmatched values scrubbed, policy from tenant_settings (not env); sandbox strict UUID + link check for new paths
- [ ] Robustness from TDD 04 review: fixed-width Math.max spread on >100k lines and empty files; distinct cap 200k breaks key detection; no truncation flag at MAX_ROWS; sheet/widths not passed to relationship tools; find_rows row numbers for XLSX/JSON/XML; Windows-1252 and UTF-16; 8-digit ints typed as dates; no boolean type; relationship false positives on small int codes; object-suggestion stemming; unbounded cache

### P3: HDL catalog and rule engine
- [x] `packages/hdl`: catalog (7 objects in 4 load waves: Location, Grade, Job, Department, Worker, Salary, PersonalPaymentMethod) + seed lookups (pod lookups override via `withPodLookups`)
- [x] Value parsing (calendar-checked dates in 7 formats, numbers, HDL escaping) and provisional alias mapper
- [x] Rule engine `validate()`: 19 rules (required missing/blank, duplicate key, lookup, date ambiguous/invalid/order/before-parent, number, email, length, reference missing/unverified, orphan, percent total, hierarchy cycle, encoding, whitespace, delimiter, PII to non-prod); masked samples; ordered by wave
- [x] Fix engine `applyFixes()` (copies only) + files-mcp tools `hdl_catalog`, `validate_files`, `apply_fixes` (codes from a fresh validation, user cell edits, constants) → `work/<run_id>/fixed/*.csv`
- [x] Tests: `packages/hdl/test/hdl.test.js` (6) on the sample folder: all seeded defects found; after auto-fixes + constants only DUPLICATE_KEY, PERCENT_TOTAL, REFERENCE_MISSING remain (person decisions)
- [ ] Verify catalog attribute names against the pod's business-object definitions (needs the integration user / oracle-hcm-mcp)
- [x] TDD 05 review fixes: validation per file (several files per object), values quoted in finding text masked, stable finding codes (hash of object|file|rule|column), mirrored output paths, ISO-safe cell edits, key columns not auto-truncated, parent links without data reported as info
- [x] `005_validation.sql`: finding fingerprint + `resolved` status + `migration_run.validated_at`; `save_issues complete:true` reopens still-present findings and resolves vanished ones; DB trigger refuses fixes approval with open errors or without a complete re-validation after the last fix (run row locked)
- [ ] Per-fix approval row in DB (today: user choice → apply_fixes → resolve_issue → save_issues complete → person approves the fixes gate)
- [ ] Orchestrator glue: validate_files issues → store-mcp save_issues (field names: column → column_name; pass fingerprint)
### P4: Mapping and HDL writer
- [x] `proposeMappings` (aliases + tenant memory hits ≥0.9 similarity, origin `recalled`) with structured `transform_spec`; files-mcp `propose_mappings`
- [x] `006_mapping.sql`: mappings per `source_path` + `transform_spec`; approved mappings frozen by trigger; mapping approval must carry the mapping digest (recordApproval computes it)
- [x] Writer: `catalog/components.json` layout (Worker = Worker, PersonName, PersonLegislativeData, PersonEmail, PersonNationalIdentifier, WorkRelationship, WorkTerms, Assignment, AssignmentSupervisor; plus Location, Grade, Job+ValidGrade, Organization+OrgUnitClassification, Salary, PersonalPaymentMethod); derivations (assignment number, legislation from location, department name, NID type); rejected records reported with masked reasons
- [x] Deterministic zip (no dependency); files-mcp `write_hdl` reads only approved mappings via `runstore.js` hooks, checks the digest, writes `work/<run>/hdl/`, records `hdl_file` + audit
- [x] Validation: Salary one record per person+date; hire-date fix moves the latest early salary and leaves out older ones
- [x] Sample folder end to end: 586 of 619 records written (rejected: 3 duplicate people, 3 blank last names, 9 salaries of duplicated people when not decided)
- [x] TDD 06 review fixes: best memory wins and vector recall works across column names (search returns the queried column); file can feed two objects; assignment numbers follow the worker's mapped value; European numbers; keys without row numbers (PPM uses priority); masked rejection keys/reasons; grouped notes; mapping checked on save and must be complete to approve (core uses @datawiz/hdl); remember_approved_mappings once per approval, skips constants; `emplrcd` alias removed
- [x] `007_hdl_runs.sql`: rewrites supersede earlier hdl_file rows (stale .dat removed); submission must name the run's current zip; run/tenant deletion not blocked by the mapping freeze
- [ ] Not written yet: ExternalBankAccount (bank details), organization tree (ParentDepartment), Salary currency/reason; per-wave zips if Oracle needs them
- [ ] Verify components.json field names against the pod (D-017)
### P5: oracle-hcm MCP (REST primary, SOAP/UCM fallback, mock Oracle)
- [x] `packages/oracle-hcm-mcp`: client (REST dataLoadDataSets upload/createFileDataSet/status/businessObjects/messages; SOAP UCM CHECKIN_UNIVERSAL + HCMDataLoader importAndLoadData/getDataSetStatus; fallback on 403/404/405/501; GET retries with backoff; https only; mock only for `*.invalid` pods + local DATAWIZ_ORACLE_MOCK_URL)
- [x] Tools: `test_connection`, `submit_hdl` (submit gate + current zip + on-disk sha; row inserted before any upload so the DB trigger decides; idempotent per approval), `get_status` (bo_status per object: total/loaded/failed/remaining/percent), `get_results` (record-level from Oracle messages tied to the top-level record; messages encrypted, masked unless raw PII allowed; SOAP = counts only)
- [x] Mock Oracle (`npm run mock-oracle`): REST + SOAP, basic auth, step-wise progress, failKeys
- [x] `@datawiz/hdl`: `unzip` (inflate capped), `readDat`; Sandbox moved to `@datawiz/core`
- [x] TDD 07 review fixes (`008_submission_safety.sql`): one live submission per approval (unique index); submission run/approval/zip immutable; one result row per record; unanswered createFileDataSet resumes via `ContentId` lookup instead of loading twice; crashed 'uploading' rows retired after 15 min; SOAP fallback also when createFileDataSet is forbidden (25A privilege) or the file is too large (413); Oracle's error detail kept (masked); SOAP faults on HTTP 500 read; Retry-After + jitter, capped waits; pod host must be *.oraclecloud.com or listed in DATAWIZ_ORACLE_HOSTS; mock pod refused for production; states forward-only, unknown codes keep the state; businessObjects paged; record detail only when Oracle's counts add up; .dat reader dedupes records
- [ ] Known limits: Oracle messages are masked by pattern (quotes, emails, digit runs), bare names are not detected; a child line's parent is its one '(SourceSystemId)' column
- [ ] Verify REST/SOAP field names and paths against the real pod (TDD 07 section 10); needs the integration user, credentials entered by the user (D-007)
- [ ] OAuth (JWT) auth; HDL error report download for SOAP record detail; MCP stdio smoke test for this server
### P6: Orchestrator, approvals API and copilot
- [x] `packages/orchestrator`: stage engine (`pipeline.js`): ingest → discover → scope gate → verify → fix rounds + fixes gate → map (memory recall) + mapping gate → transform (write_hdl, remember mappings) + submit gate → upload (progress) → results → closed; `step()` is repeatable and stops at what only a person can do
- [x] Fix rounds: choices (auto codes, cell edits, constants, exclude records, ignore warnings, reference keys already in Oracle) apply to the current corrected copies, so record numbers match the review; choices kept encrypted; complete re-validation each round. `validate` now returns affected record numbers (up to 1000)
- [x] People: `app_user` roles viewer / consultant / approver / admin; signed session tokens (HMAC, DATAWIZ_SESSION_KEY), tenant only from the token, user re-read per request; `npm run dw -- add-user|token` (dev sign-in until SSO)
- [x] Approval API (`decideGate`): approver/admin only; submit approval names the server-held current zip; mapping digest pinned; DB triggers remain the final check
- [x] Web API (`npm run api`, `http.js`): runs, continue, fixes, mappings, approvals, progress, results, copilot
- [x] Copilot: own Messages API tool loop (claude-opus-5-5, adaptive thinking, effort medium, refusal fallback 'default'), read tools + draft mapping edits by role, no approve/fix/write/submit tools; conversations owned per person
- [x] oracle-hcm-mcp runs as a separate process over MCP stdio (`oracleToolsetStdio`)
- [x] TDD 08 review fixes: per-run lock shared per tenant (covers continue, fixes, mapping edits); oracle child gets only its own env (no app password, session key, API key; .env.local off) and is restarted if it stops, 15 min call timeout; no fix or mapping change after approval; a gate is decided only while the run waits at it; advance_stage forward only, never past an unapproved gate, detail merged; failed/stopped load marks the run failed; DB errors: rule violations 409, others 500 'internal error'; not found 404; token claims validated; copilot: run_id validated, one turn at a time per conversation, failed turn rolled back, caps on conversations/messages, oversize results replaced by a note, row-level tools and mapping edits only for consultant+, no save_memory; files tools rebuilt per request (masking setting applies at once, person as actor); submit review shows the zip the DB holds
- [ ] Open from TDD 08 review: no token revocation before expiry (sessions table or SSO); no four-eyes rule (the consultant who fixed may also approve if they hold approver); no route to change scope or rewind a stage; chooseFixes not atomic across file writes and DB; the fixes gate trusts a complete save_issues as re-validation (only our code holds the app role)
- [ ] Copilot not yet tried against the real Claude API (tests use a scripted stand-in); needs `ant auth login` or ANTHROPIC_API_KEY on the server
- [ ] In-memory: copilot conversations and the per-run step lock (one API instance); move to the job queue + DB in P8. Long steps run inside the HTTP request
- [ ] Scope holds one file per object (unique run_id+object_name); several files for one object need a scope change
- [ ] The oracle child process gets the API's environment; in production give it only its own database settings
### P7: Web UI from the chosen prototype
- [x] `apps/web` (index.html, app.css from prototypes/shared/base.css, app.js vanilla, no build): command center (3), copilot drawer (2), row-level fix choices (5)
- [x] Served by the API at `/`, `/app.js`, `/app.css` with strict CSP (no inline script/style; styles go via data-style → CSSOM), nosniff, no-referrer
- [x] New read routes: `GET /api/runs/:id/view` (pipeline.view: stage, gate review, progress or results, no side effects), `/activity` (audit with names), `/rows` (work role, masked sample_rows), `GET /api/catalog?object=`
- [x] Screens: sign-in (token paste), runs + new run, stage bar, counters, gate bar per role, scope, fix cards (recommended fix, constant, reference values exist, fill blanks, exclude records, ignore warning) → one "Apply my choices", mapping edit (target select, do-not-map), submit review (zip + sha), live load progress (polling), results with loaded/failed links to record messages
- [x] `validate.js` REFERENCE_MISSING carries `ref_key`; `npm run demo` (demo tenant, mock pod, scripted copilot, never calls Claude)
- [x] Browser run against the mock: scope → 1 fix round (13 errors + 5 warnings cleared) → mapping edit → HDL → submit → results (Worker E1001 failed with message)
- [x] TDD 09 drafted (sonnet); review U1–U18: fixed U1–U10, U13, U16 (run-bound /rows, stale-round and stale-zip 409s, poll/race guards, choices kept on failure); open U11 (focus trap, prompt), U12 (chat across runs), U14, U15 (copilot rate limit/spend cap), U17 → P8
- [ ] Known gaps: "Not used" columns list is from the proposal (not refreshed after edits); token paste until SSO; no viewer-only browser pass yet; no keyboard-only/a11y audit
### P8: Hardening (isolation tests, load tests, audit)
- [x] Migration 009: `app_session` (tokens name a session; sign-out and admin revoke end it; `app_user.disabled_at`), `run_lease` (one action per run across API instances, renewed while working, expires if the process dies), `copilot_usage` (30 messages/person/hour, 500/tenant/day, 429), four-eyes trigger on approvals (who chose fixes or edited the mapping, also via the copilot, cannot approve fixes/mapping/submit; `tenant_settings.require_four_eyes`, default on), scope frozen once approved
- [x] Routes: `POST /api/session/end`, `POST /api/users/:id/revoke` (admin, optional disable), `PUT /api/runs/:id/scope` (include/leave out objects), `POST /api/runs/:id/rewind` (approver, reason required; revokes approvals from that stage on, restarts later stages, supersedes the zip; refused after a submission). CLI: `token` creates a session, `revoke <tenant> <user> [--disable]`
- [x] UI: scope checkboxes + Save scope, "Send back to" for approvers, reason dialog replaces `prompt()`, focus trap in dialogs/drawers, sign-out ends the server session, new copilot conversation per run
- [x] Fix-stage review cached per tenant (key: saved choices ciphertext + files); screen reads 1.3 s → 0.5 s p50 under load
- [x] Isolation test: every table with `tenant_id` has forced RLS and a policy (24 tables)
- [x] Load test `node packages/orchestrator/scripts/loadtest.js [runs] [readers]`: 15 runs + 150 parallel reads, no 5xx, every duplicate continue refused by the lease (409), no leases left; start run p50 1.6 s, view p50 1.3 s on one Node process
- [x] Browser: scope edit, approve, send back with reason (scope approval revoked, audit names the approver), reject with reason, sign-out kills the token
- [x] TDD 10 drafted (sonnet); review H1–H18: fixed H1–H4, H6, H7 (audit), H9, H11–H15, H18; migration 010 (session update limited to revoke, revoked stays revoked, scope freeze ignores cascade, audit target index). `npm run loadtest`
- [ ] Open: TDD 10 H5 (broad app_user update grant), H7 fencing, H8 (copilot mapping edits outside the lease), H10, H16, H17; long steps still run inside the HTTP request (job queue); SSO (OIDC) instead of token paste; R10 chooseFixes atomicity across files and DB; R15 fixes gate trusts complete save_issues; four-eyes not applied to scope edits; rewind to fixes re-proposes mappings (user edits replaced); copilot conversations still in memory; TDD 09 U14/U17

## Environment facts
- Windows 11, Node 18.14, Python 3.11.2. PostgreSQL is not installed yet. Node 18 is old; consider Node 22 LTS for the MCP SDK.
