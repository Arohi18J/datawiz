# TDD 07: Oracle integration (`packages/oracle-hcm-mcp`)

Status: draft (sonnet, 2026-12-11)

Sources: `packages/oracle-hcm-mcp/src/{client,tools,server,mock}.js`, `packages/hdl/src/{dat,zip}.js`, `db/migrations/{001_core,003_hardening,004_security,007_hdl_runs}.sql`, `docs/kb/oracle-hdl.md`, decisions D-001, D-007, D-013.
All line numbers below refer to the files as read on 2026-12-11.

## 1. Purpose and scope

`oracle-hcm-mcp` is the only component that talks to an Oracle HCM pod. It uploads the run's approved HDL zip, starts Import and Load, reports progress per business object, and collects record-level results. It exposes four MCP tools (`server.js`, one server per tenant, bound by `DATAWIZ_TENANT_ID`):

| Tool | Does | Writes DB | Network |
|---|---|---|---|
| `test_connection` | REST `GET dataLoadDataSets?limit=1`; stamps `verified_at` | yes (`verified_at`) | yes |
| `submit_hdl` | gate checks, row insert, upload, create data set | yes | yes |
| `get_status` | polls Oracle, updates `data_set_submission` and `bo_status`, returns per-object progress | yes | yes |
| `get_results` | polls, collects record results once, returns counts and (masked) records | yes | yes |

Per D-001, MCP is the tool boundary; REST and SOAP are interchangeable transports behind it. REST `dataLoadDataSets` is primary. SOAP (UCM `CHECKIN_UNIVERSAL` plus `HCMDataLoader`) is the fallback when the REST resource is missing or not permitted. Nothing outside this package calls Oracle.

Out of scope: building the HDL files (TDD for the HDL writer), the approval UI, and the orchestrator's decision to submit.

## 2. Credentials and connection

| Rule | Where enforced |
|---|---|
| Credentials are entered by a person into the vault and stored via `dw.set_oracle_connection` (write-only for the app). Claude never types or stores passwords (D-007). | `004_security.sql:33-44` |
| `datawiz_app` can select only non-secret columns of `dw.oracle_connection` (`pod_url, environment, auth_type, release, verified_at, updated_at`). | `004_security.sql:30-31` |
| `datawiz_oracle` (used only by this MCP) can select the whole row and update only `release, verified_at`. It cannot read legacy data or memory (D-013). | `004_security.sql:50` |
| `username_enc` and `secret_enc` are decrypted per call with the tenant DEK (`t.dec('oracle_connection.username' / '.secret')`). Only `auth_type = 'basic'` is supported; `oauth_jwt` throws. | `tools.js:26-34` |
| The Basic header lives in a private field (`#auth`) of `OracleClient`. It is not on the object's enumerable properties, in errors, audit rows, or tool results. | `client.js:31,35` |
| Missing username or secret throws "a person must enter them in setup". | `client.js:33` |
| DB check: `pod_url ~ '^https://'`. Client check: a real pod must be `https:`, and the URL is reduced to its origin. | `001_core.sql:43`, `client.js:26-27` |
| Mock-pod rule: a pod host ending in `.invalid` (reserved, never resolves) is redirected to `DATAWIZ_ORACLE_MOCK_URL`, which must match `^http://(127.0.0.1|localhost):<port>$`, else error. | `client.js:19-28` |
| Errors carry only method, path without query, and a fixed phrase per status (401, 403, 404) or `HTTP <n>`. Network errors say "timeout" or "network error" without the underlying message. The response body is dropped. | `client.js:47,53-54` |

Pod URL host is not allow-listed: a tenant admin can point Basic credentials at any https host (see review notes).

## 3. REST flow (primary)

Base path `REST = /hcmRestApi/resources/11.13.18.05/dataLoadDataSets`. All calls use Basic auth. Action POSTs use content type `application/vnd.oracle.adf.action+json`; everything else `application/json` (`client.js:57`).

