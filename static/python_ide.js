import { buildPortableScript } from "./python_portable_utils.mjs";

const source = document.getElementById("source");
const output = document.getElementById("output");
const run = document.getElementById("run");
const copyPortable = document.getElementById("copy-portable");
const portableConnections = document.getElementById("portable-connections");
const runState = document.getElementById("run-state");
const runStateText = document.getElementById("run-state-text");
const editor = source.closest(".editor");
const presetFilter = document.getElementById("preset-filter");
const presetList = document.getElementById("preset-list");

document.documentElement.dataset.theme = "void";

const py = window.OrbyEditor.createPython({
  parent: document.getElementById("cm-host"),
  value: source.value,
  onRun: () => execute(),
  onChange: (value) => { source.value = value; },
});

const keywords = new Set("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case".split(" "));
const builtins = new Set("abs all any bool bytes callable chr dict dir enumerate filter float format frozenset getattr hasattr hash help hex id input int isinstance issubclass iter len list map max memoryview min next object oct open ord pow print property range repr reversed round set setattr slice sorted str sum super tuple type vars zip __import__".split(" "));

function presetVariable(name) {
  let variable = String(name || "preset").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!variable || /^\d/.test(variable) || keywords.has(variable)) variable = `preset_${variable || "client"}`;
  return variable;
}

function insertPreset(item) {
  if (!item) return;
  const assignment = `${presetVariable(item.dataset.presetName)} = client(${JSON.stringify(item.dataset.presetId)})`;
  const current = py.getValue();
  const insertion = `${current && !current.endsWith("\n") ? "\n" : ""}${assignment}\n`;
  py.insert(insertion);
}

function presetItemByID(id) {
  return [...presetList.querySelectorAll(".preset-item")].find((item) => item.dataset.presetId === id);
}

function appendOutput(text) {
  output.textContent += text;
  output.scrollTop = output.scrollHeight;
}

function setRunState(state, label) {
  runState.dataset.state = state;
  runStateText.textContent = label;
  output.dataset.state = state;
}

async function copyPortableScript() {
  const script = buildPortableScript(portableConnections.value, source.value);
  try {
    await navigator.clipboard.writeText(script);
    copyPortable.textContent = "Copied";
  } catch {
    const helper = document.createElement("textarea");
    helper.value = script;
    helper.setAttribute("readonly", "");
    helper.style.position = "fixed";
    helper.style.opacity = "0";
    document.body.appendChild(helper);
    helper.select();
    const copied = document.execCommand("copy");
    helper.remove();
    copyPortable.textContent = copied ? "Copied" : "Copy failed";
  }
  setTimeout(() => { copyPortable.textContent = "Copy portable"; }, 1600);
}

let outputDecoder = new TextDecoder();

