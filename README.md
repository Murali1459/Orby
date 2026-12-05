<p align="center">
  <img src="./static/brand/orby-readme-header.svg" width="960" alt="Orby — Query me maybe. One workbench for Aerospike and Redis.">
</p>

<div align="center">
  <p>
    <img src="https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white" alt="Go 1.26">
    <img src="https://img.shields.io/badge/license-MIT-22c55e" alt="MIT license">
    <img src="https://img.shields.io/badge/UI-Observatory_%2B_HTMX-3366CC" alt="Observatory and HTMX UI">
  </p>

  <p align="center">
    <a href="#why-orby">Why Orby?</a> ·
    <a href="#views">Views</a> ·
    <a href="#supported-workflows">Workflows</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#admin-console--persistent-backups">Admin &amp; Backups</a> ·
    <a href="#deployment-and-security">Deployment</a>
  </p>
</div>

<p align="center">
  <img src="./static/screenshots/orby-workbench.png" alt="Orby Observatory workbench showing live Aerospike table output, Redis BROWSE key tree, connection rail, and active endpoint inspector" width="1100">
</p>

![Orby features: one workspace shared by Aerospike and Redis; native Go clients without external database binaries; and JSON, table, raw, counts, and virtualized large-result rendering.](./static/brand/orby-features.svg)

## Why Orby?

Orby gives teams one browser workbench for interacting with multiple data stores instead of juggling separate desktop tools. Built as a single Go binary, it shares one connection pool, query history, preset registry, and virtualized result viewer across every integrated database and operational tool.

> [!IMPORTANT]
> Orby connects to databases from its server process. Deploy Orby somewhere that can reach every target database host and port on your network.

Orby integrates with Aerospike and Redis using their native Go client libraries—it does not shell out to `aql`, `redis-cli`, or external database binaries.

- **Environment safety (`prod` vs `stage`)** — server-configured `prod` connections enforce read-only Redis commands; `stage` presets explicitly opt into write commands when needed.
- **Two workbench UIs** — use the **Observatory UI** (`/experimental/`) with Dark/Dawn themes, table filtering/sorting, and live SSE preset sync, or the **Classic UI** (`/`).
- **Runtime Admin Console (`/admin`)** — add/test/edit profiles, Aerospike & Redis connections, Python scripts, admin accounts, and encrypted backups without restarting the server.
- **Reusable pooled connections** — server-side clients are pooled per session lease and evicted after 10 minutes of inactivity.
- **Zero-dependency single binary** — compile with `-tags embed` to bundle HTML templates, CSS, JS, and static assets directly into the executable.

## Views

<details open>
<summary><strong>Classic UI, Admin Console, and Script Runner</strong></summary>

<table>
  <tr>
    <td align="center" width="33%">
      <img src="./static/screenshots/orby-classic.png" alt="Orby Classic HTMX workbench connected to Redis">
      <br><sub><strong>Classic UI</strong> (<code>/</code>)</sub>
    </td>
    <td align="center" width="33%">
      <img src="./static/screenshots/orby-admin.png" alt="Orby Admin Console managing profiles and live Aerospike/Redis presets">
      <br><sub><strong>Admin Console</strong> (<code>/admin</code>)</sub>
    </td>
    <td align="center" width="33%">
      <img src="./static/screenshots/orby-runner.png" alt="Orby Script Runner executing a parameterized Python script with live SSE output">
      <br><sub><strong>Script Runner</strong> (<code>&lt;path&gt;/run</code>)</sub>
    </td>
  </tr>
</table>

</details>

## Supported workflows

### Aerospike

- Select namespaces and sets from live server dropdowns.
- Fetch a single record by primary key (`WHERE PK = ...`) or scan a set (`LIMIT 100` by default, or `-1` for an unbounded scan).
- Build native Aerospike filter expressions visually (`=`, `≠`, `>`, `≥`, `<`, `≤`, plus `like` / `not like` on string bins) with explicit bin types (`string`, `integer`, `float`, `boolean`).
- Optionally include record metadata (`key`, `namespace`, `set`, `generation`, `expiration`).

### Redis

- Execute `redis-cli`-style commands with quoted arguments and command autocompletion.
- Visually explore keys grouped by prefix using `BROWSE <pattern> LIMIT <n>` (with key types and TTLs) and click through to inspect values.
- Connect in `single` host or `cluster` mode, with configurable `dbIndex` and `prod` read-only vs `stage` read/write enforcement.