| Step | Request | Fields read from the response | Notes |
|---|---|---|---|
| ping | `GET REST?limit=1` | none | used by `test_connection` |
| uploadFile | `POST REST/action/uploadFile` `{ content: base64(zip), fileName }` | `result` as a string, or `result.ContentId` / `result.contentId` | throws if none (`client.js:63-68`) |
| createFileDataSet | `POST REST/action/createFileDataSet` `{ contentId, fileAction: 'IMPORT_AND_LOAD' }` | `result.RequestId` / `result.requestId`, or a non-object `result` | request id is the data set id (`client.js:69-74`) |
| status (data set) | `GET REST/{requestId}` | `DataSetStatusCode`, `ImportPercentageComplete`, `LoadPercentageComplete` | |
| status (objects) | `GET REST/{requestId}/child/businessObjects?limit=500` | per item: `DataSetBusObjId`, `BusinessObjectDiscriminator`, `FileName`, `LoadTotalCount` (else `ImportTotalCount`), `ImportSuccessCount`, `LoadSuccessCount`, `LoadErrorCount` + `ImportErrorCount` | `failed` = load errors + import errors |
| messages | `GET REST/{requestId}/child/businessObjects/{boId}/child/messages?limit=500&offset=n` | `SourceSystemId`, `MessageTypeCode`, `MessageText`, `FileLine`; `hasMore` | pages of 500 until `hasMore` is false or 100000 messages |

State mapping (`restState`, `client.js:139-149`), written to `data_set_submission.status`:

| `DataSetStatusCode` | Condition | DataWiz state |
|---|---|---|
| `ORA_IN_QUEUE` | | `submitted` |
| `ORA_IN_PROGRESS` | `ImportPercentageComplete` < 100 (missing counts as 0) | `importing` |
| `ORA_IN_PROGRESS` | import 100 | `loading` |
| `ORA_SUCCESS` | | `completed` |
| `ORA_WARNING` | | `completed_with_errors` |
| `ORA_ERROR` | some object has `loaded > 0` | `completed_with_errors` |
| `ORA_ERROR` | nothing loaded | `failed` |
| `ORA_STOPPED` | | `stopped` |
| anything else | | `importing` (never terminal) |

Terminal states are `completed`, `completed_with_errors`, `failed`, `stopped` (`tools.js:11`).

## 4. SOAP flow (fallback)

SOAP 1.1 envelope, `text/xml`, parsed with `fast-xml-parser` (`removeNSPrefix`, `parseTagValue: false`). A `Fault` in the body throws `OracleError('<action>: <faultstring>')`.

| Step | Endpoint, action | Request | Response read |
|---|---|---|---|
| upload | `POST /idcws/GenericSoapPort`, `urn:GenericSoap/GenericSoapOperation` | `GenericRequest` (ns `http://www.oracle.com/UCM`, `webKey="cs"`), service `CHECKIN_UNIVERSAL`; fields `dDocTitle`=file name, `dDocType`=`Document`, `dSecurityGroup`=`FAFusionImportExport`, `dDocAccount`=`hcm$/dataloader$/import$`; file `primaryFile` with base64 contents | `GenericResponse/Service/Document/Field[@name=dDocName]` is the content id |
| createDataSet | `POST /hcmService/HCMDataLoader`, `importAndLoadData` | ns `.../dataLoaderIntegrationService/types/`; `ContentId`, empty `Parameters` | `importAndLoadDataResponse/result` is the process id |
| status | same endpoint, `getDataSetStatus` | `Parameters = ProcessId=<id>` | `getDataSetStatusResponse/result` is an escaped XML string, parsed again: `DATA_SET_STATUS/DATA_SET/{STATUS, BUSINESS_OBJECT[]{NAME, DATA_FILE_NAME, IMPORT{TOTAL,SUCCESS,ERROR}, LOAD{...}}}` |
| messages | none | `[]` always (counts only) | line messages are "not wired yet" (`client.js:133`) |

Objects from SOAP have `id: null`, and `import_pct`/`load_pct` are null.

State mapping (`soapState`, `client.js:150-161`):

| `STATUS` | Condition | DataWiz state |
|---|---|---|
| `NOT_STARTED` | | `submitted` |
| `IN_PROGRESS` | some object with `total > 0` has `imported >= total` | `loading` |
| `IN_PROGRESS` | otherwise | `importing` |
| `COMPLETED` | | `completed` |
| `COMPLETED_WITH_ERRORS`, `ORA_WARNING` | some object `loaded > 0` | `completed_with_errors` |
| `COMPLETED_WITH_ERRORS`, `ORA_WARNING` | nothing loaded | `failed` |
| `CANCELLED`, `STOPPED` | | `stopped` |
| `ERROR`, `FAILED` | | `failed` |
| anything else | | `importing` |

