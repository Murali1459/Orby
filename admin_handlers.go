package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	pluginapi "orby/plugins"
)

const (
	adminSessionCookie   = "orby_admin_session"
	adminSessionLifetime = 12 * time.Hour
)

type adminSession struct {
	AdminID      string    `json:"adminId"`
	Username     string    `json:"username"`
	PasswordHash string    `json:"passwordHash,omitempty"`
	ExpiresAt    time.Time `json:"expiresAt"`
}

type adminSessionStore struct {
	mu          sync.Mutex
	sessions    map[[sha256.Size]byte]adminSession
	persistPath string
}

type persistedAdminSession struct {
	Hash         string    `json:"hash"`
	AdminID      string    `json:"adminId"`
	Username     string    `json:"username"`
	PasswordHash string    `json:"passwordHash,omitempty"`
	ExpiresAt    time.Time `json:"expiresAt"`
}

func (store *adminSessionStore) init(persistPath string) {
	store.mu.Lock()
	store.sessions = make(map[[sha256.Size]byte]adminSession)
	store.persistPath = persistPath
	if persistPath != "" {
		store.loadFromDisk()
	}
	store.mu.Unlock()
}

func (store *adminSessionStore) loadFromDisk() {
	data, err := os.ReadFile(store.persistPath)
	if err != nil {
		return
	}
	var records []persistedAdminSession
	if err := json.Unmarshal(data, &records); err != nil {
		return
	}
	now := time.Now()
	for _, rec := range records {
		if !rec.ExpiresAt.After(now) {
			continue
		}
		rawHash, err := base64.RawURLEncoding.DecodeString(rec.Hash)
		if err != nil || len(rawHash) != sha256.Size {
			continue
		}
		var key [sha256.Size]byte
		copy(key[:], rawHash)
		store.sessions[key] = adminSession{
			AdminID:      rec.AdminID,
			Username:     rec.Username,
			PasswordHash: rec.PasswordHash,
			ExpiresAt:    rec.ExpiresAt,
		}
	}
}

func (store *adminSessionStore) persistLocked(now time.Time) {
	if store.persistPath == "" {
		return
	}
	records := make([]persistedAdminSession, 0, len(store.sessions))
	for key, sess := range store.sessions {
		if !sess.ExpiresAt.After(now) {
			continue
		}
		records = append(records, persistedAdminSession{
			Hash:         base64.RawURLEncoding.EncodeToString(key[:]),
			AdminID:      sess.AdminID,
			Username:     sess.Username,
			PasswordHash: sess.PasswordHash,
			ExpiresAt:    sess.ExpiresAt,
		})
	}
	encoded, err := json.Marshal(records)
	if err != nil {
		return
	}
	_ = writeFileAtomic(store.persistPath, encoded, 0o600)
}

func (store *adminSessionStore) create(admin adminUserView, passwordHash string, now time.Time) (string, error) {
	raw := make([]byte, pythonSessionBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	key := sha256.Sum256(raw)
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.sessions == nil {
		store.sessions = make(map[[sha256.Size]byte]adminSession)
	}
	for existing, sess := range store.sessions {
		if !sess.ExpiresAt.After(now) {
			delete(store.sessions, existing)
		}
	}
	store.sessions[key] = adminSession{
		AdminID:      admin.ID,
		Username:     admin.Username,
		PasswordHash: passwordHash,
		ExpiresAt:    now.Add(adminSessionLifetime),
	}
	store.persistLocked(now)
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func (store *adminSessionStore) lookup(token string, now time.Time) (adminSession, bool) {
	key, ok := sessionTokenKey(token)
	if !ok {
		return adminSession{}, false
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	sess, exists := store.sessions[key]
	if !exists || !sess.ExpiresAt.After(now) {
		if exists {
			delete(store.sessions, key)
			store.persistLocked(now)
		}
		return adminSession{}, false
	}
	return sess, true
}

func (store *adminSessionStore) revoke(token string) {
	key, ok := sessionTokenKey(token)
	if !ok {
		return
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if _, exists := store.sessions[key]; exists {
		delete(store.sessions, key)
		store.persistLocked(time.Now())
	}
}

func (store *adminSessionStore) revokeAdmin(adminID string, exceptToken string) {
	exceptKey, hasExcept := sessionTokenKey(exceptToken)
	store.mu.Lock()
	defer store.mu.Unlock()
	changed := false
	for key, sess := range store.sessions {
		if sess.AdminID == adminID && (!hasExcept || key != exceptKey) {
			delete(store.sessions, key)
			changed = true
		}
	}
	if changed {
		store.persistLocked(time.Now())
	}
}

func (store *adminSessionStore) clearExcept(keepToken string) {
	keepKey, hasKeep := sessionTokenKey(keepToken)
	store.mu.Lock()
	defer store.mu.Unlock()
	changed := false
	for key := range store.sessions {
		if hasKeep && key == keepKey {
			continue
		}
		delete(store.sessions, key)
		changed = true
	}
	if changed {
		store.persistLocked(time.Now())
	}
}

func sessionTokenKey(token string) ([sha256.Size]byte, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) != pythonSessionBytes {
		return [sha256.Size]byte{}, false
	}
	return sha256.Sum256(raw), true
}

type stateBroadcaster struct {
	mu          sync.Mutex
	subscribers map[chan uint64]struct{}
	closed      bool
	stopCh      chan struct{}
}

func newStateBroadcaster() *stateBroadcaster {
	return &stateBroadcaster{
		subscribers: make(map[chan uint64]struct{}),
		stopCh:      make(chan struct{}),
	}
}

func (b *stateBroadcaster) Subscribe() (<-chan uint64, func()) {
	ch := make(chan uint64, 4)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		close(ch)
		return ch, func() {}
	}
	b.subscribers[ch] = struct{}{}
	b.mu.Unlock()
	return ch, func() {
		b.mu.Lock()
		if _, ok := b.subscribers[ch]; ok {
			delete(b.subscribers, ch)
			close(ch)
		}
		b.mu.Unlock()
	}
}

func (b *stateBroadcaster) Publish(version uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	for ch := range b.subscribers {
		select {
		case ch <- version:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- version:
			default:
			}
		}
	}
}

func (b *stateBroadcaster) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	b.closed = true
	close(b.stopCh)
	for ch := range b.subscribers {
		delete(b.subscribers, ch)
		close(ch)
	}
}

func (server *server) notifyStateChange() {
	if server.broadcaster != nil {
		server.broadcaster.Publish(server.stateVersion())
	}
}

