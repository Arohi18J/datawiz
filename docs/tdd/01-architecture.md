# TDD 01: Architecture
Summary: DataWiz is a web UI, an Agent SDK orchestrator, three MCP servers (store, files, oracle-hcm), Postgres+pgvector and a worker queue.
Ten stages run in order. Four approval gates (scope, fixes, mapping, submit) are enforced inside MCP tools by checking `approval` rows, not by the model.
Deterministic code does profiling, rules, transform and HDL writing; Opus reasons, Sonnet/Haiku do bulk work. Deploys as shared SaaS or single tenant.

Status: draft (sonnet, 2026-12-11). Decisions referenced: D-001 to D-005.

## 1. Components

```
 Browser (web UI)
     | HTTPS + WebSocket, tenant-scoped JWT
 +---v-----------------------------+        +-------------------+
 | API gateway / backend           |<------>| Worker queue      |
 | auth, tenant resolve, SSE/WS    |        | (Postgres SKIP    |
 +---+-----------------------------+        |  LOCKED jobs)     |
     |                                       +----+--------------+
 +---v-----------------------------+             | runs stage jobs
 | Orchestrator (Claude Agent SDK) |<------------+
 | one agent session per run       |
 +---+-----------+-----------+-----+
     | MCP       | MCP       | MCP
 +---v----+  +---v-----+  +--v-------------+
 |files-  |  |store-   |  |oracle-hcm-mcp  |--REST/SOAP--> Oracle Fusion HCM
 |mcp     |  |mcp      |  |(vault creds)   |
 +---+----+  +---+-----+  +--+-------------+
     |           |            |
 /data/<tenant>  Postgres 16 + pgvector (RLS, tenant DEK columns)
```

| Component | Responsibility | Notes |
|---|---|---|
| Web UI | Folder upload, stage tracker, issue review, mapping editor, progress, results drill-down. Always shows the tenant name | Prototype choice pending (D-006). The UI only calls the backend API |
| Backend API | Authenticates the user, resolves `tenant_id` from the JWT, starts runs, relays agent events to the UI, records approvals | Never passes a client-supplied `tenant_id` to a tool |
| Orchestrator | Agent SDK process that drives a run. Holds no state of its own; state is in `run_stage_state` so a run resumes after a restart or a model-session reset | Receives `tenant_id` and `run_id` from the backend as session context |
| store-mcp | Tools over Postgres: `create_session`, `register_files`, `save_profile`, `save_issues`, `record_approval`, `save_mapping`, `search_similar_mappings`, `get_run_state`, `append_audit`. Sets `SET LOCAL app.tenant_id` per call; decrypts and encrypts PII columns | Research doc calls it `datawiz-store` |
| files-mcp | `list_folder`, `profile_file`, `sample_rows`, `apply_fix`, `write_hdl`. Sandboxed to `/data/<tenant_id>/<run_id>/`. Masks PII in samples | Research doc calls it `legacy-files` |
| oracle-hcm-mcp | `test_connection`, `get_lookups`, `get_reference_data`, `upload_file`, `submit_data_set`, `get_data_set_status`, `get_business_object_status`, `get_record_messages`, `stop_data_set`. REST first, SOAP/UCM fallback (D-001) | Only component that decrypts Oracle credentials |
| Postgres + pgvector | System of record: runs, files metadata, profiles, issues, mappings, approvals, audit; vector tables for mapping and memory recall | See TDD 02 |
| Worker queue | Long jobs (profile a 2 GB file, validate in chunks, poll Oracle) are rows in a jobs table claimed with `FOR UPDATE SKIP LOCKED`. Workers run the same deterministic code as the MCP tools | A job carries `tenant_id`; the worker sets it before any query |

MCP servers are separate processes. The orchestrator is given a per-run connection to each, and each server independently authenticates the call context (tenant, run) so a compromised agent cannot address another tenant.

## 2. End-to-end data flow (10 stages)

| # | Stage | Who does the work | Reads | Writes | Gate |
|---|---|---|---|---|---|
| 1 | Ingest | files-mcp (deterministic) | Folder under `/data/<tenant>/<run>/in` | `source_file` | none |
| 2 | Discover and correlate | files-mcp profilers; Sonnet names ambiguous columns; Haiku for per-column descriptions | Files | `source_column_profile`, `entity_relationship` | none |
| 3 | Target detection | Opus classifies entities to HDL objects and proposes scope | Profiles, HDL catalog | Proposed scope | **Gate 1: scope** |
| 4 | Pre-verification | Rule engine (deterministic) plus Sonnet to write recommendations | Files, catalog, cached Oracle reference data | `validation_issue` with severity and recommended fix | none |
| 5 | Fix approval | User chooses Auto-apply / Manual / Ignore per issue or in bulk; `apply_fix` is deterministic | Issues | `fix_action`, corrected files | **Gate 2: fixes** |
| 6 | Mapping | Rules, then pgvector lookup, then Sonnet; Opus for low-confidence and cross-object cases | Profiles, `mapping_embedding` | `mapping` with confidence and expressions | **Gate 3: mapping** (editable) |
| 7 | Transform | `write_hdl` (deterministic): METADATA/MERGE lines, source keys, zip | Approved mapping, fixed files | `hdl_file` | none |
| 8 | Upload and submit | oracle-hcm-mcp: `upload_file`, `submit_data_set` in dependency order | `hdl_file`, credentials in vault | `data_set_submission` | **Gate 4: submit** |
| 9 | Track | Worker polls Oracle; progress per business object | Oracle status | `bo_status` | none |
| 10 | Results | Per object success/error counts; record drill-down with Oracle message and suggested fix; resubmit failed rows only | Oracle messages | `record_result` | none (resubmit re-enters gate 4) |