## 5. Fallback and retry rules

Fallback (`client.js:54`): an `OracleError` gets `fallback = true` for HTTP 403, 404, 405, 501. `submit_hdl` switches to SOAP only when the REST **upload** call fails with such an error (`tools.js:120-121`). Any other error ends the attempt. The transport actually used is stored in `data_set_submission.transport` and used by `get_status`/`get_results` afterwards.

Retries (`#req`, `client.js:39-56`):

| Rule | Detail |
|---|---|
| Idempotent calls only | default `idempotent = (method === 'GET')`; SOAP passes `idempotent: true` only for `getDataSetStatus`. Uploads and `createFileDataSet` are never retried automatically. |
| Retried statuses | 429, 502, 503, 504 (flagged `retryable`), plus network errors and timeouts |
| Not retried | 401, 403, 404, 5xx other than 502-504, 4xx other than 429 |
| Backoff | `backoffMs * 2^attempt` with defaults 500 ms, 3 retries: 0.5 s, 1 s, 2 s; no jitter, `Retry-After` ignored |
| Timeout | 120 s per attempt (`AbortSignal.timeout`) |

A failed submission sets `status = 'failed'`, keeps the content id if the upload had worked, and writes an `oracle.submit_failed` audit row (`tools.js:123-127`).

## 6. Submission guarantees

`submit_hdl(run_id)` in order (`tools.js:96-131`):

1. Load the run's current zip (`object_name = '(zip)'`, `superseded_at is null`, latest). None: refuse.
2. Load the latest `submit` approval for the run. Not `approved`: refuse. `artifact_sha256` different from the zip's `sha256`: refuse ("approved zip differs").
3. Idempotent re-call: if a submission with this `approval_id` exists and is not `failed`, return it with `already_submitted: true` and send nothing.
4. Read the zip from the tenant sandbox and recompute SHA-256. A mismatch with the approved hash refuses ("may have been changed").
5. Decrypt credentials, build the client (https/mock rules apply here).
6. In one transaction insert `data_set_submission` (transport `rest`, `zip_sha256`) **before any network call**, one `bo_status` row per `.dat` file (`total` = number of top-level records), and an `oracle.submitting` audit row.
7. Upload, create the data set, then update the row to `submitted` with transport, `content_id`, `request_id`, and audit `oracle.submitted`.

Database backstop: trigger `submission_gate` (`before insert`, function from `007_hdl_runs.sql`) raises `P0001` unless: the latest `submit` approval for the run is `approved` and equals `new.approval_id`; its `artifact_sha256` equals `new.zip_sha256`; a `(zip)` `hdl_file` with that hash exists and is not superseded; and, if the pod environment is `production`, `tenant_settings.allow_production_loads` is true. Because the row is inserted first, a refused submission never reaches the network. The trigger fires on INSERT only.

## 7. Progress tracking

`get_status` calls `poll()` then `progress()`.

`poll` (`tools.js:50-67`): skip Oracle if the latest submission is terminal or has no `request_id`. Otherwise fetch status on the stored transport and, in one transaction, upsert one `bo_status` row per object: `total = greatest(old, new)`, `imported`, `loaded`, `failed`, `phase`. Phase: terminal run is `done`; else `loading` if `loaded + failed > 0`; else `importing` if `imported > 0`; else `queued`. If the run state changed, update `data_set_submission.status` (and `finished_at` when terminal) and audit `oracle.<state>`.

`progress` per object: `remaining = max(0, total - loaded - failed)`, `percent = round((loaded + failed) / total * 100)` (100 when `total` is 0). Overall `percent` sums the same over all objects (0 when no total). The result also has `submission_id`, `transport`, `request_id`, `status`, `finished` (terminal), and the object list. The caller polls until `finished`.

`total` is the count of top-level records in our own `.dat` (from `readDat`), kept as a floor so Oracle reporting 0 early does not make progress jump.

## 8. Results

`get_results` returns `{ finished: false }` until terminal. Once terminal it runs `collect()` exactly once per submission (guarded by an `oracle.results_collected` audit row, `tools.js:170`), then reads from the DB.

