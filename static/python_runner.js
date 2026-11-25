const BASE = document.querySelector("meta[name=orby-base]")?.content || location.pathname.replace(/\/run$/, "");
const scriptList = document.getElementById("script-list");
const scriptFilter = document.getElementById("script-filter");
let scripts = [];
const argsForm = document.getElementById("args-form");
const preview = document.getElementById("script-preview");
const output = document.getElementById("output");
const run = document.getElementById("run");
const runState = document.getElementById("run-state");
const runStateText = document.getElementById("run-state-text");

const THEME_KEY = "orby_mock_theme";
const savedTheme = localStorage.getItem(THEME_KEY);
if (savedTheme === "void" || savedTheme === "dawn") document.documentElement.dataset.theme = savedTheme;
document.getElementById("theme-toggle")?.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dawn" ? "void" : "dawn";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch {}
});

let currentScript = "";
let currentId = "";
let currentArgs = [];
let customArgs = [];

function setRunState(state, label) {
  runState.dataset.state = state;
  runStateText.textContent = label;
  output.dataset.state = state;
}

function renderScripts() {
  const query = (scriptFilter.value || "").trim().toLowerCase();
  const list = scripts.filter((s) => !query || s.name.toLowerCase().includes(query));
  scriptList.innerHTML = list.map((s) => `<button type="button" class="preset-item script-item${s.id === currentId ? " is-active" : ""}" data-script-id="${s.id}"><span class="preset-copy"><strong class="script-name">${s.name}</strong><small class="script-meta">${new Date(s.updated).toLocaleDateString()}</small></span></button>`).join("") || `<p class="preset-empty">No saved scripts.</p>`;
}
async function loadScripts() {
  const response = await fetch(`${BASE}/scripts`);
  const data = await response.json();
  scripts = data.scripts || [];
  renderScripts();
  if (scripts.length) await loadScript(scripts[0].id);
}
scriptFilter?.addEventListener("input", renderScripts);
scriptList?.addEventListener("click", (event) => {
  const item = event.target.closest("[data-script-id]");
  if (item) loadScript(item.dataset.scriptId);
});

async function loadScript(id) {
  currentId = id;
  renderScripts();
  if (!id) { currentScript = ""; preview.textContent = ""; argsForm.innerHTML = ""; return; }
  const response = await fetch(`${BASE}/scripts/${id}`);
  const data = await response.json();
  currentScript = data.source || "";
  preview.textContent = currentScript;
  const argsResponse = await fetch(`${BASE}/args`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ script: currentScript }),
  });
  const argsData = await argsResponse.json();
  currentArgs = argsData.args || [];
  customArgs = [];
  renderArgs();
}

function renderArgs() {
  const declared = currentArgs.map((arg, i) => {
    const type = String(arg.type || "str");
    const def = arg.default;
    if (type === "bool") {
      return `<label class="runner-field runner-check"><input type="checkbox" data-arg="${i}" ${def ? "checked" : ""}><span>${arg.name}</span>${arg.help ? `<small>${arg.help}</small>` : ""}</label>`;
    }
    const inputType = type === "int" || type === "float" ? "number" : "text";
    const step = type === "float" ? "any" : "1";
    return `<label class="runner-field"><span>${arg.name}</span><input type="${inputType}" step="${step}" data-arg="${i}" value="${def ?? ""}">${arg.help ? `<small>${arg.help}</small>` : ""}</label>`;
  }).join("");
  const hint = currentArgs.length ? "" : `<p class="runner-noargs">No ARGS declared — add your own inputs below.</p>`;
  argsForm.innerHTML = hint + declared + `<div class="runner-custom" id="custom-args"></div><button type="button" id="add-arg" class="runner-add">+ Add argument</button>`;
  renderCustom();
  document.getElementById("add-arg").addEventListener("click", () => { customArgs.push({ key: "", value: "" }); renderCustom(); });
}
function renderCustom() {
  const host = document.getElementById("custom-args");
  if (!host) return;
  host.innerHTML = customArgs.map((row, i) => `<div class="runner-custom-row"><input placeholder="name" data-custom-key="${i}" value="${row.key}"><input placeholder="value" data-custom-val="${i}" value="${row.value}"><button type="button" data-custom-remove="${i}" aria-label="Remove argument">×</button></div>`).join("");
}
argsForm.addEventListener("input", (event) => {
  const key = event.target.dataset.customKey;
  const val = event.target.dataset.customVal;
  if (key !== undefined) customArgs[Number(key)].key = event.target.value;
  if (val !== undefined) customArgs[Number(val)].value = event.target.value;
});
argsForm.addEventListener("click", (event) => {
  const remove = event.target.dataset.customRemove;
  if (remove !== undefined) { customArgs.splice(Number(remove), 1); renderCustom(); }
});
function collectArgs() {
  const values = {};
  currentArgs.forEach((arg, i) => {
    const el = argsForm.querySelector(`[data-arg="${i}"]`);
    if (!el) return;
    const type = String(arg.type || "str");
    if (type === "bool") values[arg.name] = el.checked;
    else if (type === "int") values[arg.name] = parseInt(el.value, 10) || 0;
    else if (type === "float") values[arg.name] = parseFloat(el.value) || 0;
    else values[arg.name] = el.value;
  });
  for (const row of customArgs) {
    if (row.key.trim()) values[row.key.trim()] = row.value;
  }
  return values;
}

let decoder = new TextDecoder();
function appendOutput(text) { output.textContent += text; output.scrollTop = output.scrollHeight; }
function decodeChunk(encoded, final = false) {
  if (!encoded) return decoder.decode(new Uint8Array(), { stream: !final });
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  return decoder.decode(bytes, { stream: !final });
}
function dispatchSSE(block) {
  let event = "message"; const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return;
  const payload = JSON.parse(data.join("\n"));
  if (event === "start") { decoder = new TextDecoder(); output.textContent = ""; setRunState("running", "Running"); }
  if (event === "output") appendOutput(decodeChunk(payload.chunkBase64));
  if (event === "error") { setRunState("error", "Failed"); appendOutput(`${payload.message || "Execution failed"}\n`); }
  if (event === "done") {
    appendOutput(decodeChunk("", true));
    if (payload.ok && !output.textContent) output.textContent = "Completed.";
    setRunState(payload.ok ? "success" : "error", payload.ok ? "Complete" : "Failed");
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
    while ((b = pending.indexOf("\n\n")) >= 0) { dispatchSSE(pending.slice(0, b)); pending = pending.slice(b + 2); }
    if (done) break;
  }
  if (pending.trim()) dispatchSSE(pending);
}

async function execute() {
  if (!currentScript) return;
  run.disabled = true;
  setRunState("running", "Connecting");
  output.textContent = "Connecting…";
  try {
    const response = await fetch(BASE, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ script: currentScript, args: collectArgs() }),
    });
    if (response.headers.get("Content-Type")?.includes("text/event-stream")) await consumeSSE(response);
    else {
      const result = await response.json();
      output.textContent = (result.output || "") + (result.error ? `\n${result.error}` : "");
      setRunState(response.ok ? "success" : "error", response.ok ? "Complete" : "Failed");
    }
  } catch (error) {
    output.textContent = String(error);
    setRunState("error", "Failed");
  } finally {
    run.disabled = false;
  }
}

run.addEventListener("click", execute);
loadScripts();