func (server *server) eventsStream(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodGet) {
		return
	}
	if server.broadcaster == nil {
		http.Error(writer, "live events unavailable", http.StatusServiceUnavailable)
		return
	}
	flusher, ok := writer.(http.Flusher)
	if !ok {
		http.Error(writer, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	_ = http.NewResponseController(writer).SetWriteDeadline(time.Time{})
	writer.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	writer.Header().Set("Cache-Control", "no-cache")
	writer.Header().Set("X-Accel-Buffering", "no")
	writer.WriteHeader(http.StatusOK)

	ch, unsubscribe := server.broadcaster.Subscribe()
	defer unsubscribe()

	writePythonSSE(writer, flusher, "presets", map[string]any{"version": server.stateVersion()})
	keepalive := time.NewTicker(25 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-request.Context().Done():
			return
		case <-server.broadcaster.stopCh:
			return
		case version, open := <-ch:
			if !open {
				return
			}
			writePythonSSE(writer, flusher, "presets", map[string]any{"version": version})
		case <-keepalive.C:
			if _, err := io.WriteString(writer, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

type adminAuthPageData struct {
	Title         string
	Eyebrow       string
	Heading       string
	Description   string
	Action        string
	ButtonText    string
	PasswordLabel string
	Next          string
	Error         string
	IsSetup       bool
	IsReset       bool
}

var adminAuthTemplate = template.Must(template.New("admin-auth").Parse(`<!doctype html>
<html lang="en" data-theme="void">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>{{.Title}} · Orby</title>
  <link rel="icon" href="/static/icons/orby.svg" type="image/svg+xml">
  <script src="/static/experimental/init.js"></script>
  <link rel="stylesheet" href="/static/experimental/tokens.css?v=6">
  <link rel="stylesheet" href="/static/void_select.css?v=1">
  <link rel="stylesheet" href="/static/admin/admin.css?v=13">
</head>
<body class="admin-auth-body">
  <main class="admin-auth-card">
    <a class="brand" href="/experimental/" aria-label="Back to Orby workbench">
      <span class="brand-orb" aria-hidden="true">
        <img src="/static/icons/orby.svg" alt="">
        <span class="brand-ring" aria-hidden="true"></span>
      </span>
      <span class="brand-type"><strong>Orby</strong><small>admin console</small></span>
    </a>
    <div class="admin-auth-copy">
      <p class="admin-eyebrow">{{.Eyebrow}}</p>
      <h1>{{.Heading}}</h1>
      <p>{{.Description}}</p>
    </div>
    {{if .Error}}<p class="admin-auth-error" role="alert">{{.Error}}</p>{{end}}
    <form method="post" action="{{.Action}}" class="admin-auth-form">
      {{if .Next}}<input type="hidden" name="next" value="{{.Next}}">{{end}}
      {{if not .IsReset}}
      <label>Username
        <input name="username" autocomplete="username" minlength="2" maxlength="64" required autofocus>
      </label>
      {{end}}
      <label>{{if .PasswordLabel}}{{.PasswordLabel}}{{else}}Password{{end}}
        <input name="password" type="password" autocomplete="{{if or .IsSetup .IsReset}}new-password{{else}}current-password{{end}}" {{if or .IsSetup .IsReset}}minlength="6" {{end}}{{if .IsReset}}autofocus {{end}}maxlength="128" required>
      </label>
      {{if or .IsSetup .IsReset}}
      <label>Confirm password
        <input name="confirmPassword" type="password" autocomplete="new-password" minlength="6" maxlength="128" required>
      </label>
      {{end}}
      <button type="submit" class="admin-btn admin-btn-primary">{{.ButtonText}}</button>
    </form>
    <div class="admin-auth-footer">
      {{if .IsReset}}
      <form method="post" action="/admin/logout" class="admin-logout-form">
        <button type="submit" class="admin-ghost-btn">Sign out</button>
      </form>
      <a href="/experimental/">Back to Workbench</a>
      {{else}}
      <a href="/experimental/">Back to Workbench</a>
      <a href="/">Classic UI</a>
      {{end}}
    </div>
  </main>
</body>
</html>`))

var adminDashboardTemplate = template.Must(template.New("admin-dashboard").Parse(`<!doctype html>
<html lang="en" data-theme="void">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Admin Panel · Orby</title>
  <link rel="icon" href="/static/icons/orby.svg" type="image/svg+xml">
  <script src="/static/experimental/init.js"></script>
  <link rel="stylesheet" href="/static/experimental/tokens.css?v=6">
  <link rel="stylesheet" href="/static/void_select.css?v=1">
  <link rel="stylesheet" href="/static/admin/admin.css?v=13">
</head>
<body class="admin-body">
  <header class="admin-topbar">
    <div class="admin-topbar-left">
      <a class="brand" href="/experimental/" aria-label="Back to Orby workbench">
        <span class="brand-orb" aria-hidden="true">
          <img src="/static/icons/orby.svg" alt="">
          <span class="brand-ring" aria-hidden="true"></span>
        </span>
        <span class="brand-type"><strong>Orby</strong><small>admin console</small></span>
      </a>
    </div>
    <div class="admin-topbar-right">
      <a class="admin-ghost-btn" href="/experimental/">Workbench</a>
      <a class="admin-ghost-btn" id="admin-runner-link" href="/runner">Runner</a>
      <a class="admin-ghost-btn" id="admin-ide-link" href="{{.PythonPath}}"{{if not .PythonEnabled}} hidden{{end}}>Python IDE</a>
      <form method="post" action="/admin/logout" class="admin-logout-form">
        <button type="submit" class="admin-ghost-btn">Logout</button>
      </form>
    </div>
  </header>

  <main class="admin-shell">
    <nav class="admin-tabs" role="tablist" aria-label="Admin sections">
      <button type="button" class="admin-tab is-active" role="tab" aria-selected="true" data-tab="connections">
        Connections <span class="admin-tab-count" id="tab-count-connections">0</span>
      </button>
      <button type="button" class="admin-tab" role="tab" aria-selected="false" data-tab="admins">
        Admins <span class="admin-tab-count" id="tab-count-admins">0</span>
      </button>
      <button type="button" class="admin-tab" role="tab" aria-selected="false" data-tab="scripts">
        Scripts <span class="admin-tab-count" id="tab-count-scripts">0</span>
      </button>
      <button type="button" class="admin-tab" role="tab" aria-selected="false" data-tab="runs">
        Execution Logs <span class="admin-tab-count" id="tab-count-runs">0</span>
      </button>
      <button type="button" class="admin-tab" role="tab" aria-selected="false" data-tab="backup">
        Backup &amp; Restore
      </button>
    </nav>

    <div id="admin-toast" class="admin-toast" role="status" aria-live="polite" hidden>
      <span class="admin-toast-dot" aria-hidden="true"></span>
      <span id="admin-toast-text"></span>
      <button type="button" class="admin-toast-close" id="admin-toast-close" aria-label="Dismiss notification">×</button>
    </div>

    <!-- Connections & Profiles Tab -->
    <section class="admin-panel" data-panel="connections">
      <div class="admin-grid-two">
        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Groups</p>
              <h2>Profiles</h2>
            </div>
          </div>
          <form id="profile-form" class="admin-inline-form">
            <input id="profile-id" placeholder="id (e.g. prod-us)" pattern="[a-z0-9][a-z0-9_-]*" title="Lowercase slug (auto-generated if blank)">
            <input id="profile-label" placeholder="Display label (e.g. Prod US)" required>
            <button type="submit" class="admin-btn admin-btn-primary">Save profile</button>
          </form>
          <div id="profile-list" class="admin-list"></div>
        </div>

        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Preset Databases</p>
              <h2 id="conn-form-title">Add Aerospike / Redis connection</h2>
            </div>
          </div>
          <form id="connection-form" class="admin-form-grid">
            <label>Profile
              <select id="conn-profile" required></select>
            </label>
            <label>Database engine
              <select id="conn-tool" required></select>
            </label>
            <label>Display name
              <input id="conn-name" placeholder="e.g. redis-prod-main" required>
            </label>
            <label>Preset ID
              <input id="conn-id" placeholder="preset:... (auto if blank)">
            </label>
            <label>Host / Seeds
              <input id="conn-host" placeholder="127.0.0.1 or host1:3000,host2:3000" required>
            </label>
            <label>Default port
              <input id="conn-port" type="number" min="1" max="65535" value="6379" required>
            </label>
            <label>Mode
              <select id="conn-mode">
                <option value="single">single</option>
                <option value="cluster">cluster</option>
              </select>
            </label>
            <label>Environment
              <select id="conn-env">
                <option value="prod">prod (read-only)</option>
                <option value="stage">stage (writes allowed)</option>
              </select>
            </label>
            <div id="conn-extra-fields" class="admin-extra-fields"></div>
            <div class="admin-form-actions">
              <button type="button" class="admin-btn" id="conn-test-btn">Test connection</button>
              <button type="submit" class="admin-btn admin-btn-primary" id="conn-save-btn">Save connection</button>
            </div>
            <div id="conn-test-status" class="admin-inline-status" hidden></div>
          </form>
        </div>
      </div>

      <div class="admin-card">
        <div class="admin-card-head">
          <div>
            <p class="admin-eyebrow">Active runtime registry</p>
            <h2>Configured Connections</h2>
          </div>
        </div>
        <div id="connections-table-wrap" class="admin-table-wrap"></div>
      </div>
    </section>

    <!-- Admins Tab -->
    <section class="admin-panel" data-panel="admins" hidden>
      <div class="admin-grid-two">
        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Access Control</p>
              <h2>Add Admin User</h2>
            </div>
          </div>
          <form id="admin-create-form" class="admin-form-stack">
            <label>Username
              <input id="new-admin-username" minlength="2" maxlength="64" required autocomplete="off">
            </label>
            <label>Temporary password (6+ chars)
              <input id="new-admin-password" type="password" minlength="6" maxlength="128" required autocomplete="new-password" placeholder="User resets on first sign-in">
            </label>
            <p class="admin-muted">New admins are prompted to set a permanent password on first sign-in.</p>
            <button type="submit" class="admin-btn admin-btn-primary">Create admin</button>
          </form>

          <hr class="admin-divider">

          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Workspace Feature</p>
              <h2>Python IDE &amp; Runner</h2>
            </div>
          </div>
          <form id="python-ide-form" class="admin-form-stack">
            <label class="admin-checkbox">
              <input type="checkbox" id="python-ide-enabled">
              <span>Enable Python IDE &amp; Script Runner</span>
            </label>
            <label>Base HTTP path
              <input id="python-ide-path" placeholder="/_orby/python">
            </label>
            <button type="submit" class="admin-btn admin-btn-primary">Save Python settings</button>
          </form>
        </div>

        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Accounts</p>
              <h2>Admin Users</h2>
            </div>
          </div>
          <div id="admins-list" class="admin-list"></div>
        </div>
      </div>
    </section>

    <!-- Scripts Tab -->
    <section class="admin-panel" data-panel="scripts" hidden>
      <div class="admin-grid-two">
        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Runner Library</p>
              <h2>Upload Python Script</h2>
            </div>
          </div>
          <form id="script-upload-form" class="admin-form-stack">
            <label>Script name (slug)
              <input id="script-upload-name" placeholder="e.g. key-audit" required>
            </label>
            <label>Choose .py file
              <input id="script-upload-file" type="file" accept=".py,text/x-python" required>
            </label>
            <button type="submit" class="admin-btn admin-btn-primary">Upload script</button>
          </form>
        </div>

        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Included in full backups</p>
              <h2>Saved Runner Scripts</h2>
            </div>
          </div>
          <div id="admin-scripts-list" class="admin-list"></div>
        </div>
      </div>
    </section>

    <!-- Execution Logs Tab -->
    <section class="admin-panel" data-panel="runs" hidden>
      <div class="admin-card">
        <div class="admin-card-head">
          <div>
            <p class="admin-eyebrow">Execution History</p>
            <h2>Script Execution Logs</h2>
          </div>
          <span class="admin-user-pill" id="runs-retention-note">Using 0 B of 100.0 MB</span>
        </div>
        <div class="admin-card-body">
          <div class="admin-runs-toolbar">
            <select id="runs-status-filter" aria-label="Filter by execution status">
              <option value="">All statuses</option>
              <option value="success">Success</option>
              <option value="error">Error</option>
              <option value="cancelled">Cancelled</option>
            </select>
            <input id="runs-filter" type="search" placeholder="Search script, actor, args, or error…" aria-label="Search execution logs">
            <button type="button" id="runs-refresh-btn" class="admin-btn admin-btn-ghost">Refresh</button>
          </div>
          <div id="runs-table-wrap" class="admin-table-wrap"></div>
        </div>
      </div>
    </section>

    <!-- Backup & Restore Tab -->
    <section class="admin-panel" data-panel="backup" hidden>
      <div class="admin-grid-two">
        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Portability</p>
              <h2>Download Full Backup</h2>
            </div>
          </div>
          <p class="admin-muted">Exports all admin accounts, profiles, Aerospike/Redis connections, Python IDE settings, and all saved Python Runner scripts into one portable bundle.</p>
          <form id="backup-export-form" class="admin-form-stack">
            <label>Optional encryption passphrase
              <input id="backup-export-passphrase" type="password" placeholder="Leave blank for standard .tar.gz" autocomplete="new-password">
            </label>
            <button type="submit" class="admin-btn admin-btn-primary">Download full backup</button>
          </form>
        </div>

        <div class="admin-card">
          <div class="admin-card-head">
            <div>
              <p class="admin-eyebrow">Migration</p>
              <h2>Restore From Backup</h2>
            </div>
          </div>
          <p class="admin-muted">Upload a backup bundle exported from another Orby instance. Changes apply immediately in runtime and replace current presets, admins, and scripts.</p>
          <form id="backup-restore-form" class="admin-form-stack">
            <label>Backup file (.tar.gz or .orby.enc)
              <input id="backup-restore-file" type="file" accept=".gz,.tgz,.tar.gz,.enc" required>
            </label>
            <label>Decryption passphrase (if encrypted)
              <input id="backup-restore-passphrase" type="password" placeholder="Leave blank if unencrypted" autocomplete="off">
            </label>
            <div class="admin-form-actions">
              <button type="button" class="admin-btn" id="backup-inspect-btn">Preview contents</button>
              <button type="submit" class="admin-btn admin-btn-danger">Restore backup now</button>
            </div>
          </form>
          <div id="backup-preview-box" class="admin-preview-box" hidden></div>
        </div>
      </div>
    </section>
  </main>

  <div id="admin-modal" class="admin-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="admin-modal-title" hidden>
    <div class="admin-modal">
      <div class="admin-modal-head">
        <div>
          <p class="admin-eyebrow" id="admin-modal-eyebrow">Confirm</p>
          <h2 id="admin-modal-title">Confirm action</h2>
        </div>
        <button type="button" class="admin-icon-btn" id="admin-modal-close" aria-label="Close dialog">×</button>
      </div>
      <p class="admin-modal-message" id="admin-modal-message"></p>
      <form id="admin-modal-form" class="admin-modal-form">
        <label id="admin-modal-field" hidden>
          <span id="admin-modal-label">Value</span>
          <input id="admin-modal-input">
        </label>
        <p class="admin-modal-error" id="admin-modal-error" role="alert" hidden></p>
        <div class="admin-modal-actions">
          <button type="button" class="admin-btn admin-btn-ghost" id="admin-modal-cancel">Cancel</button>
          <button type="submit" class="admin-btn admin-btn-primary" id="admin-modal-confirm">Confirm</button>
        </div>
      </form>
    </div>
  </div>

  <div class="admin-modal-backdrop" id="conn-edit-modal" hidden>
    <div class="admin-modal admin-modal-wide" role="dialog" aria-modal="true" aria-labelledby="conn-edit-title">
      <div class="admin-modal-head">
        <div>
          <p class="admin-eyebrow">Preset Databases</p>
          <h3 id="conn-edit-title">Edit connection</h3>
        </div>
        <button type="button" class="admin-icon-btn" id="conn-edit-close" aria-label="Close">×</button>
      </div>
      <form id="conn-edit-form" class="admin-form-grid">
        <label>Profile
          <select id="conn-edit-profile" required></select>
        </label>
        <label>Database engine
          <select id="conn-edit-tool" required></select>
        </label>
        <label>Display name
          <input id="conn-edit-name" placeholder="e.g. redis-prod-main" required>
        </label>
        <label>Preset ID
          <input id="conn-edit-id" disabled>
        </label>
        <label>Host / Seeds
          <input id="conn-edit-host" placeholder="127.0.0.1 or host1:3000,host2:3000" required>
        </label>
        <label>Default port
          <input id="conn-edit-port" type="number" min="1" max="65535" value="6379" required>
        </label>
        <label>Mode
          <select id="conn-edit-mode">
            <option value="single">single</option>
            <option value="cluster">cluster</option>
          </select>
        </label>
        <label>Environment
          <select id="conn-edit-env">
            <option value="prod">prod (read-only)</option>
            <option value="stage">stage (writes allowed)</option>
          </select>
        </label>
        <div id="conn-edit-extra-fields" class="admin-extra-fields"></div>
        <div class="admin-form-actions">
          <button type="button" class="admin-btn" id="conn-edit-test-btn">Test connection</button>
          <button type="button" class="admin-btn admin-btn-ghost" id="conn-edit-cancel">Cancel</button>
          <button type="submit" class="admin-btn admin-btn-primary" id="conn-edit-save-btn">Save changes</button>
        </div>
        <div id="conn-edit-test-status" class="admin-inline-status" hidden></div>
      </form>
    </div>
  </div>

  <!-- Run Log Viewer Modal -->
  <div id="run-log-modal" class="admin-modal-backdrop" hidden>
    <div class="admin-modal admin-modal-wide" role="dialog" aria-modal="true" aria-labelledby="run-log-title">
      <div class="admin-modal-head">
        <div>
          <p class="admin-eyebrow" id="run-log-eyebrow">Execution Log</p>
          <h2 id="run-log-title">Script Run</h2>
        </div>
        <button type="button" class="admin-icon-btn" id="run-log-close" aria-label="Close">×</button>
      </div>
      <div id="run-log-meta" class="admin-run-meta"></div>
      <h3 class="admin-run-section-title">Arguments</h3>
      <pre id="run-log-args" class="admin-code-box admin-code-box-compact"></pre>
      <h3 class="admin-run-section-title">Captured Output</h3>
      <pre id="run-log-output" class="admin-code-box"></pre>
      <div class="admin-modal-actions">
        <button type="button" class="admin-btn admin-btn-ghost" id="run-log-copy">Copy Log</button>
        <button type="button" class="admin-btn admin-btn-primary" id="run-log-done">Close</button>
      </div>
    </div>
  </div>

  <script src="/static/void_select.js?v=1"></script>
  <script src="/static/admin/admin.js?v=11"></script>
</body>
</html>`))

func setAdminSecurityHeaders(writer http.ResponseWriter) {
	writer.Header().Set("Cache-Control", "no-store")
	writer.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
	writer.Header().Set("Referrer-Policy", "no-referrer")
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	writer.Header().Set("X-Frame-Options", "DENY")
	writer.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
}

func (server *server) setAdminCookie(writer http.ResponseWriter, request *http.Request, name, value string, maxAge int) {
	http.SetCookie(writer, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		HttpOnly: true,
		Secure:   request.TLS != nil,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   maxAge,
	})
}

func (server *server) authenticatedAdmin(request *http.Request) (adminSession, bool) {
	if server.store == nil || !server.store.HasAdmins() {
		return adminSession{}, false
	}
	cookie, err := request.Cookie(adminSessionCookie)
	if err != nil {
		return adminSession{}, false
	}
	sess, ok := server.sessions.lookup(cookie.Value, time.Now())
	if !ok {
		return adminSession{}, false
	}
	currentHash, exists := server.store.AdminPasswordHash(sess.AdminID)
	if !exists || (sess.PasswordHash != "" && sess.PasswordHash != currentHash) {
		return adminSession{}, false
	}
	return sess, true
}

func sanitizeLocalRedirect(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "//") || strings.ContainsAny(trimmed, "\\\r\n") {
		return fallback
	}
	parsed, err := url.ParseRequestURI(trimmed)
	if err != nil || parsed.Scheme != "" || parsed.Host != "" {
		return fallback
	}
	return trimmed
}

func adminResetURL(next string) string {
	if next == "" || next == "/admin" {
		return "/admin/reset-password"
	}
	return "/admin/reset-password?next=" + url.QueryEscape(next)
}

func (server *server) adminHandler(writer http.ResponseWriter, request *http.Request) {
	setAdminSecurityHeaders(writer)
	if server.store == nil {
		http.Error(writer, "admin store unavailable", http.StatusServiceUnavailable)
		return
	}

	path := request.URL.Path
	switch {
	case path == "/admin/setup":
		server.adminSetup(writer, request)
		return
	case path == "/admin/login":
		server.adminLogin(writer, request)
		return
	case path == "/admin/reset-password":
		server.adminResetPassword(writer, request)
		return
	case path == "/admin/logout":
		server.adminLogout(writer, request)
		return
	case strings.HasPrefix(path, "/admin/api/"):
		server.adminAPI(writer, request)
		return
	case path == "/admin" || path == "/admin/":
		if !requireMethod(writer, request, http.MethodGet) {
			return
		}
		if !server.store.HasAdmins() {
			http.Redirect(writer, request, "/admin/setup", http.StatusSeeOther)
			return
		}
		sess, ok := server.authenticatedAdmin(request)
		if !ok {
			next := sanitizeLocalRedirect(request.URL.Query().Get("next"), "")
			loginURL := "/admin/login"
			if next != "" {
				loginURL += "?next=" + url.QueryEscape(next)
			}
			http.Redirect(writer, request, loginURL, http.StatusSeeOther)
			return
		}
		if server.store.AdminMustResetPassword(sess.AdminID) {
			next := sanitizeLocalRedirect(request.URL.Query().Get("next"), "")
			http.Redirect(writer, request, adminResetURL(next), http.StatusSeeOther)
			return
		}
		py := server.currentPythonIDE()
		pyPath := py.Path
		if pyPath == "" {
			pyPath = "/_orby/python"
		}
		writer.Header().Set("Content-Type", "text/html; charset=utf-8")
		if err := adminDashboardTemplate.Execute(writer, map[string]any{
			"Username":      sess.Username,
			"PythonEnabled": py.Enabled,
			"PythonPath":    pyPath,
			"RunnerPath":    "/runner",
		}); err != nil {
			http.Error(writer, "unable to render admin dashboard", http.StatusInternalServerError)
		}
		return
	default:
		http.NotFound(writer, request)
	}
}

func (server *server) renderAdminAuthPage(writer http.ResponseWriter, status int, data adminAuthPageData) {
	writer.Header().Set("Content-Type", "text/html; charset=utf-8")
	writer.WriteHeader(status)
	_ = adminAuthTemplate.Execute(writer, data)
}

func (server *server) adminSetup(writer http.ResponseWriter, request *http.Request) {
	if server.store.HasAdmins() {
		http.Redirect(writer, request, "/admin", http.StatusSeeOther)
		return
	}
	render := func(status int, errMsg string) {
		server.renderAdminAuthPage(writer, status, adminAuthPageData{
			Title:       "Initial Admin Setup",
			Eyebrow:     "First-run setup",
			Heading:     "Create initial admin",
			Description: "No admin accounts exist yet. Create the first administrator to manage connections, users, and backups.",
			Action:      "/admin/setup",
			ButtonText:  "Create admin & enter",
			Error:       errMsg,
			IsSetup:     true,
		})
	}
	switch request.Method {
	case http.MethodGet:
		render(http.StatusOK, "")
	case http.MethodPost:
		request.Body = http.MaxBytesReader(writer, request.Body, 8<<10)
		if err := request.ParseForm(); err != nil {
			render(http.StatusBadRequest, "Unable to read form values.")
			return
		}
		username := request.PostForm.Get("username")
		password := request.PostForm.Get("password")
		confirm := request.PostForm.Get("confirmPassword")
		if password != confirm {
			render(http.StatusBadRequest, "Passwords do not match.")
			return
		}
		admin, err := server.store.BootstrapAdmin(username, password)
		if err != nil {
			if errors.Is(err, errSetupAlreadyCompleted) {
				http.Redirect(writer, request, "/admin/login", http.StatusSeeOther)
				return
			}
			render(http.StatusBadRequest, err.Error())
			return
		}
		hash, _ := server.store.AdminPasswordHash(admin.ID)
		token, err := server.sessions.create(admin, hash, time.Now())
		if err != nil {
			http.Redirect(writer, request, "/admin/login", http.StatusSeeOther)
			return
		}
		server.setAdminCookie(writer, request, pythonLogoutCookie, "", -1)
		server.setAdminCookie(writer, request, adminSessionCookie, token, int(adminSessionLifetime/time.Second))
		http.Redirect(writer, request, "/admin", http.StatusSeeOther)
	default:
		writer.Header().Set("Allow", "GET, POST")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (server *server) adminLogin(writer http.ResponseWriter, request *http.Request) {
	if !server.store.HasAdmins() {
		http.Redirect(writer, request, "/admin/setup", http.StatusSeeOther)
		return
	}
	nextTarget := sanitizeLocalRedirect(request.URL.Query().Get("next"), "/admin")
	render := func(status int, errMsg string, next string) {
		server.renderAdminAuthPage(writer, status, adminAuthPageData{
			Title:       "Admin Sign In",
			Eyebrow:     "Admin console",
			Heading:     "Sign in",
			Description: "Authenticate with an Orby administrator account.",
			Action:      "/admin/login",
			ButtonText:  "Sign in",
			Next:        next,
			Error:       errMsg,
		})
	}
	switch request.Method {
	case http.MethodGet:
		if _, ok := server.authenticatedAdmin(request); ok {
			http.Redirect(writer, request, nextTarget, http.StatusSeeOther)
			return
		}
		render(http.StatusOK, "", nextTarget)
	case http.MethodPost:
		request.Body = http.MaxBytesReader(writer, request.Body, 8<<10)
		if err := request.ParseForm(); err != nil {
			render(http.StatusBadRequest, "Unable to read credentials.", nextTarget)
			return
		}
		postedNext := sanitizeLocalRedirect(request.PostForm.Get("next"), "/admin")
		admin, ok := server.store.VerifyAdmin(request.PostForm.Get("username"), request.PostForm.Get("password"))
		if !ok {
			render(http.StatusUnauthorized, "Username or password is incorrect.", postedNext)
			return
		}
		hash, _ := server.store.AdminPasswordHash(admin.ID)
		token, err := server.sessions.create(admin, hash, time.Now())
		if err != nil {
			render(http.StatusInternalServerError, "Unable to create session.", postedNext)
			return
		}
		if prev, err := request.Cookie(adminSessionCookie); err == nil && prev.Value != token {
			server.sessions.revoke(prev.Value)
		}
		server.setPythonCookie(writer, request, pythonLogoutCookie, "", -1)
		server.setAdminCookie(writer, request, adminSessionCookie, token, int(adminSessionLifetime/time.Second))
		target := postedNext
		if admin.MustResetPassword {
			target = adminResetURL(postedNext)
		}
		http.Redirect(writer, request, target, http.StatusSeeOther)
	default:
		writer.Header().Set("Allow", "GET, POST")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (server *server) adminResetPassword(writer http.ResponseWriter, request *http.Request) {
	if !server.store.HasAdmins() {
		http.Redirect(writer, request, "/admin/setup", http.StatusSeeOther)
		return
	}
	nextTarget := sanitizeLocalRedirect(request.URL.Query().Get("next"), "/admin")
	sess, ok := server.authenticatedAdmin(request)
	if !ok {
		loginURL := "/admin/login?next=" + url.QueryEscape(adminResetURL(nextTarget))
		http.Redirect(writer, request, loginURL, http.StatusSeeOther)
		return
	}
	if !server.store.AdminMustResetPassword(sess.AdminID) {
		http.Redirect(writer, request, nextTarget, http.StatusSeeOther)
		return
	}
	render := func(status int, errMsg string, next string) {
		server.renderAdminAuthPage(writer, status, adminAuthPageData{
			Title:         "Reset Temporary Password",
			Eyebrow:       "Password reset required",
			Heading:       "Set your password",
			Description:   fmt.Sprintf("Signed in as %s. Choose a permanent password to replace your temporary password.", sess.Username),
			Action:        "/admin/reset-password",
			ButtonText:    "Update password & continue",
			PasswordLabel: "New password (6+ chars)",
			Next:          next,
			Error:         errMsg,
			IsReset:       true,
		})
	}
	switch request.Method {
	case http.MethodGet:
		render(http.StatusOK, "", nextTarget)
	case http.MethodPost:
		request.Body = http.MaxBytesReader(writer, request.Body, 8<<10)
		if err := request.ParseForm(); err != nil {
			render(http.StatusBadRequest, "Unable to read form values.", nextTarget)
			return
		}
		postedNext := sanitizeLocalRedirect(request.PostForm.Get("next"), "/admin")
		newPassword := request.PostForm.Get("password")
		confirm := request.PostForm.Get("confirmPassword")
		if newPassword != confirm {
			render(http.StatusBadRequest, "Passwords do not match.", postedNext)
			return
		}
		if err := server.store.UpdateAdminPassword(sess.AdminID, newPassword, false); err != nil {
			render(http.StatusBadRequest, err.Error(), postedNext)
			return
		}
		server.sessions.revokeAdmin(sess.AdminID, "")
		if newHash, exists := server.store.AdminPasswordHash(sess.AdminID); exists {
			if newToken, err := server.sessions.create(adminUserView{ID: sess.AdminID, Username: sess.Username}, newHash, time.Now()); err == nil {
				server.setAdminCookie(writer, request, adminSessionCookie, newToken, int(adminSessionLifetime/time.Second))
			}
		}
		http.Redirect(writer, request, postedNext, http.StatusSeeOther)
	default:
		writer.Header().Set("Allow", "GET, POST")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (server *server) adminLogout(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodPost) {
		return
	}
	if cookie, err := request.Cookie(adminSessionCookie); err == nil {
		server.sessions.revoke(cookie.Value)
	}
	if cookie, err := request.Cookie(pythonSessionCookie); err == nil {
		server.sessions.revoke(cookie.Value)
	}
	server.setAdminCookie(writer, request, adminSessionCookie, "", -1)
	server.setPythonCookie(writer, request, pythonSessionCookie, "", -1)
	http.Redirect(writer, request, "/admin/login", http.StatusSeeOther)
}

func decodeJSONBody(writer http.ResponseWriter, request *http.Request, limit int64, dst any) error {
	mediaType, _, err := mime.ParseMediaType(request.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return fmt.Errorf("Content-Type must be application/json")
	}
	request.Body = http.MaxBytesReader(writer, request.Body, limit)
	decoder := json.NewDecoder(request.Body)
	decoder.DisallowUnknownFields()
	return decoder.Decode(dst)
}

func (server *server) evictPresetConnections(conns ...presetConnection) {
	if server.connections == nil {
		return
	}
	for _, conn := range conns {
		req := queryRequest{
			Host: conn.Host, Port: conn.Port, Mode: conn.Mode, Fields: conn.Fields,
		}
		if key, err := connectionKey(conn.Tool, req); err == nil {
			server.connections.EvictKey(key)
		}
	}
}

func (server *server) adminAPI(writer http.ResponseWriter, request *http.Request) {
	sess, ok := server.authenticatedAdmin(request)
	if !ok {
		writeJSON(writer, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if server.store.AdminMustResetPassword(sess.AdminID) {
		writeJSON(writer, http.StatusForbidden, map[string]string{"error": "password reset required"})
		return
	}

	rel := strings.TrimPrefix(request.URL.Path, "/admin/api")
	switch {
	case rel == "/state" && request.Method == http.MethodGet:
		server.adminAPIState(writer, sess)
	case rel == "/profiles" && request.Method == http.MethodPost:
		server.adminAPIUpsertProfile(writer, request)
	case strings.HasPrefix(rel, "/profiles/") && request.Method == http.MethodDelete:
		server.adminAPIDeleteProfile(writer, request, strings.TrimPrefix(rel, "/profiles/"))
	case rel == "/connections/test" && request.Method == http.MethodPost:
		server.adminAPITestConnection(writer, request)
	case rel == "/connections" && request.Method == http.MethodPost:
		server.adminAPIUpsertConnection(writer, request)
	case strings.HasPrefix(rel, "/connections/") && request.Method == http.MethodDelete:
		server.adminAPIDeleteConnection(writer, strings.TrimPrefix(rel, "/connections/"))
	case rel == "/admins" && request.Method == http.MethodPost:
		server.adminAPICreateAdmin(writer, request)
	case rel == "/admins/password" && request.Method == http.MethodPost:
		server.adminAPIUpdatePassword(writer, request, sess)
	case strings.HasPrefix(rel, "/admins/") && request.Method == http.MethodDelete:
		server.adminAPIDeleteAdmin(writer, sess, strings.TrimPrefix(rel, "/admins/"))
	case rel == "/python-ide" && request.Method == http.MethodPost:
		server.adminAPIUpdatePythonIDE(writer, request)
	case rel == "/scripts" && request.Method == http.MethodGet:
		server.adminAPIListScripts(writer)
	case rel == "/scripts" && request.Method == http.MethodPost:
		server.adminAPIUploadScript(writer, request, sess)
	case strings.HasPrefix(rel, "/scripts/") && request.Method == http.MethodDelete:
		server.adminAPIDeleteScript(writer, strings.TrimPrefix(rel, "/scripts/"))
	case rel == "/runs" && request.Method == http.MethodGet:
		server.adminAPIListRuns(writer, request)
	case strings.HasPrefix(rel, "/runs/") && request.Method == http.MethodGet:
		server.adminAPIGetRunLog(writer, strings.TrimPrefix(rel, "/runs/"))
	case rel == "/backup" && (request.Method == http.MethodGet || request.Method == http.MethodPost):
		server.adminAPIBackupExport(writer, request)
	case rel == "/backup/inspect" && request.Method == http.MethodPost:
		server.adminAPIBackupInspect(writer, request)
	case rel == "/restore" && request.Method == http.MethodPost:
		server.adminAPIBackupRestore(writer, request, sess)
	default:
		writeJSON(writer, http.StatusNotFound, map[string]string{"error": "unknown admin endpoint"})
	}
}

func (server *server) listScriptDetails() []scriptMeta {
	if server.store != nil {
		items, err := server.store.ListScripts()
		if err == nil {
			return items
		}
	}
	return []scriptMeta{}
}

func (server *server) adminAPIState(writer http.ResponseWriter, sess adminSession) {
	presets := server.currentPresets()
	writeJSON(writer, http.StatusOK, map[string]any{
		"version": server.stateVersion(),
		"currentAdmin": map[string]string{
			"id":       sess.AdminID,
			"username": sess.Username,
		},
		"admins":    server.store.Admins(),
		"profiles":  presets.Profiles,
		"tools":     server.toolList(),
		"pythonIde": presets.publicPythonIDE(),
		"scripts":   server.listScriptDetails(),
		"runCount":  len(server.runLogs.List("", "")),
	})
}

func (server *server) adminAPIListRuns(writer http.ResponseWriter, request *http.Request) {
	statusFilter := strings.TrimSpace(request.URL.Query().Get("status"))
	query := strings.TrimSpace(request.URL.Query().Get("q"))
	runs := server.runLogs.List(statusFilter, query)
	writeJSON(writer, http.StatusOK, map[string]any{
		"runs":          runs,
		"retentionDays": int(runLogRetention / (24 * time.Hour)),
		"totalBytes":    server.runLogs.TotalBytes(),
		"maxTotalBytes": maxTotalRunLogBytes,
	})
}

func (server *server) adminAPIGetRunLog(writer http.ResponseWriter, runID string) {
	runID = strings.TrimSpace(runID)
	if !runLogIDPattern.MatchString(runID) {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": "invalid run log id"})
		return
	}
	rec, logText, ok := server.runLogs.GetLog(runID)
	if !ok {
		writeJSON(writer, http.StatusNotFound, map[string]string{"error": "execution log not found or expired"})
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{
		"run": rec,
		"log": logText,
	})
}

func (server *server) adminAPIUpsertProfile(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		ID    string `json:"id"`
		Label string `json:"label"`
	}
	if err := decodeJSONBody(writer, request, 16<<10, &input); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	profile, err := server.store.UpsertProfile(input.ID, input.Label)
	if err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	server.notifyStateChange()
	writeJSON(writer, http.StatusOK, map[string]any{"profile": profile, "version": server.stateVersion()})
}

func (server *server) adminAPIDeleteProfile(writer http.ResponseWriter, request *http.Request, id string) {
	cascade := strings.EqualFold(request.URL.Query().Get("cascade"), "true")
	removed, err := server.store.DeleteProfile(id, cascade)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errProfileNotFound) {
			status = http.StatusNotFound
		} else if errors.Is(err, errProfileNotEmpty) {
			status = http.StatusConflict
		}
		writeJSON(writer, status, map[string]string{"error": err.Error()})
		return
	}
	server.evictPresetConnections(removed...)
	server.notifyStateChange()
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "version": server.stateVersion()})
}

func (server *server) adminAPIUpsertConnection(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		ProfileID   string            `json:"profileId"`
		ID          string            `json:"id"`
		Name        string            `json:"name"`
		Tool        string            `json:"tool"`
		Host        string            `json:"host"`
		Port        string            `json:"port"`
		Mode        string            `json:"mode"`
		Environment string            `json:"environment"`
		Fields      map[string]string `json:"fields"`
		Create      bool              `json:"create"`
	}
	if err := decodeJSONBody(writer, request, 64<<10, &input); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	conn := presetConnection{
		ID:          input.ID,
		Name:        input.Name,
		Tool:        input.Tool,
		Host:        input.Host,
		Port:        input.Port,
		Mode:        input.Mode,
		Environment: input.Environment,
		Fields:      input.Fields,
	}
	saved, previous, err := server.store.UpsertConnection(input.ProfileID, conn, input.Create)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errProfileNotFound) {
			status = http.StatusNotFound
		} else if errors.Is(err, errDuplicateConnectionID) {
			status = http.StatusConflict
		}
		writeJSON(writer, status, map[string]string{"error": err.Error()})
		return
	}
	if previous != nil {
		server.evictPresetConnections(*previous)
	}
	server.evictPresetConnections(saved)
	server.notifyStateChange()
	writeJSON(writer, http.StatusOK, map[string]any{"connection": saved, "version": server.stateVersion()})
}

func (server *server) adminAPIDeleteConnection(writer http.ResponseWriter, id string) {
	removed, err := server.store.DeleteConnection(id)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errConnectionNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(writer, status, map[string]string{"error": err.Error()})
		return
	}
	server.evictPresetConnections(removed)
	server.notifyStateChange()
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "version": server.stateVersion()})
}