### Shared workbench & Python tooling

- **JSON, Table, and Raw views** with virtualized scrolling, per-column sorting/filtering, and click-to-inspect modals (long table cells truncate at 80 characters in the Observatory grid while keeping the full value one click away).
- **Live SSE sync (`/events`)** pushes connection/profile updates made in `/admin` immediately to open `/experimental/` tabs.
- **Searchable command history** (capped at 100 entries in browser storage) and resizable panels.
- **Python IDE & Script Runner** (optional, enabled via `/admin` or config): run `ARGS`-annotated scripts in `python-scripts/` via form controls with live SSE output streaming (see [ORBY_SCRIPTS.md](ORBY_SCRIPTS.md)).

## Architecture

```text
Browser
 ├── Classic UI (/) · Observatory UI (/experimental/)
 └── Admin Console (/admin) · Python IDE / Runner
        │
        │ HTTP + SSE (/events)
        ▼
Orby Go server
 ├── state_store.go ────── persistent state, admins, scripts, backups
 ├── connection_pool.go ── session-leased idle-expiring DB clients
 ├── Aerospike plugin ──── aerospike-client-go/v8
 ├── Redis plugin ──────── go-redis/v9
 └── Python IDE / Runner ─ local Python process + SSE stream
```

## Quick start

### Requirements

- Go 1.26 or later
- Network access from the Orby host to the target Aerospike/Redis servers

### Build and run

Run from a repo checkout:

```bash
go build -o orby .
./orby
```

Or build a self-contained single binary with embedded frontend assets (recommended for deployment):

```bash
CGO_ENABLED=0 go build -tags embed -o orby .
ORBY_DATA_DIR=./data ./orby
```

