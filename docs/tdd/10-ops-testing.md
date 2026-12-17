# TDD 10: Operations, concurrency, hardening and tests (P8)

Status: drafted from the P8 code. Line numbers refer to the code as of 2026-12-11.

## 1. Runtime and deployment

### Processes

| Process | Started by | Count | Talks to |
|---|---|---|---|
| API (`npm run api`, `packages/orchestrator/src/server.js`) | operator / service manager | 1 or more | Postgres as `datawiz_app`; serves the web app and JSON routes |
| store-mcp and files-mcp | none: run in-process inside the API, bound to one tenant per request | 0 extra | Postgres (app role), the tenant's data folder |
| oracle-hcm-mcp | the API, as a child over MCP stdio, one per tenant per API instance, started on the tenant's first request | up to (tenants x instances) | Postgres as `datawiz_oracle`, Oracle pod (REST, SOAP fallback) |

- The API listens on `127.0.0.1` only (`DATAWIZ_API_PORT`, default 8787). A TLS reverse proxy sits in front. It must allow request times longer than the longest step (see section 3).
- The Oracle child gets an allow-listed environment (`oracleChildEnv`, toolsets.js:34-36) and `DATAWIZ_ENV_FILE` switched off. It never sees the app-role password, the session key or the Claude key. A stopped child is restarted on the next request; a call has a 15 minute timeout.
- Graceful stop: SIGINT/SIGTERM closes the HTTP server, the Oracle children and the pool, then exits. A step in flight is cut off; its lease expires on its own (section 3).
- Node 18.14 is installed; plan for Node 22 LTS (MCP SDK).

### Environment variables (names only)

| Variable | Used by | Notes |
|---|---|---|
| `PG_HOST`, `PG_PORT`, `PG_DATABASE` | all | database location |
| `PG_APP_USER`, `PG_APP_PASSWORD` | API, store/files tools | role `datawiz_app` (NOBYPASSRLS) |
| `PG_ORACLE_USER`, `PG_ORACLE_PASSWORD` | oracle-hcm-mcp only | role `datawiz_oracle` (reads Oracle credentials) |
| `PG_SUPERUSER`, `PG_SUPERUSER_PASSWORD` | `db/migrate.js` only | creates roles and runs migrations; never given to the API |
| `DATAWIZ_SESSION_KEY` | API, CLI | 32+ characters; signs session tokens; API refuses to start without it |
| `DATAWIZ_DATA_ROOT` | API, files tools, oracle child | root of per-tenant legacy folders |
| `DATAWIZ_API_PORT` | API | default 8787 |
| `DATAWIZ_DEV_KEK` | core crypto | development key-encryption key; production needs a managed KEK (`LocalKek` is the dev implementation) |
| `DATAWIZ_ORACLE_HOSTS` | oracle child | allow-list of Oracle hosts it may call |
| `DATAWIZ_ORACLE_MOCK_URL` | demo and tests | points the child at the mock pod; must be unset in production |
| `DATAWIZ_MAX_FILE_BYTES`, `DATAWIZ_MAX_ROWS` | files tools | read limits |
| `DATAWIZ_EMBEDDINGS`, `VOYAGE_API_KEY` | core embed | optional embeddings (no PII in embeddings) |
| `ANTHROPIC_API_KEY` (or an authenticated CLI login) | copilot client | not yet tried against the real API |
| `DATAWIZ_ENV_FILE` | core env loader | development env file; `<none>` for the child |
| `DATAWIZ_TENANT_ID`, `DATAWIZ_ACTOR` | set by the API for MCP children | not set by operators |

### Database roles and migrations

| Role | May | May not |
|---|---|---|
| owner / superuser (migrations) | create schema, roles, triggers | be used at runtime |
| `datawiz_app` | select/insert/update/delete on most tables; select+insert only on `approval` and `audit_log`; no access to `oracle_connection` secrets | bypass RLS; update `tenant_key` |
| `datawiz_oracle` | read approvals, runs, HDL files, scope; insert audit; read and use Oracle credentials | write mappings, sessions |