func (server *server) adminAPITestConnection(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		Tool   string            `json:"tool"`
		Host   string            `json:"host"`
		Port   string            `json:"port"`
		Mode   string            `json:"mode"`
		Fields map[string]string `json:"fields"`
	}
	if err := decodeJSONBody(writer, request, 32<<10, &input); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	plugin, ok := server.plugins[strings.TrimSpace(input.Tool)]
	if !ok {
		writeJSON(writer, http.StatusBadRequest, map[string]any{"ok": false, "error": fmt.Sprintf("unknown plugin %q", input.Tool)})
		return
	}
	fields := input.Fields
	if fields == nil {
		fields = map[string]string{}
	}
	query := pluginapi.Request{
		Context: request.Context(),
		Host:    strings.TrimSpace(input.Host),
		Port:    strings.TrimSpace(input.Port),
		Mode:    strings.TrimSpace(input.Mode),
		Fields:  fields,
	}
	if _, err := connectionKey(input.Tool, query); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	started := time.Now()
	conn, err := plugin.Connect(query)
	if err != nil {
		writeJSON(writer, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	_ = conn.Close()
	writeJSON(writer, http.StatusOK, map[string]any{
		"ok":         true,
		"message":    fmt.Sprintf("Connected to %s (%s:%s)", input.Tool, query.Host, query.Port),
		"durationMs": time.Since(started).Milliseconds(),
	})
}

func (server *server) adminAPICreateAdmin(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSONBody(writer, request, 16<<10, &input); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	admin, err := server.store.CreateAdmin(input.Username, input.Password)
	if err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"admin": admin, "admins": server.store.Admins()})
}