`collect` (`tools.js:169-196`):
- Re-reads the zip that was submitted (by `run_id` + `zip_sha256`), verifies its hash, parses every `.dat` with `readDat`.
- For each object found in Oracle's status by name (`o.name === d.object`): if the object has an id (REST), page all messages. Messages whose type is present and not `ERROR`-like are skipped. The failing key is `d.rootOf.get(message.SourceSystemId) ?? SourceSystemId`, i.e. the top-level record that the failing line (possibly a child component such as PersonName) belongs to. Several messages for one record are joined with ` | `.
- Safety rule: if fewer failing records were identified than Oracle's failed count (`failed.size < o.failed`), no record rows are written for that object (counts only). This is what happens for all SOAP failures, since SOAP has no messages.
- Otherwise every root key becomes a `record_result` row: `failed` with its message, or `loaded`.
- Messages are encrypted with the tenant DEK under context `record_result.message:<submission_id>` before insert (`message_enc`).

`get_results` output: per-object `total, loaded, failed, record_detail` (true if any record rows exist), and records `{ object, key, status, message }`, filtered by `object_name` and `status` (`failed` or `loaded`), `limit` 1-500 (default 100), `offset`. Messages are decrypted on read and, unless `tenant_settings.allow_raw_pii_to_llm` is true, passed through `maskMessage` (`tools.js:15`): quoted text becomes `"…"`, digit runs of 6 or more become `#…`, e-mail addresses become `…@…`. Unquoted personal values such as bare names are not masked.

`readDat` (`packages/hdl/src/dat.js`): `object` is the first `METADATA` component; `roots` are the `SourceSystemId`s of `MERGE`/`DELETE` lines of that component; for child lines, the parent is taken from the first column ending in `(SourceSystemId)` and `rootOf` maps the child id to its parent's root. `lines` gives the line number per record. `unzip` (`zip.js`) reads standard stored/deflated zips, caps each entry at 512 MiB, and verifies size and CRC32.

## 9. Mock Oracle (`mock.js`)

`startMockOracle(opts)` is an HTTP server on `127.0.0.1` (random port) used by tests and demos with a pod URL on a `.invalid` host. Options: `username`/`password` (defaults `mock_user`/`mock_pass`; wrong Basic header gives 401), `failKeys`, `restDisabled`, `stepsPerPhase`. It returns `{ url, state, close }`; `state.calls` records `METHOD path`.

| Simulates | Detail |
|---|---|
| REST | ping, `uploadFile` (stores the zip, returns `{ result: { ContentId } }`), `createFileDataSet`, data set GET, `businessObjects`, `messages` with paging |
| SOAP | UCM check-in (rejects a wrong security group or account with a fault, status 400), `importAndLoadData`, `getDataSetStatus` (status XML escaped inside `result`) |
| Load | unzips the upload, one object per `.dat`, `total` = top-level roots. Each status GET advances one step per `stepsPerPhase` polls: queued, importing, loading, done. Half-way counts during importing/loading |
| `failKeys` | `{ Worker: { E1005: 'message' } }` fails those root ids; at the end it emits `ORA_ERROR` messages with `SourceSystemId` and `FileLine`, `LoadErrorCount`, and REST code `ORA_ERROR` (SOAP `COMPLETED_WITH_ERRORS`) |
| `restDisabled` | every `/dataLoadDataSets` path returns 404, which drives the SOAP fallback |

The mock only emits messages with `SourceSystemId` of the failing root, so it cannot exercise child-component message ids. Its field names are our reading of Oracle's documentation, not captured from a pod.

## 10. Verify against a real pod (checklist)

