/* Orby Observatory — experimental UI wired to the Orby server. */
import { connectionGroups, mergeConnections } from "/static/preconfigured_connections.mjs";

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
  const THEME_KEY = "orby_mock_theme";
  const CONNECTION_KEY = "orby_connections_v1";
  const SESSION_KEY = "orby_browser_session_v1";
  const RAW_PREVIEW_CHARS = 20000;
  const RAW_EXPAND_CHARS = 200000;
  let tools = [];
  let presetConfig = { profiles: [] };
  let savedConnections = [];
  let conns = [];
  let active = null;
  let manual = { id: newID(), name: "New connection", tool: "aerospike", host: "", port: "", mode: "single", environment: "prod", fields: {}, profile: "saved", preset: false };
  let manualDraft = false;
  const browserSessionID = loadBrowserSessionID();
  let activeConnectionIDs = new Set();
  let connState = "disconnected";
  let connectionFilter = "all";
  let connectionSort = "default";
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

  function rebuildConnections() {
    conns = mergeConnections(savedConnections, presetConfig);
    if (manualDraft && !conns.some((conn) => conn.id === manual.id)) conns.unshift(manual);
    conns = conns.map((conn) => conn === manual ? conn : { ...conn, preset: Boolean(conn.preset || String(conn.id).startsWith("preset:")) });
    $("#workspace-summary").textContent = `${conns.length} connection${conns.length === 1 ? "" : "s"} · local session`;
  }

  function renderConnectionRail() {
    const host = $("#connection-list");
    if (!host) return;
    host.innerHTML = connectionGroups(conns, presetConfig.profiles).map((group) => {
      let items = group.connections;
      if (connectionSort === "name") items = [...items].sort((a, b) => String(a.name).localeCompare(String(b.name)));
      const cards = items.map((conn) => {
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
      return `<section class="conn-group" data-group="${esc(group.profile)}"><header class="conn-group-head"><span>${esc(group.label)}</span><span class="group-count">${group.connections.length}</span></header>${cards}</section>`;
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
      button.hidden = !formats.includes(button.dataset.format);
      button.classList.toggle("is-active", button.dataset.format === format);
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

  function updateConnectionUI() {
    if (!active) return;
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
    if (readout) {
      readout.classList.toggle("is-stage", stage);
      const label = $("#conn-env-label");
      if (label) label.textContent = stage ? "Stage (read/write)" : "Production (read-only)";
    }
    const chip = $(".readonly-chip");
    chip.innerHTML = `<svg class="i"><use href="#i-${stage ? "alert" : "check"}"/></svg>${stage ? "Stage · writes" : "Read only"}`;
    chip.classList.toggle("is-stage", stage);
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
      copyText: output.kind === "json" || output.kind === "raw" ? (output.text || "") : "",
      connectionId: data.connection?.id || request.connectionId,
    };
  }

  function jsonTextBody(text, full = false) {
    let value;
    try { value = JSON.parse(text || "null"); } catch { return rawTextBody(text, full); }
    const rows = Array.isArray(value) ? value : [value];
    return jsonBody(rows, full, rows.length);
  }

  function tablePayloadBody(block) {
    return tableRowsBody(block, tableRowsFor(block), tableView(block));
  }

  function rawTextBody(text, full = false) {
    const raw = text || "";
    const limit = full ? RAW_EXPAND_CHARS : RAW_PREVIEW_CHARS;
    const shown = raw.length > limit ? raw.slice(0, limit) : raw;
    const note = raw.length > limit
      ? `<div class="preview-note">Showing first ${compact(limit)} of ${compact(raw.length)} characters</div>`
      : "";
    return `<pre class="raw-out">${esc(shown)}</pre>${note}`;
  }

  function browseBody(browse) {
    return `<pre class="raw-out">${esc(JSON.stringify(browse || {}, null, 2))}</pre>`;
  }

  function toast(kind, title, message = "") {
    const host = $("#toasts");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.innerHTML = `
      <span class="t-icon">${icon(kind === "success" ? "check" : kind === "error" ? "alert" : "zap")}</span>
      <span><strong>${esc(title)}</strong>${message ? `<small>${esc(message)}</small>` : ""}</span>`;
    host.appendChild(el);
    while (host.children.length > 3) host.firstElementChild.remove();
    setTimeout(() => {
      el.classList.add("is-out");
      setTimeout(() => el.remove(), 300);
    }, 3400);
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
      label.textContent = option ? option.textContent : "";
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
      .map((option, index) => `<div class="cs-option" role="option" data-index="${index}" aria-selected="${index === select.selectedIndex}"><span>${esc(option.textContent)}</span>${icon("check", "i cs-check")}</div>`)
      .join("");
    document.body.appendChild(menu);

    const width = Math.min(Math.max(rect.width, 150), 300);
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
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

  /* ---------------------------------------------------------------- theme */
  const applyTheme = (theme) => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
    const btn = $("#theme-toggle");
    btn.setAttribute("aria-label", theme === "void" ? "Switch to daylight theme" : "Switch to void theme");
  };
  const savedTheme = localStorage.getItem(THEME_KEY);
  if (savedTheme === "void" || savedTheme === "dawn") document.documentElement.dataset.theme = savedTheme;

  $("#theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dawn" ? "void" : "dawn";
    applyTheme(next);
    toast("info", next === "dawn" ? "Dawn palette engaged" : "Void palette engaged", "Theme preference stored locally.");
  });

  /* ----------------------------------------------------------------- clock */
  const tickClock = () => {
    const now = new Date();
    $("#mission-clock").textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  };
  tickClock();
  setInterval(tickClock, 15000);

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
      const metadata = previous.metadata ?? true;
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
          <input class="q-input" id="q-redis" placeholder="GET user:42" autocomplete="off" spellcheck="false" aria-label="Redis command">
          <div class="ghost-layer" id="ghost-layer" aria-hidden="true"><span class="g-typed"></span><span class="g-sugg"></span></div>
        </div>
        <label class="q-check"><input type="checkbox" checked>${icon("check")}Read-safe</label>`;
      $("#composer-context").textContent = `db${$("#advanced-body [data-field='dbIndex']")?.value || active?.fields?.dbIndex || "0"} · read-only allow-list`;
      const input = $("#q-redis");
      input.value = previous.redis || "";
      input.addEventListener("input", updateGhost);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Tab" && suggestionFor(input.value)) {
          event.preventDefault();
          input.value += suggestionFor(input.value);
          updateGhost();
        }
      });
      updateGhost();
    }
    updateContext();
    enhanceSelects(start);
  }

  function updateContext() {
    if (plugin !== "aerospike") return;
    const ns = $("#q-namespace")?.value || optionCache.namespaces[0] || "test";
    const set = $("#q-set")?.value || optionCache.sets[0] || "users";
    $("#composer-context").textContent = `${ns}.${set}`;
    const active = filters.filter((filter) => filter.bin.trim() && String(filter.value).trim()).length;
    if (active) $("#composer-context").textContent += ` · ${active} filter${active > 1 ? "s" : ""}`;
  }

  const READ_COMMANDS = [
    "GET", "MGET", "STRLEN", "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS",
    "LRANGE", "LLEN", "LINDEX", "SMEMBERS", "SCARD", "SISMEMBER", "ZRANGE", "ZREVRANGE", "ZSCORE",
    "ZCARD", "XRANGE", "XREVRANGE", "XLEN", "SCAN", "TYPE", "TTL", "PTTL", "EXISTS", "INFO",
    "DBSIZE", "KEYS", "PING", "ECHO",
  ];
  const suggestionFor = (value) => {
    const trimmed = value.replace(/^\s+/, "");
    if (!trimmed || /\s$/.test(trimmed)) return "";
    const upper = trimmed.toUpperCase();
    if (!upper.includes(" ")) {
      const match = READ_COMMANDS.find((c) => c.startsWith(upper) && c !== upper);
      return match ? match.slice(upper.length) : "";
    }
    const word = upper.split(/\s+/).pop();
    if (!word) return "";
    const pool = ["MATCH", "COUNT", "WITHSCORES", "LIMIT", "ASC", "DESC", "STREAM", "MEMORY"];
    const match = pool.find((c) => c.startsWith(word) && c !== word);
    return match ? match.slice(word.length) : "";
  };
  function updateGhost() {
    const layer = $("#ghost-layer");
    if (!layer) return;
    const input = $("#q-redis");
    layer.querySelector(".g-typed").textContent = input.value;
    layer.querySelector(".g-sugg").textContent = suggestionFor(input.value);
  }

  function applyPlugin(next) {
    plugin = next;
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
  const JSON_LINE_H = 19;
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
  function renderJsonWindow(scroller) {
    const pre = scroller?.querySelector?.(":scope > pre.json-virt");
    if (!pre) return;
    const lines = blockForScroller(scroller)?._jsonLines;
    if (!lines) return;
    if (!pre._lineH) {
      const probe = pre.querySelector(".json-line");
      if (probe) pre._lineH = probe.getBoundingClientRect().height || JSON_LINE_H;
    }
    const lineH = pre._lineH || JSON_LINE_H;
    const rect = scroller.getBoundingClientRect();
    const hidden = Math.max(0, rect.top - pre.getBoundingClientRect().top);
    const visible = Math.max(160, rect.height);
    const start = Math.max(0, Math.floor(hidden / lineH) - JSON_OVERSCAN);
    const end = Math.min(lines.length, Math.ceil((hidden + visible) / lineH) + JSON_OVERSCAN);
    pre.innerHTML = jsonWindowHTML(lines, start, end, lineH);
  }
  function scheduleJsonWindow(scroller) {
    if (!scroller || scroller._jsonRaf) return;
    scroller._jsonRaf = requestAnimationFrame(() => { scroller._jsonRaf = 0; renderJsonWindow(scroller); });
  }
  const CELL_MAX = 320;
  function cell(value) {
    if (value === null || value === undefined) return `<td class="cell-null">NULL</td>`;
    if (typeof value === "number") return `<td class="cell-num">${value}</td>`;
    if (typeof value === "boolean") return `<td class="cell-bool">${value}</td>`;
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    if (text.length > CELL_MAX) {
      return `<td class="cell-long" title="Truncated · switch to JSON for the full value">${esc(text.slice(0, CELL_MAX))}…</td>`;
    }
    return `<td>${esc(text)}</td>`;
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
    if (!block.view) block.view = { sort: null, filters: [] };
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
    if (view.sort) {
      const column = keys.indexOf(view.sort.key);
      if (column >= 0) {
        const direction = view.sort.dir === "desc" ? -1 : 1;
        const decorated = visible.map((item) => ({ ...item, key: naturalKey(item.row[column]) }));
        decorated.sort((a, b) => {
          if (!a.key && !b.key) return a.index - b.index;
          if (!a.key) return 1;
          if (!b.key) return -1;
          const order = a.key.num !== null && b.key.num !== null
            ? a.key.num - b.key.num
            : a.key.text < b.key.text ? -1 : a.key.text > b.key.text ? 1 : 0;
          return order ? order * direction : a.index - b.index;
        });
        visible = decorated;
      }
    }
    const meta = { keys, rows: visible.map((item) => item.row), total: rows.length, filtered: view.filters.length > 0 };
    block._meta = meta;
    return meta;
  }
  const TABLE_ROW_H = 28;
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
      + rows.slice(start, end).map((row) => `<tr>${keys.map((_, index) => cell(row[index])).join("")}</tr>`).join("")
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
          syncTableFade(scroller);
        }, { passive: true });
      }
      if (scroller.querySelector(":scope > .result-table")) renderTableWindow(scroller);
      if (scroller.querySelector(":scope > pre.json-virt")) renderJsonWindow(scroller);
    });
  }
  function tableHeadHTML(keys, view) {
    return keys.map((key, column) => {
      const active = view.sort && view.sort.key === key ? view.sort.dir : "";
      const filtered = Boolean(filterFor(view, key));
      return `<th data-col="${column}"${active ? ` aria-sort="${active === "asc" ? "ascending" : "descending"}"` : ""}${filtered ? ` class="has-filter"` : ""}><button type="button" class="th-sort${active ? ` is-${active}` : ""}" data-sort-key="${esc(key)}" title="Sort by ${esc(key)}"><span>${esc(key)}</span>${icon("chevron", "i th-caret")}</button><button type="button" class="th-filter${filtered ? " on" : ""}" data-filter-key="${esc(key)}" title="Filter ${esc(key)}" aria-label="Filter ${esc(key)}" aria-expanded="false">${icon("filter")}</button></th>`;
    }).join("");
  }
  function tableChipsHTML(meta, view) {
    const active = view.filters.length > 0 || Boolean(view.sort);
    if (!active) return "";
    const chips = view.filters.map((filter) => {
      const op = FILTER_OP[filter.op] || FILTER_OP.contains;
      const value = VALUELESS_OPS.has(filter.op) ? "" : `<span class="chip-v">${esc(filter.value)}</span>`;
      return `<span class="tchip"><span class="chip-k">${esc(filter.key)}</span><span class="chip-o">${esc(op.label)}</span>${value}<button type="button" class="chip-x" data-chip-remove="${esc(filter.key)}" aria-label="Remove ${esc(filter.key)} filter">${icon("x")}</button></span>`;
    });
    if (view.sort) {
      chips.push(`<span class="tchip is-sort"><span class="chip-k">sort</span><span class="chip-v">${esc(view.sort.key)}</span><span class="chip-o">${view.sort.dir === "asc" ? "↑" : "↓"}</span><button type="button" class="chip-x" data-sort-clear aria-label="Clear sort">${icon("x")}</button></span>`);
    }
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
  function refreshTable(block, node) {
    const scope = node.closest?.("#expand-modal") || node.closest?.(".result-card");
    if (!scope) return;
    const meta = tableRowsFor(block);
    const view = tableView(block);
    const tbody = scope.querySelector(".result-table tbody");
    if (!tbody) return;
    const table = tbody.closest(".result-table");
    const scroller = tbody.closest(".result-body, .expand-body");
    tbody.innerHTML = tableWindowHTML(meta.keys, meta.rows, 0, Math.min(meta.rows.length, TABLE_INITIAL), table._rowH || TABLE_ROW_H);
    if (scroller) scroller.scrollTop = 0;
    const chips = tableChipsHTML(meta, view);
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
      const active = view.sort && view.sort.key === key ? view.sort.dir : "";
      if (active) th.setAttribute("aria-sort", active === "asc" ? "ascending" : "descending");
      else th.removeAttribute("aria-sort");
      const btn = th.querySelector(".th-sort");
      if (btn) {
        btn.classList.toggle("is-asc", active === "asc");
        btn.classList.toggle("is-desc", active === "desc");
      }
      const filtered = Boolean(filterFor(view, key));
      th.classList.toggle("has-filter", filtered);
      th.querySelector(".th-filter")?.classList.toggle("on", filtered);
    });
    syncTableFade(scroller);
    renderTableWindow(scroller);
  }
  function tableCopyText(block) {
    const meta = block._meta || tableRowsFor(block);
    const rows = meta.rows.slice(0, TABLE_COPY_MAX);
    return JSON.stringify(rows.map((row) => Object.fromEntries(meta.keys.map((key, index) => [key, row[index]]))), null, 2);
  }
  function rowCount(block) {
    if (typeof block.count === "number" && block.count > 0) return block.count;
    const output = block.output || {};
    if (output.kind === "table" && Array.isArray(output.rows)) return output.rows.length;
    return Array.isArray(block.rows) ? block.rows.length : 0;
  }

  function bodyFor(block, full = false) {
    if (block.error) {
      return `<div class="error-body"><span class="error-icon">${icon("alert")}</span><p>${esc(block.error.message)}<span>${esc(block.error.hint || "")}</span></p></div>`;
    }
    const output = block.output || {};
    if (output.kind === "table") return tablePayloadBody(block);
    if (output.kind === "raw") return rawTextBody(output.text, full);
    if (output.kind === "browse") return browseBody(output.browse);
    if (Array.isArray(output.preview)) return jsonBody(block, output.preview);
    return jsonTextBody(output.text, full);
  }
  function resultCard(block, enter = false) {
    const isRedis = block.tool === "redis";
    const count = rowCount(block);
    const countText = block.error ? "0 rows" : block.countLabel || `${compact(count)} ${count === 1 ? "row" : "rows"}`;
    return `<article class="result-card${block.error ? " is-error" : ""}${enter ? " is-new" : ""}" data-id="${block.id}" data-tool="${block.tool}">
      <span class="result-rail"></span>
      <div class="result-head">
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
      status.innerHTML = `<span class="dot warn"></span>Executing · ${plugin === "redis" ? "allow-listed command" : "scan in progress"}<span class="burn-clock" id="burn-clock">T+0.0s</span>`;
      burnRaf = requestAnimationFrame(tickBurn);
    } else {
      status.innerHTML = `<span class="dot ok"></span>Ready · read-only`;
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
    btn.classList.add("is-copied");
    btn.innerHTML = icon("check");
    setTimeout(() => { btn.classList.remove("is-copied"); btn.innerHTML = icon("copy"); }, 1200);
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
    const query = composeQuery();
    if (!query) {
      toast("error", "Nothing to run", plugin === "redis" ? "Enter a read command first." : "Choose a namespace and set first.");
      return;
    }
    if (!active) {
      toast("error", "No connection selected", "Choose a connection before running a query.");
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
      addHistory(block);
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
        addHistory(block);
        toast("error", "Query failed", error.message || "Network error");
      }
    } finally {
      runController = null;
      pending = null;
      setRunning(false);
      if (!blocks.length) $("#empty-state").hidden = false;
    }
  }

  function updateStats(block) {
    $("#stat-rows").textContent = compact(rowCount(block));
    const total = history.length;
    const ok = history.filter((item) => item.ok).length;
    const success = total ? ((ok / total) * 100).toFixed(1) : "100";
    $('[data-telemetry="queries"]').textContent = String(total);
    $('[data-telemetry="success"]').textContent = success;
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
      html += `<button type="button" class="hist-item" data-history-id="${esc(h.id)}" style="grid-template-columns: 27px minmax(0, 1fr) auto; align-items:center;">
        <span class="hist-badge ${esc(h.tool)}">${h.tool === "redis" ? "R" : "AS"}</span>
        <span class="hist-copy" style="min-width:0;"><span class="hist-cmd">${esc(h.cmd)}</span>
          <span class="hist-meta"><span class="${h.ok ? "ok" : "bad"}">${h.ok ? "ok" : "error"}</span>· ${h.rows} ${h.rows === 1 ? "row" : "rows"}</span></span>
        <span class="hist-actions" style="display:flex;gap:4px;align-items:center;">
          <button type="button" class="icon-btn" title="Copy query" data-action="copy-history" data-cmd="${esc(h.cmd)}"><svg class="i"><use href="#i-copy"/></svg></button>
          <button type="button" class="icon-btn" title="Rerun" data-action="rerun-history" data-history-id="${esc(h.id)}"><svg class="i"><use href="#i-refresh"/></svg></button>
          <button type="button" class="icon-btn" title="Expand" data-action="restore-history" data-history-id="${esc(h.id)}"><svg class="i"><use href="#i-expand"/></svg></button>
        </span>
      </button>`;
    });
    host.innerHTML = html;
    $("#history-count").textContent = String(history.length);

    // Attach event listeners for history actions
    host.querySelectorAll("[data-action='copy-history']").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        copyToClipboard(btn.dataset.cmd);
      });
    });
    host.querySelectorAll("[data-action='rerun-history']").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const entry = history.find((h) => h.id === btn.dataset.historyId);
        if (entry) {
          restoreHistory(entry);
          runQuery();
        }
      });
    });
    host.querySelectorAll("[data-action='restore-history']").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const entry = history.find((h) => h.id === btn.dataset.historyId);
        if (entry) restoreHistory(entry);
      });
    });
  }

  function addHistory(block) {
    history.unshift({
      id: newID(),
      tool: block.tool,
      cmd: block.query,
      format: block.format,
      createdAt: new Date().toISOString(),
      rows: block.error ? 0 : rowCount(block),
      ok: !block.error,
      connectionId: block.connectionId,
    });
    if (history.length > 100) history.pop();
    if ($("#panel-history").hidden === false) renderHistory();
    $("#history-count").textContent = String(history.length);
  }

  function restoreHistory(entry) {
    if (!entry) return;
    if (entry.connectionId && conns.some((conn) => conn.id === entry.connectionId)) selectConnection(entry.connectionId, true);
    else if (active?.tool !== entry.tool) {
      toast("info", "Pick a matching connection", "This history entry belongs to another engine.");
      return;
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
        updateContext();
      }
      if ($("#q-pk")) $("#q-pk").value = primaryKey ? primaryKey[1] : "";
      if ($("#q-limit") && limit) $("#q-limit").value = limit[1];
    }
    if (entry.format) setFormat(entry.format);
    toast("info", "History restored", "Composer is ready — press Run to replay.");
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
        const row = `<div class="cond-row" data-i="${i}">
          <button type="button" class="logic-chip" data-act="connector" title="Toggle AND / OR">${f.connector}</button>
          <input class="cond-bin" data-k="bin" value="${esc(f.bin)}" placeholder="bin name" aria-label="Bin" autocomplete="off" spellcheck="false">
          <select data-k="type" aria-label="Bin type">${typeOptions}</select>
          <select data-k="op" aria-label="Operator">${operatorOptions}</select>
          <input class="cond-value" data-k="value" value="${esc(f.value)}" aria-label="Value" autocomplete="off" spellcheck="false">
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
    $("#composer-status").innerHTML = `<span class="dot ok"></span>${n ? `${n} filter${n > 1 ? "s" : ""} staged · read-only` : "Ready · read-only"}`;
    if (n) toast("success", "Expression applied", `${n} condition${n > 1 ? "s" : ""} will run before the scan.`);
  }
  $("#filter-btn").addEventListener("click", () => {
    if (plugin === "redis") {
      const panel = $("#redis-filter-panel");
      if (!panel) {
        createRedisFilterPanel();
      } else {
        panel.hidden = !panel.hidden;
      }
      return;
    }
    const panel = $("#filter-panel");
    panel.hidden = !panel.hidden;
    if (!panel.hidden) {
      if (!filters.length) filters.push(defaultFilter(false));
      renderFilters();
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
    plugin = conn.tool || plugin;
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
    const card = event.target.closest(".conn-card");
    if (card) selectConnection(card.dataset.connId);
  });
  $("#conn-filter").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-filter]");
    if (!btn) return;
    $$("#conn-filter button").forEach((b) => b.classList.toggle("is-active", b === btn));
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
  $("#rail-sort").addEventListener("click", () => {
    connectionSort = connectionSort === "name" ? "default" : "name";
    renderConnectionRail();
    toast("info", connectionSort === "name" ? "Sorted by name" : "Preset order restored", "Connection rail updated.");
  });
  $("#rail-settings").addEventListener("click", () => openInspector("connection"));

  /* -------------------------------------------------------------- panels */
  const wide = () => !window.matchMedia("(max-width: 820px)").matches;
  function closeMobilePanels() {
    $("#workspace").classList.remove("rail-open", "inspector-open");
  }
  function openInspector(tab = "connection") {
    if (window.matchMedia("(max-width: 1024px)").matches) {
      $("#workspace").classList.remove("inspector-closed");
      $("#workspace").classList.add("inspector-open");
    } else {
      $("#workspace").classList.remove("inspector-open");
      $("#workspace").classList.remove("inspector-closed");
    }
    setTab(tab);
  }
  $("#rail-toggle").addEventListener("click", () => {
    const ws = $("#workspace");
    if (wide()) {
      ws.classList.remove("rail-open");
      ws.classList.toggle("rail-closed");
    } else {
      ws.classList.remove("rail-closed");
      ws.classList.toggle("rail-open");
      ws.classList.remove("inspector-open");
    }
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
    }
  });
  $("#inspector-close").addEventListener("click", closeMobilePanels);
  $("#scrim").addEventListener("click", closeMobilePanels);
  window.addEventListener("resize", () => {
    moveIndicator();
    const ws = $("#workspace");
    if (!window.matchMedia("(max-width: 820px)").matches) ws.classList.remove("rail-open");
    if (!window.matchMedia("(max-width: 1024px)").matches) ws.classList.remove("inspector-open");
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

  /* -------------------------------------------------------------- palette */
  const palette = $("#cmdk");
  let paletteItems = [];
  let paletteIndex = 0;
  function buildPalette() {
    const items = [
      { group: "Actions", title: "Run query", sub: "Execute the current composer query", icon: "play", keys: ["⌘", "↵"], run: runQuery },
      { group: "Actions", title: "Clear console", sub: "Remove all result blocks", icon: "trash", keys: [], run: clearOutputs },
      { group: "Actions", title: "Toggle theme", sub: "Switch void / dawn palette", icon: "moon", keys: [], run: () => $("#theme-toggle").click() },
      { group: "Actions", title: "Toggle connections rail", sub: "Show or hide saved connections", icon: "panel-left", keys: [], run: () => $("#rail-toggle").click() },
      { group: "Actions", title: "Toggle inspector", sub: "Connection settings and history", icon: "panel-right", keys: [], run: () => $("#inspector-toggle").click() },
      { group: "Actions", title: "Open history", sub: "Search the last 100 commands", icon: "history", keys: [], run: () => openInspector("history") },
      { group: "Actions", title: "Build expression filter", sub: "Native Aerospike conditions", icon: "filter", keys: [], run: () => {
        if (active?.tool !== "aerospike") {
          toast("info", "Pick an Aerospike connection", "Filters use native Aerospike expressions.");
          return;
        }
        $("#filter-panel").hidden = false;
        renderFilters();
      } },
    ];
    conns.forEach((c) => {
      items.push({
        group: "Connections",
        title: `Connect · ${c.name || "New connection"}`,
        sub: `${c.tool} · ${c.host || "—"} · ${envLabel(c.environment)}`,
        icon: c.tool === "redis" ? "terminal" : "db",
        keys: [],
        run: () => { selectConnection(c.id); openInspector("connection"); },
      });
    });
    return items;
  }
  function renderPalette() {
    const term = $("#cmdk-input").value.trim().toLowerCase();
    const all = buildPalette();
    paletteItems = all.filter((i) => `${i.title} ${i.sub} ${i.group}`.toLowerCase().includes(term));
    if (paletteIndex >= paletteItems.length) paletteIndex = 0;
    const list = $("#cmdk-list");
    if (!paletteItems.length) {
      list.innerHTML = "";
      $("#cmdk-empty").hidden = false;
      return;
    }
    $("#cmdk-empty").hidden = true;
    let lastGroup = "";
    list.innerHTML = paletteItems
      .map((item, i) => {
        let head = "";
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          head = `<div class="palette-group">${item.group}</div>`;
        }
        return `${head}<button type="button" class="palette-item${i === paletteIndex ? " is-selected" : ""}" data-i="${i}" role="option" aria-selected="${i === paletteIndex}">
          <span class="p-icon">${icon(item.icon)}</span>
          <span class="p-copy"><strong>${esc(item.title)}</strong><small>${esc(item.sub)}</small></span>
          ${item.keys.length ? `<span class="keycap-group">${item.keys.map((k) => `<kbd>${k}</kbd>`).join("")}</span>` : ""}
        </button>`;
      })
      .join("");
  }
  function openPalette() {
    palette.hidden = false;
    $("#cmdk-input").value = "";
    paletteIndex = 0;
    renderPalette();
    setTimeout(() => $("#cmdk-input").focus(), 30);
  }
  function closePalette() {
    palette.hidden = true;
  }
  function paletteChoose() {
    const item = paletteItems[paletteIndex];
    if (!item) return;
    closePalette();
    item.run();
  }
  $("#cmdk-open").addEventListener("click", openPalette);
  $("#cmdk-input").addEventListener("input", () => { paletteIndex = 0; renderPalette(); });
  $("#cmdk-input").addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!paletteItems.length) return;
      paletteIndex = (paletteIndex + (event.key === "ArrowDown" ? 1 : -1) + paletteItems.length) % paletteItems.length;
      renderPalette();
      $$(".palette-item")[paletteIndex]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      paletteChoose();
    } else if (event.key === "Escape") {
      closePalette();
    }
  });
  $("#cmdk-list").addEventListener("click", (event) => {
    const item = event.target.closest(".palette-item");
    if (!item) return;
    paletteIndex = Number(item.dataset.i);
    paletteChoose();
  });
  palette.addEventListener("mousedown", (event) => { if (event.target === palette) closePalette(); });

  /* --------------------------------------------------------------- expand */
  function openExpand(block) {
    $("#expand-modal").dataset.blockId = block.id;
    $("#expand-title").textContent = block.query;
    $("#expand-body").innerHTML = bodyFor(block, true);
    $("#expand-modal").hidden = false;
    syncTableFades($("#expand-body"));
    mountTables($("#expand-body"));
  }
  $("#expand-close").addEventListener("click", () => { $("#expand-modal").hidden = true; });
  $("#expand-modal").addEventListener("mousedown", (event) => { if (event.target === $("#expand-modal")) $("#expand-modal").hidden = true; });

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
  $("#output-area").addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-action]");
    if (!btn) return;
    const block = blocks.find((b) => b.id === btn.dataset.id);
    if (!block) return;
    if (btn.dataset.action === "close") {
      blocks = blocks.filter((b) => b.id !== block.id);
      $("#output-area").querySelector(`[data-id="${block.id}"]`)?.remove();
      if (!blocks.length && !pending) $("#empty-state").hidden = false;
    } else if (btn.dataset.action === "expand") {
      openExpand(block);
    } else if (btn.dataset.action === "copy") {
      const text = block.copyText || (block.output?.kind === "table" ? tableCopyText(block) : JSON.stringify(block.rows, null, 2));
      try {
        await navigator.clipboard.writeText(text);
        flashCopy(btn);
        toast("success", "Copied", "Result JSON is on your clipboard.");
      } catch {
        const area = document.createElement("textarea");
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
        flashCopy(btn);
        toast("success", "Copied", "Result JSON is on your clipboard.");
      }
    } else if (btn.dataset.action === "rerun") {
      restoreHistory({ tool: block.tool, cmd: block.query, format: block.format, connectionId: block.connectionId });
      runQuery();
    }
  });

  /* ------------------------------------------------------ table sort/filter */
  const tableTimers = new Map();
  let filterPopover = null;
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
    filterPopover = { pop, anchor, blockId: block.id, key, modal };
    pop.addEventListener("click", onFilterPopoverClick);
    const input = pop.querySelector("[data-op-value]");
    if (!input.disabled) {
      input.focus();
      input.select();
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
      if (!view.sort || view.sort.key !== key) view.sort = { key, dir: "asc" };
      else if (view.sort.dir === "asc") view.sort = { key, dir: "desc" };
      else view.sort = null;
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
      tableView(block).sort = null;
      refreshTable(block, sortClear);
      return;
    }
    const clearAll = event.target.closest?.("[data-filters-clear]");
    if (clearAll) {
      const block = blockForTableEvent(event);
      if (!block) return;
      const view = tableView(block);
      view.filters = [];
      view.sort = null;
      closeFilterPopover();
      refreshTable(block, clearAll);
    }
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
    closeFilterPopover();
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
    $$("#history-filters button").forEach((b) => b.classList.toggle("is-active", b === btn));
    renderHistory();
  });
  $("#history-search").addEventListener("input", renderHistory);
  $("#history-list").addEventListener("click", (event) => {
    const item = event.target.closest(".hist-item");
    if (!item) return;
    const entry = history.find((h) => h.id === item.dataset.historyId);
    if (entry) restoreHistory(entry);
  });

  /* ------------------------------------------------------------- keyboard */
  document.addEventListener("keydown", (event) => {
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key.toLowerCase() === "k") {
      event.preventDefault();
      closeCustomSelect();
      palette.hidden ? openPalette() : closePalette();
      return;
    }
    if (meta && event.key === "Enter") {
      event.preventDefault();
      echoShortcut();
      runQuery();
      return;
    }
    if (meta && event.key === "/") {
      event.preventDefault();
      toggleShortcutsHelp();
      return;
    }
    if (event.key === "Escape") {
      if (openSelect) closeCustomSelect({ focus: true });
      else if (!palette.hidden) closePalette();
      else if (!$("#expand-modal").hidden) $("#expand-modal").hidden = true;
      else if (!$("#filter-panel").hidden) $("#filter-panel").hidden = true;
      else if (!$("#shortcuts-modal").hidden) closeShortcutsHelp();
      else closeMobilePanels();
    }
  });

  /* Shortcuts help modal */
  function toggleShortcutsHelp() {
    const modal = $("#shortcuts-modal");
    if (!modal) return;
    if (modal.hidden) {
      modal.hidden = false;
      $("#shortcuts-filter").focus();
    } else {
      closeShortcutsHelp();
    }
  }

  function closeShortcutsHelp() {
    const modal = $("#shortcuts-modal");
    if (!modal) return;
    modal.hidden = true;
    $("#shortcuts-filter").value = "";
    filterShortcuts("");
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
        item.style.display = match ? "flex" : "none";
        if (match) visible++;
      });
      group.style.display = visible ? "block" : "none";
    });
  }

  function createRedisFilterPanel() {
    const composerDock = $("#composer-dock");
    const panel = document.createElement("section");
    panel.className = "filter-panel";
    panel.id = "redis-filter-panel";
    panel.setAttribute("aria-label", "Redis filters");
    panel.hidden = false;
    panel.innerHTML = `
      <div class="filter-head">
        <div class="filter-title"><span class="filter-glyph"><svg class="i"><use href="#i-filter"/></svg></span><div><strong>Redis filter builder</strong><small>Native SCAN filters, applied server-side</small></div></div>
        <button type="button" class="icon-btn" id="close-redis-filter" aria-label="Close filters"><svg class="i"><use href="#i-x"/></svg></button>
      </div>
      <div class="filter-body" style="display:grid;gap:8px;padding:12px;">
        <div class="cond-row" style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px;border:1px solid var(--line);border-radius:var(--r-md);background:rgba(255,255,255,.02);">
          <span style="color:var(--text-4);font:500 var(--fs-2xs)/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;">MATCH</span>
          <input class="cond-value" data-k="match" placeholder="pattern (e.g. user:*)" value="user:*" style="flex:1;min-width:140px;height:28px;padding:0 8px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--raised);color:var(--text);font:400 var(--fs-xs)/1 var(--mono);">
        </div>
        <div class="cond-row" style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px;border:1px solid var(--line);border-radius:var(--r-md);background:rgba(255,255,255,.02);">
          <span style="color:var(--text-4);font:500 var(--fs-2xs)/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;">COUNT</span>
          <input class="cond-value" data-k="count" placeholder="limit" value="100" style="width:80px;height:28px;padding:0 8px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--raised);color:var(--text);font:400 var(--fs-xs)/1 var(--mono);">
        </div>
        <div class="cond-row" style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px;border:1px solid var(--line);border-radius:var(--r-md);background:rgba(255,255,255,.02);">
          <span style="color:var(--text-4);font:500 var(--fs-2xs)/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;">TYPE</span>
          <select class="cond-value" data-k="type" style="height:28px;padding:0 28px 0 8px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--raised);color:var(--text);font:400 var(--fs-xs)/1 var(--mono);appearance:none;">
            <option value="">any</option>
            <option value="string">string</option>
            <option value="hash">hash</option>
            <option value="list">list</option>
            <option value="set">set</option>
            <option value="zset">sorted set</option>
            <option value="stream">stream</option>
          </select>
        </div>
        <div style="display:flex;align-items:center;gap:8px;color:var(--text-4);font:400 var(--fs-xs)/1.3 var(--mono);padding:8px;background:var(--accent-soft);border-radius:var(--r-sm);border:1px solid var(--accent-edge);">
          <span>Generated:</span>
          <code id="generated-scan" style="font-family:var(--mono);color:var(--accent-2);">SCAN 0 MATCH "user:*" COUNT 100 TYPE string</code>
        </div>
      </div>
      <div class="filter-foot" style="display:flex;justify-content:flex-end;gap:8px;padding:12px;border-top:1px solid var(--line);">
        <button type="button" class="ghost-btn" id="reset-redis-filter">Reset</button>
        <button type="button" class="btn primary small" id="apply-redis-filter">Apply filter</button>
      </div>
    `;
    composerDock.insertBefore(panel, composerDock.firstChild);

    const matchInput = panel.querySelector('[data-k="match"]');
    const countInput = panel.querySelector('[data-k="count"]');
    const typeSelect = panel.querySelector('[data-k="type"]');
    const generatedScan = panel.querySelector("#generated-scan");
    const redisInput = $("#q-redis") || $("#q-redis-editor");

    function updateGeneratedScan() {
      const match = matchInput.value.trim();
      const count = countInput.value.trim();
      const type = typeSelect.value;
      let cmd = "SCAN 0";
      if (match) cmd += ` MATCH "${match}"`;
      if (count) cmd += ` COUNT ${count}`;
      if (type) cmd += ` TYPE ${type}`;
      generatedScan.textContent = cmd;
    }

    [matchInput, countInput, typeSelect].forEach((el) => {
      el.addEventListener("input", updateGeneratedScan);
      el.addEventListener("change", updateGeneratedScan);
    });

    panel.querySelector("#close-redis-filter").addEventListener("click", () => {
      panel.hidden = true;
    });

    panel.querySelector("#reset-redis-filter").addEventListener("click", () => {
      matchInput.value = "user:*";
      countInput.value = "100";
      typeSelect.value = "string";
      updateGeneratedScan();
    });

    panel.querySelector("#apply-redis-filter").addEventListener("click", () => {
      if (redisEditor) {
        redisEditor.setValue(generatedScan.textContent);
      } else {
        const input = $("#q-redis");
        if (input) input.value = generatedScan.textContent;
      }
      panel.hidden = true;
      toast("success", "Filter applied", "Redis SCAN command updated in composer");
    });

    updateGeneratedScan();
  }

  /* ----------------------------------------------------------------- init */
  async function bootstrap() {
    let data = { tools: [], presets: { profiles: [] } };
    try {
      const response = await fetch("/bootstrap", { headers: { Accept: "application/json" } });
      if (response.ok) data = await response.json();
    } catch (error) {
      console.warn("Orby bootstrap failed", error);
    }
    tools = Array.isArray(data.tools) ? data.tools : [];
    presetConfig = data.presets && Array.isArray(data.presets.profiles) ? data.presets : { profiles: [] };
    savedConnections = loadSavedConnections();
    rebuildConnections();
    renderTools();
    renderFormats();
    /* First open lands on the empty state: no preset is selected or highlighted
       until the user picks one, so the rail never implies a choice they didn't make. */
    active = manual;
    renderAdvancedFields();
    renderConnectionRail();
    updateConnectionUI();
    await refreshActiveConnections();
    if (connState === "reachable") await loadOptionsForActive();
    setRunning(false);
  }

  $("#theme-toggle").setAttribute("aria-label", document.documentElement.dataset.theme === "dawn" ? "Switch to void theme" : "Switch to daylight theme");
  renderComposer();
  renderFilters();
  enhanceSelects(document);
  renderHistory();
  renderOutputs();
  setTab("connection");
  $("#run-btn").addEventListener("click", runQuery);
  $("#history-count").textContent = String(history.length);
  requestAnimationFrame(moveIndicator);
  window.addEventListener("load", moveIndicator);

  // Empty state orbital ring interaction
  const emptyState = $("#empty-state");
  if (emptyState) {
    const orbitalRings = emptyState.querySelector(".orbital-rings");
    const orbitalCore = emptyState.querySelector(".orbital-core");
    const orbitalTooltip = emptyState.querySelector(".orbital-tooltip");
    let quickConnect = emptyState.querySelector(".quick-connect");

    if (!quickConnect) {
      quickConnect = document.createElement("div");
      quickConnect.className = "quick-connect";
      emptyState.appendChild(quickConnect);
    }

    emptyState.addEventListener("mouseenter", () => {
      if (orbitalRings) orbitalRings.style.animationDuration = "22s, 34s, 13s";
      if (orbitalCore) orbitalCore.style.animationDuration = "3.5s";
      if (orbitalTooltip) orbitalTooltip.style.opacity = "1";
    });

    emptyState.addEventListener("mouseleave", () => {
      if (orbitalRings) orbitalRings.style.animationDuration = "";
      if (orbitalCore) orbitalCore.style.animationDuration = "";
      if (orbitalTooltip) orbitalTooltip.style.opacity = "0";
    });

    emptyState.addEventListener("click", () => {
      const conns = connectionGroups(conns, presetConfig.profiles).flatMap(g => g.connections);
      if (conns.length) {
        quickConnect.innerHTML = `
          <div class="eyebrow" style="margin-bottom:8px;">Quick connect</div>
          ${conns.slice(0, 5).map(conn => `
            <button type="button" class="conn-card" style="width:100%;justify-content:flex-start;" data-conn-id="${conn.id}">
              <span class="conn-orb ${conn.tool === "redis" ? "orb-redis" : "orb-aerospike"}"><span class="orb-letter">${conn.tool === "redis" ? "R" : "AS"}</span></span>
              <span class="conn-copy"><strong>${esc(conn.name || "New connection")}</strong><small>${conn.host || "—"}:${conn.port || "—"}</small></span>
              <span class="conn-tail"><span class="env-tag env-${conn.environment === "stage" ? "stage" : "prod"}">${conn.environment === "stage" ? "stage" : "prod"}</span></span>
            </button>
          `).join("")}
          <button type="button" class="ghost-btn" style="width:100%;margin-top:8px;justify-content:center;" id="new-conn-btn-quick">
            <svg class="i"><use href="#i-plus"/></svg> New connection
          </button>
        `;
        quickConnect.classList.add("visible");
        quickConnect.querySelectorAll("[data-conn-id]").forEach(btn => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            selectConnection(btn.dataset.connId);
            quickConnect.classList.remove("visible");
          });
        });
        quickConnect.querySelector("#new-conn-btn-quick")?.addEventListener("click", (e) => {
          e.stopPropagation();
          $("#new-connection").click();
          quickConnect.classList.remove("visible");
        });
      } else {
        quickConnect.innerHTML = `
          <div class="eyebrow" style="margin-bottom:8px;">Quick connect</div>
          <button type="button" class="ghost-btn" style="width:100%;justify-content:center;" id="new-conn-btn-quick">
            <svg class="i"><use href="#i-plus"/></svg> New connection
          </button>
        `;
        quickConnect.classList.add("visible");
        quickConnect.querySelector("#new-conn-btn-quick")?.addEventListener("click", (e) => {
          e.stopPropagation();
          $("#new-connection").click();
          quickConnect.classList.remove("visible");
        });
      }
    });

    document.addEventListener("click", (e) => {
      if (!emptyState.contains(e.target)) {
        quickConnect.classList.remove("visible");
      }
    });
  }

  // Shortcuts modal events
  const shortcutsModal = $("#shortcuts-modal");
  if (shortcutsModal) {
    shortcutsModal.addEventListener("click", (e) => {
      if (e.target === shortcutsModal) closeShortcutsHelp();
    });
    $("#shortcuts-filter")?.addEventListener("input", (e) => filterShortcuts(e.target.value.toLowerCase()));
  }

  bootstrap();
})();