func (server *server) adminAPIUpdatePassword(writer http.ResponseWriter, request *http.Request, sess adminSession) {
	var input struct {
		ID       string `json:"id"`
		Password string `json:"password"`
	}
	if err := decodeJSONBody(writer, request, 16<<10, &input); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	mustReset := input.ID != sess.AdminID
	if err := server.store.UpdateAdminPassword(input.ID, input.Password, mustReset); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errAdminNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(writer, status, map[string]string{"error": err.Error()})
		return
	}
	currentToken := ""
	if cookie, err := request.Cookie(adminSessionCookie); err == nil && sess.AdminID == input.ID {
		currentToken = cookie.Value
	}
	server.sessions.revokeAdmin(input.ID, "")
	if currentToken != "" {
		if newHash, ok := server.store.AdminPasswordHash(input.ID); ok {
			if newToken, err := server.sessions.create(adminUserView{ID: input.ID, Username: sess.Username}, newHash, time.Now()); err == nil {
				server.setAdminCookie(writer, request, adminSessionCookie, newToken, int(adminSessionLifetime/time.Second))
			}
		}
	}
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "admins": server.store.Admins()})
}

func (server *server) adminAPIDeleteAdmin(writer http.ResponseWriter, sess adminSession, id string) {
	if id == sess.AdminID {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": "cannot delete the currently signed-in admin"})
		return
	}
	if err := server.store.DeleteAdmin(id); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errAdminNotFound) {
			status = http.StatusNotFound
		} else if errors.Is(err, errLastAdmin) {
			status = http.StatusConflict
		}
		writeJSON(writer, status, map[string]string{"error": err.Error()})
		return
	}
	server.sessions.revokeAdmin(id, "")
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "admins": server.store.Admins()})
}

