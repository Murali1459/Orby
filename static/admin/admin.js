(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  const THEME_KEY = "orby_mock_theme";
  let state = { version: 0, currentAdmin: {}, admins: [], profiles: [], tools: [], pythonIde: { enabled: false, path: "/_orby/python" }, scripts: [] };
  let editingConnID = "";

  $("#theme-toggle")?.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dawn" ? "void" : "dawn";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
  });

  let toastTimer = 0;

  function showToast(msg, kind = "ok") {
    const toast = $("#admin-toast");
    const text = $("#admin-toast-text");
    if (!toast || !text) return;
    clearTimeout(toastTimer);
    text.textContent = msg;
    toast.dataset.kind = kind;
    toast.hidden = false;
    if (kind === "ok") {
      toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
    }
  }

  $("#admin-toast-close")?.addEventListener("click", () => {
    clearTimeout(toastTimer);
    const toast = $("#admin-toast");
    if (toast) toast.hidden = true;
  });

  function showModalDialog({
    eyebrow = "Confirm",
    title = "Confirm action",
    message = "",
    confirmLabel = "Confirm",
    danger = false,
    promptLabel = "",
    inputType = "text",
    placeholder = "",
    minLength = 0,
    maxLength = 128,
  }) {
    const backdrop = $("#admin-modal");
    const eyebrowEl = $("#admin-modal-eyebrow");
    const titleEl = $("#admin-modal-title");
    const msgEl = $("#admin-modal-message");
    const fieldWrap = $("#admin-modal-field");
    const labelEl = $("#admin-modal-label");
    const inputEl = $("#admin-modal-input");
    const errorEl = $("#admin-modal-error");
    const formEl = $("#admin-modal-form");
    const confirmBtn = $("#admin-modal-confirm");
    const cancelBtn = $("#admin-modal-cancel");
    const closeBtn = $("#admin-modal-close");

    const previousFocus = document.activeElement;
    const isPrompt = Boolean(promptLabel);

    eyebrowEl.textContent = eyebrow;
    titleEl.textContent = title;
    msgEl.textContent = message;
    msgEl.hidden = !message;
    fieldWrap.hidden = !isPrompt;
    errorEl.hidden = true;
    errorEl.textContent = "";

    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = `admin-btn ${danger ? "admin-btn-danger" : "admin-btn-primary"}`;

    if (isPrompt) {
      labelEl.textContent = promptLabel;
      inputEl.type = inputType;
      inputEl.value = "";
      inputEl.placeholder = placeholder;
      inputEl.minLength = minLength;
      inputEl.maxLength = maxLength;
      inputEl.required = true;
    } else {
      inputEl.required = false;
      inputEl.value = "";
    }

    backdrop.hidden = false;
    requestAnimationFrame(() => {
      if (isPrompt) inputEl.focus();
      else confirmBtn.focus();
    });

    return new Promise((resolve) => {
      const cleanup = (result) => {
        backdrop.hidden = true;
        formEl.removeEventListener("submit", onSubmit);
        cancelBtn.removeEventListener("click", onCancel);
        closeBtn.removeEventListener("click", onCancel);
        backdrop.removeEventListener("click", onBackdrop);
        document.removeEventListener("keydown", onKeyDown);
        if (previousFocus && typeof previousFocus.focus === "function") {
          previousFocus.focus();
        }
        resolve(result);
      };

      const onCancel = () => cleanup(isPrompt ? null : false);
      const onBackdrop = (e) => { if (e.target === backdrop) onCancel(); };
      const onKeyDown = (e) => { if (e.key === "Escape") onCancel(); };
      const onSubmit = (e) => {
        e.preventDefault();
        if (isPrompt) {
          const val = inputEl.value;
          if (minLength > 0 && val.length < minLength) {
            errorEl.textContent = `Must be at least ${minLength} characters.`;
            errorEl.hidden = false;
            inputEl.focus();
            return;
          }
          cleanup(val);
          return;
        }
        cleanup(true);
      };

      formEl.addEventListener("submit", onSubmit);
      cancelBtn.addEventListener("click", onCancel);
      closeBtn.addEventListener("click", onCancel);
      backdrop.addEventListener("click", onBackdrop);
      document.addEventListener("keydown", onKeyDown);
    });
  }

  function showConfirm(opts) {
    return showModalDialog(opts);
  }

  function showPrompt(opts) {
    return showModalDialog(opts);
  }

  async function withBusy(btn, fn) {
    if (btn) {
      if (btn.disabled) return;
      btn.disabled = true;
    }
    try {
      return await fn();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function checkAuthorized(resp) {
    if (resp.status === 401) {
      location.href = "/admin/login?next=/admin";
      throw new Error("Session expired");
    }
  }

  async function apiJSON(url, options = {}) {
    const resp = await fetch(url, {
      ...options,
      headers: {
        "Accept": "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
    });
    checkAuthorized(resp);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `Request failed (${resp.status})`);
    }
    return data;
  }

  function setActiveTab(name) {
    document.querySelectorAll(".admin-tab").forEach((btn) => {
      const active = btn.dataset.tab === name;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".admin-panel").forEach((panel) => {
      panel.hidden = panel.dataset.panel !== name;
    });
  }

  document.querySelectorAll(".admin-tab").forEach((btn) => {
    btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
  });

  function allConnections() {
    const out = [];
    for (const p of state.profiles || []) {
      for (const c of p.connections || []) {
        out.push({ ...c, profileLabel: p.label, profile: c.profile || p.id });
      }
    }
    return out;
  }

  function renderProfileSelect() {
    const sel = $("#conn-profile");
    if (!sel) return;
    const prev = sel.value;
    const profiles = state.profiles || [];
    if (!profiles.length) {
      sel.innerHTML = `<option value="">Create a profile first</option>`;
      return;
    }
    sel.innerHTML = profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.label)} (${esc(p.id)})</option>`).join("");
    if (profiles.some((p) => p.id === prev)) sel.value = prev;
  }

  function renderToolSelect() {
    const sel = $("#conn-tool");
    if (!sel) return;
    const prev = sel.value;
    const tools = state.tools || [];
    sel.innerHTML = tools.map((t) => `<option value="${esc(t.name)}">${esc(t.label || t.name)}</option>`).join("");
    if (tools.some((t) => t.name === prev)) sel.value = prev;
    renderExtraFields();
  }

  function renderExtraFields(values = {}) {
    const wrap = $("#conn-extra-fields");
    const toolName = $("#conn-tool")?.value;
    const tool = (state.tools || []).find((t) => t.name === toolName);
    if (!wrap) return;
    const fields = tool?.fields || [];
    if (!fields.length) {
      wrap.innerHTML = "";
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    wrap.innerHTML = fields.map((f) => {
      const val = values[f.key] ?? f.default ?? "";
      return `<label>${esc(f.label || f.key)}
        <input data-field-key="${esc(f.key)}" type="${esc(f.inputType || "text")}" value="${esc(val)}" placeholder="${esc(f.default || "")}">
      </label>`;
    }).join("");
  }

  function collectExtraFields() {
    const out = {};
    document.querySelectorAll("#conn-extra-fields [data-field-key]").forEach((input) => {
      const key = input.dataset.fieldKey;
      const val = input.value.trim();
      if (key && val !== "") out[key] = val;
    });
    return out;
  }

  function resetConnectionForm() {
    editingConnID = "";
    $("#conn-form-title").textContent = "Add Aerospike / Redis connection";
    $("#conn-reset-btn").hidden = true;
    $("#conn-id").disabled = false;
    $("#conn-id").value = "";
    $("#conn-name").value = "";
    $("#conn-host").value = "";
    $("#conn-mode").value = "single";
    $("#conn-env").value = "prod";
    const tool = $("#conn-tool")?.value;
    $("#conn-port").value = tool === "aerospike" ? "3000" : "6379";
    $("#conn-test-status").hidden = true;
    renderExtraFields();
  }

  function renderProfiles() {
    const list = $("#profile-list");
    if (!list) return;
    const profiles = state.profiles || [];
    if (!profiles.length) {
      list.innerHTML = `<p class="admin-empty">No profiles yet. Create one above to add connections.</p>`;
      return;
    }
    list.innerHTML = profiles.map((p) => {
      const count = (p.connections || []).length;
      return `<div class="admin-list-item">
        <div class="admin-list-meta">
          <strong>${esc(p.label)}</strong>
          <small>${esc(p.id)} · ${count} ${count === 1 ? "connection" : "connections"}</small>
        </div>
        <div class="admin-row-actions">
          <button type="button" class="admin-ghost-btn" data-edit-profile="${esc(p.id)}" data-label="${esc(p.label)}">Rename</button>
          <button type="button" class="admin-btn admin-btn-danger" data-del-profile="${esc(p.id)}" data-count="${count}">Delete</button>
        </div>
      </div>`;
    }).join("");
  }

  function renderConnectionsTable() {
    const wrap = $("#connections-table-wrap");
    if (!wrap) return;
    const conns = allConnections();
    $("#tab-count-connections").textContent = String(conns.length);
    if (!conns.length) {
      wrap.innerHTML = `<p class="admin-empty">No preset connections configured yet.</p>`;
      return;
    }
    wrap.innerHTML = `<table class="admin-table">
      <thead>
        <tr>
          <th>Name</th><th>Engine</th><th>Profile</th><th>Address</th><th>Mode</th><th>Env</th><th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${conns.map((c) => `<tr>
          <td><strong>${esc(c.name)}</strong><br><small style="color:var(--text-3);font-family:var(--mono)">${esc(c.id)}</small></td>
          <td><span class="admin-pill admin-pill-${esc(c.tool)}">${esc(c.tool)}</span></td>
          <td>${esc(c.profileLabel || c.profile)}</td>
          <td style="font-family:var(--mono)">${esc(c.host)}:${esc(c.port)}</td>
          <td>${esc(c.mode)}</td>
          <td><span class="admin-pill admin-pill-${esc(c.environment)}">${esc(c.environment)}</span></td>
          <td>
            <div class="admin-row-actions">
              <button type="button" class="admin-ghost-btn" data-edit-conn="${esc(c.id)}">Edit</button>
              <button type="button" class="admin-btn admin-btn-danger" data-del-conn="${esc(c.id)}">Delete</button>
            </div>
          </td>
        </tr>`).join("")}
      </tbody>
    </table>`;
  }

  function renderAdmins() {
    const list = $("#admins-list");
    const admins = state.admins || [];
    $("#tab-count-admins").textContent = String(admins.length);
    if (!list) return;
    if (!admins.length) {
      list.innerHTML = `<p class="admin-empty">No admin users found.</p>`;
      return;
    }
    list.innerHTML = admins.map((a) => {
      const isSelf = a.id === state.currentAdmin?.id;
      return `<div class="admin-list-item">
        <div class="admin-list-meta">
          <strong>${esc(a.username)}${isSelf ? " (you)" : ""}</strong>
          <small>${esc(a.id)}${a.createdAt ? " · added " + esc(a.createdAt.slice(0, 10)) : ""}</small>
        </div>
        <div class="admin-row-actions">
          <button type="button" class="admin-ghost-btn" data-reset-pw="${esc(a.id)}" data-username="${esc(a.username)}">Password</button>
          ${isSelf ? "" : `<button type="button" class="admin-btn admin-btn-danger" data-del-admin="${esc(a.id)}" data-username="${esc(a.username)}">Remove</button>`}
        </div>
      </div>`;
    }).join("");

    const py = state.pythonIde || {};
    $("#python-ide-enabled").checked = py.enabled === true;
    $("#python-ide-path").value = py.path || "/_orby/python";
    const pyPath = py.path || "/_orby/python";
    const runnerLink = $("#admin-runner-link");
    const ideLink = $("#admin-ide-link");
    if (runnerLink) { runnerLink.href = pyPath + "/run"; runnerLink.hidden = !py.enabled; }
    if (ideLink) { ideLink.href = pyPath; ideLink.hidden = !py.enabled; }
  }

  function renderScripts() {
    const list = $("#admin-scripts-list");
    const scripts = state.scripts || [];
    $("#tab-count-scripts").textContent = String(scripts.length);
    if (!list) return;
    if (!scripts.length) {
      list.innerHTML = `<p class="admin-empty">No saved Runner scripts yet.</p>`;
      return;
    }
    list.innerHTML = scripts.map((s) => `<div class="admin-list-item">
      <div class="admin-list-meta">
        <strong>${esc(s.name)}.py</strong>
        <small>${s.size} bytes · updated ${s.updated ? new Date(s.updated).toLocaleDateString() : "—"}</small>
      </div>
      <div class="admin-row-actions">
        <button type="button" class="admin-btn admin-btn-danger" data-del-script="${esc(s.id)}">Delete</button>
      </div>
    </div>`).join("");
  }

  function renderAll() {
    renderProfileSelect();
    renderToolSelect();
    renderProfiles();
    renderConnectionsTable();
    renderAdmins();
    renderScripts();
  }

  async function refreshState() {
    state = await apiJSON("/admin/api/state");
    renderAll();
  }

  $("#conn-tool")?.addEventListener("change", () => {
    if (!editingConnID) {
      $("#conn-port").value = $("#conn-tool").value === "aerospike" ? "3000" : "6379";
    }
    renderExtraFields();
  });

  $("#conn-reset-btn")?.addEventListener("click", resetConnectionForm);

  $("#profile-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = e.submitter || $("#profile-form button[type=submit]");
    await withBusy(submitBtn, async () => {
      try {
        await apiJSON("/admin/api/profiles", {
          method: "POST",
          body: JSON.stringify({
            id: $("#profile-id").value.trim(),
            label: $("#profile-label").value.trim(),
          }),
        });
        $("#profile-id").value = "";
        $("#profile-label").value = "";
        await refreshState();
        showToast("Profile saved live.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  $("#profile-list")?.addEventListener("click", async (e) => {
    const editBtn = e.target.closest("[data-edit-profile]");
    if (editBtn) {
      $("#profile-id").value = editBtn.dataset.editProfile;
      $("#profile-label").value = editBtn.dataset.label;
      $("#profile-label").focus();
      return;
    }
    const delBtn = e.target.closest("[data-del-profile]");
    if (!delBtn) return;
    const id = delBtn.dataset.delProfile;
    const count = Number(delBtn.dataset.count || 0);
    const msg = count > 0
      ? `Delete profile "${id}" and its ${count} connection(s)? Any active pooled sessions using them will be closed immediately.`
      : `Delete empty profile "${id}"?`;
    const confirmed = await showConfirm({
      eyebrow: "Profiles",
      title: `Delete profile "${id}"?`,
      message: msg,
      confirmLabel: "Delete profile",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await apiJSON(`/admin/api/profiles/${encodeURIComponent(id)}?cascade=${count > 0 ? "true" : "false"}`, { method: "DELETE" });
      await refreshState();
      showToast(`Profile "${id}" deleted.`);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("#conn-test-btn")?.addEventListener("click", async () => {
    const statusEl = $("#conn-test-status");
    const btn = $("#conn-test-btn");
    btn.disabled = true;
    statusEl.hidden = false;
    statusEl.removeAttribute("data-ok");
    statusEl.textContent = "Testing connection…";
    try {
      const data = await apiJSON("/admin/api/connections/test", {
        method: "POST",
        body: JSON.stringify({
          tool: $("#conn-tool").value,
          host: $("#conn-host").value.trim(),
          port: $("#conn-port").value.trim(),
          mode: $("#conn-mode").value,
          fields: collectExtraFields(),
        }),
      });
      statusEl.dataset.ok = "true";
      statusEl.textContent = `${data.message} (${data.durationMs}ms)`;
    } catch (err) {
      statusEl.dataset.ok = "false";
      statusEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $("#connection-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const profileId = $("#conn-profile").value;
    if (!profileId) {
      showToast("Create or select a profile first.", "error");
      return;
    }
    await withBusy($("#conn-save-btn"), async () => {
      try {
        await apiJSON("/admin/api/connections", {
          method: "POST",
          body: JSON.stringify({
            profileId,
            id: editingConnID || $("#conn-id").value.trim(),
            name: $("#conn-name").value.trim(),
            tool: $("#conn-tool").value,
            host: $("#conn-host").value.trim(),
            port: $("#conn-port").value.trim(),
            mode: $("#conn-mode").value,
            environment: $("#conn-env").value,
            fields: collectExtraFields(),
            create: !editingConnID,
          }),
        });
        resetConnectionForm();
        await refreshState();
        showToast("Connection saved and live in production.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  $("#connections-table-wrap")?.addEventListener("click", async (e) => {
    const editBtn = e.target.closest("[data-edit-conn]");
    if (editBtn) {
      const target = allConnections().find((c) => c.id === editBtn.dataset.editConn);
      if (!target) return;
      editingConnID = target.id;
      $("#conn-form-title").textContent = `Edit ${target.name}`;
      $("#conn-reset-btn").hidden = false;
      $("#conn-profile").value = target.profile;
      $("#conn-tool").value = target.tool;
      $("#conn-id").value = target.id;
      $("#conn-id").disabled = true;
      $("#conn-name").value = target.name;
      $("#conn-host").value = target.host;
      $("#conn-port").value = target.port;
      $("#conn-mode").value = target.mode;
      $("#conn-env").value = target.environment;
      renderExtraFields(target.fields || {});
      $("#conn-test-status").hidden = true;
      return;
    }
    const delBtn = e.target.closest("[data-del-conn]");
    if (!delBtn) return;
    const id = delBtn.dataset.delConn;
    const confirmed = await showConfirm({
      eyebrow: "Connections",
      title: "Delete connection?",
      message: `Remove "${id}" from runtime presets immediately?`,
      confirmLabel: "Delete connection",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await apiJSON(`/admin/api/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (editingConnID === id) resetConnectionForm();
      await refreshState();
      showToast(`Deleted connection "${id}".`);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("#admin-create-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = e.submitter || $("#admin-create-form button[type=submit]");
    await withBusy(submitBtn, async () => {
      try {
        await apiJSON("/admin/api/admins", {
          method: "POST",
          body: JSON.stringify({
            username: $("#new-admin-username").value.trim(),
            password: $("#new-admin-password").value,
          }),
        });
        $("#new-admin-username").value = "";
        $("#new-admin-password").value = "";
        await refreshState();
        showToast("Admin user added.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  $("#admins-list")?.addEventListener("click", async (e) => {
    const pwBtn = e.target.closest("[data-reset-pw]");
    if (pwBtn) {
      const nextPw = await showPrompt({
        eyebrow: "Access control",
        title: `Update password`,
        message: `Set a new password for "${pwBtn.dataset.username}". Existing sessions on other browsers will be signed out.`,
        promptLabel: "New password (6+ characters)",
        inputType: "password",
        placeholder: "Enter new password",
        minLength: 6,
        maxLength: 128,
        confirmLabel: "Update password",
      });
      if (!nextPw) return;
      try {
        await apiJSON("/admin/api/admins/password", {
          method: "POST",
          body: JSON.stringify({ id: pwBtn.dataset.resetPw, password: nextPw }),
        });
        showToast(`Password updated for "${pwBtn.dataset.username}".`);
      } catch (err) {
        showToast(err.message, "error");
      }
      return;
    }
    const delBtn = e.target.closest("[data-del-admin]");
    if (!delBtn) return;
    const confirmed = await showConfirm({
      eyebrow: "Access control",
      title: `Remove admin "${delBtn.dataset.username}"?`,
      message: "Their active admin and Python workspace sessions will be revoked immediately.",
      confirmLabel: "Remove admin",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await apiJSON(`/admin/api/admins/${encodeURIComponent(delBtn.dataset.delAdmin)}`, { method: "DELETE" });
      await refreshState();
      showToast(`Removed admin "${delBtn.dataset.username}".`);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("#python-ide-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = e.submitter || $("#python-ide-form button[type=submit]");
    await withBusy(submitBtn, async () => {
      try {
        await apiJSON("/admin/api/python-ide", {
          method: "POST",
          body: JSON.stringify({
            enabled: $("#python-ide-enabled").checked,
            path: $("#python-ide-path").value.trim(),
          }),
        });
        await refreshState();
        showToast("Python IDE settings updated live.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  $("#script-upload-file")?.addEventListener("change", () => {
    const file = $("#script-upload-file").files?.[0];
    if (file && !$("#script-upload-name").value.trim()) {
      $("#script-upload-name").value = file.name.replace(/\.py$/i, "");
    }
  });

  $("#script-upload-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = $("#script-upload-file").files?.[0];
    const name = $("#script-upload-name").value.trim();
    if (!file || !name) return;
    const submitBtn = e.submitter || $("#script-upload-form button[type=submit]");
    await withBusy(submitBtn, async () => {
      try {
        const source = await file.text();
        await apiJSON("/admin/api/scripts", {
          method: "POST",
          body: JSON.stringify({ name, source }),
        });
        $("#script-upload-name").value = "";
        $("#script-upload-file").value = "";
        await refreshState();
        showToast(`Uploaded script "${name}".`);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  $("#admin-scripts-list")?.addEventListener("click", async (e) => {
    const delBtn = e.target.closest("[data-del-script]");
    if (!delBtn) return;
    const id = delBtn.dataset.delScript;
    const confirmed = await showConfirm({
      eyebrow: "Runner library",
      title: `Delete "${id}.py"?`,
      message: "This removes the script from disk and excludes it from future backups.",
      confirmLabel: "Delete script",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await apiJSON(`/admin/api/scripts/${encodeURIComponent(id)}`, { method: "DELETE" });
      await refreshState();
      showToast(`Deleted "${id}.py".`);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("#backup-export-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const passphrase = $("#backup-export-passphrase").value;
      const resp = await fetch("/admin/api/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase }),
      });
      checkAuthorized(resp);
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || "Backup download failed");
      }
      const disp = resp.headers.get("Content-Disposition") || "";
      const match = disp.match(/filename="([^"]+)"/);
      const filename = match ? match[1] : (passphrase ? "orby-backup.orby.enc" : "orby-backup.tar.gz");
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`Downloaded backup (${filename}).`);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  async function submitBackupMultipart(endpoint) {
    const file = $("#backup-restore-file").files?.[0];
    if (!file) throw new Error("Choose a backup file first.");
    const form = new FormData();
    form.append("file", file);
    form.append("passphrase", $("#backup-restore-passphrase").value);
    const resp = await fetch(endpoint, { method: "POST", body: form });
    checkAuthorized(resp);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  function renderPreview(summary) {
    const box = $("#backup-preview-box");
    box.hidden = false;
    const scripts = (summary.scripts || []).join(", ") || "none";
    box.innerHTML = `
      <strong>Backup Summary ${summary.encrypted ? "(Encrypted)" : "(Standard .tar.gz)"}</strong>
      <span>Created: ${esc(summary.createdAt || "unknown")}</span>
      <span>Admins: ${summary.adminCount} · Profiles: ${summary.profileCount} · Connections: ${summary.connectionCount} · Scripts: ${summary.scriptCount}</span>
      <span>Scripts: <code>${esc(scripts)}</code></span>
    `;
  }

  $("#backup-inspect-btn")?.addEventListener("click", async () => {
    try {
      const data = await submitBackupMultipart("/admin/api/backup/inspect");
      renderPreview(data.summary);
    } catch (err) {
      $("#backup-preview-box").hidden = true;
      showToast(err.message, "error");
    }
  });

  $("#backup-restore-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!$("#backup-restore-file").files?.[0]) {
      showToast("Choose a backup file first.", "error");
      return;
    }
    const confirmed = await showConfirm({
      eyebrow: "Restore backup",
      title: "Replace current app state?",
      message: "Current admins, Aerospike/Redis connections, Python IDE settings, and Runner scripts will be replaced immediately in runtime.",
      confirmLabel: "Restore backup",
      danger: true,
    });
    if (!confirmed) return;
    const submitBtn = e.submitter || $("#backup-restore-form button[type=submit]");
    await withBusy(submitBtn, async () => {
      try {
        const data = await submitBackupMultipart("/admin/api/restore");
        renderPreview(data.summary);
        $("#backup-restore-file").value = "";
        $("#backup-restore-passphrase").value = "";
        await refreshState();
        showToast("Backup restored and active in production.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  refreshState().catch((err) => showToast(err.message, "error"));
})();