Stage 10 resubmission creates a new `data_set_submission`, so it needs a fresh gate-4 approval.

Note on gates: research doc 01 lists three gates (scope, fix, mapping) plus an "optional gate #3" for submit. Decision D-005 makes four gates and this design follows D-005: submit approval is required, with a per-tenant setting only to relax it for non-production targets (see section 3.3).

## 3. Approval-gate state machine

### 3.1 States
Each run has one `run_stage_state` row per stage (TDD 02). A gate is a stage whose exit needs an `approval` row of the matching kind.

```
 ingest -> discover -> scope_proposed --[approve scope]--> verify
 verify -> fixes_proposed --[approve fixes]--> map
 map -> mapping_proposed --[approve mapping]--> transform
 transform -> submit_ready --[approve submit]--> submitting -> tracking -> results
                                  ^                                         |
                                  +-------- resubmit failed rows -----------+
 Any gate: "reject / edit" returns to the stage that produced the proposal
 Any stage: failed (retryable) or cancelled
```

| Gate | Approval kind | Proposal stage | Approving moves to | If rejected or invalidated |
|---|---|---|---|---|
| 1 | scope | target detection | verify | Back to target detection; downstream rows marked stale |
| 2 | fixes | fix approval | mapping | Back to verify; re-run rules on the fixed files |
| 3 | mapping | mapping | transform | Back to mapping; edits are saved as a new mapping version |
| 4 | submit | transform output | submit | Back to transform |

### 3.2 Rules
1. An approval is a row: `run_id`, kind, approving `app_user`, timestamp, and a hash of the artifact approved (scope list, fix set, mapping version, or zip). The hash binds the approval to exact content.
2. Approvals are inserted only by the backend API on a user request carrying a user session. The agent has no tool that creates an approval row; `record_approval` in store-mcp rejects calls whose caller identity is the agent.
3. Changing an artifact after approval (new mapping version, new fix, regenerated zip) changes its hash. The old approval no longer matches, so the gate re-closes and downstream stages go stale.
4. Stage transitions are done by one store-mcp function that checks the current state, the required approval and the artifact hash in one transaction (compare-and-set on the stage row).

### 3.3 Where each gate is enforced (defense in depth)

| Layer | Enforcement |
|---|---|
| UI | Distinct "Approve and continue" action; buttons disabled until the proposal exists. Convenience only |
| Backend API | Only place that writes approval rows; checks the user role (for example, reviewer vs operator) |
| store-mcp | `advance_stage` refuses to move past a gate state without a matching, current-hash approval |
| files-mcp | `write_hdl` refuses unless scope, fixes and mapping approvals are current for the run |
| oracle-hcm-mcp | `upload_file` and `submit_data_set` read the approval table directly (own RLS-scoped connection) and refuse without a current submit approval whose hash equals the zip being sent. This is the hard stop that matters most: it is the only irreversible side effect |
| Database | A trigger on `run_stage_state` rejects an update to a post-gate state unless the approval exists (backstop against code bugs) |

The per-tenant "submit gate relaxed" setting applies only when the Oracle connection is flagged non-production; the relaxation is itself written to the audit log.

## 4. Deployment views

| Aspect | Shared SaaS | Single tenant |
|---|---|---|
| Postgres | One cluster, shared schema, `tenant_id` + forced RLS (D-002) | One database per customer; same schema and RLS stay on |
| Regulated option | Schema per tenant chosen by configuration | Default |
| KEK | One KMS key per environment, wrapping per-tenant DEKs | Customer-owned KMS key (their account or vault) |
| Files | `/data/<tenant_id>/...` on shared storage, per-tenant DEK | Dedicated volume or bucket |
| Orchestrator and MCP | Shared pool of stateless processes; tenant bound per call | Dedicated deployment, tenant fixed by configuration |
| LLM access | Shared Anthropic account, regional endpoint if residency requires | Customer-selected region or their own cloud provider |
| Updates | Continuous | Versioned releases, customer-scheduled |

The code is identical in both; only configuration (database URL, KEK reference, storage root, region) differs.

## 5. Model usage

| Task | Model | Reason |
|---|---|---|
| Orchestration, entity classification, scope proposal, low-confidence mapping, ambiguity resolution, final explanations | Opus | Multi-step reasoning, few calls |
| Mapping suggestions, issue recommendations in plain language, relationship inference tie-breaks | Sonnet | Good quality at moderate volume |
| Per-column descriptions, value-map suggestions, bulk classification of many columns or error messages | Haiku | High volume, low cost |
| Profiling, rule checks, transformation, HDL writing, zipping, polling | No model | Deterministic (D-004) |

Rules: the model sees schema-level information, masked samples and issue summaries only (TDD 03). Bulk calls are batched per file and cache the stable prefix (catalog, instructions). Model IDs live in configuration so they can be changed per tenant or per environment.

## 6. Cross-cutting
- **Resumability.** Every stage writes its outputs and a state row before returning; the orchestrator can be discarded and rebuilt from `get_run_state`.
- **Idempotency.** Stage jobs are keyed by (run, stage, attempt); HDL uses source keys so a re-load of the same data merges rather than duplicates.
- **Scale.** Files are streamed and validated in chunks; zips above the REST threshold (about 10 MB, configurable) or pods older than 24B go through SOAP/UCM inside oracle-hcm-mcp.
- **Observability.** Each tool call writes an audit row (TDD 03) and a trace id shared with logs.