- Migrations are numbered SQL files in `db/migrations` (001 to 009) run by `npm run db:migrate`, written to be re-runnable (`if not exists`, `create or replace`, `drop trigger if exists`).
- Migration 009 adds `app_session`, `run_lease`, `copilot_usage`, the four-eyes and scope-frozen triggers, `app_user.disabled_at` and `tenant_settings.require_four_eyes`.
- Every tenant table has forced RLS with policy `tenant_id = dw.current_tenant()`. The isolation test checks all 24 tables.
- Roll-forward only. Run migrations before starting new API code; the old code keeps working against 009 (additive).

### Several API instances

| In the database (shared, correct across instances) | In memory (per instance) |
|---|---|
| sessions and revocation (`app_session`) | copilot conversations (`t.conversations`, 2 hour TTL, capped) |
| the run lease (`run_lease`) | fix-review cache (`t.reviews`, at most 50 entries) |
| copilot usage counters (`copilot_usage`) | the Oracle child process handle per tenant |
| approvals, audit, all run state | per-tenant DEK ring cache (5 minute TTL) |

Consequences: a load balancer must be sticky per person (or per conversation id) until conversations move to the database, otherwise a copilot conversation id is "not found" on another instance. Each instance runs its own Oracle child per tenant; the Oracle side tolerates this (one of two concurrent submits uploads; retries resume).

## 2. Sessions and people

- A token is `base64url(claims).base64url(HMAC-SHA256)` with claims `t` (tenant), `u` (user), `s` (session row id), `exp`. A token without `s` is refused (access.js:41).
- `createSession` inserts an `app_session` row (default 8 hours) only for an enabled user; `loadUser` re-reads the row and the user on every request (access.js:53-59). Sign-out, admin revoke, disable, role change and removal take effect on the next request. The database `expires_at` is the real expiry; the token `exp` is a second check.
- Roles: viewer < consultant < approver < admin. `read` all; `work` consultant and up; `approve` approver and admin; `admin` admin only.
- Sign-out: `POST /api/session/end` revokes the current row and audits `session.ended`.
- Admin: `POST /api/users/:id/revoke` ends every live session of a person; `{ "disable": true }` also blocks new sessions. Audits `user.sessions_revoked` or `user.disabled`.

CLI (`npm run dw -- ...`, needs DB access and, for `token`, `DATAWIZ_SESSION_KEY`):

| Command | Effect |
|---|---|
| `add-user <tenant> <email> <name> <role>` | inserts the person; email stored encrypted plus a keyed lookup hash |
| `token <tenant> <user>` | creates a session and prints the bearer token (development sign-in) |
| `revoke <tenant> <user> [--disable]` | acts as an admin named `cli`; audited as `user:cli` |

Not yet available: re-enable a disabled user, change a role, list sessions, any sign-in audit.

What SSO (OIDC) must replace:
1. Token paste and the `token` command: the sign-in page redirects to the identity provider; the API creates the `app_session` row after verifying the ID token and maps the identity to `app_user` (match on the email lookup hash or a stored subject id).
2. The shared HMAC key: use per-deployment signing keys with a key id so keys can rotate without ending all sessions.
3. Role source: keep roles in `app_user` (or map IdP groups) and keep the per-request re-read, so revocation stays immediate.
4. Audit of sign-in and token minting (`session.created`), which does not exist today.
5. Provisioning and disabling people through the IdP (SCIM or a nightly sync) instead of `add-user`.

## 3. Concurrency

### The run lease (`pipeline.js:19-37`)

| Phase | What happens |
|---|---|
| Acquire | in one transaction: run must exist (404), then `insert into run_lease ... on conflict (run_id) do update ... where expires_at < clock_timestamp()`. No row returned means someone holds it: HTTP 409 "already being worked on" |
| Hold | holder id is `host:pid:uuid`; lease length 120 s (`leaseMs`) |
| Renew | every `max(1 s, leaseMs/4)` = 30 s: `update ... where run_id and holder = me`; errors are swallowed |
| Release | in `finally`: `delete ... where holder = me` (a taken-over lease is not deleted by the old holder) |
| Expiry | a crashed holder's row simply expires; the next caller takes it over in the same insert |

