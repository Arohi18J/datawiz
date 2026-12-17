# Running DataWiz on a new computer

DataWiz runs on Windows, macOS and Linux. It needs two programs, then six commands.

## 1. Install what DataWiz needs

| Needs | Version | Why |
|---|---|---|
| **Node.js** | 18.14 or newer (tested on 18.14) | Runs DataWiz. Includes `npm`. |
| **PostgreSQL** with **pgvector** | 16 | DataWiz's database. pgvector stores mapping memory. |

Install Node.js from nodejs.org.

For PostgreSQL 16 with pgvector, pick **one** of these:

- **Conda (any system; what DataWiz was built with).** This puts `pg_ctl` on PATH, and DataWiz runs its own private database on port 5433:
  ```
  conda create -n datawiz-pg -c conda-forge postgresql=16 pgvector
  conda activate datawiz-pg
  ```
- **Docker.** Run `docker run -d --name datawiz-pg -p 5433:5432 -e POSTGRES_PASSWORD=<choose one> pgvector/pgvector:pg16`, then use the "own server" route in step 3.
- **A Postgres 16 server you already have.** Add pgvector (`apt install postgresql-16-pgvector`, `brew install pgvector`, or the pgvector installer for Windows), then use the "own server" route in step 3.

## 2. Unpack and install the packages

```
cd DataWiz
npm ci
```

`npm ci` installs exactly the versions in `package-lock.json`. No other package installs are needed.

## 3. Make this computer's settings

This writes `.env.local` with **new** passwords and keys made on this computer. They are never copied from the old computer.

- **DataWiz runs its own database** (the Conda route):
  ```
  npm run bootstrap
  npm run db:init
  ```
  If `pg_ctl` isn't on PATH, add `--pg-bin <folder holding pg_ctl>` to `npm run bootstrap`.
- **Your own server** (the Docker or existing-server route):
  ```
  npm run bootstrap -- --external --port 5433 --superuser postgres --superuser-password <its password>
  ```

Keep `.env.local` private. `DATAWIZ_DEV_KEK` protects every organisation's data keys and Oracle credentials, so back it up together with the database.

## 4. Create the database tables

```
npm run db:start
npm run db:migrate
```

This creates the `datawiz` database, its two login roles (`datawiz_app` and `datawiz_oracle`, with row-level security), and every table.

## 5. Create your organisation and admin

```
npm run setup
```

It asks for an organisation name, your name and your email. It prints a sign-in token, plus a `DATAWIZ_LOCAL_SIGNIN=...` line. Add that line to `.env.local` for one-click sign-in on this computer only.

## 6. Start

```
npm start
```

Open http://127.0.0.1:8787.

- `npm start` also starts the database each time.
- Press Ctrl+C to stop DataWiz.
- Run `npm run db:stop` to stop the database.

## After the first start

- **Oracle.** Open **Settings** and enter the pod URL, the environment (Test) and the integration user's credentials. Credentials are encrypted with this computer's key, so they are not carried over from the old computer. Pods outside `*.oraclecloud.com` must be listed in `DATAWIZ_ORACLE_HOSTS`.
- **Copilot chat (Claude).** It uses the model `claude-opus-5-5` with adaptive thinking, at medium effort. If a request is refused, it falls back to another model automatically. To use it, sign in once with `ant auth login`, or add `ANTHROPIC_API_KEY=...` to `.env.local`. Everything else in DataWiz works without it.
- **Embeddings.** These are made offline by default, and no data leaves the computer. For voyage-3, set `DATAWIZ_EMBEDDINGS=voyage` and `VOYAGE_API_KEY`.
- **Your files.** Migrations, uploaded HR files and Oracle results from the old computer are **not** in this zip. Upload the files again on the new computer.

## Check that everything works

```
npm test
```

All 9 suites should pass. The tests need the database to be running (step 4).
