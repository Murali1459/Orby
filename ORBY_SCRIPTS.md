# Writing & Converting Scripts for Orby Script Runner (Agent Guide)

This guide defines the exact rules for creating new Orby scripts or converting existing Python scripts so they work cleanly in the Orby Script Runner (`/runner`).

---

## 1. Where Scripts Live & Naming Rules

- Directory: `python-scripts/` in the Orby working directory (`<cwd>/python-scripts/<id>.py`).
- Script ID regex: `^[a-z0-9][a-z0-9_-]{0,63}$`
  - Lowercase letters, digits, `-`, and `_` only, starting with `[a-z0-9]`, max 64 chars, `.py` extension.
  - Good: `key-audit.py`, `user_cleanup.py`, `greeter.py`
  - Rejected: `KeyAudit.py`, `-bad.py`, `nested/script.py`
- Max source size: **128 KiB** (`maxPythonSourceBytes`).

---

## 2. Script Description / README

The Script Runner inspects scripts statically and shows documentation in two places:
- **On hover** over a script in the left library rail (tooltip preview).
- **On selection** in a **README** card above the parameter inputs.

Document each script using **either**:
1. A standard Python top-level **module docstring** (`"""..."""`) — *recommended*:
   ```python
   """
   Audit stale session keys in Redis without modifying data.

   Scans keys matching `pattern` across the selected preset and prints
   TTL distribution and the largest keys found.
   """
   ```
2. Or a top-level literal string assignment named `README` or `DESCRIPTION` (useful if you want a separate runtime README string):
   ```python
   DESCRIPTION = "Audit stale session keys in Redis."
   # or multi-line:
   README = """
   Audit stale session keys in Redis without modifying data.

   Pass `limit=100` for a quick sample before running a larger scan.
   """
   ```

Notes:
- Precedence is `README` -> `DESCRIPTION` -> top-level module docstring (`ast.get_docstring`).
- Keep values as pure string literals (no f-strings, `+` concatenation, or variables) so static AST parsing extracts them without executing code.

---

## 3. Argument Declaration Contract (`ARGS`)

The Script Runner inspects scripts **statically** using Python `ast.parse` + `ast.literal_eval` (without executing any code) to build the **Argument → Value** form.

Declare a top-level `ARGS` dictionary using **pure Python literals only** (no variables, f-strings, function calls, or imports inside `ARGS`):

```python
ARGS = {
    "target": {
        "type": "str",
        "required": True,
        "placeholder": "user:* or users",
        "help": "Key pattern or set name to inspect",
    },
    "env": {
        "type": "select",
        "choices": ["prod", "stage", "dev"],
        "default": "stage",
        "help": "Target environment",
    },
    "limit": {
        "type": "int",
        "default": 5,
        "help": "Maximum rows to process",
    },
    "threshold": {
        "type": "float",
        "default": 0.75,
    },
    "namespace": {
        "type": "str",
        "default": None,
        "help": "Optional namespace override",
    },
    "filters": {
        "type": "json",
        "default": None,
        "placeholder": '{"active": true}',
        "help": "Optional JSON filter object",
    },
    "verbose": {
        "type": "bool",
        "default": False,
    },
}
```

### Supported `ARGS` Schema Keys

| Key | Accepted values | Notes |
| --- | --- | --- |
| `type` | `"str"`, `"int"`, `"float"`, `"bool"`, `"select"`, `"text"` / `"textarea"`, `"json"` / `"list"` / `"dict"` | Inferred from `choices` → `"select"`, `list`/`dict` → `"json"`, or `type(default)` if omitted; `None` defaults to `"str"`. |
| `default` | Any JSON-serializable literal or `None` | Used to prefill the form and backfill omitted keys on the server (`default != None`). |
| `required` | `True` / `False` | Client validates non-empty before submit; server rejects missing/empty required args with HTTP `400`. |
| `choices` (or `options`) | Non-empty `list` | Renders a `<select>` dropdown. If `!required` and `default` is `None`, includes a `— none —` (`null`) option. |
| `label` | `str` | Optional display label (defaults to the dict key). |
| `placeholder` | `str` | Defaults to `"optional"` when `!required` and `default` is `None`. |
| `help` | `str` | Shown under the argument name in the form. |