Covered by the lease: `step` (continue and start), `chooseFixes`, `saveMappings`, `setScope`, `rewind`. Not covered: `decideGate`, the copilot's own store tools, read routes (`view`, `activity`).

### Long steps inside HTTP requests

`POST /api/runs` and `/continue` run the whole stage loop inside the request: ingest and profile files, validate, propose mappings, write HDL, call Oracle submit (up to the 15 minute child call timeout) and poll status. Fix rounds re-validate every file. Effects:
- A proxy timeout shorter than the step cuts the response but not the work; the person retries and gets 409 until the step ends (the lease protects against double work).
- One slow step holds an HTTP connection and a pooled DB connection per heartbeat.
- Measured on one Node process: start run p50 1.6 s, view p50 1.3 s (0.5 s with the review cache).

### Job-queue plan

1. Table `dw.job (id, tenant_id, run_id, kind, status, attempts, available_at, locked_by, locked_until, error)` with forced RLS; one row per requested step.
2. `POST /continue` (and fixes, start) enqueue and return `202` with the run state; the screen already polls `view`.
3. Workers (same codebase, separate process) claim with `for update skip locked`, take the same run lease, run `runSteps`, and write progress to `run_stage_state.detail`.
4. Retries with backoff for transient errors; terminal errors set the stage to `failed` with a message people can read.
5. Workers can scale separately from the API; the lease stays the single "one action per run" rule.
6. Copilot conversations move to a table (encrypted with the tenant key) at the same time, removing the sticky-session need.

## 4. Approvals hardening

### Four-eyes (trigger `dw.four_eyes_check`, 009:65-80)

| Gate approved | Blocked when the same person (as `decided_by`) has, for this run, ... |
|---|---|
| fixes | an audit row `fixes.chosen` |
| mapping | `mapping.edited`, or the copilot acting for them did `tool.save_mappings` (actor `copilot for user:<id>`) |
| submit | `fixes.chosen`, `mapping.edited`, or copilot `tool.save_mappings` for them |

- Applies only to decision `approved` on fixes, mapping and submit. Scope is not covered (open item).
- Default on; `tenant_settings.require_four_eyes = false` turns it off (setting change is audited). A tenant with one approver who also works must turn it off or add a second approver.
- Violation raises `check_violation` (23514), shown to the person as HTTP 409.

### Other approval rules (access.js, gates)

- A gate is decided only while the run waits at its stage (scope: scope, fixes: fix, mapping: map, submit: transform), else 409.
- Submit approval records the zip hash the server reads; optional `expected_sha256` from the screen turns a rebuilt zip into 409.
- Mapping approval pins the mapping digest; mapping is frozen until the approval is revoked.

### Scope freeze (trigger `dw.scope_frozen`, 009:83-93)

Any insert, update or delete on `object_scope` is refused (409) while the latest scope decision is `approved`. `setScope` also checks that the run is in the scope stage and that at least one object stays in scope (409), and audits `scope.edited`.

### Rewind (`pipeline.js:283-309`, approver or admin, reason of 3+ characters)

| Aspect | Rule |
|---|---|
| Targets | `scope`, `fix`, `map` only (400 otherwise) |
| Direction | only backwards (409 if the run is at or before the target) |
| Refused | when any `data_set_submission` has status other than `failed` (409, "start a new run") |
| Revoked | every gate whose stage is at or after the target and whose latest decision is `approved`: a `revoked` approval row with the actor and reason |
| Reset | later stages (after the target): status `pending`, `detail = {}`, timestamps cleared. Target stage: set to `running`, keeps its detail (fix choices, edited mappings) |
| Superseded | all current `hdl_file` rows (`superseded_at = now()`) |
| Run | `current_stage = target`, `status = 'active'` |
| Audit | `run.rewound` with from, to, revoked gates, reason |
| Locks | lease plus `select ... for update` on the run row |

