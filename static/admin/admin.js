(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  let state = { version: 0, currentAdmin: {}, admins: [], profiles: [], tools: [], pythonIde: { enabled: false, path: "/_orby/python" }, scripts: [], runCount: 0 };
  let editingConnID = "";
  let currentRuns = [];
  let runsLoadSeq = 0;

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
    if (name === "runs") {
      loadRuns();
    }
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

  function renderProfileSelect(sel = $("#conn-profile")) {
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

  function connFormRefs(prefix) {
    return {
      profile: $(`#${prefix}-profile`),
      tool: $(`#${prefix}-tool`),
      name: $(`#${prefix}-name`),
      id: $(`#${prefix}-id`),
      host: $(`#${prefix}-host`),
      port: $(`#${prefix}-port`),
      mode: $(`#${prefix}-mode`),
      env: $(`#${prefix}-env`),
      extra: $(`#${prefix}-extra-fields`),
      testBtn: $(`#${prefix}-test-btn`),
      saveBtn: $(`#${prefix}-save-btn`),
      status: $(`#${prefix}-test-status`),
    };
  }

  function renderToolSelect(sel = $("#conn-tool"), extraWrap = $("#conn-extra-fields"), portInput = null) {
    if (!sel) return;
    const prev = sel.value;
    const tools = state.tools || [];
    sel.innerHTML = tools.map((t) => `<option value="${esc(t.name)}">${esc(t.label || t.name)}</option>`).join("");
    if (tools.some((t) => t.name === prev)) sel.value = prev;
    if (!prev && portInput && sel.value) {
      portInput.value = sel.value === "aerospike" ? "3000" : "6379";
    }
    renderExtraFields(extraWrap, sel.value);
  }

  function renderExtraFields(wrap = $("#conn-extra-fields"), toolName = $("#conn-tool")?.value, values = {}) {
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

  function collectExtraFields(wrap = $("#conn-extra-fields")) {
    const out = {};
    wrap?.querySelectorAll("[data-field-key]").forEach((input) => {
      const key = input.dataset.fieldKey;
      const val = input.value.trim();
      if (key && val !== "") out[key] = val;
    });
    return out;
  }

  function resetConnectionForm() {
    const refs = connFormRefs("conn");
    if (!refs.id) return;
    refs.id.value = "";
    refs.name.value = "";
    refs.host.value = "";
    refs.mode.value = "single";
    refs.env.value = "prod";
    refs.port.value = refs.tool?.value === "aerospike" ? "3000" : "6379";
    refs.status.hidden = true;
    renderExtraFields(refs.extra, refs.tool?.value);
    window.OrbySelect?.sync($("#connection-form"));
  }

  function closeConnEditModal() {
    editingConnID = "";
    window.OrbySelect?.close();
    const modal = $("#conn-edit-modal");
    if (modal) modal.hidden = true;
  }

  function openConnEditModal(target) {
    const modal = $("#conn-edit-modal");
    const refs = connFormRefs("conn-edit");
    if (!modal || !refs.profile) return;
    editingConnID = target.id;
    $("#conn-edit-title").textContent = `Edit ${target.name}`;
    refs.profile.value = target.profile;
    refs.tool.value = target.tool;
    refs.id.value = target.id;
    refs.name.value = target.name;
    refs.host.value = target.host;
    refs.port.value = target.port;
    refs.mode.value = target.mode;
    refs.env.value = target.environment;
    renderExtraFields(refs.extra, target.tool, target.fields || {});
    refs.status.hidden = true;
    window.OrbySelect?.sync(modal);
    modal.hidden = false;
    refs.name.focus();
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
      const pendingBadge = a.mustResetPassword ? ` <span class="admin-pill admin-pill-prod">Pending password reset</span>` : "";
      return `<div class="admin-list-item">
        <div class="admin-list-meta">
          <strong>${esc(a.username)}${isSelf ? " (you)" : ""}${pendingBadge}</strong>
          <small>${esc(a.id)}${a.createdAt ? " · added " + esc(a.createdAt.slice(0, 10)) : ""}</small>
        </div>
        <div class="admin-row-actions">
          <button type="button" class="admin-ghost-btn" data-reset-pw="${esc(a.id)}" data-username="${esc(a.username)}">${isSelf ? "Password" : "Temp password"}</button>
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
    if (runnerLink) { runnerLink.href = "/runner"; runnerLink.hidden = false; }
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
    list.innerHTML = scripts.map((s) => {
      const who = [
        s.savedBy ? `saved by ${esc(s.savedBy)}` : "",
        s.updatedBy ? `updated by ${esc(s.updatedBy)}` : "",
      ].filter(Boolean).join(" · ") || "Anonymous";
      return `<div class="admin-list-item">
      <div class="admin-list-meta">
        <strong>${esc(s.name)}.py</strong>
        <small>${s.size} bytes · ${s.updated ? new Date(s.updated).toLocaleDateString() : "—"} · ${who}</small>
      </div>
      <div class="admin-row-actions">
        <button type="button" class="admin-btn admin-btn-danger" data-del-script="${esc(s.id)}">Delete</button>
      </div>
    </div>`;
    }).join("");
  }

  function renderAll() {
    renderProfileSelect($("#conn-profile"));
    renderProfileSelect($("#conn-edit-profile"));
    renderToolSelect($("#conn-tool"), $("#conn-extra-fields"), $("#conn-port"));
    renderToolSelect($("#conn-edit-tool"), $("#conn-edit-extra-fields"));
    renderProfiles();
    renderConnectionsTable();
    renderAdmins();
    renderScripts();
    const runCountEl = $("#tab-count-runs");
    if (runCountEl) runCountEl.textContent = String(state.runCount || 0);
    window.OrbySelect?.enhance(document);
    window.OrbySelect?.sync(document);
  }

  async function refreshState() {
    state = await apiJSON("/admin/api/state");
    renderAll();
  }

  function bindToolChange(prefix) {
    const refs = connFormRefs(prefix);
    refs.tool?.addEventListener("change", () => {
      refs.port.value = refs.tool.value === "aerospike" ? "3000" : "6379";
      renderExtraFields(refs.extra, refs.tool.value);
    });
  }
  bindToolChange("conn");
  bindToolChange("conn-edit");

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
        showToast("Profile saved.");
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

  async function runConnectionTest(prefix) {
    const refs = connFormRefs(prefix);
    const statusEl = refs.status;
    const btn = refs.testBtn;
    btn.disabled = true;
    statusEl.hidden = false;
    statusEl.removeAttribute("data-ok");
    statusEl.textContent = "Testing connection…";
    try {
      const data = await apiJSON("/admin/api/connections/test", {
        method: "POST",
        body: JSON.stringify({
          tool: refs.tool.value,
          host: refs.host.value.trim(),
          port: refs.port.value.trim(),
          mode: refs.mode.value,
          fields: collectExtraFields(refs.extra),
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
  }

  async function saveConnection(prefix, { id, create, onSaved }) {
    const refs = connFormRefs(prefix);
    const profileId = refs.profile.value;
    if (!profileId) {
      showToast("Create or select a profile first.", "error");
      return;
    }
    await withBusy(refs.saveBtn, async () => {
      try {
        await apiJSON("/admin/api/connections", {
          method: "POST",
          body: JSON.stringify({
            profileId,
            id,
            name: refs.name.value.trim(),
            tool: refs.tool.value,
            host: refs.host.value.trim(),
            port: refs.port.value.trim(),
            mode: refs.mode.value,
            environment: refs.env.value,
            fields: collectExtraFields(refs.extra),
            create,
          }),
        });
        onSaved();
        await refreshState();
        showToast("Changes saved.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  $("#conn-test-btn")?.addEventListener("click", () => runConnectionTest("conn"));
  $("#conn-edit-test-btn")?.addEventListener("click", () => runConnectionTest("conn-edit"));

  $("#connection-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await saveConnection("conn", {
      id: $("#conn-id").value.trim(),
      create: true,
      onSaved: resetConnectionForm,
    });
  });

  $("#conn-edit-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!editingConnID) return;
    await saveConnection("conn-edit", {
      id: editingConnID,
      create: false,
      onSaved: closeConnEditModal,
    });
  });

  $("#conn-edit-close")?.addEventListener("click", closeConnEditModal);
  $("#conn-edit-cancel")?.addEventListener("click", closeConnEditModal);
  $("#conn-edit-modal")?.addEventListener("click", (e) => {
    if (e.target === $("#conn-edit-modal")) closeConnEditModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#conn-edit-modal") && !$("#conn-edit-modal").hidden) {
      closeConnEditModal();
    }
  });

  $("#connections-table-wrap")?.addEventListener("click", async (e) => {
    const editBtn = e.target.closest("[data-edit-conn]");
    if (editBtn) {
      const target = allConnections().find((c) => c.id === editBtn.dataset.editConn);
      if (target) openConnEditModal(target);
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
      if (editingConnID === id) closeConnEditModal();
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
        showToast("Admin added with temporary password. They must reset it on first sign-in.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  $("#admins-list")?.addEventListener("click", async (e) => {
    const pwBtn = e.target.closest("[data-reset-pw]");
    if (pwBtn) {
      const isSelf = pwBtn.dataset.resetPw === state.currentAdmin?.id;
      const nextPw = await showPrompt({
        eyebrow: "Access control",
        title: isSelf ? "Update your password" : "Set temporary password",
        message: isSelf
          ? `Set a new password for "${pwBtn.dataset.username}". Existing sessions on other browsers will be signed out.`
          : `Set a temporary password for "${pwBtn.dataset.username}". Existing sessions will be signed out and they will be prompted to set a permanent password on next sign-in.`,
        promptLabel: isSelf ? "New password (6+ characters)" : "Temporary password (6+ characters)",
        inputType: "password",
        placeholder: isSelf ? "Enter new password" : "Enter temporary password",
        minLength: 6,
        maxLength: 128,
        confirmLabel: isSelf ? "Update password" : "Set temp password",
      });
      if (!nextPw) return;
      try {
        await apiJSON("/admin/api/admins/password", {
          method: "POST",
          body: JSON.stringify({ id: pwBtn.dataset.resetPw, password: nextPw }),
        });
        await refreshState();
        showToast(isSelf ? `Password updated for "${pwBtn.dataset.username}".` : `Temporary password set for "${pwBtn.dataset.username}".`);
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
        showToast("Python IDE settings saved.");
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
        showToast("Backup restored.");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  function formatDuration(ms) {
    const n = Number(ms) || 0;
    if (n < 1000) return `${n}ms`;
    return `${(n / 1000).toFixed(2)}s`;
  }

  function formatArgsSummary(args) {
    if (!args || typeof args !== "object" || Object.keys(args).length === 0) return "—";
    try {
      return JSON.stringify(args);
    } catch {
      return "[unserializable]";
    }
  }

  function runStatusPillClass(status) {
    if (status === "success") return "admin-pill-prod";
    if (status === "cancelled") return "admin-pill-stage";
    return "admin-pill-error";
  }

  function renderRunsTable() {
    const wrap = $("#runs-table-wrap");
    if (!wrap) return;
    if (!currentRuns.length) {
      wrap.innerHTML = `<p class="admin-empty">No matching execution logs found within the 7-day retention window.</p>`;
      return;
    }
    const rows = currentRuns.map((run) => {
      const when = run.startedAt ? new Date(run.startedAt).toLocaleString() : "—";
      const argsSummary = formatArgsSummary(run.args);
      const srcLabel = run.source === "ide" ? "IDE" : "Runner";
      return `<tr>
        <td><code>${esc(when)}</code></td>
        <td><strong>${esc(run.scriptId || "—")}</strong><br><small class="admin-submeta">${esc(srcLabel)}</small></td>
        <td>${esc(run.actor || "Anonymous")}</td>
        <td><div class="admin-run-args-cell" title="${esc(argsSummary)}"><code>${esc(argsSummary)}</code></div></td>
        <td><span class="admin-pill ${runStatusPillClass(run.status)}">${esc(run.status || "unknown")}</span></td>
        <td><code>${esc(formatDuration(run.durationMs))}</code></td>
        <td><button type="button" class="admin-btn admin-btn-ghost" data-view-run="${esc(run.id)}">View Log</button></td>
      </tr>`;
    }).join("");
    wrap.innerHTML = `<table class="admin-table">
      <thead>
        <tr>
          <th>Time</th>
          <th>Script</th>
          <th>Actor</th>
          <th>Args</th>
          <th>Status</th>
          <th>Duration</th>
          <th></th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  function formatByteSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }

  async function loadRuns() {
    const seq = ++runsLoadSeq;
    const status = $("#runs-status-filter")?.value || "";
    const q = $("#runs-filter")?.value?.trim() || "";
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (q) params.set("q", q);
    const qs = params.toString();
    try {
      const data = await apiJSON(`/admin/api/runs${qs ? `?${qs}` : ""}`);
      if (seq !== runsLoadSeq) return;
      currentRuns = Array.isArray(data.runs) ? data.runs : [];
      if (!status && !q) {
        state.runCount = currentRuns.length;
        const countEl = $("#tab-count-runs");
        if (countEl) countEl.textContent = String(state.runCount);
      }
      const noteEl = $("#runs-retention-note");
      if (noteEl && typeof data.totalBytes === "number" && typeof data.maxTotalBytes === "number") {
        noteEl.textContent = `Using ${formatByteSize(data.totalBytes)} of ${formatByteSize(data.maxTotalBytes)}`;
      }
      renderRunsTable();
    } catch (err) {
      if (seq !== runsLoadSeq) return;
      showToast(err.message, "error");
    }
  }

  function closeRunLogModal() {
    const modal = $("#run-log-modal");
    if (modal) modal.hidden = true;
  }

  async function openRunLogModal(runID) {
    const modal = $("#run-log-modal");
    if (!modal || !runID) return;
    try {
      const data = await apiJSON(`/admin/api/runs/${encodeURIComponent(runID)}`);
      const run = data.run || {};
      const logText = typeof data.log === "string" ? data.log : "";
      $("#run-log-eyebrow").textContent = `${run.source === "ide" ? "Python IDE" : "Script Runner"} · ${run.id || runID}`;
      $("#run-log-title").textContent = run.scriptId || "Script Run";
      const metaItems = [
        `<span><strong>Actor:</strong> ${esc(run.actor || "Anonymous")}</span>`,
        `<span><strong>Started:</strong> ${esc(run.startedAt ? new Date(run.startedAt).toLocaleString() : "—")}</span>`,
        `<span><strong>Duration:</strong> <code>${esc(formatDuration(run.durationMs))}</code></span>`,
        `<span><strong>Status:</strong> <span class="admin-pill ${runStatusPillClass(run.status)}">${esc(run.status || "unknown")}</span></span>`,
        run.logBytes ? `<span><strong>Output:</strong> <code>${esc(run.logBytes)} B${run.truncated ? " (truncated)" : ""}</code></span>` : "",
        run.error ? `<span><strong>Error:</strong> <code>${esc(run.error)}</code></span>` : "",
      ].filter(Boolean);
      $("#run-log-meta").innerHTML = metaItems.join("");
      $("#run-log-args").textContent = run.args && Object.keys(run.args).length ? JSON.stringify(run.args, null, 2) : "(no args)";
      $("#run-log-output").textContent = logText || "(no output captured)";
      modal.hidden = false;
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  $("#runs-status-filter")?.addEventListener("change", () => loadRuns());
  $("#runs-filter")?.addEventListener("input", () => loadRuns());
  $("#runs-refresh-btn")?.addEventListener("click", () => loadRuns());
  $("#runs-table-wrap")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-view-run]");
    if (btn) openRunLogModal(btn.dataset.viewRun);
  });
  $("#run-log-close")?.addEventListener("click", closeRunLogModal);
  $("#run-log-done")?.addEventListener("click", closeRunLogModal);
  $("#run-log-modal")?.addEventListener("click", (e) => {
    if (e.target === $("#run-log-modal")) closeRunLogModal();
  });
  $("#run-log-copy")?.addEventListener("click", async () => {
    const txt = $("#run-log-output")?.textContent || "";
    try {
      await navigator.clipboard.writeText(txt);
      showToast("Execution log copied to clipboard.");
    } catch {
      showToast("Clipboard copy failed.", "error");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#run-log-modal") && !$("#run-log-modal").hidden) {
      closeRunLogModal();
    }
  });

  refreshState().catch((err) => showToast(err.message, "error"));
})();