func (server *server) adminAPIUpdatePythonIDE(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		Enabled bool   `json:"enabled"`
		Path    string `json:"path"`
	}
	if err := decodeJSONBody(writer, request, 16<<10, &input); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := server.store.UpdatePythonIDE(input.Enabled, input.Path); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	server.notifyStateChange()
	writeJSON(writer, http.StatusOK, map[string]any{"pythonIde": server.store.PublicPythonIDE(), "version": server.stateVersion()})
}

func (server *server) adminAPIListScripts(writer http.ResponseWriter) {
	writeJSON(writer, http.StatusOK, map[string]any{"scripts": server.listScriptDetails()})
}

func (server *server) adminAPIUploadScript(writer http.ResponseWriter, request *http.Request, sess adminSession) {
	var input struct {
		Name   string `json:"name"`
		Source string `json:"source"`
	}
	if err := decodeJSONBody(writer, request, maxPythonSourceBytes, &input); err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id, err := server.store.SaveScriptBy(input.Name, input.Source, sess.Username)
	if err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"id": id, "scripts": server.listScriptDetails()})
}

func (server *server) adminAPIDeleteScript(writer http.ResponseWriter, id string) {
	if err := server.store.DeleteScript(id); err != nil {
		status := http.StatusNotFound
		if strings.Contains(err.Error(), "invalid") {
			status = http.StatusBadRequest
		}
		writeJSON(writer, status, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "scripts": server.listScriptDetails()})
}