- [ ] `uploadFile` response shape: is the content id `result`, `result.ContentId`, or something else (for example `UCMFA...` in `result.ContentId` or a bare string)? Maximum accepted payload size and behaviour above it (413?).
- [ ] `createFileDataSet` request body: is `fileAction: 'IMPORT_AND_LOAD'` valid, and are further fields needed (`parameters`, file encoding)? Response key for the request id (`RequestId`?).
- [ ] 25A+ privilege `HRC_CREATE_FILE_DATA_SET_USING_REST_PRIV` on the integration user: which call fails without it (upload or create) and with which status.
- [ ] Data set fields: `DataSetStatusCode` values (`ORA_IN_QUEUE`, `ORA_IN_PROGRESS`, `ORA_SUCCESS`, `ORA_WARNING`, `ORA_ERROR`, `ORA_STOPPED`) and whether others exist; `ImportPercentageComplete`, `LoadPercentageComplete` names.
- [ ] Child resource names: `child/businessObjects` and `child/messages`; business object fields `DataSetBusObjId`, `BusinessObjectDiscriminator` (does it equal the first METADATA name, for example `Worker`, or is it a longer name?), `FileName`, `LoadTotalCount`, `ImportTotalCount`, `ImportSuccessCount`, `LoadSuccessCount`, `LoadErrorCount`, `ImportErrorCount`.
- [ ] Do the counts count top-level records, or every component line (for example PersonName rows)? Our `total` and `percent` assume top-level records.
- [ ] Message fields: `SourceSystemId`, `MessageTypeCode`, `MessageText`, `FileLine`; whether messages sit under the business object or under a component/line child; which message types exist (`ERROR`, `WARNING`, `INFO`); whether `SourceSystemId` is the line's own id for child components.
- [ ] Whether messages at the import stage (file-level, no source id) exist and how to surface them.
- [ ] SOAP: UCM endpoint path (`/idcws/GenericSoapPort`), `webKey`, SOAPAction value, `dDocName` location in the response (Field vs ResultSet), security group and account strings.
- [ ] SOAP: `HCMDataLoader` path (`/hcmService/HCMDataLoader`; varies by release), namespace `.../dataLoaderIntegrationService/types/`, `importAndLoadData` parameter names (`ContentId`, `Parameters` format), return value (process id vs request id), `getDataSetStatus` parameter format (`ProcessId=...`) and the XML shape of its `result` (`DATA_SET_STATUS/DATA_SET/BUSINESS_OBJECT`) and status strings.
- [ ] SOAP fault HTTP status (expected 500) and how to read it (see review note 4).
- [ ] How to get line-level messages on the SOAP path (error report file from UCM, or a BI report).
- [ ] REST resource version `11.13.18.05` exists on the target pod (D-007 TEST pod) and the `release` column should be filled from it.
- [ ] Rate limits and the `Retry-After` header on 429/503.
- [ ] Does Oracle accept our zip (deflate, fixed 2020 timestamp, entry names restricted to `[A-Za-z0-9_.-]`)?

## 11. Review notes (bugs and risks, with file:line)

Ordered by severity.

