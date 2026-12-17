# DataWiz — Research & Analysis
**An AI agent that migrates legacy HR data to Oracle Fusion HCM (HDL)**
Status: Phase 0 (research and design), 2026-12-11. Not implemented yet.

---

## 1. What the agent has to do

| # | Stage | What happens | Gate |
|---|-------|--------------|------|
| 1 | **Ingest** | The user points the agent at a folder (per customer) holding any mix of CSV, XLSX, XML, JSON, fixed-width, SQL dumps or PDFs of tables | – |
| 2 | **Discover & correlate** | Profile every file: columns, types, keys, cardinality. Infer the joins between files (e.g. `emp.csv.EMP_ID` ↔ `salary.xlsx.EmployeeNo`) and build an entity graph | – |
| 3 | **Target detection** | Classify each entity to Oracle HCM business objects (Worker, Assignment, Salary, Job, Location…) and propose the migration scope | User confirms scope |
| 4 | **Pre-verification** | Run HDL readiness rules: mandatory attributes, lookups, dates, keys, references, duplicates, dependency order. Each issue gets a severity (Error / Warning / Info) and a **recommended fix** | — |
| 5 | **Fix approval** | Per issue (or in bulk): **Auto-apply** the fix, **Fix manually** (inline edit or download and re-upload), or **Ignore** (warnings only) | **Approval gate #1** |
| 6 | **Mapping** | Auto-map source fields to HDL attributes (rules + embeddings + LLM), with a confidence score and transformation expressions (date formats, lookup value maps, concatenation) | **Approval gate #2** (edit allowed) |
| 7 | **Transform** | Generate the `.dat` files (METADATA/MERGE lines, pipe-delimited, SourceSystemOwner/SourceSystemId keys), validate them, zip them | – |
| 8 | **Upload & submit** | Upload the zip to the tenant's Oracle instance and submit the HDL import-and-load | Optional gate #3 (recommended for production) |
| 9 | **Track** | Poll status; progress bar; remaining count **per business object** | – |
| 10 | **Results** | Per business object: success/error counts, **hyperlinked** to record-level detail with Oracle's error message and a suggested correction; re-submit failed rows only | – |

---

## 2. Oracle HCM Data Loader (HDL): what matters for the design