### Optional Arguments Rule
- Mark optional inputs that have no fallback value with `"default": None` (and omit `required` or set `"required": False`).
- When a user leaves an optional field blank in the UI, Orby passes `None` (`null` in JSON) in `args[name]`.
- Always read optional arguments safely in Python:
  ```python
  namespace = args.get("namespace")          # str or None
  max_ttl = args.get("max_ttl")              # int/float or None (do NOT write `or 0` if 0 is valid)
  if max_ttl is not None:
      ...
  ```

### Shorthand & Implicit Fallback
- Shorthand literals work: `ARGS = {"limit": 10, "dry_run": False}`.
- If a script does not declare `ARGS`, Orby walks the AST for `args["key"]` and `args.get("key", default)` literals and builds basic fields automatically. Prefer explicit `ARGS = {...}` for clear types, dropdowns, help text, and validation.

---

## 4. Reading Injected Inputs (`args`)

At runtime, Orby injects a global dictionary named **`args`** containing the JSON-decoded form values before executing the script:

- Do **not** import or parse `sys.argv` / `argparse`.
- Do **not** declare `args = {}` at the top level (that would overwrite the injected `args` dictionary).
- `ARGS` is the schema declaration; `args` (lowercase) is the runtime dictionary of values supplied by the user.

---

## 5. Talking to Databases via `from orby import ...`

Orby executes scripts without exposing server credentials or arbitrary host network config in Python. Use the built-in `orby` runtime module (injected into `sys.modules["orby"]`) to query **preset connections** defined in `connections.json`:

```python
from orby import client, connections
```

### Available API
- `connections() -> list[dict]`
  Returns metadata dicts for configured preset connections: `{id, name, tool, environment, profile, badge, colorClass}`.
- `client(identifier: str) -> OrbyClient`
  Looks up a preset connection by `id` (e.g. `"preset:redis-stage"`) or `name`. Raises `KeyError` if unknown.
- `c.run(query="", format="", **fields) -> Any`
  Runs a query on the preset connection and returns `data` directly (raises `RuntimeError` on failure).
- `c.result(query="", format="", **fields) -> dict`
  Returns the full response envelope: `{"ok": True, "tool": ..., "query": ..., "format": ..., "durationMs": ..., "count": ..., "data": ...}`.
- `c.execute(*arguments, format="raw") -> Any` *(Redis presets only)*
  Safely quotes and joins Redis command tokens (`shlex.join`) and calls `run(...)`. Example:
  ```python
  r = client("redis-stage")
  val = r.execute("GET", args["key"])
  keys = r.execute("BROWSE", args["pattern"], "LIMIT", args["limit"], format="browse")
  ```
- **Environment enforcement:** Preset `environment` (`prod` read-only vs `stage` writes allowed) and locked connection fields (`dbIndex`, etc.) are enforced server-side and cannot be overridden by script fields.

---

## 6. Streaming Output over SSE

Script stdout and stderr are streamed live to the browser over Server-Sent Events (`text/event-stream`):

- Always flush output immediately so lines stream in real time rather than buffering until exit:
  ```python
  print(f"Processing {item}...", flush=True)
  ```
- Keep output within **1 MiB** (`maxPythonOutputBytes`); output past 1 MiB is truncated.
- On uncaught exceptions, Orby writes `str(err)` to stderr and exits with code `1` (no traceback). Raise clear, concise errors:
  ```python
  if not target.strip():
      raise ValueError("target cannot be empty")
  ```

---

## 7. Runtime Constraints

