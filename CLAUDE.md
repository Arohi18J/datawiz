# DataWiz: AI agent that migrates legacy HR data to Oracle HCM (HDL)

## Session start protocol (keep sessions cheap)
1. Read **only** `docs/STATE.md`: the current phase, checklist and next action.
2. Open a KB file in `docs/kb/` only when the next action needs it (the index is in `docs/kb/README.md`).
3. **Never read the whole TDD.** Read `docs/tdd/INDEX.md`, then only the one section you need.
4. Do not re-read `docs/01-research-and-analysis.md` unless a design question is reopened.
5. Before ending a session or when a task finishes: tick the checklist in `docs/STATE.md`, set "Next action", and add any decision to `docs/kb/decisions.md` (one line each).

## Model use
- Main sessions: Opus 5.5 at medium effort.
- The technical design document is written **in parallel by a Sonnet 5.5 subagent** (`Agent`, model `sonnet`, effort `medium`), one section file at a time under `docs/tdd/`. Give it only the paths it needs (the section's relevant KB files and code paths), never the whole TDD. When it finishes, update the status of that section in `docs/tdd/INDEX.md`.

## Layout
- `docs/` holds the research, state, KB and TDD.
- `prototypes/` holds the five clickable UX prototypes (shared kit in `prototypes/shared/`).
- Planned: `packages/store-mcp`, `packages/files-mcp`, `packages/oracle-hcm-mcp`, `packages/orchestrator`, `apps/web`, `db/` (migrations).

## Non-negotiables
- Tenant isolation: every table has `tenant_id` plus RLS; per-tenant DEK envelope encryption; no PII in embeddings.
- Approval gates (scope, fixes, mapping, submit) are enforced server-side in the MCP tools, not only in the UI.
- Oracle credentials live only inside `oracle-hcm-mcp`.