### 2.1 File format
- One `.dat` file per business object, e.g. `Worker.dat`, `Job.dat`, `Location.dat`.
- Pipe-delimited lines: `METADATA|Worker|SourceSystemOwner|SourceSystemId|EffectiveStartDate|PersonNumber|…` then `MERGE|Worker|LEGACY|E1001|2020/01/01|1001|…`.
- Child components sit in the same file: Worker → PersonName, PersonEmail, PersonAddress, WorkRelationship → WorkTerms → Assignment.
- Dates use `YYYY/MM/DD`. Escape `|` and newlines with `\`. UTF-8.
- Prefer **source keys** (`SourceSystemOwner` + `SourceSystemId`) over surrogate keys, because reloading and correcting data then works without lookups.
- Zip the `.dat` files together. The usual zip size guidance is under 2 GB; we split by object or by volume to keep each data set manageable.

### 2.2 Load order (dependencies)
```
Foundation:   Location → LegalEntity refs → BusinessUnit refs → Department/Organization → Grade → Job → Position
People:       Worker (+ PersonName, Email, Phone, Address, NID, WorkRelationship, WorkTerms, Assignment)
After people: Salary, ElementEntry, PersonalPaymentMethod, ExternalBankAccount, Contact, TalentProfile, DocumentsOfRecord
```
The agent builds a DAG from this list plus the detected references, then submits objects in topological order: one data set per level, or one zip in which HDL orders the objects itself.

### 2.3 Typical pre-verification rules (catalog, extensible per object)
| Category | Example rule | Severity | Auto-fix |
|---|---|---|---|
| Mandatory | `Worker.DateOfBirth` is not mandatory, but `PersonName.LastName` is | Error | No (ask the user) |
| Lookup | `Sex = "Male"` must map to the HCM lookup code `M` | Error | Yes (value map) |
| Date | `12-03-2019` is ambiguous (DD-MM or MM-DD) | Warning | Yes (inferred from the column profile) |
| Date logic | `EffectiveStartDate` falls after `EffectiveEndDate` | Error | No |
| Reference | `Assignment.JobCode = J-998` but no Job J-998 is in scope or in Oracle | Error | Suggest: add the Job, or map it to an existing job |
| Duplicate | Two rows share `PersonNumber` | Error | Suggest a merge or a suffix |
| Format | Email or phone fails its regex; NID fails its checksum (country-specific) | Warning | Partial |
| Length | `FirstName` > 150 chars | Error | Truncate (asks first) |
| Encoding | Non-UTF-8 bytes, or `|` inside a value | Warning | Yes (escape or re-encode) |
| Completeness | A Worker has no Assignment | Error | No |
| PII | The NID column is unmasked in a non-prod target | Info | Mask |

Where the tenant has granted read access, rules can also check live Oracle reference data: lookups, existing jobs and departments (via REST GET, cached in Postgres per tenant).

### 2.4 Ways to load into Oracle: the "MCP server or SOAP?" decision

These are **not alternatives**. SOAP and REST are **transports** that Oracle exposes. An MCP server is the **tool boundary** between the AI agent and those transports. Oracle offers:

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. REST `dataLoadDataSets`** (24B+) | `POST …/dataLoadDataSets/action/uploadFile` (Base64) → `contentId`; `POST …/action/createFileDataSet` → RequestId; `GET …/dataLoadDataSets/{RequestId}` plus child business objects and messages for status and errors | JSON, simple, record-level messages, the modern path | Base64 limits file size (fine for small and medium loads). Since 25A the role needs `HRC_CREATE_FILE_DATA_SET_USING_REST_PRIV` |
| **B. SOAP `HCMDataLoader`** | Upload to UCM (`GenericSoapPort`, account `hcm$/dataloader$/import$`, group `FAFusionImportExport`) → `importAndLoadData(ContentId, params)` → `getDataSetStatus` | Mature, handles large files, works on older releases | XML/WSDL, and status gives counts with little error detail (errors need extra queries) |
| **C. Direct calls from the agent's code** | The LLM loop calls HTTP itself | Fewest parts | Credentials sit close to the LLM, no reuse, weak audit |

**Recommendation: build an `oracle-hcm` MCP server that uses REST as its main transport and falls back to SOAP/UCM for large files or older pods.**

Why:
1. **Security and isolation.** Oracle credentials stay inside the MCP server, are decrypted per call from the tenant vault, and never enter the LLM context.
2. **Approval enforcement.** The `submit_data_set` tool refuses to run unless the run's approval record exists in Postgres. A model mistake cannot skip a gate.
3. **Transport flexibility.** If the file is larger than the REST threshold (configurable, about 10 MB of zip) or the pod's release is below 24B, the server picks SOAP. The agent does not need to know which was used.
4. **Reuse and testability.** The same tools serve the UI back end, CLI, scheduled re-tries and a mock Oracle for tests.
5. **Audit.** Every tool call is logged per tenant.

Planned MCP servers:
| Server | Tools |
|---|---|
| `datawiz-store` (Postgres + pgvector) | `create_session`, `register_files`, `save_profile`, `save_issues`, `record_approval`, `save_mapping`, `search_similar_mappings` (vector), `get_run_state`, `append_audit` |
| `oracle-hcm` | `test_connection`, `get_lookups`, `get_reference_data`, `upload_file`, `submit_data_set`, `get_data_set_status`, `get_business_object_status`, `get_record_messages`, `stop_data_set` |
| `legacy-files` | `list_folder`, `profile_file`, `sample_rows`, `apply_fix`, `write_hdl` (sandboxed to the tenant's folder) |

---

## 3. Multi-tenant isolation and encryption

| Layer | Control |
|---|---|
| **Database** | One Postgres cluster. Every table has `tenant_id`. **Row-Level Security** policies use `current_setting('app.tenant_id')`, set per connection by the MCP server; the application role is `NOBYPASSRLS`. Option for regulated customers: a **schema or database per tenant** (same code, selected by configuration) |
| **Encryption at rest** | **Envelope encryption**: one data-encryption key (DEK) per tenant, wrapped by a master key (KEK) held in a KMS (OCI Vault, AWS KMS or Azure Key Vault; locally a file-based KEK for dev). Sensitive columns (raw rows, PII, Oracle credentials) are AES-256-GCM encrypted in the application before insert. Disk or TDE encryption sits underneath |
| **Embeddings** | pgvector rows carry `tenant_id` and RLS too. Only **schema-level** text is embedded (column names, descriptions, mapping decisions), **never PII values**. Cross-tenant learning is opt-in only, through an anonymized "global mapping library" |
| **Files** | `/data/<tenant>/<run>/…`, encrypted at rest with the tenant DEK, purged after a retention window (default 30 days) |
| **Oracle credentials** | Stored encrypted per tenant. Prefer OAuth (JWT assertion) over basic auth. Least-privilege HDL roles |
| **LLM context** | The agent sees profiles, samples with PII masked by default, and issue summaries. Raw PII goes to the LLM only when the tenant's policy allows it |
| **Crypto-shredding** | Deleting a tenant destroys its DEK, which makes all of its data unreadable |
| **Audit** | An append-only `audit_log` (who, what, when, approval decision, hash of the artifact) |

### Postgres + pgvector: what "multi-session" needs
- `tenant`, `app_user`, `migration_run` (the session), `run_stage_state` (a state machine, so a run resumes after a restart or a model-session reset).
- `source_file`, `source_column_profile`, `entity_relationship`.
- `validation_issue`, `fix_action`, `approval`.
- `mapping`, `mapping_embedding vector(1024)` for "similar mapping from earlier runs".
- `hdl_file`, `data_set_submission`, `bo_status`, `record_result`.
- `conversation_memory vector(1024)`: semantic recall of past decisions inside a tenant.

---

## 4. Agent architecture

```
          ┌───────────────── Web UI (one of the five prototypes) ──────────────────┐
          │   folder upload · issue review · mapping editor · progress · results  │
          └───────────────────────────────┬────────────────────────────────────────┘
                                          │ REST/WebSocket (tenant JWT)
                          ┌───────────────▼────────────────┐
                          │  Orchestrator (Claude Agent SDK)│   state machine per run,
                          │  Opus for reasoning; Haiku/Sonnet│  approval gates are hard stops
                          │  for bulk profiling and mapping  │
                          └──┬───────────┬──────────────┬───┘
                             │ MCP       │ MCP          │ MCP
                 ┌───────────▼──┐ ┌──────▼──────┐ ┌─────▼────────┐
                 │legacy-files  │ │datawiz-store│ │ oracle-hcm   │──REST / SOAP──▶ Oracle Fusion HCM
                 │(sandboxed FS)│ │PG + pgvector│ │(vaulted creds)│
                 └──────────────┘ └─────────────┘ └──────────────┘