1. **Records recorded as `loaded` that Oracle never reported (data-integrity bug).** `tools.js:178,185,187-188`. If the object is missing from Oracle's status (`o` undefined), or the data set is `failed`/`stopped` with zero error counts, `failedCount = 0` and `failed.size (0) < 0` is false, so every root is written as `loaded`. The code comment says "counts add up" but `o.loaded` is never compared with `roots.length - failed`. Fix: require `o` to exist and `o.loaded + failedCount === d.roots.length`, and do not mark anything `loaded` when the run state is `failed` or `stopped`.
2. **No fallback when the REST resource fails after upload.** `tools.js:120-122`. Fallback is decided only on the upload call. If `uploadFile` works but `createFileDataSet` returns 403/404 (the 25A privilege may affect only that call), the submission is marked `failed` and a retry repeats the same failure. A REST content id is also not valid for SOAP, so the fallback would need a fresh SOAP upload.
3. **413 and other "large zip" errors do not fall back.** `client.js:54`. D-001 says SOAP is for large zips, but the fallback list is 403/404/405/501 only; a 413 or 400 on a big base64 body is a hard failure.
4. **SOAP faults are never read on real pods.** `client.js:53-54` vs `100`. SOAP faults normally arrive as HTTP 500; `#req` throws `HTTP 500` first, so `faultstring` (line 100) is only reachable on HTTP 200. The mock also sends faults with 500 and 400, so tests cannot show it. More generally the response body is always dropped (line 53), so Oracle's own error title/detail is lost and 400s are hard to diagnose.
5. **Double submit race.** `tools.js:103-113`. The "already submitted" check and the insert are separate transactions and `data_set_submission` has no unique constraint on `approval_id` (`001_core.sql:234-247`). Two concurrent `submit_hdl` calls can both pass and both upload. Add a partial unique index on `approval_id where status <> 'failed'` and handle the conflict.
6. **Stuck `uploading` rows.** `tools.js:103,106,52`. If the process dies between the insert (line 112) and the final update (line 128), the row stays `uploading` with no `request_id`. A re-call returns `already_submitted` with a null request id and `poll` skips it forever; no recovery path exists.
7. **Ambiguous failure then resubmit.** `tools.js:103,123-127`. A network error after Oracle accepted `createFileDataSet` marks the row `failed`; the idempotency check ignores `failed`, so a re-call creates a second data set from the same approval. HDL MERGE is mostly idempotent, but this can double-load non-idempotent objects and should be a conscious choice (or require a person to confirm).
8. **Duplicate `collect` rows under concurrency.** `tools.js:170,190-195`. The `results_collected` check and the inserts are not atomic and `record_result` has no unique key on `(submission_id, object_name, source_key)` (`001_core.sql:262-272`). Two concurrent `get_results` calls can insert every record twice.
9. **`bo_status` name mismatch can double the totals.** `tools.js:114` inserts by the first METADATA name; `tools.js:57` upserts by Oracle's `BusinessObjectDiscriminator`. If these differ in name or case, there are two rows per object and `progress` sums both, so the percentage is wrong and never reaches 100. Related: `total = greatest(...)` (line 58) hides a unit mismatch between top-level records and Oracle's counts.
10. **`readDat` edge cases** (`dat.js`). (a) Line 29: `roots.push(ssid)` per line, so repeated MERGEs of the same top-level id (date-effective rows) or `DELETE` lines inflate `total` and create duplicate `record_result` keys. (b) Line 31: the parent is the first column ending in `(SourceSystemId)`; a child with another reference column before its parent column (for example `JobId(SourceSystemId)`, `ManagerId(SourceSystemId)`) takes the wrong parent, and line 33 then falls back to that id as the root. (c) Line 35: `rootOf` is keyed by `SourceSystemId` alone, but ids are only unique per component in HDL, so equal ids in two components collide. (d) An empty `.dat` gives `object = null`, which fails the `not null` insert at `tools.js:114`.
11. **State handling.** `client.js:147,158`: unknown status codes map to `importing`, so a code we do not know leaves the run polling forever; and `ORA_IN_PROGRESS` without `ImportPercentageComplete` stays `importing` (line 142). `restState` maps `ORA_WARNING` to `completed_with_errors` regardless of counts, while `soapState` maps the same case to `failed` when nothing loaded (lines 144 vs 155): the two transports disagree. `poll` also never checks that a state change is forward (`tools.js:61`).
12. **Unbounded and unpaged reads.** `client.js:77` fetches business objects with `limit=500` and ignores `hasMore`. `tools.js:172-173` assumes the zip row exists (a purged file gives a TypeError). `client.js:49` calls `res.text()` outside the try, so a body read failure escapes as a raw error rather than an `OracleError`.
13. **Retry and timeout posture.** `client.js:46,52`: backoff is 0.5-2 s with no jitter and ignores `Retry-After`; worst-case a single `get_status` call blocks for about 8 minutes (4 attempts x 120 s). `JSON.parse` of a non-JSON body (line 57) throws a `SyntaxError` that may echo part of the response to the LLM.
14. **Mock and SSRF exposure.** `client.js:19-28`: the pod URL host is not allow-listed (an admin can send Basic credentials to any https host, including internal addresses), and a `.invalid` pod is accepted for `environment = 'production'` whenever `DATAWIZ_ORACLE_MOCK_URL` is set; production should refuse mock pods. Fetch also follows redirects with the default policy.
15. **Trigger and grants.** `003_hardening.sql:35`, `004_security.sql:52`: the gate fires on INSERT only, while `datawiz_oracle` can UPDATE every column (including `zip_sha256`, `approval_id`) of `data_set_submission`. Restrict updates to the status columns, or add an UPDATE trigger that freezes the identity columns.
16. **Masking is quote-based.** `tools.js:15`: bare names or addresses in messages are not masked. `server.js:14`: `get_status`, `get_results`, and `test_connection` are marked `readOnlyHint` though they write to the DB (and `get_results` triggers `collect`).
17. **Diagnostics lost on fallback.** `tools.js:121`: when REST upload falls back and SOAP also fails, only the SOAP error is audited; the original REST status is lost.
