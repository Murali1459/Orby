(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const setText = (el, text) => { if (el) el.textContent = text; };
  const setHidden = (el, hidden) => { if (el) el.hidden = hidden; };

  const baseMeta = document.querySelector("meta[name=orby-base]")?.content?.trim();
  const BASE = (baseMeta || "/runner").replace(/\/+$/, "");

  const scriptList = $("#script-list");
  const scriptFilter = $("#script-filter");
  const scriptCount = $("#script-count");
  const refreshBtn = $("#refresh-scripts");
  const selectedNameEl = $("#selected-script-name");
  const selectedAuthorEl = $("#selected-script-author");
  const activePill = $("#active-script-pill");
  const resetArgsBtn = $("#reset-args");
  const toggleSourceBtn = $("#toggle-source");
  const sourceWrap = $("#script-source-wrap");
  const preview = $("#script-preview");
  const readmeWrap = $("#script-readme");
  const readmeBody = $("#script-readme-body");
  const hoverTip = $("#script-hover-tip");
  const hoverTipTitle = $("#hover-tip-title");
  const hoverTipAuthor = $("#hover-tip-author");
  const hoverTipBody = $("#hover-tip-body");
  const argsForm = $("#args-form");
  const argsFields = $("#args-fields") || argsForm;
  const runBtn = $("#run");
  const runLabel = $("#run-label");
  const runState = $("#run-state");
  const runStateText = $("#run-state-text");
  const runElapsed = $("#run-elapsed");
  const output = $("#output");
  const outputStats = $("#output-stats");
  const outputNotice = $("#output-notice");
  const copyOutputBtn = $("#copy-output");
  const clearOutputBtn = $("#clear-output");

  let scripts = [];
  let currentId = "";
  let currentScript = "";
  let currentArgs = [];
  let customArgs = [];
  let runController = null;
  let elapsedTimer = 0;
  let runStartedAt = 0;

  function setRunState(state, label) {
    if (runState) runState.dataset.state = state;
    setText(runStateText, label);
    if (output) output.dataset.state = state;
  }

  function updateOutputMeta() {
    if (!output) return;
    const text = output.dataset.state === "idle" && !output.dataset.hasContent ? "" : (output.textContent || "");
    const lines = text ? text.split("\n").length : 0;
    setText(outputStats, `${lines} ${lines === 1 ? "line" : "lines"}`);
    const empty = !text;
    if (copyOutputBtn) copyOutputBtn.disabled = empty;
    if (clearOutputBtn) clearOutputBtn.disabled = empty;
  }

  function setRunningUI(active) {
    runBtn?.classList.toggle("is-running", active);
    setText(runLabel, active ? "Cancel" : "Run script");
    if (runBtn) runBtn.disabled = !currentId && !active;
    clearInterval(elapsedTimer);
    if (active) {
      runStartedAt = performance.now();
      setHidden(runElapsed, false);
      setText(runElapsed, "0.0s");
      elapsedTimer = setInterval(() => {
        setText(runElapsed, `${((performance.now() - runStartedAt) / 1000).toFixed(1)}s`);
      }, 100);
    } else if (!runStartedAt) {
      setHidden(runElapsed, true);
    }
  }

  function formatDate(ms) {
    if (!ms) return "saved";
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "saved" : d.toLocaleDateString();
  }

  function hideHoverTip() {
    setHidden(hoverTip, true);
  }

  const displayAuthor = (s) => (s?.author || s?.updatedBy || s?.savedBy || "Anonymous").trim() || "Anonymous";

  function showHoverTip(anchor, script) {
    if (!hoverTip || !script?.description) {
      hideHoverTip();
      return;
    }
    setText(hoverTipTitle, script.name);
    setText(hoverTipAuthor, `by ${displayAuthor(script)}`);
    setText(hoverTipBody, script.description);
    setHidden(hoverTip, false);
    const rect = anchor.getBoundingClientRect();
    const tipRect = hoverTip.getBoundingClientRect();
    const gap = 8;
    let left = rect.right + gap;
    if (left + tipRect.width > window.innerWidth - 12) {
      left = Math.max(12, Math.min(rect.left, window.innerWidth - tipRect.width - 12));
    }
    let top = rect.top;
    if (left < rect.right) {
      top = rect.bottom + gap;
    }
    top = Math.max(52, Math.min(top, window.innerHeight - tipRect.height - 12));
    hoverTip.style.left = `${Math.round(left)}px`;
    hoverTip.style.top = `${Math.round(top)}px`;
  }

  function renderScripts() {
    if (!scriptList) return;
    const query = (scriptFilter?.value || "").trim().toLowerCase();
    const list = scripts.filter((s) => !query || s.name.toLowerCase().includes(query));
    setText(scriptCount, String(scripts.length));
    if (!list.length) {
      scriptList.innerHTML = `<div class="runner-empty-list">${scripts.length ? "No scripts match that filter." : "No saved scripts found in python-scripts/."}</div>`;
      return;
    }
    scriptList.innerHTML = list.map((s) => `
      <button type="button" class="script-item${s.id === currentId ? " is-active" : ""}" data-script-id="${esc(s.id)}">
        <span class="script-copy">
          <strong class="script-name">${esc(s.name)}</strong>
          <small class="script-meta">${esc(formatDate(s.updated))} · ${esc(displayAuthor(s))}</small>
        </span>
      </button>`).join("");
  }

  function reloadIfUnauthorized(response) {
    if (response.status === 401) {
      location.reload();
      return true;
    }
    return false;
  }

  async function loadScripts(preferredId = "") {
    try {
      const response = await fetch(`${BASE}/scripts`);
      if (reloadIfUnauthorized(response)) return;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      scripts = Array.isArray(data.scripts) ? data.scripts : [];
      renderScripts();
      const targetId = preferredId && scripts.some((s) => s.id === preferredId)
        ? preferredId
        : (currentId && scripts.some((s) => s.id === currentId) ? currentId : scripts[0]?.id || "");
      if (targetId) await loadScript(targetId);
      else clearSelectedScript();
    } catch (err) {
      scriptList.innerHTML = `<div class="runner-empty-list">Unable to load scripts (${esc(err.message || "error")}).</div>`;
    }
  }

  function clearSelectedScript() {
    currentId = "";
    currentScript = "";
    currentArgs = [];
    customArgs = [];
    setText(selectedNameEl, "No scripts saved");
    setText(selectedAuthorEl, "");
    setHidden(selectedAuthorEl, true);
    setHidden(activePill, true);
    setHidden(resetArgsBtn, true);
    setHidden(toggleSourceBtn, true);
    setHidden(sourceWrap, true);
    setHidden(readmeWrap, true);
    setText(readmeBody, "");
    setText(preview, "");
    if (runBtn) runBtn.disabled = true;
    if (argsFields) argsFields.innerHTML = `<div class="runner-empty">Save a Python script in the Python IDE to run it here.</div>`;
  }

  async function loadScript(id) {
    if (!id) {
      clearSelectedScript();
      renderScripts();
      return;
    }
    currentId = id;
    renderScripts();

    setText(selectedNameEl, id);
    setText(activePill, `${id}.py`);
    setHidden(activePill, false);
    if (runBtn) runBtn.disabled = false;

    const cached = scripts.find((s) => s.id === id);
    const cachedAuthor = displayAuthor(cached);
    setText(selectedAuthorEl, `· by ${cachedAuthor}`);
    setHidden(selectedAuthorEl, false);
    setText(readmeBody, cached?.description || "");
    setHidden(readmeWrap, !cached?.description);

    const response = await fetch(`${BASE}/scripts/${encodeURIComponent(id)}`);
    if (reloadIfUnauthorized(response)) return;
    if (!response.ok) {
      setHidden(readmeWrap, true);
      if (argsFields) argsFields.innerHTML = `<div class="runner-empty">Unable to load script "${esc(id)}".</div>`;
      if (runBtn) runBtn.disabled = true;
      return;
    }
    const data = await response.json();
    currentScript = data.source || "";
    const description = (data.description || "").trim();
    const author = displayAuthor(data);
    if (cached) {
      cached.description = description;
      cached.author = author;
      cached.savedBy = data.savedBy || cached.savedBy;
      cached.updatedBy = data.updatedBy || cached.updatedBy;
    }
    setText(selectedAuthorEl, `· by ${author}`);
    setHidden(selectedAuthorEl, false);
    setText(readmeBody, description);
    setHidden(readmeWrap, !description);
    if (preview) {
      if (window.OrbyEditor?.highlightPython) preview.innerHTML = window.OrbyEditor.highlightPython(currentScript);
      else preview.textContent = currentScript;
    }
    setHidden(toggleSourceBtn, false);

    currentArgs = Array.isArray(data.args) ? data.args : [];
    customArgs = [];
    renderArgs();
  }

  function argDisplayValue(arg) {
    const type = String(arg.type || "str");
    const def = arg.default;
    if (def === null || def === undefined) return "";
    if (type === "json" || type === "list" || type === "dict") {
      return typeof def === "string" ? def : JSON.stringify(def, null, 2);
    }
    return String(def);
  }

  function renderArgs() {
    setHidden(resetArgsBtn, currentArgs.length === 0 && customArgs.length === 0);
    const declaredHTML = currentArgs.map((arg, i) => {
      const type = String(arg.type || "str").toLowerCase();
      const label = arg.label || arg.name;
      const req = arg.required ? `<span class="runner-req" title="Required">*</span>` : "";
      const help = arg.help ? `<span class="runner-field-help">${esc(arg.help)}</span>` : "";
      const choices = Array.isArray(arg.choices) ? arg.choices : [];

      let control = "";
      const val = argDisplayValue(arg);
      const isOptional = !arg.required && (arg.default === null || arg.default === undefined);
      const placeholderText = arg.placeholder || (isOptional ? "optional" : `Enter ${arg.name}`);
      const placeholder = ` placeholder="${esc(placeholderText)}"`;
      if (choices.length) {
        const emptyOpt = isOptional ? `<option value="" selected>— none —</option>` : "";
        const opts = emptyOpt + choices.map((choice) => {
          const sv = String(choice);
          const selected = arg.default !== undefined && arg.default !== null && String(arg.default) === sv ? " selected" : "";
          return `<option value="${esc(sv)}"${selected}>${esc(sv)}</option>`;
        }).join("");
        control = `<select data-arg="${i}">${opts}</select>`;
      } else if (type === "bool") {
        const isTrue = Boolean(arg.default);
        control = `<select data-arg="${i}">
          <option value="false"${isTrue ? "" : " selected"}>false</option>
          <option value="true"${isTrue ? " selected" : ""}>true</option>
        </select>`;
      } else if (type === "text" || type === "textarea" || type === "json" || type === "list" || type === "dict") {
        control = `<textarea data-arg="${i}"${placeholder}>${esc(val)}</textarea>`;
      } else if (type === "int" || type === "float") {
        const step = type === "float" ? "any" : "1";
        control = `<input type="number" step="${step}" data-arg="${i}" value="${esc(val)}"${placeholder}>`;
      } else {
        control = `<input type="text" data-arg="${i}" value="${esc(val)}"${placeholder}>`;
      }

      return `<div class="runner-form-row" data-field-wrap="${i}">
        <div class="runner-arg-key">
          <div class="runner-field-head">
            <label class="runner-field-label">${esc(label)}${req}</label>
            <span class="runner-type">${esc(type)}</span>
          </div>
          ${help}
        </div>
        <div class="runner-arg-val">
          ${control}
          <span class="runner-field-err" data-arg-err="${i}" hidden></span>
        </div>
      </div>`;
    }).join("");

    if (!currentArgs.length) {
      argsFields.innerHTML = `
        <div class="runner-noargs">This script takes no declared arguments. You can run it directly or add custom inputs below.</div>
        <div class="runner-custom-wrap">
          <div class="runner-custom" id="custom-args"></div>
          <button type="button" id="add-arg" class="runner-add">
            <svg class="i"><use href="#i-plus"/></svg>
            <span>Add argument</span>
          </button>
        </div>`;
    } else {
      argsFields.innerHTML = `
        <div class="runner-form-cols"><span>Argument</span><span>Value</span></div>
        <div class="runner-form-rows">${declaredHTML}</div>`;
    }

    renderCustom();
    window.OrbySelect?.enhance(argsFields);
    $("#add-arg")?.addEventListener("click", () => {
      customArgs.push({ key: "", value: "" });
      renderCustom();
      setHidden(resetArgsBtn, false);
    });
  }

  function renderCustom() {
    const host = $("#custom-args");
    if (!host) return;
    host.innerHTML = customArgs.map((row, i) => `
      <div class="runner-custom-row">
        <input placeholder="key" data-custom-key="${i}" value="${esc(row.key)}" autocomplete="off" spellcheck="false">
        <input placeholder="value" data-custom-val="${i}" value="${esc(row.value)}" autocomplete="off" spellcheck="false">
        <button type="button" class="icon-btn" data-custom-remove="${i}" aria-label="Remove argument" title="Remove argument">
          <svg class="i"><use href="#i-x"/></svg>
        </button>
      </div>`).join("");
  }

  argsForm?.addEventListener("input", (event) => {
    const idx = event.target.dataset?.arg;
    if (idx !== undefined) {
      const wrap = argsFields?.querySelector(`[data-field-wrap="${idx}"]`);
      const err = argsFields?.querySelector(`[data-arg-err="${idx}"]`);
      wrap?.classList.remove("has-error");
      if (err) { err.hidden = true; err.textContent = ""; }
    }
    const key = event.target.dataset?.customKey;
    const val = event.target.dataset?.customVal;
    if (key !== undefined) customArgs[Number(key)].key = event.target.value;
    if (val !== undefined) customArgs[Number(val)].value = event.target.value;
  });

  argsForm?.addEventListener("click", (event) => {
    const removeBtn = event.target.closest?.("[data-custom-remove]");
    if (!removeBtn) return;
    customArgs.splice(Number(removeBtn.dataset.customRemove), 1);
    renderCustom();
    setHidden(resetArgsBtn, currentArgs.length === 0 && customArgs.length === 0);
  });

  function setFieldError(i, message) {
    const wrap = argsFields.querySelector(`[data-field-wrap="${i}"]`);
    const err = argsFields.querySelector(`[data-arg-err="${i}"]`);
    wrap?.classList.add("has-error");
    if (err) {
      err.textContent = message;
      err.hidden = false;
    }
  }

  function collectArgs() {
    const values = {};
    let valid = true;

    currentArgs.forEach((arg, i) => {
      const el = argsFields.querySelector(`[data-arg="${i}"]`);
      if (!el) return;
      const type = String(arg.type || "str").toLowerCase();
      if (type === "bool") {
        values[arg.name] = el.value === "true";
        return;
      }
      const raw = el.value;
      if (arg.required && !String(raw).trim()) {
        setFieldError(i, "This argument is required.");
        valid = false;
        return;
      }
      if (type === "int") {
        if (!String(raw).trim()) {
          values[arg.name] = typeof arg.default === "number" ? arg.default : null;
          return;
        }
        const n = Number(raw);
        if (!Number.isInteger(n)) {
          setFieldError(i, "Enter a whole number.");
          valid = false;
          return;
        }
        values[arg.name] = n;
      } else if (type === "float") {
        if (!String(raw).trim()) {
          values[arg.name] = typeof arg.default === "number" ? arg.default : null;
          return;
        }
        const n = Number(raw);
        if (!Number.isFinite(n)) {
          setFieldError(i, "Enter a valid number.");
          valid = false;
          return;
        }
        values[arg.name] = n;
      } else if (type === "json" || type === "list" || type === "dict") {
        if (!String(raw).trim()) {
          values[arg.name] = arg.default !== undefined ? arg.default : null;
          return;
        }
        try {
          values[arg.name] = JSON.parse(raw);
        } catch {
          setFieldError(i, "Must be valid JSON.");
          valid = false;
        }
      } else if (Array.isArray(arg.choices) && arg.choices.length) {
        if (!String(raw).trim() && !arg.required && arg.default == null) {
          values[arg.name] = null;
        } else {
          const matched = arg.choices.find((c) => String(c) === raw);
          values[arg.name] = matched !== undefined ? matched : raw;
        }
      } else {
        values[arg.name] = !String(raw).trim() && !arg.required && arg.default == null ? null : raw;
      }
    });

    for (const row of customArgs) {
      const k = row.key.trim();
      if (k) values[k] = row.value;
    }
    return { valid, values };
  }

  let decoder = new TextDecoder();
  function appendOutput(text) {
    const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 48;
    if (!output.dataset.hasContent) {
      output.textContent = "";
      output.dataset.hasContent = "1";
    }
    output.textContent += text;
    if (nearBottom) output.scrollTop = output.scrollHeight;
    updateOutputMeta();
  }

  function decodeChunk(encoded, final = false) {
    if (!encoded) return decoder.decode(new Uint8Array(), { stream: !final });
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    return decoder.decode(bytes, { stream: !final });
  }

  function dispatchSSE(block) {
    let event = "message";
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (!data.length) return;
    let payload;
    try { payload = JSON.parse(data.join("\n")); } catch { return; }

    if (event === "start") {
      decoder = new TextDecoder();
      output.textContent = "";
      output.dataset.hasContent = "1";
      setHidden(outputNotice, true);
      setRunState("running", "Running");
      updateOutputMeta();
    } else if (event === "output") {
      appendOutput(decodeChunk(payload.chunkBase64));
    } else if (event === "error") {
      setRunState("error", "Failed");
      appendOutput(`${payload.message || "Execution failed"}\n`);
    } else if (event === "done") {
      const tail = decodeChunk("", true);
      if (tail) appendOutput(tail);
      if (payload.ok && !output.textContent) {
        output.textContent = "Completed (no output).";
        output.dataset.hasContent = "1";
      }
      if (payload.truncated) {
        setText(outputNotice, "Output reached the 1 MiB stream limit and was truncated.");
        setHidden(outputNotice, false);
      }
      setRunState(payload.ok ? "success" : "error", payload.ok ? "Complete" : "Failed");
      updateOutputMeta();
    }
  }

  async function consumeSSE(response) {
    const reader = response.body.getReader();
    const dec = new TextDecoder();
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      pending += dec.decode(value || new Uint8Array(), { stream: !done });
      let b;
      while ((b = pending.indexOf("\n\n")) >= 0) {
        dispatchSSE(pending.slice(0, b));
        pending = pending.slice(b + 2);
      }
      if (done) break;
    }
    if (pending.trim()) dispatchSSE(pending);
  }

  async function execute() {
    if (runController) {
      runController.abort();
      return;
    }
    if (!currentId) return;
    const { valid, values } = collectArgs();
    if (!valid) return;

    runController = new AbortController();
    setRunningUI(true);
    setRunState("running", "Connecting");
    setHidden(outputNotice, true);
    setText(output, "Connecting…");
    if (output) delete output.dataset.hasContent;
    updateOutputMeta();

    try {
      const response = await fetch(BASE, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ scriptId: currentId, args: values }),
        signal: runController.signal,
      });
      if (reloadIfUnauthorized(response)) return;
      if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
        await consumeSSE(response);
      } else {
        const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
        output.dataset.hasContent = "1";
        output.textContent = (result.output || "") + (result.error ? `${result.output ? "\n" : ""}${result.error}` : "");
        setRunState(response.ok ? "success" : "error", response.ok ? "Complete" : "Failed");
        updateOutputMeta();
      }
    } catch (error) {
      if (error.name === "AbortError") {
        setRunState("cancelled", "Cancelled");
        appendOutput("\n[Execution cancelled]\n");
      } else {
        output.dataset.hasContent = "1";
        output.textContent = String(error.message || error);
        setRunState("error", "Failed");
        updateOutputMeta();
      }
    } finally {
      runController = null;
      setRunningUI(false);
    }
  }

  scriptFilter?.addEventListener("input", () => { hideHoverTip(); renderScripts(); });
  refreshBtn?.addEventListener("click", () => loadScripts(currentId));
  scriptList?.addEventListener("click", (event) => {
    hideHoverTip();
    const item = event.target.closest("[data-script-id]");
    if (item) loadScript(item.dataset.scriptId);
  });
  scriptList?.addEventListener("mouseover", (event) => {
    const item = event.target.closest("[data-script-id]");
    if (!item) { hideHoverTip(); return; }
    const s = scripts.find((entry) => entry.id === item.dataset.scriptId);
    showHoverTip(item, s);
  });
  scriptList?.addEventListener("focusin", (event) => {
    const item = event.target.closest("[data-script-id]");
    if (!item) return;
    const s = scripts.find((entry) => entry.id === item.dataset.scriptId);
    showHoverTip(item, s);
  });
  scriptList?.addEventListener("mouseleave", hideHoverTip);
  scriptList?.addEventListener("focusout", hideHoverTip);
  scriptList?.addEventListener("scroll", hideHoverTip);

  resetArgsBtn?.addEventListener("click", () => {
    customArgs = [];
    renderArgs();
  });

  toggleSourceBtn?.addEventListener("click", () => {
    const nextHidden = !sourceWrap.hidden;
    sourceWrap.hidden = nextHidden;
    toggleSourceBtn.setAttribute("aria-expanded", String(!nextHidden));
  });

  copyOutputBtn?.addEventListener("click", async () => {
    const text = output.textContent || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    const label = copyOutputBtn.querySelector("span");
    if (label) {
      label.textContent = "Copied";
      setTimeout(() => { label.textContent = "Copy"; }, 1200);
    }
  });

  clearOutputBtn?.addEventListener("click", () => {
    setText(output, "Ready.");
    if (output) delete output.dataset.hasContent;
    setHidden(outputNotice, true);
    runStartedAt = 0;
    setHidden(runElapsed, true);
    setRunState("idle", "Ready");
    updateOutputMeta();
  });

  runBtn?.addEventListener("click", execute);
  argsForm?.addEventListener("submit", (event) => { event.preventDefault(); execute(); });
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !runController) {
      event.preventDefault();
      execute();
    }
  });

  loadScripts();
  updateOutputMeta();
})();