Known behaviour: rewinding to `fix` resets the map stage, so mappings are proposed again and person edits are replaced. Rewinding to `scope` clears the fix stage detail, including the encrypted fix choices.

## 5. Rate limits

| Limit | Value | Where counted |
|---|---|---|
| Copilot messages per person per hour | 30 (`copilotLimits.perHour`) | `dw.copilot_usage` row (tenant, user, hour), upsert `messages + 1` in `context.js` `meter` |
| Copilot messages per tenant per day | 500 (`perDay`) | sum of `copilot_usage.messages` over buckets newer than 24 hours, same transaction |
| Copilot conversations / messages per conversation | capped in memory | `copilot.js` (per instance) |
| Copilot tool rounds per message | 12 | `copilot.js` |
| Request body | 1 MiB | `http.js` body reader (413) |
| Copilot message text | 8000 characters | `http.js` route |

- The check runs before the model call and throws HTTP 429; the throw rolls back the increment, so refused attempts do not use the quota.
- Counters are in the database, so limits hold across API instances.
- Not limited: sign-in attempts (no password sign-in yet), reads, step calls (the lease serialises them), a spend cap (TDD 09 U14, open).

## 6. Test suites

Run `npm test` (Node test runner, needs the local Postgres from `npm run db:start` and migrations applied). The suite never calls Claude or a real Oracle pod.

| File | Tests | What it proves |
|---|---|---|
| `packages/core/test/isolation.test.js` | 19 | tenant crypto binding; RLS (no cross-tenant reads or writes, no tenant means no rows, all 24 tenant tables forced and policed); append-only audit/approvals; encryption at rest; agents cannot pass fixes/mapping/submit; DB refuses submissions without approved gate; mapping memory and recall per tenant; audit hash chain; cross-tenant foreign keys; Oracle secrets readable only by the oracle role; key and KEK rotation; settings defaults; mapping gate and digest; crypto-shred; sandbox paths |
| `packages/store-mcp/test/stdio.test.js` | 1 | tools over stdio, tenant bound, no approval tool |
| `packages/files-mcp/test/files.test.js` | 8 | sandbox escapes refused; every format read; profiling; relationships; object suggestion; PII masking and raw-PII setting; tools over stdio |
| `packages/hdl/test/hdl.test.js` | 12 | date and number parsing; fixes applied to copies only; per-file validation; masking in findings; mapping memory similarity; HDL writing and zip; seeded defects all found; unknown fix codes refused |
| `packages/oracle-hcm-mcp/test/oracle.test.js` | 8 | against the mock pod: credentials never revealed; submit refused without approval or if zip changed; REST and SOAP paths; one concurrent submit uploads; retry resumes; tenants apart |
| `packages/orchestrator/test/orchestrator.test.js` | 13 | forged/expired sessions and roles; discovery to scope gate; CSP; fix rounds and gate; mapping edit and freeze; HDL, submit approval of the exact zip, results; Oracle as own process; copilot tools (no approve/fix/write/submit); copilot loop settings; scope change and rewind with reason; lease shared and taken over after expiry; copilot hourly cap; sign-out, admin revoke and disable |

Total 61 tests, all passing on 2026-12-11.

| Tool | Command | Use |
|---|---|---|
| Demo | `npm run demo` | demo tenant, mock pod, scripted copilot, web app on 127.0.0.1:8787, tokens printed |
| Load test | `node packages/orchestrator/scripts/loadtest.js [runs=6] [readers=40]` | starts N runs at once, approves scopes, verifies in parallel, then bursts screen reads plus two `continue` calls per run; exits 1 on any 5xx. No npm script exists for it |

