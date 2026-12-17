# Technical design document: index
Written section by section by a Sonnet 5.5 (medium) subagent during implementation. **Read only the section you need.**

| # | Section file | Status | Covers |
|---|---|---|---|
| 01 | `01-architecture.md` | draft (sonnet, 2026-12-11) | Components, MCP servers, data flow |
| 02 | `02-data-model.md` | draft (sonnet, 2026-12-11) | Postgres schema, RLS, pgvector |
| 03 | `03-security-isolation.md` | draft (sonnet, 2026-12-11) | Encryption, keys, audit |
| 04 | `04-ingest-profiling.md` | draft (sonnet, 2026-12-11) | Readers, profiling, relationship inference |
| 05 | `05-validation-rules.md` | draft (sonnet, 2026-12-11) | Rule catalog, recommendations, fixes |
| 06 | `06-mapping-transform.md` | draft (sonnet, 2026-12-11) | Mapping engine, HDL writer |
| 07 | `07-oracle-integration.md` | draft (sonnet, 2026-12-11) | REST/SOAP, status polling, errors |
| 08 | `08-orchestrator-and-approvals.md` | draft (sonnet, 2026-12-11) | Stage engine, approvals API, copilot |
| 09 | `09-ui.md` | draft (sonnet, 2026-12-11); review U1–U18 handled, open items listed | Screens from the chosen prototype |
| 10 | `10-ops-testing.md` | draft (sonnet, 2026-12-11); review H1–H18 handled, open items listed | Deployment, tests, monitoring, hardening (P8) |

**Amendments (main session, 2026-12-11)** read these before relying on a draft:
- 02/03: `tenant_key` was replaced by `tenant_dek` (versioned), and `tenant_settings` was added (migration 004). Proposed items P2, P3, P4, P6, P7, P8 and P10 are implemented; P1, P5 and P9 remain open.
- 04: tests now exist (`packages/files-mcp/test/files.test.js`, 8 tests). The PII policy comes from `tenant_settings`, not the env var. Section 11's "no tests" is out of date.
- 05: the Review notes were fixed in the main session (migration 005, stable codes V-XXXXXX, per-file validation, masked finding text). Still open: per-fix approval row; `date_columns` from applyFixes unused.
- 06: the Review notes were fixed in the main session (migration 007, checkMappings, writer rewrite). Still open: `1.000` reads as one (US decimal) unless written `1.000,00`; line_count includes METADATA lines.
- 07: the Review notes were fixed in the main session (migration 008, client and tools hardening). Still open: pattern-based message masking misses bare names; SOAP record detail needs the HDL error report.
- 08: Review notes R1–R14, R17 and most of R18 fixed in the main session; R15, R16 (revocation) and the four-eyes / scope-change / rewind gaps are open in STATE P6.
- 08: R16 (revocation), four-eyes and scope change/rewind are now implemented (P8, migration 009); R10 and R15 remain open.