Scripts run via `python3 -I -u` in an isolated temporary directory with:
- Clean environment: `PATH=/usr/bin:/bin`, `PYTHONIOENCODING=utf-8`, `PYTHONUNBUFFERED=1` (host env vars like API keys or `HOME` are **not** inherited).
- Concurrency & output cap: bounded by `server.pythonRuns`, with streamed stdout/stderr capped at **1 MiB** (`maxPythonOutputBytes`).
- Cancellation: clicking **Cancel** in the UI kills the script's process group (`SIGKILL`) immediately.

---

## 8. Checklist: Converting an Existing Python Script to Orby

When asked to convert a standalone script into an Orby Script Runner script:

1. **Choose a valid filename:** save under `python-scripts/<slug>.py` matching `^[a-z0-9][a-z0-9_-]{0,63}$`.
2. **Add a top-level docstring (`"""..."""`) or `README` / `DESCRIPTION` literal:** explain what the script does and any safety notes so operators see it on hover and selection.
3. **Replace CLI/env inputs with `ARGS` + `args`:**
   - Remove `argparse`, `sys.argv`, `click`, `typer`, and `os.getenv(...)` input flags.
   - Add a top-level literal `ARGS = {...}` dictionary with `type`, `default`, `required`, `choices`, `placeholder`, and `help`.
   - Read runtime inputs from `args[...]` / `args.get(...)` (handling `None` for optional args).
3. **Replace direct DB drivers/credentials with `orby.client`:**
   - Remove `import redis`, `import aerospike`, hardcoded hosts/passwords, and connection pools.
   - Use `from orby import client, connections` and query via `client("<preset-name>")`.
4. **Make logging stream-friendly:**
   - Ensure `print(..., flush=True)` (or `sys.stdout.flush()`) for progress lines.
   - Keep total printed output under 1 MiB (the stream cap).
5. **Verify before finishing:**
   - Check `ARGS` parses with `ast.literal_eval`:
     `python3 -c 'import ast; tree = ast.parse(open("python-scripts/<id>.py").read()); ...'`
   - Test metadata + SSE execution against the running Orby server:
     - `GET /runner/scripts/<id>` returns expected `args` and `description`
     - `POST /runner` (`Accept: text/event-stream`) with `{"scriptId": "<id>", "args": {...}}` returns `event: start`, `event: output`, and `event: done` with `"ok":true`.

---

## 9. Before / After Conversion Example

### Before (standalone script)

```python
import argparse
import os
import redis

parser = argparse.ArgumentParser()
parser.add_argument("--pattern", required=True)
parser.add_argument("--limit", type=int, default=10)
parser.add_argument("--tag")
args = parser.parse_args()

r = redis.Redis(host=os.environ["REDIS_HOST"], port=6379, decode_responses=True)
res = r.scan(cursor=0, match=args.pattern, count=args.limit)
for key in res[1]:
    if not args.tag or args.tag in key:
        print(key, r.ttl(key))
```

### After (Orby-compatible script: `python-scripts/ttl-scan.py`)

```python
from orby import client

ARGS = {
    "preset": {
        "type": "str",
        "required": True,
        "placeholder": "redis-stage",
        "help": "Orby preset connection name or id",
    },
    "pattern": {
        "type": "str",
        "required": True,
        "placeholder": "user:*",
        "help": "Key pattern to browse",
    },
    "limit": {
        "type": "int",
        "default": 50,
        "help": "Max keys to scan",
    },
    "tag": {
        "type": "str",
        "default": None,
        "help": "Optional substring filter on key name",
    },
}

r = client(args["preset"])
limit = args.get("limit") or 50
tag = args.get("tag")

browse = r.execute("BROWSE", args["pattern"], "LIMIT", limit, format="browse")
groups = (browse or {}).get("groups", []) if isinstance(browse, dict) else []

matched = 0
for group in groups:
    for item in group.get("keys", []):
        name = item.get("name", "")
        if tag and tag not in name:
            continue
        matched += 1
        print(f"{name}  type={item.get('type')}  ttl={item.get('ttl')}", flush=True)

print(f"Done: {matched} matching keys.", flush=True)
```