Load-test result recorded in STATE (15 runs, 150 parallel reads): no 5xx; every duplicate `continue` refused by the lease with 409; no leases left behind; start run p50 1.6 s; screen read p50 1.3 s before the review cache and 0.5 s after. One Node process, local database, mock Oracle. Not covered: multi-instance, real Oracle latency, long fix rounds, copilot with the real model.

Gaps worth adding: a two-process lease test; a concurrent approve versus fix-round test; masking-policy change versus cached review (see H1); a viewer-only browser pass; keyboard and accessibility audit.

## 7. Monitoring and audit

### Audited actions (table `dw.audit_log`, hash-chained, append-only for the app role)

| Area | Actions |
|---|---|
| People | `session.ended`, `user.sessions_revoked`, `user.disabled` |
| Run work | `fixes.chosen`, `mapping.edited`, `scope.edited`, `run.rewound`, `mapping.remembered`, `hdl.written` |
| Approvals | rows in `dw.approval` (approved, rejected, revoked, with actor and comment) |
| Store tools | `tool.<name>` for every mutating store tool (actor is the person, or `copilot for user:<id>`) |
| Oracle | `oracle.submitting`, `oracle.submitted`, `oracle.submit_failed`, `oracle.resumed`, `oracle.abandoned`, `oracle.results_collected`, `oracle.<final state>` |
| Settings and keys | settings changes, key rotation and shred (core functions) |

Missing: sign-in and token minting, lease takeover, role changes, four-eyes setting is audited but gate-level "refused" attempts are not.

### Alerts

| Signal | Source | Suggested alert |
|---|---|---|
| 5xx rate | API log (`log(err)` for status 500 prints the real error; the client sees "internal error") | any sustained rate above 0 |
| 409 rate | API access log | spikes mean lease contention, stale screens or gate refusals; baseline first. Count by route |
| 429 | API access log, `copilot_usage` | a person near 30 per hour, a tenant near 500 per day |
| Lease takeovers | no signal today (H7); add an audit row on takeover | any takeover (a process died or a heartbeat failed) |
| Leases older than 3 x `leaseMs` | `select * from dw.run_lease where expires_at < now()` | stuck rows from crashed holders that nobody retried |
| Oracle child restarts | log line when `alive` is false | repeated restarts per tenant |
| Auth failures | 401 rate | brute-force or revoked-session loops |
| Four-eyes refusals | 409 on `/approvals` with the four-eyes message | informational |
| Submissions | `oracle.submit_failed`, `oracle.failed` | immediate |

### Retention

- `tenant_settings.retention_days` exists; no purge job exists yet for `app_session` (expired and revoked rows grow without bound), `copilot_usage` (one row per person per hour), or old audit rows. Audit rows must not be purged by the app role (append-only); a retention process under a separate role is needed.
- Deleting a run cascades to its tables; see H11 for the scope trigger on that path.
- Crypto-shred destroys the tenant key and makes encrypted values unreadable.

## 8. Open items (STATE P8)

1. Long steps still run inside the HTTP request (job queue, section 3).
2. SSO (OIDC) instead of token paste (section 2).
3. R10: `chooseFixes` is not atomic across file writes and the database (files are written at pipeline.js:239 before choices are saved at :250).
4. R15: the fixes gate trusts a complete `save_issues` as re-validation (only our code holds the app role).
5. Four-eyes is not applied to scope edits.
6. Rewind to fixes re-proposes mappings and replaces user edits.
7. Copilot conversations are still in memory (sticky routing until moved).
8. TDD 09 U14 (copilot spend cap) and U17.
9. Also open from earlier: copilot not tried against the real Claude API; one file per object in scope; Oracle child currently inherits an allow-listed environment but production should give it only its own database settings.

## 9. Review notes

Severity: high = approval or privacy guarantee can be broken in normal operation; medium = real defect needing a specific timing or compromised component; low = hygiene or monitoring gap.