function decodeOutputChunk(encoded, final = false) {
  if (!encoded) return outputDecoder.decode(new Uint8Array(), { stream: !final });
  const binary = atob(encoded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return outputDecoder.decode(bytes, { stream: !final });
}

function dispatchSSE(block) {
  let event = "message";
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return;
  const payload = JSON.parse(data.join("\n"));
  if (event === "start") {
    outputDecoder = new TextDecoder();
    output.textContent = "";
    setRunState("running", "Running");
  }
  if (event === "output") appendOutput(decodeOutputChunk(payload.chunkBase64));
  if (event === "error") {
    setRunState("error", "Failed");
    appendOutput(`${output.textContent && !output.textContent.endsWith("\n") ? "\n" : ""}${payload.message || "Execution failed"}\n`);
  }
  if (event === "done") {
    appendOutput(decodeOutputChunk("", true));
    if (payload.truncated) appendOutput(`${output.textContent && !output.textContent.endsWith("\n") ? "\n" : ""}[output truncated]\n`);
    if (payload.ok && !output.textContent) output.textContent = "Completed.";
    setRunState(payload.ok ? "success" : "error", payload.ok ? "Complete" : "Failed");
  }
}

async function consumeSSE(response) {
  if (!response.ok || !response.body) throw new Error(`Execution request failed (${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const { value, done } = await reader.read();
    pending += decoder.decode(value || new Uint8Array(), { stream: !done });
    let boundary;
    while ((boundary = pending.indexOf("\n\n")) >= 0) {
      dispatchSSE(pending.slice(0, boundary));
      pending = pending.slice(boundary + 2);
    }
    if (done) break;
  }
  if (pending.trim()) dispatchSSE(pending);
}

async function execute() {
  run.disabled = true;
  run.textContent = "Running…";
  setRunState("running", "Connecting");
  output.textContent = "Connecting…";
  try {
    const response = await fetch(location.pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ script: source.value }),
    });
    if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
      await consumeSSE(response);
    } else {
      const result = await response.json();
      output.textContent = (result.output || "") + (result.error ? `\n${result.error}` : "");
      setRunState(response.ok ? "success" : "error", response.ok ? "Complete" : "Failed");
    }
  } catch (error) {
    output.textContent = String(error);
    setRunState("error", "Failed");
  } finally {
    run.disabled = false;
    run.textContent = "Run script";
  }
}

run.addEventListener("click", execute);
copyPortable.addEventListener("click", copyPortableScript);
presetFilter?.addEventListener("input", () => {
  const query = presetFilter.value.trim().toLowerCase();
  presetList.querySelectorAll(".preset-item").forEach((item) => {
    item.hidden = Boolean(query) && !`${item.dataset.presetName} ${item.dataset.presetId} ${item.textContent}`.toLowerCase().includes(query);
  });
});
presetList?.addEventListener("click", (event) => insertPreset(event.target.closest(".preset-item")));
presetList?.addEventListener("dragstart", (event) => {
  const item = event.target.closest(".preset-item");
  if (!item) return;
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData("application/x-orby-preset", item.dataset.presetId);
  event.dataTransfer.setData("text/plain", `client(${JSON.stringify(item.dataset.presetId)})`);
  item.classList.add("is-dragging");
});
presetList?.addEventListener("dragend", (event) => event.target.closest(".preset-item")?.classList.remove("is-dragging"));
editor.addEventListener("dragover", (event) => {
  if (!event.dataTransfer.types.includes("application/x-orby-preset")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  editor.classList.add("is-drag-over");
});
editor.addEventListener("dragleave", (event) => {
  if (!editor.contains(event.relatedTarget)) editor.classList.remove("is-drag-over");
});
editor.addEventListener("drop", (event) => {
  event.preventDefault();
  editor.classList.remove("is-drag-over");
  insertPreset(presetItemByID(event.dataTransfer.getData("application/x-orby-preset")));
});

const scriptList = document.getElementById("script-list");
const scriptFilter = document.getElementById("script-filter");
const scriptCount = document.getElementById("script-count");
const saveScriptBtn = document.getElementById("save-script");
const deleteScriptBtn = document.getElementById("delete-script");
const SCRIPTS_BASE = location.pathname.replace(/\/+$/, "");
let scripts = [];
let selectedScript = "";

async function refreshScripts(selected) {
  const response = await fetch(`${SCRIPTS_BASE}/scripts`);
  const data = await response.json();
  scripts = data.scripts || [];
  if (selected) selectedScript = selected;
  renderScripts();
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

function renderScripts() {
  const query = (scriptFilter.value || "").trim().toLowerCase();
  const list = scripts.filter((s) => !query || s.name.toLowerCase().includes(query));
  scriptCount.textContent = String(scripts.length);
  scriptList.innerHTML = list.map((s) => `<button type="button" class="preset-item script-item${s.id === selectedScript ? " is-active" : ""}" data-script-id="${esc(s.id)}" title="${esc(s.name)}"><span class="preset-badge script-badge" aria-hidden="true">PY</span><span class="preset-copy"><strong class="script-name">${esc(s.name)}</strong><small class="script-meta">${new Date(s.updated).toLocaleDateString()}</small></span><span class="script-delete" data-delete-id="${esc(s.id)}" title="Delete script" aria-label="Delete ${esc(s.name)}">×</span></button>`).join("") || `<p class="preset-empty">No saved scripts.</p>`;
}
const ideModal = document.getElementById("ide-modal");
const ideModalEyebrow = document.getElementById("ide-modal-eyebrow");
const ideModalTitle = document.getElementById("ide-modal-title");
const ideModalMsg = document.getElementById("ide-modal-message");
const ideModalForm = document.getElementById("ide-modal-form");
const ideModalInputWrap = document.getElementById("ide-modal-input-wrap");
const ideModalInput = document.getElementById("ide-modal-input");
const ideModalError = document.getElementById("ide-modal-error");
const ideModalClose = document.getElementById("ide-modal-close");
const ideModalCancel = document.getElementById("ide-modal-cancel");
const ideModalConfirm = document.getElementById("ide-modal-confirm");
const ideToast = document.getElementById("ide-toast");
const ideToastText = document.getElementById("ide-toast-text");
let toastTimer = 0;

function showToast(msg, kind = "ok") {
  if (!ideToast || !ideToastText) return;
  clearTimeout(toastTimer);
  ideToastText.textContent = msg;
  ideToast.dataset.kind = kind;
  ideToast.hidden = false;
  toastTimer = setTimeout(() => { ideToast.hidden = true; }, 2800);
}

function openIdeDialog({ eyebrow = "Saved Scripts", title, message = "", confirmLabel = "Confirm", danger = false, showInput = false, defaultValue = "", onSubmit }) {
  if (!ideModal || !ideModalForm) return Promise.resolve(false);
  ideModalEyebrow.textContent = eyebrow;
  ideModalTitle.textContent = title;
  ideModalMsg.textContent = message;
  ideModalMsg.hidden = !message;
  ideModalInputWrap.hidden = !showInput;
  ideModalInput.required = showInput;
  ideModalInput.value = showInput ? defaultValue : "";
  ideModalError.hidden = true;
  ideModalError.textContent = "";
  ideModalConfirm.textContent = confirmLabel;
  ideModalConfirm.classList.toggle("is-danger", danger);
  ideModal.hidden = false;
  if (showInput) {
    ideModalInput.focus();
    ideModalInput.select();
  } else {
    ideModalConfirm.focus();
  }
  return new Promise((resolve) => {
    const cleanup = (result) => {
      ideModal.hidden = true;
      ideModalForm.onsubmit = null;
      ideModalCancel.onclick = null;
      ideModalClose.onclick = null;
      ideModal.onclick = null;
      document.removeEventListener("keydown", onKey);
      resolve(result);
    };
    const onKey = (e) => { if (e.key === "Escape") cleanup(false); };
    ideModalCancel.onclick = () => cleanup(false);
    ideModalClose.onclick = () => cleanup(false);
    ideModal.onclick = (e) => { if (e.target === ideModal) cleanup(false); };
    document.addEventListener("keydown", onKey);
    ideModalForm.onsubmit = async (e) => {
      e.preventDefault();
      ideModalError.hidden = true;
      ideModalConfirm.disabled = true;
      try {
        const errMsg = await onSubmit(showInput ? ideModalInput.value.trim() : "");
        if (errMsg) {
          ideModalError.textContent = errMsg;
          ideModalError.hidden = false;
          return;
        }
        cleanup(true);
      } finally {
        ideModalConfirm.disabled = false;
      }
    };
  });
}

async function deleteScriptById(id) {
  if (!id) return;
  await openIdeDialog({
    eyebrow: "Saved Scripts",
    title: `Delete "${id}.py"?`,
    message: "This removes the script from Saved Scripts and the Runner immediately.",
    confirmLabel: "Delete script",
    danger: true,
    onSubmit: async () => {
      const response = await fetch(`${SCRIPTS_BASE}/scripts/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        return err.error || `Unable to delete "${id}.py".`;
      }
      if (selectedScript === id) selectedScript = "";
      await refreshScripts();
      showToast(`Deleted ${id}.py`);
      return "";
    },
  });
}

