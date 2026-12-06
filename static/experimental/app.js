/* Orby Observatory — experimental UI wired to the Orby server. */
import { connectionGroups, mergeConnections } from "/static/preconfigured_connections.mjs";
import { browseTTL, browseInspectCommand, browseCopyText } from "/static/output_view.mjs";
import { chunkText } from "/static/virtual_output.mjs";
import { loadCollapsedProfiles, setProfileCollapsed } from "/static/profile_state.mjs";

(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const icon = (name, cls = "i") => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
  const compact = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
  const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  /* ---------------------------------------------------------------- state */
  const CONNECTION_KEY = "orby_connections_v1";
  const SESSION_KEY = "orby_browser_session_v1";
  const LAYOUT_KEY = "orby_exp_layout_v1";
  const HISTORY_KEY = "orby_exp_history_v1";
  const RAW_INLINE_CHARS = 20000;
  let tools = [];
  let presetConfig = { profiles: [] };
  let pythonIDE = { enabled: false, path: "" };
  let savedConnections = [];
  let conns = [];
  let active = null;
  let manual = { id: newID(), name: "New connection", tool: "aerospike", host: "", port: "", mode: "single", environment: "prod", fields: {}, profile: "saved", preset: false };
  let manualDraft = false;
  const browserSessionID = loadBrowserSessionID();
  let activeConnectionIDs = new Set();
  let connState = "disconnected";
  let connectionFilter = "all";
  let plugin = "aerospike";
  let format = "json";
  let filters = [];
  let blocks = [];
  let pending = null;
  let running = false;
  let runController = null;
  let cancelGuardUntil = 0;
  let blockSeq = 0;
  let historyFilter = "all";
  let history = [];
  let optionCache = { namespaces: [], sets: [] };
  let optionGeneration = 0;


  /* --------------------------------------------------------------- helpers */
  const envLabel = (env) => (env === "prod" ? "production" : "staging");
  const modeLabel = (mode) => (mode === "cluster" ? "cluster seeds" : "single host");
  const timeNow = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  function newID() {
    return globalThis.crypto?.randomUUID?.() || `connection-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  function currentRunnerPath() {
    const base = pythonIDE.enabled && typeof pythonIDE.path === "string" && /^\/(?!\/)/.test(pythonIDE.path) ? pythonIDE.path.replace(/\/+$/, "") : "";
    return base ? `${base}/run` : "";
  }

  function renderRunnerLink() {
    const link = $("#runner-link");
    if (!link) return;
    const path = currentRunnerPath();
    link.hidden = !path;
    if (path) link.href = path;
  }

  function loadBrowserSessionID() {
    try {
      const current = sessionStorage.getItem(SESSION_KEY);
      if (current) return current;
      const created = newID();
      sessionStorage.setItem(SESSION_KEY, created);
      return created;
    } catch {
      return newID();
    }
  }

  function loadSavedConnections() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CONNECTION_KEY) || "[]");
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item) => item && typeof item.id === "string" && typeof item.name === "string" && typeof item.tool === "string");
    } catch {
      return [];
    }
  }

  function persistSavedConnections() {
    try {
      localStorage.setItem(CONNECTION_KEY, JSON.stringify(savedConnections));
    } catch {
      return;
    }
  }

  function isSavedConnection(conn) {
    return Boolean(conn && !conn.preset && savedConnections.some((item) => item.id === conn.id));
  }

  function updateConnectionActionButtons() {
    const isPreset = Boolean(active?.preset);
    const saveBtn = $("#save-connection");
    const dupBtn = $("#duplicate-connection");
    const delBtn = $("#delete-connection");
    if (saveBtn) saveBtn.disabled = !active || isPreset;
    if (dupBtn) dupBtn.disabled = !active;
    if (delBtn) delBtn.disabled = !active || isPreset || (!isSavedConnection(active) && !manualDraft);
  }

  function rebuildConnections() {
    conns = mergeConnections(savedConnections, presetConfig);
    if (manualDraft && !conns.some((conn) => conn.id === manual.id)) conns.unshift(manual);
    conns = conns.map((conn) => conn === manual ? conn : { ...conn, preset: Boolean(conn.preset || String(conn.id).startsWith("preset:")) });
  }

  function loadHistory() {
    try {
      const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item) => item && typeof item.cmd === "string" && typeof item.tool === "string")
        .slice(0, 100);
    } catch {
      return [];
    }
  }

  function persistHistory() {
    try {
      const serializable = history.slice(0, 100).map((item) => ({
        id: item.id,
        tool: item.tool,
        cmd: item.cmd,
        format: item.format,
        createdAt: item.createdAt,
        rows: item.rows,
        ok: item.ok,
        connectionId: item.connectionId,
        metadata: Boolean(item.metadata),
        filters: Array.isArray(item.filters) ? item.filters : [],
      }));
      localStorage.setItem(HISTORY_KEY, JSON.stringify(serializable));
    } catch {
      return;
    }
  }

  function renderConnectionRail() {
    const host = $("#connection-list");
    if (!host) return;
    const collapsedProfiles = loadCollapsedProfiles(localStorage);
    host.innerHTML = connectionGroups(conns, presetConfig.profiles).map((group) => {
      const collapsed = collapsedProfiles.has(group.profile);
      const cards = group.connections.map((conn) => {
        const isActive = active?.id === conn.id;
        const connected = activeConnectionIDs.has(conn.id);
        const hidden = connectionFilter !== "all" && conn.tool !== connectionFilter;
        const endpoint = conn.host ? `${conn.host}${conn.port ? `:${conn.port}` : ""}` : "Enter connection details";
        const letter = conn.tool === "redis" ? "R" : String(conn.tool || "?").slice(0, 2).toUpperCase();
        const orb = conn.tool === "redis" ? "orb-redis" : "orb-aerospike";
        const env = conn.environment === "stage" ? "stage" : "prod";
        return `<button type="button" class="conn-card${isActive ? " is-active" : ""}${connected ? " is-connected" : ""}${hidden ? " is-hidden" : ""}" data-conn-id="${esc(conn.id)}" data-tool="${esc(conn.tool)}" data-host="${esc(conn.host || "")}" data-port="${esc(conn.port || "")}" data-mode="${esc(conn.mode || "single")}" data-env="${esc(env)}">
          <span class="conn-orb ${orb}"><span class="orb-letter">${esc(letter)}</span><span class="orb-halo"></span><span class="orb-orbit"></span><span class="orb-ping"></span></span>
          <span class="conn-copy"><strong>${esc(conn.name || "New connection")}</strong><small>${esc(endpoint)}</small></span>
          <span class="conn-tail"><span class="env-tag env-${env}">${env === "stage" ? "stage" : "prod"}</span></span>
        </button>`;
      }).join("");
      return `<section class="conn-group" data-group="${esc(group.profile)}">
        <button type="button" class="conn-group-head" data-profile-toggle="${esc(group.profile)}" aria-expanded="${!collapsed}">
          ${icon("chevron", "i conn-group-chev")}<span>${esc(group.label)}</span><span class="group-count">${group.connections.length}</span>
        </button>
        <div class="conn-group-list"${collapsed ? " hidden" : ""}>${cards}</div>
      </section>`;
    }).join("");
  }

  function renderTools() {
    const select = $("#conn-plugin");
    if (select) select.innerHTML = tools.map((tool) => `<option value="${esc(tool.name)}">${esc(tool.label || tool.name)}</option>`).join("");
  }

  function renderFormats() {
    const tool = tools.find((item) => item.name === plugin);
    const formats = Array.isArray(tool?.formats) && tool.formats.length ? tool.formats : ["json"];
    if (!formats.includes(format)) format = tool?.defaultFormat && formats.includes(tool.defaultFormat) ? tool.defaultFormat : formats[0];
    $("#format-seg").classList.toggle("no-raw", !formats.includes("raw"));
    $$("#format-seg button").forEach((button) => {
      const activeFmt = button.dataset.format === format;
      button.hidden = !formats.includes(button.dataset.format);
      button.classList.toggle("is-active", activeFmt);
      button.setAttribute("aria-pressed", String(activeFmt));
    });
  }

  function renderAdvancedFields() {
    const host = $("#advanced-body");
    if (!host) return;
    const tool = tools.find((item) => item.name === active?.tool);
    const fields = Array.isArray(tool?.fields) ? tool.fields : [];
    const values = active?.fields || {};
    host.innerHTML = fields.length
      ? fields.map((field) => `<label class="field"><span>${esc(field.label || field.key)}</span><input data-field="${esc(field.key)}" type="${esc(field.inputType || "text")}" value="${esc(values[field.key] ?? field.default ?? "")}" placeholder="${esc(field.placeholder || "")}"></label>`).join("")
      : `<p class="preview-note">No plugin settings.</p>`;
  }

  function syncActiveFromInputs() {
    if (!active) return;
    const name = $("#conn-name").value.trim();
    if (name) active.name = name;
    active.host = $("#conn-host").value.trim();
    active.port = $("#conn-port").value.trim();
    active.mode = $("#conn-mode").value;
    if (!active.preset && $("#conn-env")) {
      active.environment = $("#conn-env").value === "stage" ? "stage" : "prod";
    }
    const fields = {};
    $$("#advanced-body [data-field]").forEach((input) => { fields[input.dataset.field] = input.value; });
    active.fields = { ...(active.fields || {}), ...fields };
  }

  function connectionParams() {
    const params = new URLSearchParams({
      tool: active.tool,
      connectionId: active.id,
      leaseId: `${browserSessionID}:${active.id}`,
      connectionName: active.name || "New connection",
      host: active.host || "",
      port: active.port || "",
      mode: active.mode || "single",
      environment: active.environment || "prod",
    });
    for (const [key, value] of Object.entries(active.fields || {})) params.set(key, value);
    return params;
  }

  function syncComposerVisibility() {
    const hasActive = Boolean(active);
    const composer = $("#composer");
    if (composer) composer.hidden = !hasActive;
    if (!hasActive) {
      $("#filter-panel").hidden = true;
      const redisPanel = $("#redis-filter-panel");
      if (redisPanel) redisPanel.hidden = true;
    }
  }

  function updateConnectionUI() {
    const hasActive = Boolean(active);
    ["#conn-name", "#conn-host", "#conn-port", "#conn-mode", "#conn-plugin"].forEach((sel) => {
      const el = $(sel);
      if (el) el.disabled = !hasActive;
    });
    ["#conn-mode", "#conn-plugin"].forEach((sel) => $(sel)?.dispatchEvent(new Event("cs-sync")));
    if ($("#connect-btn")) $("#connect-btn").disabled = !hasActive;
    if ($("#disconnect-btn")) $("#disconnect-btn").disabled = !hasActive;
    if (!hasActive) {
      $("#active-conn-name").textContent = "No connection";
      $("#active-env").textContent = "—";
      $("#hero-name").textContent = "No connection";
      $("#hero-host").textContent = "Select a connection or click +";
      $("#conn-name").value = "";
      $("#conn-host").value = "";
      $("#conn-port").value = "";
      $("#conn-hero").dataset.state = "disconnected";
      $("#connect-btn").classList.remove("is-busy");
      $("#connect-label").textContent = "Connect";
      $("#console-pulse").classList.add("is-off");
      $("#console-pulse").classList.remove("is-busy");
      const message = $("#conn-message");
      message.className = "conn-message";
      message.innerHTML = `<span class="dot"></span>Choose a connection or click + to create one`;
      const readout = $("#conn-env-readout");
      const envWrap = $("#conn-env-select-wrap");
      if (readout) {
        readout.hidden = false;
        readout.classList.remove("is-stage");
        const label = $("#conn-env-label");
        if (label) label.textContent = "Production (read-only)";
      }
      if (envWrap) envWrap.hidden = true;
      const chip = $(".readonly-chip");
      chip.innerHTML = `<svg class="i"><use href="#i-check"/></svg>Read only`;
      chip.classList.remove("is-stage");
      updateConnectionActionButtons();
      syncComposerVisibility();
      return;
    }
    const reachable = connState === "reachable";
    const connecting = connState === "connecting";
    $("#conn-hero").dataset.state = connState;
    $("#connect-btn").classList.toggle("is-busy", connecting);
    $("#connect-label").textContent = connecting ? "Connecting" : "Connect";
    $("#console-pulse").classList.toggle("is-off", !reachable && !connecting);
    $("#console-pulse").classList.toggle("is-busy", connecting);
    const message = $("#conn-message");
    message.className = `conn-message ${reachable ? "is-ok" : "is-warn"}`;
    if (connecting) message.innerHTML = `<span class="dot warn"></span>Handshaking with ${esc(active.host || "—")}:${esc(active.port || "—")}…`;
    else if (reachable) message.innerHTML = `<span class="dot ok"></span>Pooled client reachable · idle lease ${timeNow()}`;
    else message.innerHTML = `<span class="dot warn"></span>Disconnected · pooled client released`;
    const stage = active.environment === "stage";
    const readout = $("#conn-env-readout");
    const envWrap = $("#conn-env-select-wrap");
    const envSelect = $("#conn-env");
    if (readout) {
      readout.hidden = !active.preset;
      readout.classList.toggle("is-stage", stage);
      const label = $("#conn-env-label");
      if (label) label.textContent = stage ? "Stage (read/write)" : "Production (read-only)";
    }
    if (envWrap && envSelect) {
      envWrap.hidden = Boolean(active.preset);
      envSelect.value = stage ? "stage" : "prod";
      envSelect.dispatchEvent(new Event("cs-sync"));
    }
    const chip = $(".readonly-chip");
    chip.innerHTML = `<svg class="i"><use href="#i-${stage ? "alert" : "check"}"/></svg>${stage ? "Stage · writes" : "Read only"}`;
    chip.classList.toggle("is-stage", stage);
    if (!running) setComposerReadyStatus();
    updateConnectionActionButtons();
    syncComposerVisibility();
  }

  async function refreshActiveConnections() {
    try {
      const response = await fetch(`/connection-status?session=${encodeURIComponent(browserSessionID)}`, { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const result = await response.json();
      activeConnectionIDs = new Set(Array.isArray(result.active) ? result.active : []);
      if (active) {
        const next = activeConnectionIDs.has(active.id) ? "reachable" : "disconnected";
        if (connState !== "connecting") connState = next;
      }
      renderConnectionRail();
      updateConnectionUI();
    } catch {
      return;
    }
  }

  let connectedSignature = "";

  async function connectActive(quiet = false) {
    if (!active) return;
    syncActiveFromInputs();
    const params = connectionParams();
    const signature = params.toString();
    if (connState === "reachable" && signature === connectedSignature) {
      if (!quiet) toast("info", "Client already pooled", "The server will reuse the active lease.");
      return;
    }
    connState = "connecting";
    updateConnectionUI();
    try {
      if (connectedSignature && signature !== connectedSignature) {
        try {
          await fetch("/disconnect", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: params });
        } catch (error) {
          console.warn("Orby reconnect release failed", error);
        }
      }
      const response = await fetch("/connect", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: params });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result.reachable) {
        connState = "reachable";
        connectedSignature = signature;
        if (!quiet) toast("success", "Connected", result.message || "Lease established for this browser session.");
        await refreshActiveConnections();
        powerUpCard(active.id);
        await loadOptionsForActive();
      } else {
        connState = "disconnected";
        toast("error", "Connection failed", result.message || "Target unreachable.");
      }
    } catch (error) {
      connState = "disconnected";
      toast("error", "Connection failed", error.message || "Target unreachable.");
    }
    updateConnectionUI();
  }

  async function disconnectActive() {
    if (!active) return;
    syncActiveFromInputs();
    try {
      await fetch("/disconnect", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: connectionParams() });
    } catch (error) {
      console.warn("Orby disconnect failed", error);
    }
    connState = "disconnected";
    connectedSignature = "";
    await refreshActiveConnections();
    updateConnectionUI();
    toast("info", "Disconnected", "The pooled client was released.");
  }

  async function fetchOptions(resource, extra = {}) {
    const params = connectionParams();
    params.set("resource", resource);
    for (const [key, value] of Object.entries(extra)) params.set(key, value);
    const response = await fetch(`/plugin-options?${params}`, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(await response.text());
    const data = await response.json();
    return (Array.isArray(data.options) ? data.options : []).map((option) => option.value);
  }

  async function loadOptionsForActive() {
    if (!active || active.tool !== "aerospike" || connState !== "reachable") return;
    const generation = ++optionGeneration;
    try {
      const namespaces = await fetchOptions("namespaces");
      if (generation !== optionGeneration) return;
      const selected = $("#q-namespace")?.value;
      optionCache.namespaces = namespaces;
      const namespace = namespaces.includes(selected) ? selected : (namespaces[0] || "");
      const sets = namespace ? await fetchOptions("sets", { namespace }) : [];
      if (generation !== optionGeneration) return;
      optionCache.sets = sets;
      renderComposer();
    } catch {
      optionCache = { namespaces: [], sets: [] };
    }
  }

  async function loadSets(namespace) {
    if (!active || active.tool !== "aerospike" || connState !== "reachable" || !namespace) return;
    const generation = ++optionGeneration;
    try {
      const sets = await fetchOptions("sets", { namespace });
      if (generation !== optionGeneration) return;
      optionCache.sets = sets;
      renderComposer();
    } catch {
      return;
    }
  }

  function expressionJSON() {
    const active = filters.filter((filter) => filter.bin.trim() && String(filter.value).trim());
    if (!active.length) return "";
    const logic = active[0].connector === "OR" ? "or" : "and";
    return JSON.stringify({
      kind: "group",
      logic,
      children: active.map((filter) => ({
        kind: "condition",
        bin: filter.bin,
        type: filter.type,
        operator: filter.op,
        value: filter.value,
      })),
    });
  }

  function queryParams(request) {
    const params = connectionParams();
    params.set("format", request.format);
    params.set("query", request.query);
    if (request.tool === "aerospike") {
      params.set("namespace", $("#q-namespace")?.value || "");
      params.set("set", $("#q-set")?.value || "");
      params.set("primaryKey", ($("#q-pk")?.value || "").trim());
      params.set("limit", ($("#q-limit")?.value || "100").trim());
      params.set("metadata", $("#q-meta")?.checked ? "true" : "false");
      const expression = expressionJSON();
      if (expression) params.set("expression", expression);
    }
    return params;
  }

  function blockFromResponse(data, request) {
    const output = data.output && typeof data.output === "object" ? data.output : { kind: "raw", text: "" };
    const error = data.status === "error" || data.status === "cancelled"
      ? { message: data.error || (data.status === "cancelled" ? "Query cancelled" : "Query failed"), hint: data.status === "cancelled" ? "Cancelled by user." : "" }
      : null;
    let rows = [];
    if (output.kind === "json") {
      rows = Array.isArray(output.preview) ? output.preview : [];
    }
    return {
      id: `b${++blockSeq}`,
      tool: data.tool || request.tool,
      query: data.query || request.query,
      format: data.format || request.format,
      rows,
      count: typeof data.count === "number" ? data.count : rows.length,
      hasCount: Boolean(data.hasCount),
      countLabel: data.countLabel || "",
      duration: data.durationMs || 0,
      time: data.timestamp || timeNow(),
      error,
      output,
      copyText: output.kind === "browse" && output.browse
        ? browseCopyText(output.browse)
        : (output.kind === "json" || output.kind === "raw" ? (output.text || "") : ""),
      connectionId: data.connection?.id || request.connectionId,
    };
  }

  function jsonTextBody(block, text) {
    let value;
    try { value = JSON.parse(text || "null"); } catch { return rawTextBody(block, text); }
    const rows = Array.isArray(value) ? value : [value];
    return jsonBody(block, rows);
  }

  function tablePayloadBody(block) {
    return tableRowsBody(block, tableRowsFor(block), tableView(block));
  }

  function rawLinesFor(block, text) {
    if (!block._rawLines) block._rawLines = chunkText(text || "", 2048);
    return block._rawLines;
  }

  function rawWindowHTML(lines, start, end, lineH) {
    return jsonPad(start * lineH)
      + lines.slice(start, end).map((line) => `<span class="raw-line">${line ? esc(line) : " "}</span>`).join("")
      + jsonPad((lines.length - end) * lineH);
  }

  function rawTextBody(block, text) {
    const raw = text || "";
    const lines = rawLinesFor(block, raw);
    if (lines.length <= JSON_INITIAL && raw.length <= RAW_INLINE_CHARS) {
      return `<pre class="raw-out">${esc(raw)}</pre>`;
    }
    const end = Math.min(lines.length, JSON_INITIAL);
    return `<pre class="raw-out raw-virt">${rawWindowHTML(lines, 0, end, JSON_LINE_H)}</pre>`;
  }

  function browseBody(browse) {
    const view = browse || { pattern: "*", groups: [], scanned: 0, limited: false };
    const groups = (view.groups || []).map((group, index) => {
      const keys = (group.keys || []).map((key) => {
        const command = browseInspectCommand(key.type, key.name);
        const inspect = command ? ` data-inspect="${esc(command)}" title="Run ${esc(command)}"` : "";
        const badge = key.type ? `<span class="kbt-type">${esc(key.type)}</span>` : "";
        const ttlText = browseTTL(key.ttl);
        const ttl = ttlText ? `<span class="kbt-ttl">${esc(ttlText)}</span>` : "";
        return `<button type="button" class="browse-key"${inspect}><span class="browse-key-name">${esc(key.name)}</span>${badge}${ttl}</button>`;
      }).join("");
      const more = group.total > (group.keys || []).length
        ? `<div class="browse-more">+${group.total - group.keys.length} more</div>`
        : "";
      return `<details class="browse-group"${index === 0 ? " open" : ""}>
        <summary class="browse-group-head">${icon("chevron", "i browse-chevron")}<span class="browse-group-prefix">${esc(group.prefix)}</span><span class="browse-group-count">${group.total} key${group.total === 1 ? "" : "s"}</span></summary>
        <div class="browse-group-keys">${keys}${more}</div>
      </details>`;
    }).join("");
    const cluster = view.cluster ? `<span class="browse-cluster">cluster-wide</span>` : "";
    const warn = view.limited ? `<span class="browse-warn">scan limited — narrow the pattern or raise LIMIT</span>` : "";
    return `<div class="browse-stats"><span>pattern <b>${esc(view.pattern || "*")}</b></span><span><b>${view.scanned || 0}</b> keys scanned</span>${cluster}${warn}</div>
      <div class="browse-tree">${groups || `<div class="history-empty">No matching keys found.</div>`}</div>`;
  }

  function toast(kind, title, message = "") {
    const host = $("#toasts");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute("title", "Click to dismiss");
    el.innerHTML = `
      <span class="t-icon">${icon(kind === "success" ? "check" : kind === "error" ? "alert" : "zap")}</span>
      <span><strong>${esc(title)}</strong>${message ? `<small>${esc(message)}</small>` : ""}</span>`;
    let dismissed = false;
    let autoTimer = 0;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      clearTimeout(autoTimer);
      el.classList.add("is-out");
      setTimeout(() => el.remove(), 280);
    };
    el.addEventListener("click", dismiss);
    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        dismiss();
      }
    });
    host.appendChild(el);
    while (host.children.length > 3) host.firstElementChild.remove();
    autoTimer = setTimeout(dismiss, 3400);
  }

  let openSelect = null;
  let selectSeq = 0;

  function closeCustomSelect({ focus = false } = {}) {
    if (!openSelect) return;
    const { trigger, menu } = openSelect;
    trigger.setAttribute("aria-expanded", "false");
    trigger.closest(".cs-host")?.classList.remove("cs-open");
    menu.remove();
    if (focus) trigger.focus({ preventScroll: true });
    openSelect = null;
  }

  function selectHost(select) {
    const parent = select.parentElement;
    if (!parent) return null;
    if (parent.classList.contains("q-select") || parent.classList.contains("select-wrap")) return parent;
    const wrap = document.createElement("span");
    wrap.className = "cs-host cs-inline";
    parent.insertBefore(wrap, select);
    wrap.appendChild(select);
    return wrap;
  }

  function enhanceSelect(select) {
    if (select.dataset.csEnhanced === "1") return;
    const host = selectHost(select);
    if (!host) return;
    select.dataset.csEnhanced = "1";
    host.classList.add("cs-host");
    if (select.dataset.k) host.dataset.k = select.dataset.k;
    select.classList.add("cs-native");
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "cs-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = `<span class="cs-label"></span>${icon("chevron", "i cs-chev")}`;
    host.appendChild(trigger);

    const label = trigger.querySelector(".cs-label");
    const sync = () => {
      const option = select.options[select.selectedIndex];
      const text = option ? option.textContent : "";
      label.textContent = text;
      trigger.title = text;
      trigger.disabled = select.disabled;
    };
    sync();
    select.addEventListener("change", sync);
    select.addEventListener("cs-sync", sync);
    trigger.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (openSelect && openSelect.select === select) {
        closeCustomSelect({ focus: true });
        return;
      }
      openCustomSelect(select, trigger);
    });
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openCustomSelect(select, trigger, event.key === "ArrowUp" ? -1 : 0);
      }
    });
  }

  function openCustomSelect(select, trigger, initial = 0) {
    closeCustomSelect();
    const rect = trigger.getBoundingClientRect();
    const menu = document.createElement("div");
    menu.className = "cs-menu";
    menu.id = `cs-menu-${++selectSeq}`;
    menu.setAttribute("role", "listbox");
    menu.tabIndex = -1;
    menu.innerHTML = [...select.options]
      .map((option, index) => `<div class="cs-option" id="${menu.id}-opt-${index}" role="option" data-index="${index}" title="${esc(option.textContent)}" aria-selected="${index === select.selectedIndex}"><span>${esc(option.textContent)}</span>${icon("check", "i cs-check")}</div>`)
      .join("");
    document.body.appendChild(menu);

    const maxMenuWidth = Math.min(560, window.innerWidth - 16);
    menu.style.minWidth = `${Math.min(Math.max(rect.width, 150), maxMenuWidth)}px`;
    menu.style.maxWidth = `${maxMenuWidth}px`;
    const scrollbarPad = menu.scrollHeight > menu.clientHeight ? Math.max(16, menu.offsetWidth - menu.clientWidth) : 4;
    const measuredWidth = Math.ceil(Math.max(menu.getBoundingClientRect().width, menu.scrollWidth)) + scrollbarPad;
    const width = Math.min(Math.max(measuredWidth, rect.width, 150), maxMenuWidth);
    menu.style.width = `${width}px`;
    const centeredLeft = rect.left + (rect.width - width) / 2;
    menu.style.left = `${Math.round(Math.max(8, Math.min(centeredLeft, window.innerWidth - width - 8)))}px`;
    const height = menu.offsetHeight;
    const below = rect.bottom + 6;
    const above = rect.top - height - 6;
    menu.style.top = `${below + height > window.innerHeight - 8 && above > 8 ? above : below}px`;

    trigger.setAttribute("aria-expanded", "true");
    trigger.closest(".cs-host")?.classList.add("cs-open");
    menu.focus({ preventScroll: true });

    const options = [...menu.querySelectorAll(".cs-option")];
    let active = initial < 0 ? options.length - 1 : Math.max(0, select.selectedIndex);
    const highlight = (index) => {
      active = Math.max(0, Math.min(index, options.length - 1));
      options.forEach((option, i) => option.classList.toggle("is-active", i === active));
      if (options[active]) menu.setAttribute("aria-activedescendant", options[active].id);
      options[active]?.scrollIntoView({ block: "nearest" });
    };
    highlight(active);

    const choose = (index) => {
      if (index < 0 || index >= select.options.length) return;
      select.selectedIndex = index;
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
      closeCustomSelect({ focus: true });
    };

    menu.addEventListener("click", (event) => {
      const option = event.target.closest(".cs-option");
      if (option) choose(Number(option.dataset.index));
    });
    menu.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        highlight(active + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        highlight(active - 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        highlight(0);
      } else if (event.key === "End") {
        event.preventDefault();
        highlight(options.length - 1);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        choose(active);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeCustomSelect({ focus: true });
      } else if (event.key === "Tab") {
        closeCustomSelect();
      }
    });

    openSelect = { select, trigger, menu };
  }

  function enhanceSelects(root = document) {
    $$("select", root).forEach(enhanceSelect);
  }

  document.addEventListener("pointerdown", (event) => {
    if (!openSelect) return;
    if (openSelect.menu.contains(event.target) || openSelect.trigger.contains(event.target)) return;
    closeCustomSelect();
  });
  window.addEventListener("resize", () => closeCustomSelect());

  /* ------------------------------------------------------------- composer */
  function renderComposer() {
    closeCustomSelect();
    const start = $("#composer-fields");
    const previous = {
      namespace: $("#q-namespace")?.value,
      set: $("#q-set")?.value,
      primaryKey: $("#q-pk")?.value,
      limit: $("#q-limit")?.value,
      metadata: $("#q-meta")?.checked,
      redis: $("#q-redis")?.value,
    };
    if (plugin === "aerospike") {
      const namespaces = optionCache.namespaces.length ? optionCache.namespaces : (previous.namespace ? [previous.namespace] : ["test"]);
      const sets = optionCache.sets.length ? optionCache.sets : (previous.set ? [previous.set] : ["users"]);
      const namespace = namespaces.includes(previous.namespace) ? previous.namespace : namespaces[0];
      const set = sets.includes(previous.set) ? previous.set : sets[0];
      const metaElement = tools.find((item) => item.name === "aerospike")?.composer?.elements?.find((item) => item.name === "metadata");
      const defaultMetadata = metaElement ? metaElement.default === "true" : false;
      const metadata = previous.metadata ?? defaultMetadata;
      start.innerHTML = `
        <span class="q-lit">SELECT</span><span class="q-dot">*</span><span class="q-lit">FROM</span>
        <span class="q-select"><select id="q-namespace" aria-label="Namespace">${namespaces
          .map((name) => `<option value="${esc(name)}" ${name === namespace ? "selected" : ""}>${esc(name)}</option>`)
          .join("")}</select>${icon("chevron")}</span><span class="q-dot">.</span>
        <span class="q-select"><select id="q-set" aria-label="Set">${sets
          .map((name) => `<option value="${esc(name)}" ${name === set ? "selected" : ""}>${esc(name)}</option>`)
          .join("")}</select>${icon("chevron")}</span>
        <span class="q-group grow"><span class="q-lit">WHERE</span><span class="q-lit">PK</span><span class="q-dot">=</span>
        <input class="q-input" id="q-pk" value="${esc(previous.primaryKey || "")}" placeholder="record key" autocomplete="off" spellcheck="false" aria-label="Primary key"></span>
        <span class="q-tail"><span class="q-group"><span class="q-lit">LIMIT</span>
        <input class="q-input limit" id="q-limit" value="${esc(previous.limit || "100")}" inputmode="numeric" aria-label="Limit"></span>
        <label class="q-check"><input type="checkbox" id="q-meta" ${metadata ? "checked" : ""}>${icon("check")}Metadata</label></span>`;
      $("#q-namespace").addEventListener("change", (event) => {
        updateContext();
        loadSets(event.target.value);
      });
      $("#q-set").addEventListener("change", updateContext);
    } else {
      start.innerHTML = `
        <div class="redis-wrap">
          <textarea class="q-input" id="q-redis" rows="1" placeholder="GET user:42 or BROWSE * (Enter for multi-line)" autocomplete="off" spellcheck="false" aria-label="Redis command"></textarea>
          <div class="ghost-layer" id="ghost-layer" aria-hidden="true"><div class="ghost-inner"><span class="g-typed"></span><span class="g-sugg"></span></div></div>
        </div>`;
      const input = $("#q-redis");
      input.value = previous.redis || "";
      input.addEventListener("input", updateGhost);
      input.addEventListener("click", updateGhost);
      input.addEventListener("keyup", updateGhost);
      input.addEventListener("focus", updateGhost);
      input.addEventListener("scroll", syncGhostScroll, { passive: true });
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Tab") return;
        const { completion } = redisGhostState(input);
        if (!completion) return;
        event.preventDefault();
        const pos = input.selectionStart ?? input.value.length;
        input.value = input.value.slice(0, pos) + completion + input.value.slice(input.selectionEnd ?? pos);
        const nextPos = pos + completion.length;
        input.setSelectionRange(nextPos, nextPos);
        updateGhost();
      });
      updateGhost();
    }
    updateContext();
    enhanceSelects(start);
  }

  function updateContext() {
    const contextEl = $("#composer-context");
    if (!contextEl) return;
    if (plugin === "redis") {
      const db = $("#advanced-body [data-field='dbIndex']")?.value || active?.fields?.dbIndex || "0";
      const stage = active?.environment === "stage";
      contextEl.textContent = `db${db} · ${stage ? "stage (read/write)" : "read-only allow-list"}`;
      return;
    }
    const ns = $("#q-namespace")?.value || optionCache.namespaces[0] || "test";
    const set = $("#q-set")?.value || optionCache.sets[0] || "users";
    contextEl.textContent = `${ns}.${set}`;
    const activeFilters = filters.filter((filter) => filter.bin.trim() && String(filter.value).trim()).length;
    if (activeFilters) contextEl.textContent += ` · ${activeFilters} filter${activeFilters > 1 ? "s" : ""}`;
  }

  const FALLBACK_REDIS_COMMANDS = [
    { name: "BROWSE", args: ["pattern", "[LIMIT n]"] },
    { name: "GET", args: ["key"] },
    { name: "MGET", args: ["key", "…"] },
    { name: "STRLEN", args: ["key"] },
    { name: "HGET", args: ["key", "field"] },
    { name: "HMGET", args: ["key", "field", "…"] },
    { name: "HGETALL", args: ["key"] },
    { name: "HKEYS", args: ["key"] },
    { name: "HVALS", args: ["key"] },
    { name: "HLEN", args: ["key"] },
    { name: "HEXISTS", args: ["key", "field"] },
    { name: "LRANGE", args: ["key", "start", "stop"] },
    { name: "LLEN", args: ["key"] },
    { name: "LINDEX", args: ["key", "index"] },
    { name: "SMEMBERS", args: ["key"] },
    { name: "SCARD", args: ["key"] },
    { name: "SISMEMBER", args: ["key", "member"] },
    { name: "ZRANGE", args: ["key", "start", "stop"] },
    { name: "ZREVRANGE", args: ["key", "start", "stop"] },
    { name: "ZSCORE", args: ["key", "member"] },
    { name: "ZCARD", args: ["key"] },
    { name: "XRANGE", args: ["key", "start", "end"] },
    { name: "XREVRANGE", args: ["key", "end", "start"] },
    { name: "XLEN", args: ["key"] },
    { name: "TYPE", args: ["key"] },
    { name: "TTL", args: ["key"] },
    { name: "PTTL", args: ["key"] },
    { name: "EXISTS", args: ["key", "…"] },
    { name: "INFO", args: ["section"] },
    { name: "DBSIZE", args: [] },
    { name: "PING", args: [] },
    { name: "ECHO", args: ["message"] },
  ];
  function redisCommandsList() {
    const tool = tools.find((item) => item.name === "redis");
    if (Array.isArray(tool?.commands) && tool.commands.length) {
      return tool.commands
        .map((cmd) => ({
          name: String(cmd.name || "").toUpperCase(),
          args: Array.isArray(cmd.args) ? cmd.args : [],
        }))
        .filter((cmd) => cmd.name);
    }
    return FALLBACK_REDIS_COMMANDS;
  }
  function redisGhostState(input) {
    const value = input?.value || "";
    const pos = input?.selectionStart ?? value.length;
    const end = input?.selectionEnd ?? pos;
    const before = value.slice(0, pos);
    const after = value.slice(pos);
    if (pos !== end || (after && !after.startsWith("\n"))) {
      return { typed: before, hint: "", completion: "" };
    }
    const lineStart = before.lastIndexOf("\n") + 1;
    const line = before.slice(lineStart);
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith("#")) {
      return { typed: before, hint: "", completion: "" };
    }
    const trailingSpace = /\s$/.test(line);
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (!tokens.length) return { typed: before, hint: "", completion: "" };
    const typedCmd = tokens[0].toUpperCase();
    const commands = redisCommandsList();

    if (tokens.length === 1 && !trailingSpace) {
      const exact = commands.find((cmd) => cmd.name === typedCmd);
      if (exact) {
        const hint = exact.args.length ? ` ${exact.args.join(" ")}` : "";
        return { typed: before, hint, completion: exact.args.length ? " " : "" };
      }
      const pick = commands.find((cmd) => cmd.name.startsWith(typedCmd));
      if (!pick) return { typed: before, hint: "", completion: "" };
      const rest = pick.name.slice(typedCmd.length);
      const argsHint = pick.args.length ? ` ${pick.args.join(" ")}` : "";
      return {
        typed: before,
        hint: rest + argsHint,
        completion: rest + (pick.args.length ? " " : ""),
      };
    }

    const exact = commands.find((cmd) => cmd.name === typedCmd);
    if (!trailingSpace) {
      const word = tokens[tokens.length - 1].toUpperCase();
      const kwPool = ["LIMIT", "WITHSCORES", "COUNT", "STREAMS", "ASC", "DESC"];
      const kwMatch = kwPool.find((kw) => kw.startsWith(word) && kw !== word);
      if (kwMatch) {
        const rest = kwMatch.slice(word.length);
        return { typed: before, hint: rest, completion: `${rest} ` };
      }
    }
    if (exact && exact.args.length) {
      const filled = tokens.length - 1;
      if (filled < exact.args.length) {
        const remaining = exact.args.slice(filled).join(" ");
        return { typed: before, hint: trailingSpace ? remaining : ` ${remaining}`, completion: "" };
      }
    }
    return { typed: before, hint: "", completion: "" };
  }
  function syncGhostScroll() {
    const input = $("#q-redis");
    const inner = $("#ghost-layer .ghost-inner");
    if (!input || !inner) return;
    inner.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
  }
  function autoSizeRedis(input) {
    if (!input || input.tagName !== "TEXTAREA") return;
    input.style.height = "auto";
    input.style.height = `${Math.min(150, Math.max(28, input.scrollHeight))}px`;
  }
  function updateGhost() {
    const input = $("#q-redis");
    if (!input) return;
    autoSizeRedis(input);
    const layer = $("#ghost-layer");
    if (!layer) return;
    const { typed, hint } = redisGhostState(input);
    layer.querySelector(".g-typed").textContent = typed;
    layer.querySelector(".g-sugg").textContent = hint;
    syncGhostScroll();
  }

  function applyPlugin(next) {
    const changed = plugin !== next;
    plugin = next;
    if (changed) {
      const tool = tools.find((item) => item.name === plugin);
      const formats = Array.isArray(tool?.formats) && tool.formats.length ? tool.formats : ["json"];
      format = tool?.defaultFormat && formats.includes(tool.defaultFormat) ? tool.defaultFormat : formats[0];
    }
    $("#filter-panel").hidden = true;
    const redisPanel = $("#redis-filter-panel");
    if (redisPanel) redisPanel.hidden = true;
    const filterBtn = $("#filter-btn");
    const browseBtn = $("#browse-btn");
    if (filterBtn) filterBtn.hidden = plugin !== "aerospike";
    if (browseBtn) browseBtn.hidden = plugin !== "redis";
    renderFormats();
    renderComposer();
    updateContext();
  }

  function setFormat(next) {
    const tool = tools.find((item) => item.name === plugin);
    const formats = Array.isArray(tool?.formats) ? tool.formats : [];
    if (formats.length && !formats.includes(next)) return;
    format = next;
    renderFormats();
    if (pending) pending.format = next;
  }

  function cycleFormat() {
    const tool = tools.find((item) => item.name === plugin);
    const formats = Array.isArray(tool?.formats) && tool.formats.length ? tool.formats : ["json"];
    setFormat(formats[(formats.indexOf(format) + 1) % formats.length]);
  }

  /* -------------------------------------------------------------- outputs */
  function highlightJson(text) {
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    let out = "";
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      out += esc(text.slice(last, m.index));
      if (m[1]) out += `<span class="${m[2] ? "json-key" : "json-string"}">${esc(m[1])}</span>${esc(m[2] || "")}`;
      else if (m[3]) out += `<span class="${m[3] === "null" ? "json-null" : "json-bool"}">${m[3]}</span>`;
      else out += `<span class="json-number">${m[0]}</span>`;
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  }
  const JSON_LINE_H = 21;
  const JSON_OVERSCAN = 8;
  const JSON_INITIAL = 80;
  function jsonLinesFor(block, rows) {
    if (!block._jsonLines) block._jsonLines = JSON.stringify(rows, null, 2).split("\n");
    return block._jsonLines;
  }
  function jsonPad(height) {
    return height > 0 ? `<span class="json-pad" style="height:${height}px"></span>` : "";
  }
  function jsonWindowHTML(lines, start, end, lineH) {
    const gutter = String(lines.length).length;
    return jsonPad(start * lineH)
      + lines.slice(start, end).map((line, i) => `<span class="json-line"><span class="json-gutter" style="width:${gutter}ch">${start + i + 1}</span><span>${highlightJson(line)}</span></span>`).join("")
      + jsonPad((lines.length - end) * lineH);
  }
  function jsonBody(block, rows) {
    const lines = jsonLinesFor(block, rows);
    const end = Math.min(lines.length, JSON_INITIAL);
    return `<pre class="json json-virt">${jsonWindowHTML(lines, 0, end, JSON_LINE_H)}</pre>`;
  }
  function renderVirtLines(scroller, selector, linesKey, probeSelector, renderSlice) {
    const pre = scroller?.querySelector?.(selector);
    if (!pre) return;
    const lines = blockForScroller(scroller)?.[linesKey];
    if (!lines) return;
    if (!pre._lineH) {
      const probe = pre.querySelector(probeSelector);
      if (probe) pre._lineH = probe.getBoundingClientRect().height || JSON_LINE_H;
    }
    const lineH = pre._lineH || JSON_LINE_H;
    const rect = scroller.getBoundingClientRect();
    const hidden = Math.max(0, rect.top - pre.getBoundingClientRect().top);
    const visible = Math.max(160, rect.height);
    const start = Math.max(0, Math.floor(hidden / lineH) - JSON_OVERSCAN);
    const end = Math.min(lines.length, Math.ceil((hidden + visible) / lineH) + JSON_OVERSCAN);
    pre.innerHTML = renderSlice(lines, start, end, lineH);
  }
  function renderJsonWindow(scroller) {
    renderVirtLines(scroller, ":scope > pre.json-virt", "_jsonLines", ".json-line", jsonWindowHTML);
  }
  function renderRawWindow(scroller) {
    renderVirtLines(scroller, ":scope > pre.raw-virt", "_rawLines", ".raw-line", rawWindowHTML);
  }
  function scheduleJsonWindow(scroller) {
    if (!scroller || scroller._jsonRaf) return;
    scroller._jsonRaf = requestAnimationFrame(() => { scroller._jsonRaf = 0; renderJsonWindow(scroller); });
  }
  function scheduleRawWindow(scroller) {
    if (!scroller || scroller._rawRaf) return;
    scroller._rawRaf = requestAnimationFrame(() => { scroller._rawRaf = 0; renderRawWindow(scroller); });
  }
  const CELL_MAX = 512;
  function cell(value, rowIdx, colIdx) {
    if (value === null || value === undefined) return `<td class="cell-null">NULL</td>`;
    const attrs = ` data-row-idx="${rowIdx}" data-col-idx="${colIdx}"`;
    if (typeof value === "number") return `<td class="cell-num"${attrs} title="Double-click to inspect value">${value}</td>`;
    if (typeof value === "boolean") return `<td class="cell-bool"${attrs} title="Double-click to inspect value">${value}</td>`;
    const raw = typeof value === "object" ? JSON.stringify(value) : String(value);
    const text = raw.replace(/\s+/g, " ").trim();
    const preview = text.length > CELL_MAX ? `${text.slice(0, CELL_MAX)}…` : text;
    const isLong = text.length > 48 || raw !== text;
    return `<td${isLong ? ' class="cell-long"' : ""}${attrs} title="${isLong ? "Truncated · double-click to inspect full value" : "Double-click to inspect value"}">${esc(preview)}</td>`;
  }
  const FILTER_OPS = [
    { id: "contains", label: "contains" },
    { id: "starts", label: "starts with" },
    { id: "is", label: "is" },
    { id: "not", label: "is not" },
    { id: "empty", label: "empty" },
    { id: "nempty", label: "not empty" },
    { id: "gt", label: ">", numeric: true },
    { id: "gte", label: "≥", numeric: true },
    { id: "lt", label: "<", numeric: true },
    { id: "lte", label: "≤", numeric: true },
  ];
  const FILTER_OP = Object.fromEntries(FILTER_OPS.map((op) => [op.id, op]));
  const VALUELESS_OPS = new Set(["empty", "nempty"]);
  function tableView(block) {
    if (!block.view) block.view = { sorts: [], filters: [] };
    if (!Array.isArray(block.view.sorts)) block.view.sorts = [];
    if (!Array.isArray(block.view.filters)) block.view.filters = [];
    return block.view;
  }
  function filterFor(view, key) {
    return view.filters.find((filter) => filter.key === key) || null;
  }
  function removeFilter(view, key) {
    view.filters = view.filters.filter((filter) => filter.key !== key);
  }
  function setFilter(view, key, op, value) {
    const valueless = VALUELESS_OPS.has(op);
    const text = valueless ? "" : String(value ?? "");
    if (!valueless && !text.trim()) { removeFilter(view, key); return; }
    const next = { key, op: FILTER_OP[op] ? op : "contains", value: text };
    const index = view.filters.findIndex((filter) => filter.key === key);
    if (index >= 0) view.filters[index] = next;
    else view.filters.push(next);
  }
  function cellText(value) {
    if (value === null || value === undefined) return "";
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  function numericValue(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const text = String(value ?? "").trim();
    if (!text) return null;
    const number = Number(text);
    return Number.isFinite(number) ? number : null;
  }
  function matchesFilter(value, filter) {
    const text = cellText(value);
    const lower = text.toLowerCase();
    const needle = String(filter.value ?? "").trim().toLowerCase();
    switch (filter.op) {
      case "contains": return lower.includes(needle);
      case "starts": return lower.startsWith(needle);
      case "is": return lower === needle;
      case "not": return lower !== needle;
      case "empty": return text.trim() === "";
      case "nempty": return text.trim() !== "";
      case "gt": case "gte": case "lt": case "lte": {
        const left = numericValue(value);
        const right = numericValue(filter.value);
        if (left === null || right === null) return false;
        if (filter.op === "gt") return left > right;
        if (filter.op === "gte") return left >= right;
        if (filter.op === "lt") return left < right;
        return left <= right;
      }
      default: return true;
    }
  }
  function naturalKey(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") return { num: Number.isFinite(value) ? value : null, text: String(value) };
    if (typeof value === "boolean") return { num: value ? 1 : 0, text: value ? "true" : "false" };
    return { num: null, text: String(value).toLowerCase().replace(/\d+/g, (digits) => digits.padStart(12, "0")) };
  }
  function tableRowsFor(block) {
    const output = block.output || {};
    const heads = Array.isArray(output.heads) ? output.heads : [];
    const rows = Array.isArray(output.rows) ? output.rows : [];
    const keys = heads;
    const view = tableView(block);
    let visible = rows.map((row, index) => ({ row, index }));
    if (view.filters.length) {
      const columns = new Map(keys.map((key, index) => [key, index]));
      visible = visible.filter((item) =>
        view.filters.every((filter) => {
          const column = columns.get(filter.key);
          return column === undefined || matchesFilter(item.row[column], filter);
        }),
      );
    }
    if (view.sorts.length) {
      const rules = view.sorts
        .map((rule) => ({ col: keys.indexOf(rule.key), dir: rule.dir === "desc" ? -1 : 1 }))
        .filter((rule) => rule.col >= 0);
      if (rules.length) {
        const decorated = visible.map((item) => ({ ...item, keys: rules.map((rule) => naturalKey(item.row[rule.col])) }));
        decorated.sort((a, b) => {
          for (let idx = 0; idx < rules.length; idx++) {
            const left = a.keys[idx];
            const right = b.keys[idx];
            if (!left && !right) continue;
            if (!left) return 1;
            if (!right) return -1;
            const order = left.num !== null && right.num !== null
              ? left.num - right.num
              : left.text < right.text ? -1 : left.text > right.text ? 1 : 0;
            if (order !== 0) return order * rules[idx].dir;
          }
          return a.index - b.index;
        });
        visible = decorated;
      }
    }
    const meta = { keys, rows: visible.map((item) => item.row), total: rows.length, filtered: view.filters.length > 0 };
    block._meta = meta;
    return meta;
  }
  const TABLE_ROW_H = 32;
  const TABLE_OVERSCAN = 6;
  const TABLE_INITIAL = 40;
  const TABLE_COPY_MAX = 10000;

  function tableSpacer(columns, height) {
    if (height <= 0) return "";
    return `<tr class="vpad" aria-hidden="true"><td colspan="${columns}" style="height:${height}px"></td></tr>`;
  }
  function tableWindowHTML(keys, rows, start, end, rowHeight) {
    if (!rows.length) return `<tr class="filter-empty"><td colspan="${keys.length}">No rows match these filters.</td></tr>`;
    return tableSpacer(keys.length, start * rowHeight)
      + rows.slice(start, end).map((row, offset) => `<tr>${keys.map((_, index) => cell(row[index], start + offset, index)).join("")}</tr>`).join("")
      + tableSpacer(keys.length, (rows.length - end) * rowHeight);
  }
  function blockForScroller(scroller) {
    const card = scroller.closest?.(".result-card[data-id]");
    if (card) return blocks.find((block) => block.id === card.dataset.id) || null;
    const id = scroller.closest?.("#expand-modal")?.dataset.blockId;
    return id ? blocks.find((block) => block.id === id) || null : null;
  }
  function renderTableWindow(scroller) {
    const table = scroller?.querySelector?.(":scope > .result-table");
    if (!table) return;
    const meta = blockForScroller(scroller)?._meta;
    const tbody = table.tBodies[0];
    if (!meta || !tbody) return;
    if (!table._rowH) {
      const probe = [...tbody.rows].find((row) => !row.classList.contains("vpad"));
      if (probe) table._rowH = probe.getBoundingClientRect().height || TABLE_ROW_H;
    }
    const rowHeight = table._rowH || TABLE_ROW_H;
    const headHeight = table.tHead?.rows[0]?.getBoundingClientRect().height || 0;
    const scrollerRect = scroller.getBoundingClientRect();
    const hidden = Math.max(0, scrollerRect.top + headHeight - tbody.getBoundingClientRect().top);
    const visible = Math.max(160, scrollerRect.height - headHeight);
    const start = Math.max(0, Math.floor(hidden / rowHeight) - TABLE_OVERSCAN);
    const end = Math.min(meta.rows.length, Math.ceil((hidden + visible) / rowHeight) + TABLE_OVERSCAN);
    tbody.innerHTML = tableWindowHTML(meta.keys, meta.rows, start, end, rowHeight);
  }
  function scheduleTableWindow(scroller) {
    if (!scroller || scroller._winRaf) return;
    scroller._winRaf = requestAnimationFrame(() => { scroller._winRaf = 0; renderTableWindow(scroller); });
  }
  function mountTables(root) {
    if (!root) return;
    const scrollers = root.matches?.(".result-body, .expand-body") ? [root] : $$(".result-body, .expand-body", root);
    scrollers.forEach((scroller) => {
      if (!scroller._scrollBound) {
        scroller._scrollBound = true;
        scroller.addEventListener("scroll", () => {
          scheduleTableWindow(scroller);
          scheduleJsonWindow(scroller);
          scheduleRawWindow(scroller);
          syncTableFade(scroller);
        }, { passive: true });
      }
      if (scroller.querySelector(":scope > .result-table")) renderTableWindow(scroller);
      if (scroller.querySelector(":scope > pre.json-virt")) renderJsonWindow(scroller);
      if (scroller.querySelector(":scope > pre.raw-virt")) renderRawWindow(scroller);
    });
  }
  function tableHeadHTML(keys, view) {
    const multiSort = view.sorts.length > 1;
    return keys.map((key, column) => {
      const sortIndex = view.sorts.findIndex((rule) => rule.key === key);
      const active = sortIndex >= 0 ? view.sorts[sortIndex].dir : "";
      const orderText = multiSort && sortIndex >= 0 ? String(sortIndex + 1) : "";
      const filtered = Boolean(filterFor(view, key));
      return `<th data-col="${column}"${active ? ` aria-sort="${active === "asc" ? "ascending" : "descending"}"` : ""}${filtered ? ` class="has-filter"` : ""}><button type="button" class="th-sort${active ? ` is-${active}` : ""}" data-sort-key="${esc(key)}" title="Sort by ${esc(key)} (click to cycle asc / desc / off)"><span>${esc(key)}</span><span class="th-sort-order">${orderText}</span>${icon("chevron", "i th-caret")}</button><button type="button" class="th-filter${filtered ? " on" : ""}" data-filter-key="${esc(key)}" title="Filter ${esc(key)}" aria-label="Filter ${esc(key)}" aria-expanded="false">${icon("filter")}</button></th>`;
    }).join("");
  }
  function tableChipsHTML(meta, view) {
    const active = view.filters.length > 0 || view.sorts.length > 0;
    if (!active) return "";
    const multiFilter = view.filters.length > 1;
    const chips = view.filters.map((filter) => {
      const op = FILTER_OP[filter.op] || FILTER_OP.contains;
      const value = VALUELESS_OPS.has(filter.op) ? "" : `<span class="chip-v">${esc(filter.value)}</span>`;
      const dragAttrs = multiFilter ? ` draggable="true" tabindex="0" title="Drag or use ←/→ arrows to reorder filter chip"` : "";
      const grip = multiFilter ? `<span class="sort-grip" aria-hidden="true">⋮⋮</span>` : "";
      return `<span class="tchip${multiFilter ? " is-filter" : ""}" data-filter-chip="${esc(filter.key)}"${dragAttrs}>${grip}<span class="chip-k">${esc(filter.key)}</span><span class="chip-o">${esc(op.label)}</span>${value}<button type="button" class="chip-x" data-chip-remove="${esc(filter.key)}" aria-label="Remove ${esc(filter.key)} filter">${icon("x")}</button></span>`;
    });
    const multiSort = view.sorts.length > 1;
    view.sorts.forEach((sort, idx) => {
      const label = multiSort ? `sort ${idx + 1}` : "sort";
      const dragAttrs = multiSort ? ` draggable="true" tabindex="0" title="Drag or use ←/→ arrows to reorder sort priority"` : "";
      const grip = multiSort ? `<span class="sort-grip" aria-hidden="true">⋮⋮</span>` : "";
      chips.push(`<span class="tchip is-sort" data-sort-key="${esc(sort.key)}"${dragAttrs}>${grip}<span class="chip-k">${label}</span><span class="chip-v">${esc(sort.key)}</span><span class="chip-o">${sort.dir === "asc" ? "↑" : "↓"}</span><button type="button" class="chip-x" data-sort-clear="${esc(sort.key)}" aria-label="Clear ${esc(sort.key)} sort">${icon("x")}</button></span>`);
    });
    const scope = view.filters.length
      ? `${compact(meta.rows.length)} matching of ${compact(meta.total)}`
      : `${compact(meta.total)} rows`;
    const clear = active ? `<button type="button" class="chip-clear" data-filters-clear>Clear all</button>` : "";
    return `<div class="tbl-chips">${chips.join("")}<span class="chip-scope">${scope}</span>${clear}</div>`;
  }
  function tableRowsBody(block, meta, view) {
    const chips = tableChipsHTML(meta, view);
    const end = Math.min(meta.rows.length, TABLE_INITIAL);
    return `${chips}<table class="result-table${chips ? " has-chips" : ""}"><thead><tr>${tableHeadHTML(meta.keys, view)}</tr></thead>
      <tbody>${tableWindowHTML(meta.keys, meta.rows, 0, end, TABLE_ROW_H)}</tbody></table><div class="tbl-fade" aria-hidden="true"></div>`;
  }
  function syncTableFade(scroller) {
    if (!scroller || !scroller.querySelector?.(":scope > .tbl-fade")) return;
    scroller.classList.toggle("can-scroll-down", scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 2);
  }
  function syncTableFades(root = document) {
    if (root.matches?.(".result-body, .expand-body")) syncTableFade(root);
    $$(".result-body, .expand-body", root).forEach(syncTableFade);
  }
  function tableScopesFor(block) {
    if (!block) return [];
    const scopes = [];
    const card = $(`.result-card[data-id="${CSS.escape(block.id)}"]`);
    if (card) scopes.push(card);
    const modal = $("#expand-modal");
    if (modal && !modal.hidden && modal.dataset.blockId === block.id) scopes.push(modal);
    return scopes;
  }
  function refreshTable(block, node) {
    const scopes = tableScopesFor(block);
    if (!scopes.length && node) {
      const fallback = node.closest?.("#expand-modal") || node.closest?.(".result-card");
      if (fallback) scopes.push(fallback);
    }
    if (!scopes.length) return;
    const meta = tableRowsFor(block);
    const view = tableView(block);
    const chips = tableChipsHTML(meta, view);
    const multiSort = view.sorts.length > 1;
    suppressFilterScroll = true;
    scopes.forEach((scope) => {
      const tbody = scope.querySelector(".result-table tbody");
      if (!tbody) return;
      const table = tbody.closest(".result-table");
      const scroller = tbody.closest(".result-body, .expand-body");
      tbody.innerHTML = tableWindowHTML(meta.keys, meta.rows, 0, Math.min(meta.rows.length, TABLE_INITIAL), table._rowH || TABLE_ROW_H);
      if (scroller) scroller.scrollTop = 0;
      const strip = scope.querySelector(".tbl-chips");
      if (chips) {
        if (strip) strip.outerHTML = chips;
        else table.insertAdjacentHTML("beforebegin", chips);
      } else if (strip) {
        strip.remove();
      }
      table.classList.toggle("has-chips", Boolean(chips));
      scope.querySelectorAll("th[data-col]").forEach((th) => {
        const key = meta.keys[Number(th.dataset.col)];
        const sortIndex = view.sorts.findIndex((rule) => rule.key === key);
        const active = sortIndex >= 0 ? view.sorts[sortIndex].dir : "";
        if (active) th.setAttribute("aria-sort", active === "asc" ? "ascending" : "descending");
        else th.removeAttribute("aria-sort");
        const btn = th.querySelector(".th-sort");
        if (btn) {
          btn.classList.toggle("is-asc", active === "asc");
          btn.classList.toggle("is-desc", active === "desc");
          const orderEl = btn.querySelector(".th-sort-order");
          if (orderEl) orderEl.textContent = multiSort && sortIndex >= 0 ? String(sortIndex + 1) : "";
        }
        const filtered = Boolean(filterFor(view, key));
        th.classList.toggle("has-filter", filtered);
        th.querySelector(".th-filter")?.classList.toggle("on", filtered);
      });
      syncTableFade(scroller);
      renderTableWindow(scroller);
    });
    if (filterPopover?.anchor && document.contains(filterPopover.anchor)) {
      filterPopover.rect = filterPopover.anchor.getBoundingClientRect();
    }
    requestAnimationFrame(() => { suppressFilterScroll = false; });
  }
  function markdownCell(text) {
    return String(text ?? "").replace(/[\t\r\n]+/g, " ").replace(/\|/g, "\\|");
  }
  function tableCopyText(block) {
    const meta = tableRowsFor(block);
    if (!meta.keys.length) return "";
    const header = `| ${meta.keys.map(markdownCell).join(" | ")} |`;
    const divider = `| ${meta.keys.map(() => "---").join(" | ")} |`;
    const rows = meta.rows.slice(0, TABLE_COPY_MAX).map((row) =>
      `| ${meta.keys.map((_, index) => markdownCell(cellText(row[index]))).join(" | ")} |`,
    );
    return [header, divider, ...rows].join("\n");
  }
  function rowCount(block) {
    if (typeof block.count === "number" && block.count > 0) return block.count;
    const output = block.output || {};
    if (output.kind === "table" && Array.isArray(output.rows)) return output.rows.length;
    if (output.kind === "json" && output.preview !== undefined && output.preview !== null) {
      return Array.isArray(output.preview) ? output.preview.length : 1;
    }
    if (output.kind === "raw" && String(output.text || "").trim()) return 1;
    return Array.isArray(block.rows) ? block.rows.length : 0;
  }

  function bodyFor(block) {
    if (block.error) {
      return `<div class="error-body"><span class="error-icon">${icon("alert")}</span><p>${esc(block.error.message)}<span>${esc(block.error.hint || "")}</span></p></div>`;
    }
    const output = block.output || {};
    if (output.kind === "table") return tablePayloadBody(block);
    if (output.kind === "raw") return rawTextBody(block, output.text);
    if (output.kind === "browse") return browseBody(output.browse);
    if (Array.isArray(output.preview)) return jsonBody(block, output.preview);
    return jsonTextBody(block, output.text);
  }
  function resultCard(block, enter = false) {
    const isRedis = block.tool === "redis";
    const count = rowCount(block);
    const countText = block.error ? "0 rows" : block.countLabel || `${compact(count)} ${count === 1 ? "row" : "rows"}`;
    const collapsed = Boolean(block.collapsed);
    return `<article class="result-card${block.error ? " is-error" : ""}${enter ? " is-new" : ""}${collapsed ? " is-collapsed" : ""}" data-id="${block.id}" data-tool="${block.tool}">
      <span class="result-rail"></span>
      <div class="result-head">
        <button type="button" class="icon-btn result-fold" data-action="fold" data-id="${block.id}" aria-label="${collapsed ? "Expand result body" : "Collapse result body"}" aria-expanded="${!collapsed}" title="Collapse or expand">${icon("chevron")}</button>
        <span class="tool-orb ${isRedis ? "orb-redis" : "orb-aerospike"}">${isRedis ? "R" : "AS"}</span>
        <div class="result-query"><code>${esc(block.query)}</code><small>${block.duration} ms · ${esc(block.format)} · ${esc(block.time)}</small></div>
        <div class="result-badges">
          <span class="badge ${block.error ? "bad" : "ok"}">${block.error ? "error" : "ok"}</span>
          <span class="metric">${esc(countText)}</span>
        </div>
        <div class="result-actions">
          <button type="button" class="icon-btn" data-action="copy" data-id="${block.id}" aria-label="Copy result">${icon("copy")}</button>
          <button type="button" class="icon-btn" data-action="rerun" data-id="${block.id}" aria-label="Run again">${icon("refresh")}</button>
          <button type="button" class="icon-btn" data-action="expand" data-id="${block.id}" aria-label="Expand result">${icon("expand")}</button>
          <button type="button" class="icon-btn" data-action="close" data-id="${block.id}" aria-label="Close result">${icon("x")}</button>
        </div>
      </div>
      <div class="result-body">${bodyFor(block)}</div>
    </article>`;
  }
  function skeletonCard() {
    return `<article class="result-card is-loading" data-skeleton="true">
      <span class="result-rail"></span>
      <div class="result-head">
        <span class="tool-orb ${pending.tool === "redis" ? "orb-redis" : "orb-aerospike"}">${pending.tool === "redis" ? "R" : "AS"}</span>
        <div class="result-query"><code>${esc(pending.query)}</code><small>executing · read-only</small></div>
        <div class="result-badges"><span class="badge warn">running</span></div>
      </div>
      <div class="result-body">
        <span class="acq-sweep" aria-hidden="true"></span>
        <div class="skeleton-line w-40"></div><div class="skeleton-line w-90"></div>
        <div class="skeleton-line w-70"></div><div class="skeleton-line w-90"></div><div class="skeleton-line w-40"></div>
      </div>
    </article>`;
  }
  function renderOutputs() {
    const area = $("#output-area");
    const empty = $("#empty-state");
    if (!blocks.length) {
      empty.hidden = false;
      area.innerHTML = "";
      return;
    }
    empty.hidden = true;
    area.innerHTML = blocks.map((b) => resultCard(b)).join("");
    syncTableFades(area);
    mountTables(area);
  }
  function scrollOutputToBottom() {
    const area = $("#output-scroll");
    const stick = () => { area.scrollTop = area.scrollHeight; };
    stick();
    requestAnimationFrame(stick);
  }
  function appendSkeleton() {
    const area = $("#output-area");
    $("#empty-state").hidden = true;
    area.querySelector("[data-skeleton]")?.remove();
    area.insertAdjacentHTML("beforeend", skeletonCard());
    scrollOutputToBottom();
  }
  function removeSkeleton() {
    $("#output-area").querySelector("[data-skeleton]")?.remove();
    if (!blocks.length && !pending) $("#empty-state").hidden = false;
  }
  function appendBlock(block) {
    const area = $("#output-area");
    area.querySelector("[data-skeleton]")?.remove();
    area.insertAdjacentHTML("beforeend", resultCard(block, true));
    $("#empty-state").hidden = true;
    const metric = area.querySelector(`[data-id="${block.id}"] .metric`);
    if (metric && !block.error) {
      const unit = String(block.countLabel || metric.textContent).split(" ").slice(1).join(" ") || (rowCount(block) === 1 ? "row" : "rows");
      metric.textContent = `0 ${unit}`;
      countUpMetric(metric, rowCount(block), block.countLabel || metric.textContent);
    }
    scrollOutputToBottom();
    syncTableFades(area);
    mountTables(area);
    pulseRunButton();
  }

  function composeQuery() {
    if (plugin === "redis") return ($("#q-redis")?.value || "").trim();
    const ns = $("#q-namespace")?.value || "test";
    const set = $("#q-set")?.value || "users";
    const pk = ($("#q-pk")?.value || "").trim();
    let limit = parseInt($("#q-limit")?.value || "100", 10);
    if (!Number.isFinite(limit)) limit = 100;
    return `SELECT * FROM ${ns}.${set}${pk ? ` WHERE PK = "${pk}"` : ""} LIMIT ${limit}`;
  }

  function setComposerReadyStatus() {
    const status = $("#composer-status");
    if (!status) return;
    const stage = active?.environment === "stage";
    const stagedCount = plugin === "aerospike"
      ? filters.filter((filter) => filter.bin.trim() && String(filter.value).trim()).length
      : 0;
    const modeText = stage ? "stage (read/write)" : "read-only";
    const prefix = stagedCount ? `${stagedCount} filter${stagedCount > 1 ? "s" : ""} staged` : "Ready";
    status.innerHTML = `<span class="dot ${stage ? "warn" : "ok"}"></span>${prefix} · ${modeText}`;
  }

  function setRunning(next) {
    running = next;
    const btn = $("#run-btn");
    btn.classList.toggle("is-running", next);
    $("#composer").classList.toggle("is-running", next);
    $("#run-label").textContent = next ? "Cancel" : "Run";
    const status = $("#composer-status");
    cancelAnimationFrame(burnRaf);
    if (next) {
      burnStart = performance.now();
      const stage = active?.environment === "stage";
      status.innerHTML = `<span class="dot warn"></span>Executing · ${plugin === "redis" ? (stage ? "command in progress" : "allow-listed command") : "scan in progress"}<span class="burn-clock" id="burn-clock">T+0.0s</span>`;
      burnRaf = requestAnimationFrame(tickBurn);
    } else {
      setComposerReadyStatus();
    }
  }

  let burnStart = 0;
  let burnRaf = 0;
  function tickBurn() {
    if (!running) return;
    const el = document.getElementById("burn-clock");
    if (!el) return;
    el.textContent = `T+${((performance.now() - burnStart) / 1000).toFixed(1)}s`;
    burnRaf = requestAnimationFrame(tickBurn);
  }

  let pulseAt = 0;
  function pulseRunButton() {
    const now = performance.now();
    if (now - pulseAt < 400) return;
    pulseAt = now;
    const btn = $("#run-btn");
    btn.classList.remove("is-done");
    void btn.offsetWidth;
    btn.classList.add("is-done");
    setTimeout(() => btn.classList.remove("is-done"), 620);
  }

  function countUpMetric(el, target, labelText) {
    if (!el || !Number.isFinite(target) || target <= 0) return;
    const unit = String(labelText || "").split(" ").slice(1).join(" ") || (target === 1 ? "row" : "rows");
    const label = (n) => `${compact(n)} ${unit}`;
    if (reduceMotion()) { el.textContent = label(target); return; }
    const started = performance.now();
    const step = (now) => {
      const progress = Math.min(1, (now - started) / 450);
      if (progress >= 1) { el.textContent = label(target); return; }
      el.textContent = label(Math.round(target * (1 - Math.pow(1 - progress, 3))));
      requestAnimationFrame(step);
    };
    el.textContent = label(0);
    requestAnimationFrame(step);
  }

  function flashCopy(btn) {
    if (!btn || btn.classList.contains("is-copied")) return;
    const orig = btn.innerHTML;
    const hasLabel = Boolean(btn.querySelector("span"));
    btn.classList.add("is-copied");
    btn.innerHTML = hasLabel ? `${icon("check")}<span>Copied</span>` : icon("check");
    setTimeout(() => { btn.classList.remove("is-copied"); btn.innerHTML = orig; }, 1200);
  }

  function copyToClipboard(text) {
    navigator.clipboard.writeText(text).then(() => {
      toast("success", "Copied", "Query copied to clipboard");
    }).catch(() => {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast("success", "Copied", "Query copied to clipboard");
    });
  }

  let echoAt = 0;
  function echoShortcut() {
    const now = performance.now();
    if (now - echoAt < 200) return;
    echoAt = now;
    const btn = $("#run-btn");
    btn.classList.remove("is-hit");
    void btn.offsetWidth;
    btn.classList.add("is-hit");
    setTimeout(() => btn.classList.remove("is-hit"), 240);
  }

  function powerUpCard(id) {
    if (!id || reduceMotion()) return;
    const card = document.querySelector(`.conn-card[data-conn-id="${CSS.escape(id)}"]`);
    if (!card) return;
    card.classList.remove("is-powering");
    void card.offsetWidth;
    card.classList.add("is-powering");
    setTimeout(() => card.classList.remove("is-powering"), 780);
  }


  async function runQuery() {
    if (running) {
      /* Cancelling flips the button back to "Run" in the same tick, so the second
         click of a double-click would start a brand-new query. Swallow clicks that
         land inside the cancel gesture instead of treating them as intent to run. */
      cancelGuardUntil = performance.now() + 350;
      runController?.abort();
      return;
    }
    if (performance.now() < cancelGuardUntil) return;
    if (!active) {
      toast("error", "No connection selected", "Choose a connection before running a query.");
      return;
    }
    const query = composeQuery();
    if (!query) {
      toast("error", "Nothing to run", plugin === "redis" ? "Enter a read command first." : "Choose a namespace and set first.");
      return;
    }
    syncActiveFromInputs();
    const request = { tool: active.tool, query, format, time: timeNow(), connectionId: active.id };
    pending = request;
    appendSkeleton();
    setRunning(true);
    runController = new AbortController();
    try {
      const response = await fetch("/query", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: queryParams(request),
        signal: runController.signal,
      });
      const data = await response.json().catch(async () => ({ status: "error", error: await response.text() }));
      if (!response.ok && !data.error) data.error = `Query failed (${response.status})`;
      const block = blockFromResponse(data, request);
      blocks.push(block);
      appendBlock(block);
      addHistory(block, request);
      updateStats(block);
      if (block.error) toast("error", "Query failed", block.error.message);
      else toast("success", "Query complete", `${compact(block.count)} rows in ${block.duration} ms.`);
    } catch (error) {
      removeSkeleton();
      if (error.name === "AbortError") {
        toast("info", "Query cancelled", "No partial results were rendered.");
      } else {
        const block = {
          id: `b${++blockSeq}`, tool: request.tool, query: request.query, format: request.format,
          rows: [], count: 0, duration: 0, time: timeNow(),
          error: { message: error.message || "Query failed", hint: "" },
        };
        blocks.push(block);
        appendBlock(block);
        addHistory(block, request);
        toast("error", "Query failed", error.message || "Network error");
      }
    } finally {
      runController = null;
      pending = null;
      setRunning(false);
      if (!blocks.length) $("#empty-state").hidden = false;
    }
  }

  function updateTelemetry() {
    const total = history.length;
    const ok = history.filter((item) => item.ok).length;
    const success = total ? ((ok / total) * 100).toFixed(1) : "100";
    const queriesEl = $('[data-telemetry="queries"]');
    const successEl = $('[data-telemetry="success"]');
    if (queriesEl) queriesEl.textContent = String(total);
    if (successEl) successEl.textContent = success;
  }

  function updateStats(block) {
    $("#stat-rows").textContent = compact(rowCount(block));
    updateTelemetry();
  }

  /* -------------------------------------------------------------- history */
  function historyTime(value) {
    const then = new Date(value).getTime();
    if (!Number.isFinite(then)) return "";
    const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
    if (seconds < 45) return "just now";
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86400)}d ago`;
  }

  function renderHistory() {
    const term = ($("#history-search")?.value || "").toLowerCase();
    const items = history.filter((h) => (historyFilter === "all" || h.tool === historyFilter) && h.cmd.toLowerCase().includes(term));
    const host = $("#history-list");
    if (!items.length) {
      host.innerHTML = `<div class="history-empty">${history.length ? "No history matches this filter." : "No queries yet."}</div>`;
      $("#history-count").textContent = String(history.length);
      return;
    }
    let html = "";
    let group = "";
    const today = new Date().toDateString();
    items.forEach((h) => {
      const g = new Date(h.createdAt).toDateString() === today ? "Today" : "Earlier";
      if (g !== group) {
        group = g;
        html += `<div class="history-group">${g}</div>`;
      }
      const relTime = historyTime(h.createdAt);
      html += `<div class="hist-item" data-history-id="${esc(h.id)}">
        <button type="button" class="hist-main" data-action="restore-history" data-history-id="${esc(h.id)}">
          <span class="hist-badge ${esc(h.tool)}">${h.tool === "redis" ? "R" : "AS"}</span>
          <span class="hist-copy"><span class="hist-cmd" title="${esc(h.cmd)}">${esc(h.cmd)}</span>
            <span class="hist-meta"><span class="${h.ok ? "ok" : "bad"}">${h.ok ? "ok" : "error"}</span>· ${h.rows} ${h.rows === 1 ? "row" : "rows"}${relTime ? ` · <span class="hist-time">${esc(relTime)}</span>` : ""}</span></span>
        </button>
        <span class="hist-actions">
          <button type="button" class="icon-btn" title="Copy query" aria-label="Copy query" data-action="copy-history" data-cmd="${esc(h.cmd)}">${icon("copy")}</button>
          <button type="button" class="icon-btn" title="Rerun query" aria-label="Rerun query" data-action="rerun-history" data-history-id="${esc(h.id)}">${icon("refresh")}</button>
        </span>
      </div>`;
    });
    host.innerHTML = html;
    $("#history-count").textContent = String(history.length);
  }

  function addHistory(block, request = null) {
    history.unshift({
      id: newID(),
      tool: block.tool,
      cmd: block.query,
      format: block.format,
      createdAt: new Date().toISOString(),
      rows: block.error ? 0 : rowCount(block),
      ok: !block.error,
      connectionId: block.connectionId,
      metadata: block.tool === "aerospike" ? Boolean($("#q-meta")?.checked) : false,
      filters: block.tool === "aerospike" ? filters.map((item) => ({ ...item })) : [],
      state: request ? { ...request } : null,
    });
    if (history.length > 100) history.pop();
    persistHistory();
    updateTelemetry();
    if ($("#panel-history").hidden === false) renderHistory();
    $("#history-count").textContent = String(history.length);
  }

  function restoreHistory(entry, { quiet = false } = {}) {
    if (!entry) return false;
    if (entry.connectionId && conns.some((conn) => conn.id === entry.connectionId)) selectConnection(entry.connectionId, true);
    else if (active?.tool !== entry.tool) {
      toast("info", "Pick a matching connection", "This history entry belongs to another engine.");
      return false;
    }
    if (entry.tool === "redis") {
      const input = $("#q-redis");
      if (input) {
        input.value = entry.cmd;
        updateGhost();
        input.focus();
      }
    } else {
      const match = entry.cmd.match(/FROM\s+([\w-]+)\.([\w-]+)/);
      const primaryKey = entry.cmd.match(/PK = "([^"]+)"/);
      const limit = entry.cmd.match(/LIMIT\s+(-?\d+)/);
      if (match) {
        const namespace = $("#q-namespace");
        if (![...namespace.options].some((option) => option.value === match[1])) namespace.add(new Option(match[1], match[1]));
        namespace.value = match[1];
        const set = $("#q-set");
        if (![...set.options].some((option) => option.value === match[2])) set.add(new Option(match[2], match[2]));
        set.value = match[2];
        namespace.dispatchEvent(new Event("change", { bubbles: true }));
        set.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if ($("#q-pk")) $("#q-pk").value = primaryKey ? primaryKey[1] : "";
      if ($("#q-limit") && limit) $("#q-limit").value = limit[1];
      if ($("#q-meta") && typeof entry.metadata === "boolean") $("#q-meta").checked = entry.metadata;
      if (Array.isArray(entry.filters)) {
        filters = entry.filters.map((item) => ({ ...item }));
        const activeCount = filters.filter((f) => f.bin.trim() && String(f.value).trim()).length;
        $("#filter-count").textContent = String(activeCount);
        $("#filter-count").hidden = activeCount === 0;
        renderFilters();
      }
      updateContext();
      setComposerReadyStatus();
    }
    if (entry.format) setFormat(entry.format);
    if (!quiet) toast("info", "History restored", "Composer is ready — press Run to replay.");
    return true;
  }

  /* --------------------------------------------------------------- filters */
  function expressionTypes() {
    return tools.find((tool) => tool.name === plugin)?.composer?.expression?.types || [];
  }

  function defaultFilter(group = false) {
    const definition = expressionTypes()[0];
    return {
      connector: group ? "OR" : "AND",
      bin: "",
      type: definition?.value || "string",
      op: definition?.operators?.[0]?.value || "eq",
      value: "",
      group,
    };
  }

  function renderFilters() {
    closeCustomSelect();
    const definitions = expressionTypes();
    if (definitions.length) {
      filters = filters.map((filter) => {
        const definition = definitions.find((item) => item.value === filter.type) || definitions[0];
        const operator = definition.operators?.find((item) => item.value === filter.op) || definition.operators?.[0];
        return { ...filter, type: definition.value, op: operator?.value || filter.op };
      });
    }
    const host = $("#filter-body");
    host.innerHTML = filters
      .map((f, i) => {
        const definition = definitions.find((item) => item.value === f.type) || definitions[0];
        const operators = definition?.operators || [];
        const typeOptions = (definitions.length ? definitions : [{ value: f.type, label: f.type }])
          .map((item) => `<option value="${esc(item.value)}" ${item.value === f.type ? "selected" : ""}>${esc(item.label || item.value)}</option>`)
          .join("");
        const operatorOptions = operators
          .map((item) => `<option value="${esc(item.value)}" ${item.value === f.op ? "selected" : ""}>${esc(item.label || item.value)}</option>`)
          .join("");
        const valuePlaceholder = f.op === "like" || f.op === "not_like" ? "e.g. *alice* or user_%" : "value";
        const row = `<div class="cond-row" data-i="${i}">
          <button type="button" class="logic-chip" data-act="connector" title="Toggle AND / OR">${f.connector}</button>
          <input class="cond-bin" data-k="bin" value="${esc(f.bin)}" placeholder="bin name" aria-label="Bin" autocomplete="off" spellcheck="false">
          <select data-k="type" aria-label="Bin type">${typeOptions}</select>
          <select data-k="op" aria-label="Operator">${operatorOptions}</select>
          <input class="cond-value" data-k="value" value="${esc(f.value)}" placeholder="${valuePlaceholder}" aria-label="Value" autocomplete="off" spellcheck="false">
          <button type="button" class="cond-remove" data-act="remove" aria-label="Remove condition">${icon("x")}</button>
        </div>`;
        return f.group ? `<div class="cond-group-note">${icon("layers")}Nested group</div><div class="cond-sub">${row}</div>` : row;
      })
      .join("");
    enhanceSelects(host);
  }
  function applyFilters() {
    if (!filters.length) {
      toast("info", "No conditions", "Add a condition before applying.");
      return;
    }
    if (filters.some((filter) => !filter.bin.trim() || !String(filter.value).trim())) {
      toast("error", "Filter incomplete", "Every condition needs a bin and a value.");
      return;
    }
    const n = filters.length;
    $("#filter-count").textContent = String(n);
    $("#filter-count").hidden = n === 0;
    $("#filter-panel").hidden = true;
    updateContext();
    setComposerReadyStatus();
    if (n) toast("success", "Expression applied", `${n} condition${n > 1 ? "s" : ""} will run before the scan.`);
  }
  $("#filter-btn").addEventListener("click", () => {
    if (plugin !== "aerospike") return;
    const panel = $("#filter-panel");
    panel.hidden = !panel.hidden;
    if (!panel.hidden) {
      if (!filters.length) filters.push(defaultFilter(false));
      renderFilters();
    }
  });
  $("#browse-btn")?.addEventListener("click", () => {
    if (plugin !== "redis") return;
    const panel = $("#redis-filter-panel");
    if (!panel) {
      createRedisFilterPanel();
    } else {
      panel.hidden = !panel.hidden;
    }
  });
  $("#close-filter").addEventListener("click", () => { $("#filter-panel").hidden = true; });
  $("#add-condition").addEventListener("click", () => {
    filters.push(defaultFilter(false));
    renderFilters();
  });
  $("#add-group").addEventListener("click", () => {
    filters.push(defaultFilter(true));
    renderFilters();
  });
  $("#reset-filter").addEventListener("click", () => {
    filters = [defaultFilter(false)];
    renderFilters();
    $("#filter-count").hidden = true;
    updateContext();
    toast("info", "Filters cleared");
  });
  $("#apply-filter").addEventListener("click", applyFilters);
  $("#filter-body").addEventListener("click", (event) => {
    const row = event.target.closest(".cond-row");
    if (!row) return;
    const i = Number(row.dataset.i);
    if (event.target.closest('[data-act="remove"]')) {
      filters.splice(i, 1);
      renderFilters();
    } else if (event.target.closest('[data-act="connector"]')) {
      filters[i].connector = filters[i].connector === "AND" ? "OR" : "AND";
      renderFilters();
    }
  });
  $("#filter-body").addEventListener("input", (event) => {
    const row = event.target.closest(".cond-row");
    if (!row) return;
    const i = Number(row.dataset.i);
    const key = event.target.dataset.k;
    if (!key) return;
    if (key === "type") {
      const definition = expressionTypes().find((item) => item.value === event.target.value);
      filters[i].type = event.target.value;
      filters[i].op = definition?.operators?.[0]?.value || filters[i].op;
      renderFilters();
      return;
    }
    filters[i][key] = event.target.value;
    if (key === "op") renderFilters();
  });

  /* ---------------------------------------------------------------- tabs */
  function setTab(name) {
    $$("#inspector-tabs .tab").forEach((t) => {
      const on = t.dataset.tab === name;
      t.classList.toggle("is-active", on);
      t.setAttribute("aria-selected", String(on));
    });
    $("#panel-connection").hidden = name !== "connection";
    $("#panel-history").hidden = name !== "history";
    moveIndicator();
    if (name === "history") renderHistory();
  }
  function moveIndicator() {
    const tab = $("#inspector-tabs .tab.is-active");
    const indicator = $("#tab-indicator");
    if (!tab || !indicator) return;
    indicator.style.width = `${tab.offsetWidth}px`;
    indicator.style.transform = `translateX(${tab.offsetLeft}px)`;
  }
  $("#inspector-tabs").addEventListener("click", (event) => {
    const tab = event.target.closest(".tab");
    if (tab) setTab(tab.dataset.tab);
  });

  /* --------------------------------------------------------- connections */
  function selectConnection(id, quiet = false) {
    const conn = conns.find((c) => c.id === id);
    if (!conn) return;
    if (active?.id !== conn.id) optionCache = { namespaces: [], sets: [] };
    active = conn;
    connState = activeConnectionIDs.has(conn.id) ? "reachable" : "disconnected";
    $("#active-conn-name").textContent = conn.name || "New connection";
    $("#active-env").textContent = envLabel(conn.environment);
    $("#hero-name").textContent = conn.name || "New connection";
    $("#hero-host").textContent = `${conn.host || "—"}:${conn.port || "—"} · ${modeLabel(conn.mode)}`;
    $("#conn-name").value = conn.name || "";
    $("#conn-host").value = conn.host || "";
    $("#conn-port").value = conn.port || (conn.tool === "redis" ? "6379" : "3000");
    $("#conn-mode").value = conn.mode || "single";
    $("#conn-plugin").value = conn.tool;
    ["#conn-mode", "#conn-plugin"].forEach((selector) => $(selector).dispatchEvent(new Event("cs-sync")));
    renderAdvancedFields();
    renderConnectionRail();
    applyPlugin(conn.tool);
    updateConnectionUI();
    connectedSignature = connState === "reachable" ? connectionParams().toString() : "";
    if (connState === "reachable") loadOptionsForActive();
    if (window.matchMedia("(max-width: 820px)").matches) $("#workspace").classList.remove("rail-open");
    if (!quiet) toast("info", `Switched to ${conn.name}`, `${conn.host || "—"} · ${envLabel(conn.environment)}`);
    if (!quiet && conn.preset && conn.host && conn.port && connState === "disconnected") connectActive(true);
  }
  $("#connection-list").addEventListener("click", (event) => {
    const toggle = event.target.closest("[data-profile-toggle]");
    if (toggle) {
      const profile = toggle.dataset.profileToggle;
      const list = toggle.closest(".conn-group")?.querySelector(".conn-group-list");
      const nextCollapsed = toggle.getAttribute("aria-expanded") !== "false";
      setProfileCollapsed(localStorage, profile, nextCollapsed);
      toggle.setAttribute("aria-expanded", String(!nextCollapsed));
      if (list) list.hidden = nextCollapsed;
      return;
    }
    const card = event.target.closest(".conn-card");
    if (card) selectConnection(card.dataset.connId);
  });
  $("#conn-filter").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-filter]");
    if (!btn) return;
    $$("#conn-filter button").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    connectionFilter = btn.dataset.filter;
    renderConnectionRail();
  });
  $("#new-connection").addEventListener("click", () => {
    manualDraft = true;
    manual = { id: newID(), name: "New connection", tool: plugin, host: "", port: "", mode: "single", environment: "prod", fields: {}, profile: "saved", preset: false };
    rebuildConnections();
    selectConnection(manual.id, true);
    openInspector("connection");
    $("#conn-name").focus();
    $("#conn-name").select();
  });
  $("#save-connection")?.addEventListener("click", () => {
    if (!active) return;
    if (active.preset) {
      toast("info", "Preset is read-only", "Duplicate it to save a custom copy.");
      return;
    }
    syncActiveFromInputs();
    if (!active.name || !active.host) {
      toast("error", "Missing details", "Connection name and host are required to save.");
      openInspector("connection");
      (!active.name ? $("#conn-name") : $("#conn-host")).focus();
      return;
    }
    if (!active.port) active.port = active.tool === "redis" ? "6379" : "3000";
    const copy = {
      id: active.id,
      name: active.name,
      tool: active.tool,
      host: active.host,
      port: active.port,
      mode: active.mode || "single",
      environment: active.environment === "stage" ? "stage" : "prod",
      fields: { ...(active.fields || {}) },
      profile: "saved",
      preset: false,
    };
    const index = savedConnections.findIndex((item) => item.id === copy.id);
    if (index >= 0) savedConnections[index] = copy;
    else savedConnections.unshift(copy);
    if (active === manual) manualDraft = false;
    persistSavedConnections();
    rebuildConnections();
    selectConnection(copy.id, true);
    toast("success", "Connection saved", `${copy.name} stored in your browser.`);
  });
  $("#duplicate-connection")?.addEventListener("click", () => {
    if (!active) return;
    syncActiveFromInputs();
    const copy = {
      id: newID(),
      name: `${active.name || "Connection"} copy`,
      tool: active.tool,
      host: active.host || "",
      port: active.port || (active.tool === "redis" ? "6379" : "3000"),
      mode: active.mode || "single",
      environment: active.environment === "stage" ? "stage" : "prod",
      fields: { ...(active.fields || {}) },
      profile: "saved",
      preset: false,
    };
    savedConnections.unshift(copy);
    persistSavedConnections();
    rebuildConnections();
    selectConnection(copy.id, true);
    openInspector("connection");
    $("#conn-name").focus();
    $("#conn-name").select();
    toast("success", "Connection duplicated", `${copy.name} created.`);
  });
  $("#delete-connection")?.addEventListener("click", () => {
    if (!active || active.preset) return;
    const removedName = active.name || "Connection";
    const removedId = active.id;
    savedConnections = savedConnections.filter((item) => item.id !== removedId);
    if (active === manual) manualDraft = false;
    persistSavedConnections();
    rebuildConnections();
    const next = conns[0] || null;
    if (!next) {
      active = null;
      connState = "disconnected";
      renderAdvancedFields();
      renderConnectionRail();
      updateConnectionUI();
    } else {
      selectConnection(next.id, true);
    }
    toast("info", "Connection deleted", `${removedName} was removed.`);
  });

  /* -------------------------------------------------------------- panels */
  const DEFAULT_INSPECTOR_W = 332;
  const MIN_INSPECTOR_W = 280;
  const wide = () => !window.matchMedia("(max-width: 820px)").matches;
  const maxInspectorWidth = () => Math.max(360, Math.min(840, window.innerWidth - 340));
  const clampInspectorWidth = (width) => {
    const n = Number(width);
    if (!Number.isFinite(n)) return DEFAULT_INSPECTOR_W;
    return Math.round(Math.max(MIN_INSPECTOR_W, Math.min(maxInspectorWidth(), n)));
  };
  let inspectorWidth = DEFAULT_INSPECTOR_W;
  function applyInspectorWidth(width) {
    inspectorWidth = clampInspectorWidth(width);
    const ws = $("#workspace");
    if (ws) ws.style.setProperty("--inspector-w", `${inspectorWidth}px`);
    const resizer = $("#inspector-resizer");
    if (resizer) {
      resizer.setAttribute("aria-valuemax", String(maxInspectorWidth()));
      resizer.setAttribute("aria-valuenow", String(inspectorWidth));
    }
    moveIndicator();
  }
  function loadPanelLayout() {
    try {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null");
      return saved && typeof saved === "object"
        ? {
          railClosed: Boolean(saved.railClosed),
          inspectorClosed: Boolean(saved.inspectorClosed),
          inspectorWidth: Number.isFinite(Number(saved.inspectorWidth)) ? clampInspectorWidth(saved.inspectorWidth) : DEFAULT_INSPECTOR_W,
        }
        : { railClosed: false, inspectorClosed: false, inspectorWidth: DEFAULT_INSPECTOR_W };
    } catch {
      return { railClosed: false, inspectorClosed: false, inspectorWidth: DEFAULT_INSPECTOR_W };
    }
  }
  function savePanelLayout() {
    const ws = $("#workspace");
    if (!ws) return;
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify({
        railClosed: ws.classList.contains("rail-closed"),
        inspectorClosed: ws.classList.contains("inspector-closed"),
        inspectorWidth,
      }));
    } catch {
      return;
    }
  }
  function syncPanelAria() {
    const ws = $("#workspace");
    if (!ws) return;
    const isNarrow = window.matchMedia("(max-width: 820px)").matches;
    const isTablet = window.matchMedia("(max-width: 1024px)").matches;
    const railOpen = isNarrow ? ws.classList.contains("rail-open") : !ws.classList.contains("rail-closed");
    const inspectorOpen = isTablet ? ws.classList.contains("inspector-open") : !ws.classList.contains("inspector-closed");
    const railBtn = $("#rail-toggle");
    const inspBtn = $("#inspector-toggle");
    if (railBtn) {
      railBtn.setAttribute("aria-expanded", String(railOpen));
      railBtn.setAttribute("aria-label", railOpen ? "Hide connections rail" : "Show connections rail");
    }
    if (inspBtn) {
      inspBtn.setAttribute("aria-expanded", String(inspectorOpen));
      inspBtn.setAttribute("aria-label", inspectorOpen ? "Hide settings panel" : "Show settings panel");
    }
  }
  function closeMobilePanels() {
    $("#workspace").classList.remove("rail-open", "inspector-open");
    syncPanelAria();
  }
  function openInspector(tab = "connection") {
    if (window.matchMedia("(max-width: 1024px)").matches) {
      $("#workspace").classList.remove("inspector-closed");
      $("#workspace").classList.add("inspector-open");
    } else {
      $("#workspace").classList.remove("inspector-open");
      $("#workspace").classList.remove("inspector-closed");
      savePanelLayout();
    }
    setTab(tab);
    syncPanelAria();
  }
  $("#rail-toggle").addEventListener("click", () => {
    const ws = $("#workspace");
    if (wide()) {
      ws.classList.remove("rail-open");
      ws.classList.toggle("rail-closed");
      savePanelLayout();
    } else {
      ws.classList.remove("rail-closed");
      ws.classList.toggle("rail-open");
      ws.classList.remove("inspector-open");
    }
    syncPanelAria();
  });
  $("#inspector-toggle").addEventListener("click", () => {
    const ws = $("#workspace");
    if (window.matchMedia("(max-width: 1024px)").matches) {
      ws.classList.remove("inspector-closed");
      ws.classList.toggle("inspector-open");
      ws.classList.remove("rail-open");
    } else {
      ws.classList.remove("inspector-open");
      ws.classList.toggle("inspector-closed");
      savePanelLayout();
    }
    syncPanelAria();
  });
  $("#inspector-close").addEventListener("click", () => {
    const ws = $("#workspace");
    if (window.matchMedia("(max-width: 1024px)").matches) {
      closeMobilePanels();
    } else {
      ws.classList.add("inspector-closed");
      savePanelLayout();
      syncPanelAria();
    }
  });
  $("#scrim").addEventListener("click", closeMobilePanels);
  const resizer = $("#inspector-resizer");
  if (resizer) {
    let drag = null;
    const stopDrag = () => {
      if (!drag) return;
      drag = null;
      resizer.classList.remove("is-dragging");
      document.body.classList.remove("is-resizing-panel");
      savePanelLayout();
    };
    resizer.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || window.matchMedia("(max-width: 1024px)").matches) return;
      event.preventDefault();
      const panelWidth = $("#inspector")?.getBoundingClientRect().width || inspectorWidth;
      drag = { startX: event.clientX, startWidth: panelWidth };
      resizer.classList.add("is-dragging");
      document.body.classList.add("is-resizing-panel");
      resizer.setPointerCapture?.(event.pointerId);
    });
    resizer.addEventListener("pointermove", (event) => {
      if (!drag) return;
      applyInspectorWidth(drag.startWidth + (drag.startX - event.clientX));
    });
    resizer.addEventListener("pointerup", stopDrag);
    resizer.addEventListener("pointercancel", stopDrag);
    resizer.addEventListener("dblclick", () => {
      applyInspectorWidth(DEFAULT_INSPECTOR_W);
      savePanelLayout();
    });
    resizer.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        applyInspectorWidth(inspectorWidth + 24);
        savePanelLayout();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        applyInspectorWidth(inspectorWidth - 24);
        savePanelLayout();
      } else if (event.key === "Home") {
        event.preventDefault();
        applyInspectorWidth(DEFAULT_INSPECTOR_W);
        savePanelLayout();
      }
    });
  }
  window.addEventListener("resize", () => {
    applyInspectorWidth(inspectorWidth);
    const ws = $("#workspace");
    if (!window.matchMedia("(max-width: 820px)").matches) ws.classList.remove("rail-open");
    if (!window.matchMedia("(max-width: 1024px)").matches) ws.classList.remove("inspector-open");
    syncPanelAria();
  });

  /* --------------------------------------------------------- connect flow */
  $("#connect-btn").addEventListener("click", () => connectActive());
  $("#disconnect-btn").addEventListener("click", disconnectActive);
  $("#conn-name").addEventListener("input", (event) => {
    if (!event.target.value.trim()) return;
    $("#hero-name").textContent = event.target.value.trim();
    $("#active-conn-name").textContent = event.target.value.trim();
    if (active) active.name = event.target.value.trim();
    renderConnectionRail();
  });
  const syncEndpoint = () => {
    if (active) {
      active.host = $("#conn-host").value.trim();
      active.port = $("#conn-port").value.trim();
    }
    $("#hero-host").textContent = `${$("#conn-host").value || "—"}:${$("#conn-port").value || "—"} · ${modeLabel($("#conn-mode").value)}`;
    renderConnectionRail();
  };
  $("#conn-host").addEventListener("input", syncEndpoint);
  $("#conn-port").addEventListener("input", syncEndpoint);
  $("#conn-plugin").addEventListener("change", (event) => {
    if (!active) return;
    const next = event.target.value;
    if (active.preset) {
      event.target.value = active.tool;
      event.target.dispatchEvent(new Event("cs-sync"));
      toast("info", "Preset engine is fixed", "Pick a different connection from the rail.");
      return;
    }
    if (active.tool === next) return;
    active.tool = next;
    if (!active.port) {
      active.port = next === "redis" ? "6379" : "3000";
      $("#conn-port").value = active.port;
    }
    connState = "disconnected";
    applyPlugin(next);
    renderAdvancedFields();
    renderConnectionRail();
    updateConnectionUI();
    syncEndpoint();
  });
  $("#conn-mode").addEventListener("change", syncEndpoint);
  $("#conn-env")?.addEventListener("change", (event) => {
    if (!active || active.preset) return;
    active.environment = event.target.value === "stage" ? "stage" : "prod";
    $("#active-env").textContent = envLabel(active.environment);
    updateConnectionUI();
    updateContext();
    renderConnectionRail();
  });

  /* --------------------------------------------------------------- expand */
  let modalReturnFocus = null;
  function trapFocus(modal, event) {
    if (event.key !== "Tab" || modal.hidden) return;
    const focusables = $$("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])", modal)
      .filter((el) => !el.hidden && el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }
  async function copyTextWithFeedback(text, btn, copiedMsg) {
    try {
      await navigator.clipboard.writeText(text);
      flashCopy(btn);
      toast("success", "Copied", copiedMsg);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
      flashCopy(btn);
      toast("success", "Copied", copiedMsg);
    }
  }

  function copyBlockResult(block, btn) {
    const isTable = block.output?.kind === "table";
    const text = isTable
      ? tableCopyText(block)
      : (block.copyText || JSON.stringify(block.rows, null, 2));
    const copiedMsg = isTable ? "Markdown table copied to your clipboard." : "Result copied to your clipboard.";
    return copyTextWithFeedback(text, btn, copiedMsg);
  }

  function toggleCardFold(card, block) {
    if (!card || !block) return;
    const collapsed = !card.classList.contains("is-collapsed");
    block.collapsed = collapsed;
    card.classList.toggle("is-collapsed", collapsed);
    const foldBtn = card.querySelector('[data-action="fold"]');
    if (foldBtn) {
      foldBtn.setAttribute("aria-expanded", String(!collapsed));
      foldBtn.setAttribute("aria-label", collapsed ? "Expand result body" : "Collapse result body");
    }
  }

  let cellReturnFocus = null;
  let cellRawText = "";
  let cellPrettyText = "";
  let cellIsPretty = false;
  let cellIsJson = false;

  function renderCellBody() {
    const body = $("#cell-body");
    if (!body) return;
    const text = cellIsPretty ? cellPrettyText : cellRawText;
    if (cellIsJson && text.length <= 200000) body.innerHTML = highlightJson(text);
    else body.textContent = text;
  }

  function openCellModal(colName, value) {
    const modal = $("#cell-modal");
    if (!modal) return;
    cellReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cellIsJson = false;
    if (typeof value === "object" && value !== null) {
      cellRawText = JSON.stringify(value);
      cellPrettyText = JSON.stringify(value, null, 2);
      cellIsJson = true;
    } else {
      cellRawText = String(value);
      cellPrettyText = cellRawText;
      const trimmed = cellRawText.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          cellRawText = JSON.stringify(parsed);
          cellPrettyText = JSON.stringify(parsed, null, 2);
          cellIsJson = true;
        } catch {
          // Leave non-JSON strings as-is
        }
      }
    }
    const canPretty = cellPrettyText !== cellRawText;
    cellIsPretty = canPretty;
    $("#cell-title").textContent = colName || "Cell value";
    const toggleBtn = $("#cell-format-toggle");
    if (toggleBtn) {
      toggleBtn.hidden = !canPretty;
      toggleBtn.textContent = cellIsPretty ? "Minify" : "Pretty";
    }
    renderCellBody();
    modal.hidden = false;
    $("#cell-close")?.focus();
  }

  function closeCellModal() {
    const modal = $("#cell-modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if (cellReturnFocus && document.contains(cellReturnFocus)) cellReturnFocus.focus();
    cellReturnFocus = null;
  }

  function inspectCellTarget(target) {
    const td = target.closest?.("td[data-row-idx][data-col-idx]");
    if (!td) return false;
    const scroller = td.closest(".result-body, .expand-body");
    const block = scroller ? blockForScroller(scroller) : null;
    if (!block) return false;
    const meta = block._meta || tableRowsFor(block);
    const rowIdx = Number(td.dataset.rowIdx);
    const colIdx = Number(td.dataset.colIdx);
    const value = meta?.rows?.[rowIdx]?.[colIdx];
    if (value === undefined || value === null) return false;
    openCellModal(meta?.keys?.[colIdx] || "Cell value", value);
    return true;
  }

  $("#cell-close")?.addEventListener("click", closeCellModal);
  $("#cell-modal")?.addEventListener("mousedown", (event) => { if (event.target === $("#cell-modal")) closeCellModal(); });
  $("#cell-modal")?.addEventListener("keydown", (event) => trapFocus($("#cell-modal"), event));
  $("#cell-format-toggle")?.addEventListener("click", () => {
    cellIsPretty = !cellIsPretty;
    $("#cell-format-toggle").textContent = cellIsPretty ? "Minify" : "Pretty";
    renderCellBody();
  });
  $("#cell-copy")?.addEventListener("click", () => {
    copyTextWithFeedback($("#cell-body")?.textContent || "", $("#cell-copy"), "Cell value copied to your clipboard.");
  });

  function openExpand(block) {
    modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $("#expand-modal").dataset.blockId = block.id;
    $("#expand-title").textContent = block.query;
    $("#expand-body").innerHTML = bodyFor(block);
    $("#expand-modal").hidden = false;
    syncTableFades($("#expand-body"));
    mountTables($("#expand-body"));
    $("#expand-close")?.focus();
  }
  function closeExpand() {
    closeFilterPopover();
    closeCellModal();
    const modal = $("#expand-modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    delete modal.dataset.blockId;
    if (modalReturnFocus && document.contains(modalReturnFocus)) modalReturnFocus.focus();
    modalReturnFocus = null;
  }
  $("#expand-copy")?.addEventListener("click", () => {
    const id = $("#expand-modal")?.dataset.blockId;
    const block = blocks.find((b) => b.id === id);
    if (block) copyBlockResult(block, $("#expand-copy"));
  });
  $("#expand-close").addEventListener("click", closeExpand);
  $("#expand-modal").addEventListener("mousedown", (event) => {
    if (event.target !== $("#expand-modal")) return;
    if (filterPopover) {
      closeFilterPopover();
      return;
    }
    closeExpand();
  });
  $("#expand-modal").addEventListener("keydown", (event) => trapFocus($("#expand-modal"), event));
  $("#expand-body").addEventListener("dblclick", (event) => {
    if (inspectCellTarget(event.target)) {
      window.getSelection?.()?.removeAllRanges?.();
    }
  });
  $("#expand-body").addEventListener("click", (event) => {
    const keyBtn = event.target.closest(".browse-key[data-inspect]");
    if (!keyBtn) return;
    const input = $("#q-redis");
    if (input) {
      input.value = keyBtn.dataset.inspect;
      updateGhost();
      closeExpand();
      runQuery();
    }
  });

  /* ------------------------------------------------------------- actions */
  function clearOutputs() {
    runController?.abort();
    blocks = [];
    pending = null;
    setRunning(false);
    renderOutputs();
    toast("info", "Console cleared", "All result blocks were removed.");
  }
  $("#clear-outputs").addEventListener("click", clearOutputs);
  $("#output-area").addEventListener("dblclick", (event) => {
    if (inspectCellTarget(event.target)) {
      window.getSelection?.()?.removeAllRanges?.();
      return;
    }
    if (event.target.closest("button, a, input")) return;
    const head = event.target.closest(".result-head");
    if (!head) return;
    const card = head.closest(".result-card[data-id]");
    const block = card ? blocks.find((b) => b.id === card.dataset.id) : null;
    toggleCardFold(card, block);
  });
  $("#output-area").addEventListener("click", async (event) => {
    const keyBtn = event.target.closest(".browse-key[data-inspect]");
    if (keyBtn) {
      const input = $("#q-redis");
      if (input) {
        input.value = keyBtn.dataset.inspect;
        updateGhost();
        runQuery();
      }
      return;
    }
    const btn = event.target.closest("[data-action]");
    if (!btn) return;
    const block = blocks.find((b) => b.id === btn.dataset.id);
    if (!block) return;
    if (btn.dataset.action === "close") {
      blocks = blocks.filter((b) => b.id !== block.id);
      $("#output-area").querySelector(`[data-id="${block.id}"]`)?.remove();
      if (!blocks.length && !pending) $("#empty-state").hidden = false;
    } else if (btn.dataset.action === "fold") {
      toggleCardFold(btn.closest(".result-card"), block);
    } else if (btn.dataset.action === "expand") {
      openExpand(block);
    } else if (btn.dataset.action === "copy") {
      await copyBlockResult(block, btn);
    } else if (btn.dataset.action === "rerun") {
      if (restoreHistory({ tool: block.tool, cmd: block.query, format: block.format, connectionId: block.connectionId }, { quiet: true })) runQuery();
    }
  });

  /* ------------------------------------------------------ table sort/filter */
  const tableTimers = new Map();
  let filterPopover = null;
  let suppressFilterScroll = false;
  function blockForTableEvent(event) {
    const host = event.target.closest?.("[data-block-id]") || event.target.closest?.(".result-card[data-id]");
    const id = host?.dataset.blockId || host?.dataset.id;
    return blocks.find((b) => b.id === id) || null;
  }
  function filterPopoverHTML(key, filter) {
    const op = filter && FILTER_OP[filter.op] ? filter.op : "contains";
    const valueless = VALUELESS_OPS.has(op);
    return `<div class="fpop" id="filter-pop" role="dialog" aria-label="Filter ${esc(key)}" data-op="${esc(op)}">
      <div class="fpop-head">${icon("filter")}<span>Filter</span><b>${esc(key)}</b></div>
      <div class="fpop-row"><button type="button" class="fpop-op" data-op-toggle aria-haspopup="listbox" aria-expanded="false"><span data-op-label>${esc(FILTER_OP[op].label)}</span>${icon("chevron", "i fpop-caret")}</button><input class="fpop-value" data-op-value value="${esc(filter?.value || "")}" placeholder="Value" autocomplete="off" spellcheck="false"${valueless ? " disabled" : ""}></div>
      <div class="fpop-menu" data-op-menu hidden role="listbox">${FILTER_OPS.map((item) => `<button type="button" class="fpop-opt${item.id === op ? " is-active" : ""}" data-op-choose="${item.id}" role="option" aria-selected="${item.id === op}">${esc(item.label)}${item.numeric ? "<em>number</em>" : ""}</button>`).join("")}</div>
      <div class="fpop-foot"><button type="button" class="fpop-clear" data-filter-clear>Clear</button><button type="button" class="fpop-apply" data-filter-apply>Apply</button></div>
      <div class="fpop-hint"><kbd>Enter</kbd> apply · <kbd>Esc</kbd> close · filters every row</div>
    </div>`;
  }
  function closeFilterPopover() {
    if (!filterPopover) return;
    filterPopover.pop.remove();
    filterPopover.anchor?.setAttribute("aria-expanded", "false");
    filterPopover = null;
  }
  function openFilterPopover(block, key, anchor, modal) {
    closeFilterPopover();
    document.body.insertAdjacentHTML("beforeend", filterPopoverHTML(key, filterFor(tableView(block), key)));
    const pop = document.querySelector("#filter-pop");
    const rect = anchor.getBoundingClientRect();
    const frame = anchor.closest(".result-card, #expand-modal")?.getBoundingClientRect();
    const width = 246;
    pop.style.left = `${Math.round(Math.max(8, Math.min(rect.left, (frame?.right ?? innerWidth) - width - 8)))}px`;
    pop.style.top = "0px";
    const height = pop.offsetHeight;
    let top = rect.bottom + 6;
    if (top + height > innerHeight - 8) top = Math.max(8, rect.top - height - 6);
    pop.style.top = `${Math.round(top)}px`;
    anchor.setAttribute("aria-expanded", "true");
    filterPopover = { pop, anchor, blockId: block.id, key, modal, rect: anchor.getBoundingClientRect() };
    pop.addEventListener("click", onFilterPopoverClick);
    const input = pop.querySelector("[data-op-value]");
    if (!input.disabled) {
      suppressFilterScroll = true;
      input.focus();
      input.select();
      filterPopover.rect = anchor.getBoundingClientRect();
      requestAnimationFrame(() => { suppressFilterScroll = false; });
    }
  }
  function applyFilterPopover(commit) {
    if (!filterPopover) return;
    const { pop, anchor, blockId, key, modal } = filterPopover;
    const block = blocks.find((b) => b.id === blockId);
    if (!block) { closeFilterPopover(); return; }
    const op = pop.dataset.op || "contains";
    const input = pop.querySelector("[data-op-value]");
    const view = tableView(block);
    if (VALUELESS_OPS.has(op)) setFilter(view, key, op, "");
    else setFilter(view, key, op, input.value);
    refreshTable(block, anchor);
    if (commit) closeFilterPopover();
  }
  function onFilterPopoverClick(event) {
    const pop = filterPopover?.pop;
    if (!pop) return;
    const choose = event.target.closest("[data-op-choose]");
    if (choose) {
      const op = choose.dataset.opChoose;
      pop.dataset.op = op;
      pop.querySelector("[data-op-label]").textContent = FILTER_OP[op].label;
      pop.querySelectorAll("[data-op-choose]").forEach((btn) => {
        const active = btn.dataset.opChoose === op;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
      });
      pop.querySelector("[data-op-menu]").hidden = true;
      pop.querySelector("[data-op-toggle]").setAttribute("aria-expanded", "false");
      const input = pop.querySelector("[data-op-value]");
      input.disabled = VALUELESS_OPS.has(op);
      if (!input.disabled) input.focus();
      applyFilterPopover(false);
      return;
    }
    if (event.target.closest("[data-op-toggle]")) {
      const menu = pop.querySelector("[data-op-menu]");
      menu.hidden = !menu.hidden;
      pop.querySelector("[data-op-toggle]").setAttribute("aria-expanded", String(!menu.hidden));
      return;
    }
    if (event.target.closest("[data-filter-clear]")) {
      const block = blocks.find((b) => b.id === filterPopover.blockId);
      if (block) {
        removeFilter(tableView(block), filterPopover.key);
        refreshTable(block, filterPopover.anchor);
      }
      closeFilterPopover();
      return;
    }
    if (event.target.closest("[data-filter-apply]")) applyFilterPopover(true);
  }
  document.addEventListener("click", (event) => {
    const funnel = event.target.closest?.(".th-filter");
    if (funnel) {
      const block = blockForTableEvent(event);
      if (!block) return;
      if (filterPopover && filterPopover.anchor === funnel) { closeFilterPopover(); return; }
      openFilterPopover(block, funnel.dataset.filterKey, funnel, Boolean(funnel.closest("#expand-modal")));
      return;
    }
    if (filterPopover && !event.target.closest?.("#filter-pop")) closeFilterPopover();
    const sortBtn = event.target.closest?.(".th-sort");
    if (sortBtn) {
      const block = blockForTableEvent(event);
      if (!block) return;
      const view = tableView(block);
      const key = sortBtn.dataset.sortKey;
      const idx = view.sorts.findIndex((rule) => rule.key === key);
      if (idx < 0) view.sorts.push({ key, dir: "asc" });
      else if (view.sorts[idx].dir === "asc") view.sorts[idx].dir = "desc";
      else view.sorts.splice(idx, 1);
      refreshTable(block, sortBtn);
      return;
    }
    const removeChip = event.target.closest?.("[data-chip-remove]");
    if (removeChip) {
      const block = blockForTableEvent(event);
      if (!block) return;
      removeFilter(tableView(block), removeChip.dataset.chipRemove);
      refreshTable(block, removeChip);
      return;
    }
    const sortClear = event.target.closest?.("[data-sort-clear]");
    if (sortClear) {
      const block = blockForTableEvent(event);
      if (!block) return;
      const key = sortClear.dataset.sortClear;
      const view = tableView(block);
      view.sorts = key ? view.sorts.filter((rule) => rule.key !== key) : [];
      refreshTable(block, sortClear);
      return;
    }
    const clearAll = event.target.closest?.("[data-filters-clear]");
    if (clearAll) {
      const block = blockForTableEvent(event);
      if (!block) return;
      const view = tableView(block);
      view.filters = [];
      view.sorts = [];
      closeFilterPopover();
      refreshTable(block, clearAll);
    }
  });
  let draggingChip = null;
  function chipDragMeta(chip) {
    if (!chip) return null;
    if (chip.dataset.sortKey) return { kind: "sort", attr: "data-sort-key", key: chip.dataset.sortKey };
    if (chip.dataset.filterChip) return { kind: "filter", attr: "data-filter-chip", key: chip.dataset.filterChip };
    return null;
  }
  function chipRulesFor(view, kind) {
    return kind === "sort" ? view.sorts : view.filters;
  }
  function clearChipDropMarkers() {
    $$(".tchip.is-dragging").forEach((chip) => chip.classList.remove("is-dragging"));
    $$(".tchip-shadow").forEach((el) => el.remove());
  }
  function ensureChipShadow(strip) {
    if (!draggingChip || !strip) return null;
    let shadow = strip.querySelector(".tchip-shadow");
    if (!shadow) {
      shadow = document.createElement("span");
      shadow.className = "tchip-shadow";
      shadow.setAttribute("aria-hidden", "true");
    }
    shadow.style.width = `${draggingChip.width}px`;
    return shadow;
  }
  function placeChipShadow(strip, clientX) {
    if (!draggingChip || !strip) return;
    const shadow = ensureChipShadow(strip);
    const siblings = [...strip.querySelectorAll(`.tchip[${draggingChip.attr}]`)].filter((el) => el !== draggingChip.el);
    if (!siblings.length) return;
    let insertBeforeEl = null;
    for (const el of siblings) {
      const rect = el.getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) {
        insertBeforeEl = el;
        break;
      }
    }
    if (insertBeforeEl) {
      if (shadow.nextElementSibling !== insertBeforeEl) strip.insertBefore(shadow, insertBeforeEl);
    } else {
      const last = siblings[siblings.length - 1];
      if (last.nextElementSibling !== shadow) last.after(shadow);
    }
  }
  document.addEventListener("dragstart", (event) => {
    const chip = event.target.closest?.(".tchip[draggable='true']");
    const meta = chipDragMeta(chip);
    if (!chip || !meta) return;
    const block = blockForTableEvent(event);
    if (!block) return;
    const strip = chip.closest(".tbl-chips");
    draggingChip = {
      ...meta,
      blockId: block.id,
      el: chip,
      strip,
      scope: chip.closest("#expand-modal, .result-card"),
      width: Math.max(48, Math.round(chip.getBoundingClientRect().width)),
    };
    chip.classList.add("is-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", meta.key);
    }
  });
  document.addEventListener("dragover", (event) => {
    if (!draggingChip) return;
    const strip = event.target.closest?.(".tbl-chips");
    if (!strip || strip !== draggingChip.strip) return;
    const block = blockForTableEvent(event);
    if (!block || block.id !== draggingChip.blockId) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    placeChipShadow(strip, event.clientX);
  });
  document.addEventListener("dragleave", (event) => {
    if (!draggingChip) return;
    const strip = event.target.closest?.(".tbl-chips");
    if (strip && strip === draggingChip.strip && !strip.contains(event.relatedTarget)) {
      strip.querySelector(".tchip-shadow")?.remove();
    }
  });
  document.addEventListener("drop", (event) => {
    if (!draggingChip) return;
    const strip = event.target.closest?.(".tbl-chips");
    if (!strip || strip !== draggingChip.strip) return;
    const block = blockForTableEvent(event);
    if (!block || block.id !== draggingChip.blockId) return;
    event.preventDefault();
    placeChipShadow(strip, event.clientX);
    const shadow = strip.querySelector(".tchip-shadow");
    const view = tableView(block);
    const rules = chipRulesFor(view, draggingChip.kind);
    const fromIdx = rules.findIndex((rule) => rule.key === draggingChip.key);
    if (fromIdx >= 0 && shadow) {
      let targetIdx = 0;
      for (const child of strip.children) {
        if (child === shadow) break;
        if (child !== draggingChip.el && child.hasAttribute?.(draggingChip.attr)) targetIdx += 1;
      }
      const [moved] = rules.splice(fromIdx, 1);
      rules.splice(Math.max(0, Math.min(targetIdx, rules.length)), 0, moved);
    }
    const scope = draggingChip.scope;
    clearChipDropMarkers();
    draggingChip = null;
    refreshTable(block, scope);
  });
  document.addEventListener("dragend", () => {
    clearChipDropMarkers();
    draggingChip = null;
  });
  document.addEventListener("keydown", (event) => {
    const chip = event.target.closest?.(".tchip[draggable='true']");
    const meta = chipDragMeta(chip);
    if (!chip || !meta || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    const block = blockForTableEvent(event);
    if (!block) return;
    const view = tableView(block);
    const rules = chipRulesFor(view, meta.kind);
    if (rules.length < 2) return;
    const idx = rules.findIndex((rule) => rule.key === meta.key);
    const nextIdx = event.key === "ArrowLeft" ? idx - 1 : idx + 1;
    if (idx < 0 || nextIdx < 0 || nextIdx >= rules.length) return;
    event.preventDefault();
    const [moved] = rules.splice(idx, 1);
    rules.splice(nextIdx, 0, moved);
    const scope = chip.closest("#expand-modal, .result-card");
    refreshTable(block, chip);
    scope?.querySelector(`.tchip[${meta.attr}="${CSS.escape(moved.key)}"]`)?.focus();
  });
  document.addEventListener("input", (event) => {
    const input = event.target.closest?.("[data-op-value]");
    if (!input || !filterPopover) return;
    clearTimeout(tableTimers.get("filter"));
    tableTimers.set("filter", setTimeout(() => applyFilterPopover(false), 140));
  });
  document.addEventListener("keydown", (event) => {
    if (!filterPopover) return;
    const { pop } = filterPopover;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      const menu = pop.querySelector("[data-op-menu]");
      if (menu && !menu.hidden) {
        menu.hidden = true;
        pop.querySelector("[data-op-toggle]").setAttribute("aria-expanded", "false");
      } else {
        closeFilterPopover();
      }
      return;
    }
    if (event.key === "Enter" && event.target.closest?.("[data-op-value]")) {
      event.preventDefault();
      applyFilterPopover(true);
    }
  });
  document.addEventListener("scroll", (event) => {
    if (filterPopover && !suppressFilterScroll) {
      const insidePop = event.target === filterPopover.pop || (event.target instanceof Node && filterPopover.pop.contains(event.target));
      if (!insidePop) {
        const r = document.contains(filterPopover.anchor) ? filterPopover.anchor.getBoundingClientRect() : null;
        if (!r || Math.abs(r.left - filterPopover.rect.left) > 2 || Math.abs(r.top - filterPopover.rect.top) > 2) {
          closeFilterPopover();
        }
      }
    }
    const el = event.target;
    if (el instanceof Element) {
      syncTableFade(el);
      scheduleTableWindow(el);
    }
  }, true);
  window.addEventListener("resize", () => { closeFilterPopover(); syncTableFades(); });

  /* --------------------------------------------------------- format/plugin */
  $("#format-seg").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-format]");
    if (btn) setFormat(btn.dataset.format);
  });
  $("#history-filters").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-hfilter]");
    if (!btn) return;
    historyFilter = btn.dataset.hfilter;
    $$("#history-filters button").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    renderHistory();
  });
  $("#history-search").addEventListener("input", renderHistory);
  $("#history-clear")?.addEventListener("click", () => {
    if (!history.length) return;
    history = [];
    persistHistory();
    renderHistory();
    updateTelemetry();
    toast("info", "History cleared", "Command history was cleared.");
  });
  $("#history-list").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-action]");
    if (!btn) return;
    if (btn.dataset.action === "copy-history") {
      copyToClipboard(btn.dataset.cmd || "");
      return;
    }
    const entry = history.find((h) => h.id === btn.dataset.historyId);
    if (!entry) return;
    if (btn.dataset.action === "rerun-history") {
      if (restoreHistory(entry, { quiet: true })) runQuery();
    } else if (btn.dataset.action === "restore-history") {
      restoreHistory(entry);
    }
  });

  /* ------------------------------------------------------------- keyboard */
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (openSelect) closeCustomSelect({ focus: true });
      else if ($("#cell-modal") && !$("#cell-modal").hidden) closeCellModal();
      else if (!$("#expand-modal").hidden) closeExpand();
      else if (!$("#filter-panel").hidden) $("#filter-panel").hidden = true;
      else if ($("#redis-filter-panel") && !$("#redis-filter-panel").hidden) $("#redis-filter-panel").hidden = true;
      else if (!$("#shortcuts-modal").hidden) closeShortcutsHelp();
      else closeMobilePanels();
      return;
    }
    const meta = event.metaKey || event.ctrlKey;
    if (!meta) return;
    const key = event.key.toLowerCase();
    if (key === "k" && event.shiftKey) {
      event.preventDefault();
      closeCustomSelect();
      clearOutputs();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      echoShortcut();
      runQuery();
      return;
    }
    if (event.key === "/") {
      event.preventDefault();
      toggleShortcutsHelp();
      return;
    }
    if (key === "b") {
      event.preventDefault();
      (event.shiftKey ? $("#inspector-toggle") : $("#rail-toggle")).click();
      return;
    }
    if (key === "h" && !event.shiftKey) {
      event.preventDefault();
      openInspector("history");
      return;
    }
    if (key === "f" && event.shiftKey) {
      event.preventDefault();
      cycleFormat();
      return;
    }
    if (key === "e" && !event.shiftKey) {
      event.preventDefault();
      const modal = $("#expand-modal");
      if (modal && !modal.hidden) closeExpand();
      else if (blocks.length) openExpand(blocks[blocks.length - 1]);
      return;
    }
    if (key === "c" && !event.shiftKey) {
      const editing = event.target.closest?.("input, textarea, select, [contenteditable='true']");
      const selection = window.getSelection()?.toString() || "";
      if (editing || selection || !blocks.length) return;
      event.preventDefault();
      $(`.result-card[data-id="${blocks[blocks.length - 1].id}"] [data-action="copy"]`)?.click();
    }
  });

  /* Shortcuts help modal */
  let shortcutsReturnFocus = null;
  function toggleShortcutsHelp() {
    const modal = $("#shortcuts-modal");
    if (!modal) return;
    if (modal.hidden) {
      shortcutsReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      modal.hidden = false;
      $("#shortcuts-filter").focus();
    } else {
      closeShortcutsHelp();
    }
  }

  function closeShortcutsHelp() {
    const modal = $("#shortcuts-modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    $("#shortcuts-filter").value = "";
    filterShortcuts("");
    if (shortcutsReturnFocus && document.contains(shortcutsReturnFocus)) shortcutsReturnFocus.focus();
    shortcutsReturnFocus = null;
  }

  function filterShortcuts(term) {
    const modal = $("#shortcuts-modal");
    if (!modal) return;
    $$(".shortcut-group", modal).forEach((group) => {
      const items = group.querySelectorAll(".shortcut-item");
      let visible = 0;
      items.forEach((item) => {
        const text = item.textContent.toLowerCase();
        const match = text.includes(term);
        item.hidden = !match;
        if (match) visible++;
      });
      group.hidden = visible === 0;
    });
  }

  function createRedisFilterPanel() {
    const composerDock = $(".composer-dock");
    if (!composerDock) return;
    const panel = document.createElement("section");
    panel.className = "filter-panel";
    panel.id = "redis-filter-panel";
    panel.setAttribute("aria-label", "Redis browse builder");
    panel.hidden = false;
    panel.innerHTML = `
      <div class="filter-head">
        <div class="filter-title"><span class="filter-glyph">${icon("search")}</span><div><strong>Browse Redis keys</strong><small>Group keys by prefix using read-only BROWSE</small></div></div>
        <button type="button" class="icon-btn" id="close-redis-filter" aria-label="Close browse panel">${icon("x")}</button>
      </div>
      <div class="filter-body">
        <div class="redis-filter-row">
          <label class="redis-filter-label" for="redis-browse-pattern">Pattern</label>
          <input id="redis-browse-pattern" class="redis-filter-input" data-k="pattern" placeholder="e.g. user:* or *" value="*">
        </div>
        <div class="redis-filter-row">
          <label class="redis-filter-label" for="redis-browse-limit">Limit</label>
          <input id="redis-browse-limit" class="redis-filter-input is-short" data-k="limit" type="number" min="1" max="500" placeholder="200" value="200">
        </div>
        <div class="redis-filter-preview">
          <span>Command</span>
          <code id="generated-scan">BROWSE * LIMIT 200</code>
        </div>
      </div>
      <div class="filter-foot">
        <div class="filter-foot-left">
          <button type="button" class="ghost-btn" id="reset-redis-filter">Reset</button>
        </div>
        <div class="filter-foot-right">
          <button type="button" class="ghost-btn" id="insert-redis-filter">Insert</button>
          <button type="button" class="btn primary small" id="apply-redis-filter">Browse keys</button>
        </div>
      </div>
    `;
    composerDock.insertBefore(panel, composerDock.firstChild);

    const patternInput = panel.querySelector('[data-k="pattern"]');
    const limitInput = panel.querySelector('[data-k="limit"]');
    const generatedScan = panel.querySelector("#generated-scan");

    function updateGeneratedScan() {
      const pattern = patternInput.value.trim() || "*";
      const rawPattern = /\s/.test(pattern) ? `"${pattern.replace(/"/g, '\\"')}"` : pattern;
      const limit = Math.max(1, Math.min(500, parseInt(limitInput.value, 10) || 200));
      generatedScan.textContent = `BROWSE ${rawPattern} LIMIT ${limit}`;
    }

    [patternInput, limitInput].forEach((el) => {
      el.addEventListener("input", updateGeneratedScan);
      el.addEventListener("change", updateGeneratedScan);
    });

    panel.querySelector("#close-redis-filter").addEventListener("click", () => {
      panel.hidden = true;
    });

    panel.querySelector("#reset-redis-filter").addEventListener("click", () => {
      patternInput.value = "*";
      limitInput.value = "200";
      updateGeneratedScan();
    });

    panel.querySelector("#insert-redis-filter").addEventListener("click", () => {
      const input = $("#q-redis");
      if (input) {
        input.value = generatedScan.textContent;
        updateGhost();
        input.focus();
      }
      panel.hidden = true;
    });

    panel.querySelector("#apply-redis-filter").addEventListener("click", () => {
      const input = $("#q-redis");
      if (input) {
        input.value = generatedScan.textContent;
        updateGhost();
      }
      panel.hidden = true;
      runQuery();
    });

    updateGeneratedScan();
  }

  /* ----------------------------------------------------------------- init */
  let knownStateVersion = 0;

  async function refreshBootstrapLive() {
    try {
      const response = await fetch("/bootstrap", { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const data = await response.json();
      if (typeof data.version === "number" && data.version === knownStateVersion) return;
      if (typeof data.version === "number") knownStateVersion = data.version;
      presetConfig = data.presets && Array.isArray(data.presets.profiles) ? data.presets : { profiles: [] };
      pythonIDE = data.pythonIde && data.pythonIde.enabled === true && typeof data.pythonIde.path === "string" ? { enabled: true, path: data.pythonIde.path } : { enabled: false, path: "" };
      rebuildConnections();
      renderRunnerLink();
      if (active) {
        const refreshed = connections.find((c) => c.id === active.id);
        if (refreshed) {
          active = { ...refreshed };
        } else if (active.preset) {
          active = null;
        }
      }
      renderConnectionRail();
      await refreshActiveConnections();
      updateConnectionUI();
    } catch {
      /* Ignore transient background refresh errors. */
    }
  }

  function startLivePresetSync() {
    if (typeof EventSource === "function") {
      const source = new EventSource("/events");
      source.addEventListener("presets", (event) => {
        try {
          const payload = JSON.parse(event.data || "{}");
          if (typeof payload.version === "number" && payload.version !== knownStateVersion) {
            refreshBootstrapLive();
          }
        } catch {
          refreshBootstrapLive();
        }
      });
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refreshBootstrapLive();
    });
  }

  async function bootstrap() {
    let data = { tools: [], presets: { profiles: [] } };
    try {
      const response = await fetch("/bootstrap", { headers: { Accept: "application/json" } });
      if (response.ok) data = await response.json();
    } catch (error) {
      console.warn("Orby bootstrap failed", error);
    }
    knownStateVersion = typeof data.version === "number" ? data.version : 0;
    tools = Array.isArray(data.tools) ? data.tools : [];
    presetConfig = data.presets && Array.isArray(data.presets.profiles) ? data.presets : { profiles: [] };
    pythonIDE = data.pythonIde && data.pythonIde.enabled === true && typeof data.pythonIde.path === "string" ? { enabled: true, path: data.pythonIde.path } : { enabled: false, path: "" };
    savedConnections = loadSavedConnections();
    rebuildConnections();
    renderTools();
    $("#conn-plugin")?.dispatchEvent(new Event("cs-sync"));
    renderRunnerLink();
    /* First open lands on the empty state: no connection is selected and no
       composer is shown until the user picks one or clicks + New connection. */
    active = null;
    renderAdvancedFields();
    renderConnectionRail();
    updateConnectionUI();
    await refreshActiveConnections();
    if (connState === "reachable") await loadOptionsForActive();
    setRunning(false);
    startLivePresetSync();
  }

  const initialLayout = loadPanelLayout();
  $("#workspace")?.classList.toggle("rail-closed", initialLayout.railClosed);
  $("#workspace")?.classList.toggle("inspector-closed", initialLayout.inspectorClosed);
  document.documentElement.classList.remove("pre-rail-closed", "pre-inspector-closed");
  document.documentElement.style.removeProperty("--pre-inspector-w");
  applyInspectorWidth(initialLayout.inspectorWidth);
  syncPanelAria();

  history = loadHistory();
  updateTelemetry();
  updateConnectionUI();
  renderFilters();
  enhanceSelects(document);
  renderHistory();
  renderOutputs();
  setTab("connection");
  $("#run-btn").addEventListener("click", runQuery);
  $("#shortcuts-open")?.addEventListener("click", toggleShortcutsHelp);
  $("#history-count").textContent = String(history.length);
  requestAnimationFrame(moveIndicator);
  window.addEventListener("load", moveIndicator);

  // Shortcuts modal events
  const shortcutsModal = $("#shortcuts-modal");
  if (shortcutsModal) {
    shortcutsModal.addEventListener("click", (e) => {
      if (e.target === shortcutsModal) closeShortcutsHelp();
    });
    shortcutsModal.addEventListener("keydown", (e) => trapFocus(shortcutsModal, e));
    $("#shortcuts-close")?.addEventListener("click", closeShortcutsHelp);
    $("#shortcuts-filter")?.addEventListener("input", (e) => filterShortcuts(e.target.value.toLowerCase()));
  }

  bootstrap();
})();