func (server *server) adminAPIBackupExport(writer http.ResponseWriter, request *http.Request) {
	passphrase := ""
	if request.Method == http.MethodPost {
		var input struct {
			Passphrase string `json:"passphrase"`
		}
		mediaType, _, _ := mime.ParseMediaType(request.Header.Get("Content-Type"))
		if mediaType == "application/json" {
			if err := decodeJSONBody(writer, request, 8<<10, &input); err != nil {
				writeJSON(writer, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
			passphrase = input.Passphrase
		} else {
			request.Body = http.MaxBytesReader(writer, request.Body, 8<<10)
			if err := request.ParseForm(); err == nil {
				passphrase = request.PostForm.Get("passphrase")
			}
		}
	}

	var buf bytes.Buffer
	if err := server.store.ExportBackup(passphrase, &buf); err != nil {
		writeJSON(writer, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	stamp := time.Now().UTC().Format("20060102-150405")
	filename := fmt.Sprintf("orby-backup-%s.tar.gz", stamp)
	if passphrase != "" {
		filename = fmt.Sprintf("orby-backup-%s.orby.enc", stamp)
	}
	writer.Header().Set("Content-Type", "application/octet-stream")
	writer.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	writer.WriteHeader(http.StatusOK)
	_, _ = writer.Write(buf.Bytes())
}

func readBackupUpload(writer http.ResponseWriter, request *http.Request) ([]byte, string, error) {
	request.Body = http.MaxBytesReader(writer, request.Body, maxBackupUploadBytes+1<<20)
	if err := request.ParseMultipartForm(8 << 20); err != nil {
		return nil, "", fmt.Errorf("unable to read multipart upload: %w", err)
	}
	file, _, err := request.FormFile("file")
	if err != nil {
		return nil, "", fmt.Errorf("backup file is required")
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxBackupUploadBytes+1))
	if err != nil {
		return nil, "", fmt.Errorf("unable to read backup file: %w", err)
	}
	if len(data) > maxBackupUploadBytes {
		return nil, "", fmt.Errorf("backup file exceeds maximum allowed size")
	}
	return data, request.FormValue("passphrase"), nil
}

func (server *server) adminAPIBackupInspect(writer http.ResponseWriter, request *http.Request) {
	data, passphrase, err := readBackupUpload(writer, request)
	if err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	summary, err := server.store.InspectBackup(data, passphrase)
	if err != nil {
		status := http.StatusBadRequest
		payload := map[string]any{"error": err.Error()}
		if errors.Is(err, errBackupPassphraseRequired) || errors.Is(err, errBackupInvalidPassphrase) {
			status = http.StatusUnprocessableEntity
			payload["passphraseRequired"] = true
		}
		writeJSON(writer, status, payload)
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"summary": summary})
}

func (server *server) adminAPIBackupRestore(writer http.ResponseWriter, request *http.Request, sess adminSession) {
	data, passphrase, err := readBackupUpload(writer, request)
	if err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	summary, _, err := server.store.RestoreBackup(data, passphrase)
	if err != nil {
		status := http.StatusBadRequest
		payload := map[string]any{"error": err.Error()}
		if errors.Is(err, errBackupPassphraseRequired) || errors.Is(err, errBackupInvalidPassphrase) {
			status = http.StatusUnprocessableEntity
			payload["passphraseRequired"] = true
		}
		writeJSON(writer, status, payload)
		return
	}
	keepToken := ""
	if restoredHash, ok := server.store.AdminPasswordHash(sess.AdminID); ok && sess.PasswordHash != "" && restoredHash == sess.PasswordHash {
		if cookie, err := request.Cookie(adminSessionCookie); err == nil {
			keepToken = cookie.Value
		}
	}
	server.sessions.clearExcept(keepToken)
	if server.connections != nil {
		server.connections.EvictAll()
	}
	server.notifyStateChange()
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "summary": summary, "version": server.stateVersion()})
}