Open [http://localhost:8080](http://localhost:8080) (Classic) or [http://localhost:8080/experimental/](http://localhost:8080/experimental/) (Observatory). By default, Orby listens on `0.0.0.0:8080`.

Override the port or bind address via positional argument or environment variables:

```bash
./orby 6966

HOST=127.0.0.1 PORT=8080 ./orby
```

### Build release binaries (`dist/`)

```bash
make linux-amd64
make linux-arm64
```

Both targets build with `-tags embed -ldflags "-s -w"` into `dist/orby-linux-amd64` and `dist/orby-linux-arm64`.

## Connecting to databases

Single-host mode accepts one host and port. Cluster mode accepts comma-separated seeds, with an optional port per seed:

```text
aerospike-1:3000,aerospike-2:3000
redis-1:7000,redis-2:7001
```

Bracket IPv6 addresses when supplying a port:

```text
[::1]:3000
```

Selecting **Connect** creates or reuses a pooled client keyed by browser session lease; idle clients expire after 10 minutes.

## Preconfigured connections

On first startup (or when `ORBY_DATA_DIR` is not yet initialized), Orby seeds presets from `CONNECTIONS_FILE` (defaulting to `connections.json` if present):

```bash
CONNECTIONS_FILE=/etc/orby/connections.json ./orby
```

For local Docker testing, see [connections.example.json](connections.example.json):

```bash
CONNECTIONS_FILE=connections.example.json ./orby
```

Profile IDs, connection IDs, and connection names must be unique. Connection IDs must begin with `preset:`; `tool` must name an installed plugin (`aerospike` or `redis`); `mode` must be `single` or `cluster`; `environment` must be `prod` or `stage` (defaulting to `prod`); and ports must be integers from `1` to `65535`.

> [!CAUTION]
> Preset connection metadata is sent to browser workbench clients so the UI can list and select endpoints. Store hosts, ports, modes, and non-secret options only—never store secrets in preset connection fields.

## Admin Console & Persistent Backups

Visit `/admin` to manage administrator accounts, profiles, Aerospike/Redis presets, Python IDE/Runner settings, Runner scripts, and backups at runtime. Changes apply immediately without restarting and broadcast live over `/events`.

- **First-run setup:** If no admin exists yet, `/admin` redirects to `/admin/setup` to create the initial admin account (or set `ORBY_ADMIN_USER` and `ORBY_ADMIN_PASSWORD` for automated/headless first boot).
- **Persistent directory (`ORBY_DATA_DIR`):** Set `ORBY_DATA_DIR=/var/lib/orby` to keep `state.json`, `sessions.json`, and `python-scripts/` together in one directory. On initial boot, Orby seeds `ORBY_DATA_DIR` from `CONNECTIONS_FILE` / `connections.json` and `./python-scripts/` if present.
- **Full backup & restore:** Export or restore a `.tar.gz` bundle (or AES-GCM passphrase-encrypted `.orby.enc` archive) containing admins, profiles, connections, Python IDE settings, and all saved Runner scripts from `/admin` or via CLI:

```bash
ORBY_DATA_DIR=/var/lib/orby ./orby backup --out orby-backup.tar.gz
ORBY_DATA_DIR=/var/lib/orby ./orby restore --in orby-backup.tar.gz
```

## Deployment and security

> [!WARNING]
> `/admin` and Python IDE/Runner routes require administrator login (`bcrypt` passwords + `HttpOnly` session cookies), **but the query workbench endpoints (`/`, `/experimental/`, `/query`, `/connect`) are unauthenticated by design.** Do not expose Orby directly to the public internet without a trusted network boundary or authenticated reverse proxy.

Every submitted database address is dialed by the Orby server rather than the user's browser, so firewall rules, VPC routing, and DNS resolution apply from the Orby host.

Example `systemd` unit:

```ini
[Unit]
Description=Orby database workbench
After=network.target

[Service]
Type=simple
User=orby
WorkingDirectory=/opt/orby
Environment=HOST=127.0.0.1
Environment=PORT=8080
Environment=ORBY_DATA_DIR=/var/lib/orby
ExecStart=/opt/orby/orby
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

After placing the embedded binary at `/opt/orby/orby`, reload and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now orby
```

## Adding a plugin

Orby integrations implement a small Go contract and describe their UI via metadata. The frontend renders connection controls, composers, output formats, history, and presets from that metadata.

See **[Adding a plugin](add-a-plugin.md)** for the contract, connection lifecycle, registration steps, and testing checklist.

## Project structure

```text
.
├── main.go                     # CLI (backup/restore) and HTTP server entry point
├── server.go                   # HTTP routing, /events SSE, and plugin registry
├── admin_handlers.go           # /admin auth, CRUD APIs, and backup/restore handlers
├── state_store.go              # Atomic state.json persistence, sessions, and backups
├── preset_config.go            # Preset profile/connection validation and loading
├── connection_handlers.go      # /connect, /disconnect, and /connection-status handlers
├── connection_pool.go          # Reusable, session-leased, idle-expiring DB clients
├── python_ide.go               # Python IDE / Script Runner HTTP & SSE execution
├── python_scripts.go           # AST-based ARGS inspection and python-scripts storage
├── python_portable.go          # Portable Python runtime discovery
├── render.go                   # HTML/JSON query response rendering
├── request.go                  # Port resolution and request/environment normalization
├── embed_dev.go / embed_prod.go# Disk vs -tags embed asset loading
├── Makefile                    # Cross-compilation targets (dist/)
├── ORBY_SCRIPTS.md             # Guide for ARGS-driven Orby Python Runner scripts
├── connections.json            # Default preset profiles
├── connections.example.json    # Safe localhost-only example profiles
├── plugins/
│   ├── types.go                # Shared plugin contract
│   ├── aerospike/              # Aerospike integration and filter expressions
│   └── redis/                  # Redis integration and BROWSE scanner
├── templates/                  # Server-rendered Classic UI HTML templates
└── static/
    ├── experimental/           # Observatory UI (HTML, CSS modules, app.js)
    ├── admin/                  # Admin Console assets
    ├── screenshots/            # README UI screenshots
    └── ...                     # Classic UI, Python IDE/Runner, icons, JS unit tests
```

## Development

Run the verification suite:

```bash
go test -race ./...
go test -tags embed ./...
go vet ./...

node --check static/app.js
node --check static/experimental/app.js
node --check static/admin/admin.js
node --check static/python_ide.js
node --check static/python_runner.js
node --test static/*_test.mjs
```

Docker-backed integration tests are opt-in and must only be pointed at disposable local test instances.

## License

Orby is available under the [MIT License](LICENSE).