```
- **Deterministic first, LLM second.** Profiling, rule checks, transformation and file generation are deterministic code. The LLM reasons about semantics: what an ambiguous column means, which business object it belongs to, mapping suggestions, and writing fix recommendations in plain language. This keeps it cheap, repeatable and auditable.
- **HDL knowledge base.** A versioned JSON catalog of business objects, attributes, mandatory flags, lookups and load order, plus embeddings of the documentation for retrieval.
- **Scale.** Stream large files (do not hold them in memory) and validate in chunks; a worker queue (Postgres `SKIP LOCKED`) handles long jobs.

---

## 5. UX principles (common to all five prototypes)
1. There is always a visible **stage tracker**: Ingest → Discover → Verify → Fix → Map → Transform → Upload → Results.
2. **Explicit approval gates**: a distinct "Approve & continue" action that records who approved and when.
3. Every issue shows **why**, **affected rows**, **recommended fix**, and three options: **Auto-apply / Manual / Ignore**.
4. Mapping shows **confidence**, the transformation rule and sample before/after values, and can be edited.
5. Progress shows **% overall** and **remaining per business object**.
6. The results grid has **success/error counts as links** to a record drill-down with the Oracle message and the suggested fix, plus "Re-submit failed only".
7. The tenant is always visible, so there is no doubt which customer you are working on.

### The five prototypes (`prototypes/`)
| # | Concept | Best for |
|---|---|---|
| 1 | **Guided Wizard** | First-time users and consultants; linear and safe |
| 2 | **Conversational Copilot** | Chat-first, with each stage as rich inline cards; power users who think in conversation |
| 3 | **Command Center** | Dashboard of object lanes moving through stages side by side; large programs with many objects |
| 4 | **Lineage Canvas** | Graph of files → entities → HDL objects; issues and mappings shown on nodes and edges; complex correlations |
| 5 | **Data Workbench** | Spreadsheet-style grid with inline issue cells and fix panel; data stewards fixing many rows |

---

## 6. Implementation phases (after a prototype is chosen)
| Phase | Scope |
|---|---|
| P1 | Install Postgres 16 + pgvector locally; schema, RLS and encryption; `datawiz-store` MCP |
| P2 | `legacy-files` MCP: readers for CSV, XLSX, JSON, XML and fixed-width; profiling; relationship inference |
| P3 | HDL knowledge catalog for core objects (Location, Job, Grade, Department, Worker family, Salary); rule engine |
| P4 | Mapping engine (rules + pgvector + LLM) and the HDL writer |
| P5 | `oracle-hcm` MCP (REST + SOAP fallback) plus a **mock Oracle** for tests |
| P6 | Orchestrator (Agent SDK) and approval-gate state machine |
| P7 | UI, built from the chosen prototype |
| P8 | Hardening: tenant isolation tests, load tests, audit |

The technical design document is written in parallel by a Sonnet subagent, section by section, into `docs/tdd/` (see `CLAUDE.md`).

---

## 7. Risks and open questions
- **Oracle access:** a test pod with HDL roles and `HRC_CREATE_FILE_DATA_SET_USING_REST_PRIV` is needed. Until then we use the mock.
- **Business-object scope for v1**: proposed core HR + Salary; payroll, absences and talent come later.
- **LLM data residency**: can masked samples leave the customer's region?
- **Hosting**: single-tenant deploy per customer, or a shared SaaS (the design supports both).

## Sources
- [HDL REST tutorial (24D)](https://docs.oracle.com/en/cloud/saas/human-resources/24d/tutorial-hdl-rest)
- [REST: uploadFile](https://docs.oracle.com/en/cloud/saas/human-resources/farws/op-dataloaddatasets-action-uploadfile-post.html) · [createFileDataSet](https://docs.oracle.com/en/cloud/saas/human-resources/farws/op-dataloaddatasets-action-createfiledataset-post.html) · [Data sets resource](https://docs.oracle.com/en/cloud/saas/human-resources/farws/api-hcm-data-loader-data-sets.html)
- [24B: REST API for bulk data loads](https://docs.oracle.com/en/cloud/saas/readiness/hcm/24b/hcom-24b/24B-hcm-common-wn-f31707.htm) · [25A: restrict access to initiate HDL from REST](https://docs.oracle.com/en/cloud/saas/readiness/hcm/25a/hcom-25a/25A-hcm-common-wn-f34754.htm)
- [Use the HCM Data Loader integration web service (SOAP)](https://docs.oracle.com/en/solutions/load-data-into-hcm-cloud/use-hcm-data-loader-integration-web-service1.html) · [Overview of automating data loading](https://docs.oracle.com/en/cloud/saas/human-resources/fahdl/overview-of-automating-data-loading.html)
