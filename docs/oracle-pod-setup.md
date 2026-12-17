# Connecting DataWiz to the Oracle HCM TEST pod

This guide takes you from nothing to a passing connection test. Part A happens in Oracle and needs someone with the
IT Security Manager role on the pod. Part B happens on this machine, in your own terminal.

**Never paste a password into a chat, a ticket, an email or a file.** You type it once, into the password field
in DataWiz's Settings screen (step B3). DataWiz stores it encrypted with your organisation's key, and only the `oracle-hcm-mcp` process can read it.
Do not use a personal account: use the dedicated integration user created in Part A.

The pod is the TEST environment named in decision D-007 (`https://deloitteindia-iadtgs-test.fa.ocs.oraclecloud.com`).

---

## Part A: in Oracle (IT Security Manager)

### A1. Create the integration user
1. Sign in to the pod as an IT Security Manager, then open **Navigator → Tools → Security Console → Users → Add User Account**.
2. Fill in:
   - **User name:** something that says what it is, for example `DATAWIZ_HDL_INT`.
   - **Associated person:** none, if your pod allows that. Otherwise follow your pod's policy for integration users.
   - **Email:** a team mailbox, not a person's.
3. Set a strong password and save it in your team's password manager.

### A2. Give it the roles it needs
DataWiz uploads HDL zip files, starts the load and reads the status and record-level messages. It needs:

| What | Role or privilege (check the exact names in your pod) | Why |
|---|---|---|
| Load HDL files | Job role **Human Capital Management Integration Specialist** (`ORA_HRC_HUMAN_CAPITAL_MANAGEMENT_INTEGRATION_SPECIALIST_JOB`), or a copy of it | Import and load data sets, read their status |
| Start a load through REST | Privilege **HRC_CREATE_FILE_DATA_SET_USING_REST_PRIV** ("Create File Data Set Using REST") | Needed from release 25A for `createFileDataSet`. If the job role lacks it, add it to a custom copy of the role |
| See the records being loaded | **Data access** for the integration specialist role over the business units and legal employers you will load (Security Console → Manage Data Access for Users), or a role with *View All* security profiles | Without it, loads can fail with "no data access" or return incomplete results |
| SOAP fallback (optional) | Access to the UCM account `hcm$/dataloader$/import$` (normally included with the integration specialist role) | Only used if REST is not available on the pod |

Recommended: copy the job role to a custom role such as *DataWiz HDL Integration*, add the REST privilege, and assign
that custom role. Role and privilege names change between releases, so search for them in the Security Console instead of
assuming them.

After changing roles, ask your administrator whether the pod needs the scheduled process **Import User and Role
Application Security Data**, or a short wait, before the change takes effect.

### A3. Sign in once as the integration user
Oracle usually forces a password change at first sign-in, and REST calls are refused until that is done. Sign in once in a
private browser window as `DATAWIZ_HDL_INT`, change the password if asked, then sign out. Save the final password in the
password manager.

---

## Part B: in DataWiz (no command line after the first step)

The database must be running: check with `npm run db:status`, and start it with `npm run db:start` if it is down.

### B1. One-time setup
```powershell
npm run setup
```
It asks for your organisation name, your name and your work email. It then prints a sign-in token and the folder for your legacy files.

### B2. Start DataWiz and sign in
```powershell
npm run api
```
Open `http://127.0.0.1:8787` and paste the token from B1.

### B3. Connect Oracle: Settings → Oracle HCM connection
1. Enter the **Pod URL** `https://deloitteindia-iadtgs-test.fa.ocs.oraclecloud.com`, with Environment **Test**.
2. Enter the **integration user name** and **password** from Part A, then press **Save connection**.
   - The password is encrypted by the Oracle connector, the only part of DataWiz that can read it. It is never shown again, never sent to the copilot, never written to the audit log, and only ever sent to this pod.
   - If you change the pod address later, you must enter the password again.
3. Press **Test connection**. This makes one read-only call to the pod. Success shows "Connected to …".

### B4. Add your colleagues: Settings → People
Add each person with a role: Consultant prepares runs, Approver approves gates, Viewer is read-only, Admin manages settings.
Press **Sign-in token** to give a person a token; it works for 8 hours. **End sessions** signs a person out, and
**Disable** blocks them. With the four-eyes rule, add at least two approvers.

### B5. Start a migration
Put the legacy files in a folder under the path shown on the Runs page (B1 created `legacy` for you). Pick that folder and press **Start run**.

The command-line equivalents (`npm run dw -- oracle-connect`, `oracle-test`, `add-user`, `token`) still work if you prefer them.

---

## If the test fails

| Message | Likely cause | What to do |
|---|---|---|
| `the pod refused the credentials` (401) | Wrong user name or password, the first-sign-in change was not done (A3), or the password expired | Sign in once in a browser as the integration user, then save the password again and press Test connection |
| 403 / `not authorized` | A role or privilege is missing (A2), usually the REST privilege | Add the privilege to the custom role, wait for security data to refresh, then retest |
| 404 on `dataLoadDataSets` | The pod's REST path or version differs from what DataWiz expects | Tell me the pod's release (Settings and Actions → About). I will check the paths. Nothing needs to change on your side |
| `is not an Oracle Cloud host` | The address is a custom (vanity) domain | Add the host to `DATAWIZ_ORACLE_HOSTS` in `.env.local`, then save the connection again |
| Timeout | Network, VPN or proxy | Check that this machine can open the pod in a browser |

---

## What happens after the test passes

1. **Check field names against the pod (read-only).** DataWiz's HDL catalog and component names come from Oracle
   documentation and have not been checked against this pod yet (TDD 07 §10, D-017). I will read the pod's
   business-object definitions and correct any differences.
2. **A first small load, only when you say so.** One or two test records (for example a Location and a Grade) through every
   gate, so we see the real status and error formats. This writes data into the TEST pod, so it happens only after your
   explicit go-ahead, and production loads stay blocked unless an admin turns on `allow_production_loads`.