**H1 (high) Review cache ignores the masking policy.** `pipeline.js:68-74`. The cache key is run id, choices ciphertext hash and the validate arguments. Findings contain sample values masked by the tenant's `allow_raw_pii_to_llm` setting read per request (`toolsets.js:20-21`, `hdl/validate.js:66`). After a tenant switches raw PII off, cached findings with raw values keep being served to every role (including viewers via `/view`) until 50 other entries evict them; there is no TTL. The reverse (stale masked values) is also possible. Fix: put the policy flag in the key, or cache only unmasked-free fields and mask on read; add a TTL (for example 60 s).

**H2 (high) An approver can approve the fixes gate while a fix round is half done.** `pipeline.js:225,245-252` and `access.js:90-110`. `chooseFixes` marks issues resolved (`resolve_issue`, :245-246) before re-validating (:249) and saving files and choices (:250-251), and it checks the gate only once at the start (:225). `decideGate` does not take the run lease, so an approval landing in that window sees no open errors and is accepted for files that were not re-validated; the round then overwrites `fixed_files` after approval. Fix: `decideGate` must refuse (409) while a live lease exists for the run, or take the lease; re-check the gate just before `setDetail`; mark issues resolved only after re-validation.

**H3 (medium) `decideGate` and `rewind` can interleave.** `access.js:91`. The run row is read without `for update`, while `rewind` locks it (`pipeline.js:287`). An approval read at stage X can be inserted after a rewind commits, leaving an `approved` row for a gate that was just revoked. Fix: `select ... for update` in `decideGate` (or take the lease as in H2).

**H4 (medium) Submit approval can name a zip the approver did not see.** `access.js:99-101`. `expected_sha256` is optional; the API accepts approvals without it and pins whatever zip is current. Fix: require `expected_sha256` for the submit gate on approve.

**H5 (medium) App role can raise its own privileges and undo revocations.** `db/migrations/002_app_role.sql:5-6` grants table-wide update and delete on `app_user` (so it can change `role`, clear `disabled_at`, delete users); `009:58` (`grant update (disabled_at)`) adds nothing; `009:55` grants update on every `app_session` column (so `revoked_at`, `expires_at` can be reset). Approvals and audit were made append-only for the same reason. Fix: revoke update/delete on `app_user` and grant update only on the columns needed; grant `update (revoked_at, revoked_by)` on `app_session`; role changes and re-enable through a function that audits.

**H6 (medium) Rewind accepts a run whose Oracle load failed.** `pipeline.js:290`, `oracle-hcm-mcp/src/tools.js:63,72`. The guard treats submission status `failed` as "nothing reached Oracle", but the poll stores Oracle's own terminal state in the same column, so a load that ran and failed (possibly with records loaded) passes the guard; a new submit later can duplicate records. Fix: record "failed before upload" separately (for example `failed_at_upload`) or refuse when `request_id` is set.

**H7 (medium) Lease holder can lose the lease without knowing.** `pipeline.js:31`. Heartbeat errors are swallowed and the update result is not checked; if the update fails or matches no row (taken over), the holder keeps working while another instance starts the same run. There is no fencing check before writes and no audit row on takeover (monitoring gap). Fix: count failed or zero-row renewals and abort the step; verify the holder before the final writes; write `run.lease_taken_over` when the on-conflict branch replaces an expired holder.

**H8 (medium) Copilot mapping edits bypass the lease.** `context.js:41`, `pipeline.js:138`. The copilot's store tools call `save_mappings` directly, not through `pipeline.saveMappings`, so they take no lease and skip the "mapping approved" pre-check (the database freeze still applies). A copilot edit can race the `map` handler's proposal, which saves with `replace: true`, and be silently lost. Fix: route copilot mapping edits through the pipeline (lease and gate check) or make the proposal refuse when edits exist.

**H9 (medium) `mapping.edited` audit is written after the edit, not with it.** `pipeline.js:257-259`. Two separate tool calls; if the second fails or the process stops between them, the mapping changed with no `mapping.edited` row and the four-eyes trigger (`009:72-74`) lets that person approve. Fix: write the audit row in the same transaction as the save (store tool does it itself), or have the trigger also match `tool.save_mappings` by the user.