scriptFilter?.addEventListener("input", renderScripts);
scriptList?.addEventListener("click", async (event) => {
  const del = event.target.closest("[data-delete-id]");
  if (del) {
    await deleteScriptById(del.dataset.deleteId);
    return;
  }
  const item = event.target.closest("[data-script-id]");
  if (!item) return;
  selectedScript = item.dataset.scriptId;
  const response = await fetch(`${SCRIPTS_BASE}/scripts/${selectedScript}`);
  const data = await response.json();
  if (data.source) { py.setValue(data.source); source.value = data.source; }
  renderScripts();
});
saveScriptBtn?.addEventListener("click", () => {
  openIdeDialog({
    eyebrow: "Saved Scripts",
    title: "Save script",
    message: "Saved scripts become available in /runner immediately.",
    confirmLabel: "Save script",
    showInput: true,
    defaultValue: selectedScript || "my-script",
    onSubmit: async (name) => {
      if (!name) return "Enter a script name.";
      const response = await fetch(`${SCRIPTS_BASE}/scripts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, source: py.getValue() }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.id) {
        return data.error || "Unable to save script.";
      }
      await refreshScripts(data.id);
      showToast(`Saved ${data.id}.py`);
      return "";
    },
  });
});
deleteScriptBtn?.addEventListener("click", () => deleteScriptById(selectedScript));
refreshScripts();
