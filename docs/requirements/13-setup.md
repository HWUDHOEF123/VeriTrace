# 13 · Environment & Setup

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)
>
> Index: [README](README.md) · Depends on: [07](07-architecture.md), [12](12-delivery-and-risks.md)

Start from a branch that contains the v2 application. Use the bootstrap and CLI entry points below. Keep provider keys and Neo4j credentials in ignored local `.env` files.

## Requirements

* **Python ≥ 3.11.** `backend/requirements.in` lists the top-level dependencies, and `backend/requirements.txt` is the uv-compiled lock.
  * `graphiti-core==0.31.2` is pinned exactly.
  * Its transitive stack is constrained to the versions Graphiti v0.31.2 was tested with: `openai<3`, `httpx[socks] 0.28.x`, `neo4j<7`.
  * Graphiti imports `httpx` but does not declare it, and openai 3.x no longer provides it.
  * The `[socks]` extra is needed because httpx honours `ALL_PROXY=socks5://…` from the environment.
* **Node.js `^20.19.0 || ^22.12.0 || ^24.0.0`, pnpm `>=10.26.0`.** On Node 20, use pnpm 10.26+ in the 10.x series or native pnpm 12. The JavaScript pnpm 11 CLI requires Node.js 22.13 or newer.
* **Neo4j ≥ 5.26 Community**, installed natively with Homebrew (or the vendor's Linux package for a [shared deployment](#shared-deployment)), using Cypher 5 compatibility. No Docker or plugins are required.
  * Check the installed kernel in `check_env.py`. Keep a separate 5.26 Community instance for the minimum-version gate if Homebrew installs a newer kernel.
  * Bind Neo4j to `127.0.0.1`.
* **An OpenAI-compatible LLM endpoint.** The default is DeepSeek, with model ID `deepseek-flash`. The F6 agent needs chat completions with tool calling (`tools`).
* **An OpenAI-compatible cloud embedding service** serving a multilingual model. The default is Alibaba Bailian `qwen3.7-text-embedding` (native 1024 dimensions).
  * Use the OpenAI-compatible path: `https://dashscope.aliyuncs.com/compatible-mode/v1`, or your workspace host followed by `/compatible-mode/v1`.
  * Entity names and relation/source text sent for embeddings go to this provider. Writable case settings show the configured embedding model ID.
* **Proxies.** HTTP and SOCKS proxies set in the environment (`HTTP(S)_PROXY`, `ALL_PROXY`) are honoured, and `NO_PROXY` should include `127.0.0.1` and `localhost` so that Neo4j and the API stay direct.
* **Licenses.** VeriTrace is released under the MIT License (`LICENSE` at the repository root). Third-party runtime dependencies must allow distributing VeriTrace under MIT: permissive licenses, or weak-copyleft libraries (LGPL, EPL) used unmodified and shipped as separate files, each listed in `THIRD_PARTY_NOTICES.md`. Strong copyleft (GPL-only, AGPL) is not allowed.
* **Version.** The project has one version number. `__version__` in `backend/app/__init__.py`, `version` in `frontend/package.json` and the current revision in the [revision history](README.md#revision-history) stay equal. `GET /health` reports it as `version`.

## Repository layout

```text
backend/app/        agent/ api/ graph/ intake/ review/ snapshot/
                    auth.py · config.py · main.py · v2_main.py · neo4j_store.py · v2_store.py · providers.py · v2_schemas.py
backend/scripts/    api_auth.py · bootstrap_worktree.sh · check_env.py · create_user.py · drop_source.py · export_fixture.py · seed_case.py · serve.py
backend/requirements.in · requirements.txt · .env.example
frontend/src/       analysis/ (AI 分析 panel) · api/ (hand-maintained contracts) · auth/ · canvas/ · engine/ · i18n/zh-CN/ · inspector/ · store/ · timeline/
fixtures/           nvidia/ (active v2 bundle) · corpus/ (domain source sets and manifests, including rainy_manor/) · verify_fixtures.py
docs/               assets/ · requirements/ (English canonical) · requirements(cn).md
```

## `backend/.env`

Copy it from `backend/.env.example`. The file is git-ignored.

```ini
APP_MODE=live                          # live | fixture
API_HOST=127.0.0.1
API_PORT=8000                          # linked worktrees: set in .env.local by bootstrap_worktree.sh
FRONTEND_PORT=5173
AUTH_REQUIRED=true                     # live sign-in and private ownership; fixture mode ignores this setting
AUTH_COOKIE_SECURE=false               # loopback HTTP; use true for HTTPS
# AUTH_TRUSTED_ORIGIN=https://investigation.example.com
# AUTH_SESSION_TTL_SECONDS=604800      # default 7 days; max 2592000 (30 days)
# AUTH_REGISTRATION=open               # open (default, local use only) | limited | invite | closed (accounts only via scripts/create_user.py)
# AUTH_INVITE_CODE=                    # required when AUTH_REGISTRATION=invite
# AUTH_TRUST_PROXY_HEADERS=false       # true: use the last X-Forwarded-For hop sent by a loopback proxy
# LIVE_SAMPLE_CASE_IDS=scenario-a-nvidia,scenario-b-lk99  # built-in read-only sample cases exposed to logged-in users in live mode (empty to disable)
# CASE_NAMESPACE=                      # group_id and auth data prefix; keep an established value stable
NEO4J_URI=bolt://127.0.0.1:7687
NEO4J_USER=neo4j
NEO4J_PASSWORD=change_me               # the initial password set before first start
GRAPHITI_TELEMETRY_ENABLED=false       # must be set before graphiti_core is imported
SEMAPHORE_LIMIT=4                      # Graphiti's internal concurrency for LLM, embedding and search calls
INTAKE_PREFETCH_DEPTH=2                # later chunks prefetched outside the case lock; 0 = strict serial
PROVIDER_CONCURRENCY_LIMIT=8           # process-wide cap on concurrent intake model requests across cases
AGENT_MAX_STEPS=16                     # F6 tool calls per turn before a forced answer without tools
AGENT_MAX_COMPLETION_TOKENS=4096       # max_tokens of each F6 model call
AGENT_TURN_TIMEOUT_S=180               # one monotonic deadline per F6 turn, including retries and the final call
AGENT_MAX_ACTIVE_TURNS_PER_OWNER=2     # concurrent F6 turns per account across sessions; more return 409 agent_busy
WEB_FETCH_DOH_URL=                     # URL intake only: set with WEB_FETCH_FAKE_IP_CIDRS to repair synthetic DNS, or leave both empty
WEB_FETCH_FAKE_IP_CIDRS=               # local fake-IP pool(s) within 198.18.0.0/15, comma-separated
# AGENT_PROVIDER=scripted              # test replays only; live mode also needs VERITRACE_TEST_MODE=1
# AGENT_SCRIPT_PATH=/absolute/path/to/agent-turn-golden.json
# VERITRACE_BUILD=                    # set by deployments without .git (git short sha) so /health reports the build
AGENT_HISTORY_BUDGET=12000             # estimated tokens of the F6 branch digest
AGENT_REQUEST_TOKEN_BUDGET=64000       # estimated tokens of one F6 request, after reserving AGENT_MAX_COMPLETION_TOKENS
AGENT_DOSSIER_BUDGET=6000              # estimated tokens of the F6 dossier for a large case
AGENT_FULLTEXT_BUDGET=12000            # small cases at or below this many estimated chunk tokens get only their original text every turn and no read tools

# LLM (OpenAI-compatible)
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=
LLM_MODEL=deepseek-flash               # Graphiti, vision, auto-tiering (rate_source) and the F6 agent
LLM_SMALL_MODEL=deepseek-flash         # VeriTrace relation matching/classification
LLM_STRUCTURED_OUTPUT=json_object      # DeepSeek supports json_object only
LLM_PROVIDER_PROFILE=deepseek          # maps thinking levels off/low/medium/high to request params

# Embeddings (OpenAI-compatible cloud service, multilingual; changing them requires re-embedding)
EMBEDDING_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
EMBEDDING_API_KEY=
EMBEDDING_MODEL=qwen3.7-text-embedding
EMBEDDING_DIM=1024                     # must equal the model's native output dimension
```

## One-time setup

**Neo4j (macOS / Homebrew).** Set the initial password before the first start:

```bash
brew install neo4j                                         # also installs openjdk@21 and cypher-shell
neo4j-admin dbms set-initial-password '<password>'
brew services start neo4j                                  # background service; stop with: brew services stop neo4j
```

**Backend** (in `backend/`):

```bash
uv venv venv --python 3.11
VIRTUAL_ENV=venv uv pip sync requirements.txt
cp .env.example .env                                       # fill in NEO4J_PASSWORD and the two API keys
venv/bin/python scripts/check_env.py                       # checks Python, graphiti-core, Neo4j, LLM (thinking off), embeddings
```

* `check_env.py` exits with `0` only when every check passes.
* The embedding check also prints the cross-lingual similarity of `黄仁勋` vs `Jensen Huang`.
* To update dependencies: edit `requirements.in`, run `uv pip compile requirements.in -o requirements.txt --python-version 3.11`, then sync again.

## Parallel worktrees

Several git worktrees can run side by side and share one Neo4j instance and one set of secrets.

**Configuration.** `app/config.py` is used by the app and every script. It resolves settings in this order, highest priority first:

1. process environment variables;
2. `<worktree>/backend/.env.local`, holding per-worktree overrides (git-ignored);
3. `<worktree>/backend/.env`;
4. `<main worktree>/backend/.env`, holding the shared settings. It is located through the linked worktree's `.git` file. Its `CASE_NAMESPACE` applies only to the main checkout.

**Setup.** For a linked worktree that has never run the app, use `backend/scripts/bootstrap_worktree.sh --new-worktree`. It installs runtime dependencies and then `requirements-dev.in` (test and fixture-verifier tools). For an existing worktree, run the script without flags to preserve its namespace. Both invocations preserve an existing `.env.local`. The script:

* creates the worktree's own `backend/venv` and syncs the lock;
* in a linked worktree with no local overrides, writes `.env.local` with free ports and `SEMAPHORE_LIMIT=2`. Ports start at 8001/5174, with 8000/5173 reserved for the main worktree.
* with `--new-worktree` and no saved local namespace, writes a unique namespace derived from the directory name and a hash of the resolved worktree path.
* runs `check_env.py`.

**Isolation in the shared Neo4j.** Neo4j Community has a single user database, so isolation works at the data level:

* Every case graph operation uses `group_id = Settings.group_id(case_id)`, which is `<namespace>__<case_id>`.
  * Linked worktrees use `CASE_NAMESPACE` from their process environment, own `.env.local` or own `.env`. An explicit value uses the existing normalization. Without it, a linked directory name must already match its normalized value or settings validation fails. The main checkout retains its original default.
  * If an existing worktree relied on a lossy directory name or inherited the main namespace, confirm who owns that data before pinning the prior namespace in the worktree's local configuration.
* Tests use unique case IDs and delete only their own `group_id`s.
* **Never** run unscoped `clear_data()` or unscoped `DETACH DELETE`.
* Index and constraint creation is idempotent, so it is safe to run concurrently.

**Concurrency.** `PROVIDER_CONCURRENCY_LIMIT` caps concurrent intake model requests across all cases of one API process. N worktrees running at once can make up to N × `PROVIDER_CONCURRENCY_LIMIT` model requests, each Graphiti call using at most `SEMAPHORE_LIMIT`. `INTAKE_PREFETCH_DEPTH` sets how many later chunks a case prefetches. Watch the provider's rate limits.

**Startup readiness.** In `live` mode, initialize auth when required, install the v2 store's idempotent constraints and indexes, wait for indexes, then recover imports and pending chunks from their durable state. Interrupted sources and unconfirmed `transcribing` drafts resume automatically. The store installs the `(group_id, id)` uniqueness constraints on `:VT_Relation`, `:VT_Evidence`, `:VT_ReviewItem`, `:IG_Chunk`, `:VT_AgentSession` and `:VT_AgentNode`, and `(group_id, name)` on `:Episodic`. Entity lookups reuse a composite range index on `Entity` covering `group_id` and `uuid`; if absent, startup creates the nonunique `vt_entity_lookup` index. Keep `IG_Case` namespace and owner indexes. Check schema readiness after startup using these read-only catalog commands in local `cypher-shell` and compare the first result to the seven identities above.

```cypher
SHOW CONSTRAINTS YIELD name, type, labelsOrTypes, properties
WHERE any(label IN labelsOrTypes WHERE label IN ['VT_Relation', 'VT_Evidence',
  'VT_ReviewItem', 'IG_Chunk', 'Episodic', 'VT_AgentSession', 'VT_AgentNode'])
RETURN name, type, labelsOrTypes, properties;
SHOW INDEXES YIELD name, state, labelsOrTypes, properties
WHERE 'IG_Case' IN labelsOrTypes
RETURN name, state, properties;
```

## Running

**Terminal 1 — backend** (in `backend/`):

```bash
API_PORT="$(venv/bin/python -c 'from app.config import get_settings; print(get_settings().api_port)')" &&
  venv/bin/uvicorn app.main:app --host 127.0.0.1 --port "$API_PORT" --workers 1 --no-proxy-headers --timeout-graceful-shutdown 10
```

Run one live API process per namespace. Case locks, intake queues and SSE subscriptions are process-local.

If a case tab keeps its SSE connection open, `--timeout-graceful-shutdown 10` gives Uvicorn up to 10 seconds to drain existing connections and finish request tasks before cancelling any remaining tasks. Application lifespan cleanup runs afterward on its own schedule.

Keep `--no-proxy-headers`: uvicorn otherwise rewrites the client address from proxy headers before the app sees it, which would bypass `AUTH_TRUST_PROXY_HEADERS`. For fixture mode, prefix the `uvicorn` command with `APP_MODE=fixture`. It serves the prebuilt `fixtures/nvidia/` and `fixtures/lk99/` v2 bundles with `schema_version: "2.1"`, independently of Neo4j, provider credentials and auth. The live server exposes the same bundles as read-only official samples via `LIVE_SAMPLE_CASE_IDS`. `fixtures/archive/` holds the remaining domain source sets and manifests, including `rainy_manor/`, as input for generalization evaluation and seeding outside the v2 loader (Rule 3A).

In live mode, open the frontend and register an account before creating a case. The identity database lives at `backend/data/<namespace>/auth/identity.sqlite3`. Back it up with Neo4j and managed source data before cutover. Keep unowned v1 data in the backup scope. For an HTTPS reverse proxy, serve the frontend and API from the same origin, set `AUTH_COOKIE_SECURE=true`, and configure `AUTH_TRUSTED_ORIGIN` with that origin. See [Shared deployment](#shared-deployment).

**Terminal 2 — scenario scripts** (in `backend/`; the backend must be running):

For a protected live backend, provide `VERITRACE_USERNAME` and `VERITRACE_PASSWORD` in the script environment. Use a registered account. The scenario is created under that account.

```bash
venv/bin/python scripts/seed_case.py --case nvidia --through S8
venv/bin/python scripts/drop_source.py --case nvidia --source S9 --case-id "$VERITRACE_CASE_ID"
```

Set `VERITRACE_CASE_ID` to the writable case ID returned by seeding. Complete the scenario's review actions before exporting. Export to staging and inspect the output before promoting it to `fixtures/nvidia/`. Verify the promoted bundle before serving it. The evidence bundle contains only source excerpts. Apply `--redact-notes` to omit private analyst record notes from an export.

```bash
VERITRACE_FIXTURE_STAGE="$(mktemp -d)"
venv/bin/python scripts/export_fixture.py --case-id "$VERITRACE_CASE_ID" --out-dir "$VERITRACE_FIXTURE_STAGE/nvidia"
# After comparing the staged manifest, snapshot, evidence and brief and promoting the bundle:
venv/bin/python ../fixtures/verify_fixtures.py
```

The verifier checks the active v2 bundles against the snapshot schema, evidence/review references, absolute dates and source hashes, and each archived corpus manifest against its source hashes. Keep `fixtures/archive/` out of v2 runtime loading. For the local live cutover and rollback gates, see [12](12-delivery-and-risks.md).

**Terminal 3 — frontend** (in `frontend/`):

```bash
pnpm install --frozen-lockfile
read -r API_PORT FRONTEND_PORT < <(cd ../backend && venv/bin/python -c \
  'from app.config import get_settings; s = get_settings(); print(s.api_port, s.frontend_port)') &&
  API_PORT="$API_PORT" FRONTEND_PORT="$FRONTEND_PORT" pnpm dev
```

The launch commands use the same settings as the scenario CLI. If you override a port in the process environment, use the same override in each terminal.

## Shared deployment

A small shared deployment runs VeriTrace on one lightweight Linux cloud server for 5–10 trusted users ([10](10-non-functional.md#privacy-variance-and-accessibility)). It guarantees only the basic workbench. Account deletion and an administration console remain out of scope.

* **Topology.** The backend and Neo4j still bind only `127.0.0.1`. A same-host HTTPS reverse proxy, such as Caddy, is the only public listener. `backend/scripts/serve.py` serves the built `frontend/dist` and `/api/v1` from one origin.
* **`serve.py`.** The repository's one-command production start reads `API_HOST` and `API_PORT` from settings, runs one worker, serves `frontend/dist` with SPA fallback for case URLs and shuts down gracefully. It binds only a loopback address and refuses to start, with a zh-CN message, on any other host. In shared deployment it also refuses to start unless `AUTH_REQUIRED=true`, `AUTH_COOKIE_SECURE=true` and `AUTH_TRUSTED_ORIGIN` are set.
* **Registration.** For public signup choose `AUTH_REGISTRATION=limited`, configure the optional secret `AUTH_UNLIMITED_CODE`, and set `DEEPSEEK_QUOTA_POINTS` and `EMBEDDING_QUOTA_TOKENS` to adjust the lifetime defaults. Use `invite` for a restricted deployment and give `AUTH_INVITE_CODE` only to the intended users. `closed` accepts only accounts created with `scripts/create_user.py`. `open` is for local use only.
* **Accounts.** Signed-in users change their password from the account menu. Account deletion is not offered.

Add these values to the live settings above:

```ini
AUTH_REQUIRED=true
AUTH_COOKIE_SECURE=true
AUTH_TRUSTED_ORIGIN=https://investigation.example.com
AUTH_REGISTRATION=invite
AUTH_INVITE_CODE=<long random code>
AUTH_TRUST_PROXY_HEADERS=true
```

**Install** as a dedicated service user, here in `/opt/veritrace`:

```bash
# Neo4j 5.26+ Community from the vendor's Linux package, listening on 127.0.0.1 only
neo4j-admin dbms set-initial-password '<password>'
cd /opt/veritrace/backend
uv venv venv --python 3.11 && VIRTUAL_ENV=venv uv pip sync requirements.txt
cp .env.example .env                                       # live settings plus the values above
venv/bin/python scripts/check_env.py
cd ../frontend && pnpm install --frozen-lockfile && pnpm build
```

**systemd** (`/etc/systemd/system/veritrace.service`):

```ini
[Unit]
Description=VeriTrace
After=network-online.target neo4j.service
Requires=neo4j.service

[Service]
User=veritrace
WorkingDirectory=/opt/veritrace/backend
ExecStart=/opt/veritrace/backend/venv/bin/python scripts/serve.py --shared --frontend-dist ../frontend/dist
UMask=0077
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

**Caddy** (`/etc/caddy/Caddyfile`), using the configured `API_PORT`:

```text
investigation.example.com {
    reverse_proxy 127.0.0.1:8000
}
```

Caddy obtains the certificate and sets `X-Forwarded-For`. Do not buffer the event streams.

**Backup and restore.** Back up Neo4j and `backend/data/<namespace>/` (source files, images and the identity database) together in one stop window, and keep a protected copy of `.env`:

```bash
sudo systemctl stop veritrace neo4j
neo4j-admin database dump neo4j --to-path=/var/backups/veritrace
tar -C /opt/veritrace/backend/data -czf /var/backups/veritrace/data-<namespace>.tgz <namespace>
sudo systemctl start neo4j veritrace
```

To restore, stop both services, run `neo4j-admin database load neo4j --from-path=/var/backups/veritrace --overwrite-destination=true`, extract the archive into `backend/data/` with its `0700`/`0600` permissions, then start Neo4j before VeriTrace. Rehearse one restore before inviting users.