**H10 (low) `oracleOf` can start two children.** `context.js:21-22`. Two requests that both see `alive === false` each create a new child; the first is overwritten and never closed. Fix: store the pending promise before awaiting and compare before replacing; close the displaced child.

**H11 (low) `scope_frozen` also fires on cascade deletes.** `009:83-93`. Deleting a run (retention, tenant removal) cascades to `object_scope`; if the run's approval rows still exist the trigger raises, depending on cascade order. Fix: skip the check when `pg_trigger_depth() > 1` or when the run row is gone.

**H12 (low) No index for audit lookups by target.** `001:286` has only (tenant_id, id). The four-eyes trigger (`009:72`) and `activity` (`pipeline.js:201-204`) filter by `target`, so each approval and activity read scans the tenant's audit rows. Fix: index (tenant_id, target, id).

**H13 (low) Sign-in is not audited.** `access.js:45-51`. `createSession` and the CLI `token` command write no audit row, so session creation cannot be alerted on or reviewed. Fix: audit `session.created` (actor and expiry).

**H14 (low) Admin can lock the tenant out.** `access.js:69-79`. `revokeUser` allows an admin to disable themselves or the last admin, and nothing re-enables a user. Fix: refuse disabling the last enabled admin; add an audited `enable`.

**H15 (low) `setScope` stores client JSON in the audit row.** `pipeline.js:274`. `{ objects }` is stored as sent, including extra properties, up to the 1 MiB body limit. Fix: store only `object_name` and `included`.

**H16 (low) Any signed-in request starts the tenant's Oracle child.** `http.js:77`, `context.js:37`. `contextFor` runs for every route (even `/api/me` and sign-out) and spawns the child on first use. Fix: build the context lazily per route.

**H17 (low) Tool error text reaches the browser.** `http.js:83-85`, `toolsets.js:53`. Non-database errors (status 422 or the child's 409) pass their message to the client; text from the Oracle child or file tools can contain paths or pod messages. Fix: return known-safe messages only and log the rest.

**H18 (low) Review cache key is derived from ciphertext, not content.** `pipeline.js:68`. If a fix round writes files (`:239`) but fails before `saveChoices` (`:250`), the key is unchanged and the cache returns findings for the old content (same cause as R10). Fix: include the corrected files' sha256 in the key.

### Review note outcomes (2026-12-11)
| Note | Outcome |
|---|---|
| H1, H18 | Fixed: cache key includes the raw-PII setting, entries expire after 10 minutes, and a fix round or rewind clears the run's entries before any file is written |
| H2, H3 | Fixed: approvals take the run lease (`pipeline.withLease`), so no gate is decided during a fix round or rewind; `decideGate` also locks the run row |
| H4 | Fixed: a submit approval must send `expected_sha256` (400 otherwise); test covers it |
| H5 | Partly fixed (migration 010): the app role may update only `revoked_at`/`revoked_by` on sessions, and a revoked session stays revoked (trigger). Open: `app_user` update grant is broad (role changes need an admin route) |
| H6 | Fixed: no rewind once any submission exists, failed included |
| H7 | Fixed: lease takeovers and lost renewals are audited (`lease.taken_over`, `lease.lost`). Open: no fencing token on writes (gates and triggers still hold) |
| H9 | Fixed: `mapping.edited` is audited before the save |
| H11 | Fixed: `scope_frozen` ignores cascade deletes of a whole run |
| H12 | Fixed: index `audit_log (tenant_id, target)` |
| H13 | Fixed: `session.created` audited |
| H14 | Fixed: an admin cannot disable themselves or the last admin. Open: no re-enable route |
| H15 | Fixed: the scope audit stores only object names (max 80 chars) and flags |
| H8, H10, H16, H17 | Open (next phase): copilot mapping edits outside the lease, duplicate Oracle child on concurrent restart, Oracle child started for every signed-in route, raw non-database error text returned to the browser |
