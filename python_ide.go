package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html/template"
	"io"
	"maps"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/crypto/bcrypt"

	pluginapi "orby/plugins"
)

const (
	maxPythonSourceBytes  = 10 << 20
	maxPythonOutputBytes  = 64 << 20
	pythonSessionCookie   = "orby_python_session"
	pythonLogoutCookie    = "orby_python_logged_out"
	pythonSessionBytes    = 32
	pythonSessionLifetime = 12 * time.Hour
)

type pythonConnectionView struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Tool        string `json:"tool"`
	Environment string `json:"environment"`
	Profile     string `json:"profile"`
	Badge       string `json:"badge"`
	ColorClass  string `json:"colorClass"`
}

type pythonPageData struct {
	Connections         []pythonConnectionView
	LogoutPath          string
	RunnerPath          string
	PortableConnections string
}

type pythonRunRequest struct {
	Script string         `json:"script"`
	Args   map[string]any `json:"args,omitempty"`
}

type pythonRunResponse struct {
	Output    string `json:"output"`
	Error     string `json:"error,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

type pythonBridgeRequest struct {
	Connection string            `json:"connection"`
	Query      string            `json:"query"`
	Format     string            `json:"format"`
	Fields     map[string]string `json:"fields"`
}

type pythonBridgeResponse struct {
	OK         bool   `json:"ok"`
	Error      string `json:"error,omitempty"`
	Tool       string `json:"tool,omitempty"`
	Query      string `json:"query,omitempty"`
	Format     string `json:"format,omitempty"`
	Data       any    `json:"data,omitempty"`
	Count      *int   `json:"count,omitempty"`
	DurationMS int64  `json:"duration_ms,omitempty"`
}

var pythonPageTemplate = template.Must(template.New("python-ide").Parse(`<!doctype html>
<html lang="en" data-theme="void"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orby Python Workspace</title><link rel="icon" href="/static/icons/orby.svg" type="image/svg+xml"><style>
:root{color-scheme:dark;font:14px ui-monospace,SFMono-Regular,Menlo,monospace;background:#090d13;color:#dce5f0}*{box-sizing:border-box}body{margin:0;height:100vh;display:grid;grid-template-rows:auto 1fr auto;background:radial-gradient(circle at top,#152033,#090d13 55%)}header{display:flex;align-items:center;gap:14px;padding:13px 18px;border-bottom:1px solid #263244;background:#0d131d}header strong{font-size:16px;color:#fff}header span{color:#8290a4;font-size:12px}.workspace{display:grid;grid-template-columns:230px minmax(360px,1fr) minmax(320px,.8fr);min-height:0}.pane{display:flex;flex-direction:column;min-width:0;min-height:0}.pane+ .pane{border-left:1px solid #263244}.pane-label{padding:9px 12px;color:#91a0b5;border-bottom:1px solid #263244;background:#0c121b}.pane-label small{float:right;color:#66758a}.preset-pane{display:flex;flex-direction:column;min-width:0;min-height:0;border-right:1px solid #263244;background:#0b111a}.preset-search{padding:9px;border-bottom:1px solid #202b3b}.preset-search input{width:100%;border:1px solid #2b3a50;border-radius:5px;padding:7px 9px;background:#0f1722;color:#dce5f0;font:inherit;outline:none}.preset-search input:focus{border-color:#5b86df;box-shadow:0 0 0 2px #315b9c55}.preset-list{overflow:auto;padding:7px;display:flex;flex-direction:column;gap:5px}.preset-empty{padding:18px 8px;color:#66758a;text-align:center}.preset-item{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:8px;width:100%;border:1px solid transparent;border-radius:6px;padding:8px;background:#101925;color:#dce5f0;text-align:left;cursor:grab}.preset-item:hover,.preset-item:focus-visible{border-color:#3b5d91;background:#142135;outline:none}.preset-item.is-dragging{opacity:.5}.preset-badge{min-width:30px;border-radius:4px;padding:3px 5px;background:#21324a;color:#9cc0ff;font-size:10px;text-align:center;text-transform:uppercase}.preset-copy{min-width:0}.preset-copy strong,.preset-copy small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.preset-copy strong{font-size:12px}.preset-copy small{margin-top:3px;color:#718097;font-size:10px}.preset-handle{color:#56667d;letter-spacing:-2px}.editor{position:relative;flex:1;min-height:0;background:#090d13}.editor.is-drag-over{box-shadow:inset 0 0 0 2px #5b86df}.editor textarea,.editor-highlight,#output{margin:0;width:100%;border:0;outline:0;padding:18px;font:14px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;tab-size:4}.editor textarea,.editor-highlight{position:absolute;inset:0;height:100%;resize:none;overflow:auto;white-space:pre;word-wrap:normal}.editor-highlight{pointer-events:none;color:#dce5f0;background:#090d13;scrollbar-width:none}.editor-highlight::-webkit-scrollbar{display:none}.editor textarea{z-index:1;background:transparent;color:transparent;-webkit-text-fill-color:transparent;caret-color:#fff}.editor textarea::selection{background:#315b9c99}.tok-comment{color:#637083;font-style:italic}.tok-string{color:#a7d88d}.tok-keyword{color:#c792ea;font-weight:600}.tok-builtin{color:#82aaff}.tok-number{color:#f6c177}.tok-decorator{color:#f0a36b}#output{flex:1;overflow:auto;white-space:pre-wrap;background:#090d13;color:#b9f6ca}footer{display:flex;align-items:center;gap:12px;padding:11px 16px;border-top:1px solid #263244;background:#0d131d}button{border:1px solid #4676d7;border-radius:6px;padding:8px 18px;background:#2459c4;color:#fff;font:inherit;cursor:pointer}button:disabled{opacity:.55;cursor:wait}footer span{color:#8290a4;font-size:12px}code{color:#8cb4ff}@media(max-width:900px){.workspace{grid-template-columns:1fr;grid-template-rows:auto minmax(260px,1fr) minmax(220px,1fr)}.preset-pane{max-height:180px;border-right:0;border-bottom:1px solid #263244}.preset-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr))}.pane+ .pane{border-left:0;border-top:1px solid #263244}}@media(forced-colors:active){.editor-highlight{display:none}.editor textarea{color:CanvasText;-webkit-text-fill-color:CanvasText}}
</style><link rel="stylesheet" href="/static/style.css"><link rel="stylesheet" href="/static/experimental/tokens.css?v=3"><link rel="stylesheet" href="/static/python_ide.css?v=3"></head><body><header class="python-topbar"><a class="operator-brand" href="/" aria-label="Back to Orby workbench"><span class="brand-mark" aria-hidden="true"><img src="/static/icons/orby.svg" alt=""></span><span class="brand-copy"><strong>Orby</strong><small>query me maybe</small></span></a><span class="python-context">Python workspace</span><div class="python-runtime"><span class="auth-badge">Authenticated</span><span id="run-state" data-state="idle"><span class="status-dot"></span><span id="run-state-text">Ready</span></span><a class="python-logout" href="{{.RunnerPath}}">Runner</a><form method="post" action="{{.LogoutPath}}"><button class="python-logout" type="submit">Logout</button></form></div></header>
<main class="workspace"><aside class="preset-pane" aria-label="Presets and scripts"><div class="pane-section"><div class="pane-label">Preset clients <small>{{len .Connections}}</small></div><label class="preset-search"><input id="preset-filter" type="search" placeholder="Filter presets…" autocomplete="off" aria-label="Filter presets"></label><div id="preset-list" class="preset-list">{{range .Connections}}<button type="button" class="preset-item" draggable="true" data-preset-id="{{.ID}}" data-preset-name="{{.Name}}" title="Drag into the script or click to insert"><span class="tool-badge {{.ColorClass}}">{{.Badge}}</span><span class="preset-copy"><strong>{{.Name}}</strong><small>{{.Profile}} · {{.Environment}}</small></span><span class="preset-handle" aria-hidden="true">⋮⋮</span></button>{{else}}<p class="preset-empty">No preset connections configured.</p>{{end}}</div></div><div class="pane-section"><div class="pane-label">Saved scripts <small id="script-count">0</small></div><label class="preset-search"><input id="script-filter" type="search" placeholder="Filter scripts…" autocomplete="off" aria-label="Filter scripts"></label><div id="script-list" class="preset-list"></div></div></aside><section class="pane"><div class="pane-label"><span>script.py</span><small>Python 3</small></div><div class="editor"><div id="cm-host"></div><textarea id="source" hidden spellcheck="false" autocomplete="off" autocapitalize="off">from orby import client, connections

print(connections())

# Redis example:
# redis = client("preset:redis-local")
# print(redis.execute("GET", "my-key"))

# Aerospike example:
# aerospike = client("preset:aerospike-local")
# print(aerospike.run(namespace="test", set="demo", primaryKey="key-1"))
</textarea></div></section><section class="pane output-pane"><div class="pane-label"><span>Live output</span><small>SSE</small></div><pre id="output" data-state="idle">Ready.</pre></section></main>
<footer class="python-footer"><span>Drag a preset into the editor or click it to insert a client.</span><textarea id="portable-connections" hidden readonly>{{.PortableConnections}}</textarea><button id="save-script" class="python-copy" type="button">Save</button><button id="delete-script" class="python-copy" type="button">Delete</button><button id="copy-portable" class="python-copy" type="button">Copy portable</button><span class="run-shortcut"><kbd>⌘</kbd><kbd>Enter</kbd></span><button id="run" type="button">Run script</button></footer>
<div id="ide-toast" class="ide-toast" role="status" aria-live="polite" hidden><span id="ide-toast-text"></span></div>
<div id="ide-modal" class="ide-modal-backdrop" hidden>
  <div class="ide-modal" role="dialog" aria-modal="true" aria-labelledby="ide-modal-title">
    <div class="ide-modal-head">
      <div>
        <p class="ide-modal-eyebrow" id="ide-modal-eyebrow">Saved Scripts</p>
        <h3 id="ide-modal-title">Save script</h3>
      </div>
      <button type="button" class="ide-modal-close" id="ide-modal-close" aria-label="Close">✕</button>
    </div>
    <p id="ide-modal-message" class="ide-modal-msg" hidden></p>
    <form id="ide-modal-form" class="ide-modal-form">
      <label id="ide-modal-input-wrap">Script name (slug)
        <input id="ide-modal-input" placeholder="e.g. my-script" autocomplete="off" spellcheck="false" maxlength="64">
      </label>
      <p id="ide-modal-error" class="ide-modal-error" role="alert" hidden></p>
      <div class="ide-modal-actions">
        <button type="button" class="python-copy" id="ide-modal-cancel">Cancel</button>
        <button type="submit" id="ide-modal-confirm">Save script</button>
      </div>
    </form>
  </div>
</div>
<script src="/static/vendor/orby-editor.js?v=2"></script><script type="module" src="/static/python_ide.js?v=3"></script></body></html>`))

var pythonLoginTemplate = template.Must(template.New("python-login").Parse(`<!doctype html>
<html lang="en" data-theme="void"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Orby Python Workspace</title><link rel="icon" href="/static/icons/orby.svg" type="image/svg+xml"><link rel="stylesheet" href="/static/style.css"><link rel="stylesheet" href="/static/experimental/tokens.css?v=3"><link rel="stylesheet" href="/static/python_ide.css?v=2"></head>
<body class="python-login-body python-login-static-art"><main class="python-login-card"><a class="operator-brand" href="/" aria-label="Back to Orby workbench"><span class="brand-mark" aria-hidden="true"><img src="/static/icons/orby.svg" alt=""></span><span class="brand-copy"><strong>Orby</strong><small>query me maybe</small></span></a><div><p class="python-login-eyebrow">Python workspace</p><h1>Sign in</h1><p>Use your configured workspace credentials.</p></div>{{if .Error}}<p class="python-login-error" role="alert">{{.Error}}</p>{{end}}<form method="post" action="{{.LoginPath}}">{{if .Next}}<input type="hidden" name="next" value="{{.Next}}">{{end}}<label>Username<input name="username" autocomplete="username" required autofocus></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button type="submit">Sign in</button></form></main></body></html>`))

type pythonLoginData struct {
	LoginPath string
	Error     string
	Next      string
}

func (server *server) pythonIDE(writer http.ResponseWriter, request *http.Request) {
	setPythonSecurityHeaders(writer)
	basePath := server.currentPythonIDE().Path
	switch request.URL.Path {
	case basePath + "/logout":
		server.pythonLogout(writer, request)
		return
	case basePath + "/login":
		server.pythonLogin(writer, request)
		return
	}
	rel := strings.TrimPrefix(request.URL.Path, basePath)
	if !server.pythonAuthenticated(request) {
		isHTMLPage := request.Method == http.MethodGet && (rel == "" || rel == "/")
		if server.pythonSessionNeedsReset(request) {
			if isHTMLPage {
				next := sanitizeLocalRedirect(request.URL.RequestURI(), basePath)
				http.Redirect(writer, request, adminResetURL(next), http.StatusSeeOther)
				return
			}
			writeJSON(writer, http.StatusForbidden, pythonRunResponse{Error: "password reset required"})
			return
		}
		if isHTMLPage {
			next := sanitizeLocalRedirect(request.URL.RequestURI(), basePath)
			server.renderPythonLogin(writer, http.StatusOK, "", next)
			return
		}
		writeJSON(writer, http.StatusUnauthorized, pythonRunResponse{Error: "authentication required"})
		return
	}
	switch {
	case rel == "/scripts" || strings.HasPrefix(rel, "/scripts/"):
		server.pythonScripts(writer, request, rel)
		return
	case rel == "/args" && request.Method == http.MethodPost:
		server.pythonArgs(writer, request)
		return
	}
	if rel != "" && rel != "/" {
		http.NotFound(writer, request)
		return
	}
	switch request.Method {
	case http.MethodGet:
		writer.Header().Set("Content-Type", "text/html; charset=utf-8")
		if err := pythonPageTemplate.Execute(writer, pythonPageData{Connections: server.pythonConnectionViews(), LogoutPath: basePath + "/logout", RunnerPath: "/runner", PortableConnections: server.pythonPortableConnections()}); err != nil {
			http.Error(writer, "unable to render Python workspace", http.StatusInternalServerError)
		}
	case http.MethodPost:
		server.runPythonRequest(writer, request)
	default:
		writer.Header().Set("Allow", "GET, POST")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (server *server) pythonLogout(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodPost) {
		return
	}
	if cookie, err := request.Cookie(pythonSessionCookie); err == nil {
		server.sessions.revoke(cookie.Value)
	}
	if cookie, err := request.Cookie(adminSessionCookie); err == nil {
		server.sessions.revoke(cookie.Value)
	}
	server.setAdminCookie(writer, request, adminSessionCookie, "", -1)
	server.setPythonCookie(writer, request, pythonSessionCookie, "", -1)
	server.setPythonCookie(writer, request, pythonLogoutCookie, "1", 0)
	http.Redirect(writer, request, server.currentPythonIDE().Path, http.StatusSeeOther)
}

func (server *server) pythonLogin(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodPost) {
		return
	}
	basePath := server.currentPythonIDE().Path
	request.Body = http.MaxBytesReader(writer, request.Body, 8<<10)
	if err := request.ParseForm(); err != nil {
		server.renderPythonLogin(writer, http.StatusBadRequest, "Unable to read those credentials.", basePath)
		return
	}
	nextTarget := sanitizeLocalRedirect(request.PostForm.Get("next"), basePath)
	username := request.PostForm.Get("username")
	password := request.PostForm.Get("password")
	if !server.pythonCredentialsMatch(username, password) {
		server.renderPythonLogin(writer, http.StatusUnauthorized, "Username or password is incorrect.", nextTarget)
		return
	}
	now := time.Now()
	sessionAdmin := adminUserView{ID: "legacy-python", Username: username}
	sessionHash := server.currentPythonIDE().PasswordHash
	isAdminUser := false
	if server.store != nil && server.store.HasAdmins() {
		if admin, ok := server.store.VerifyAdmin(username, password); ok {
			sessionAdmin = admin
			sessionHash, _ = server.store.AdminPasswordHash(admin.ID)
			isAdminUser = true
		}
	}
	session, err := server.sessions.create(sessionAdmin, sessionHash, now)
	if err != nil {
		server.renderPythonLogin(writer, http.StatusInternalServerError, "Unable to create a secure session.", nextTarget)
		return
	}
	if previous, cookieErr := request.Cookie(pythonSessionCookie); cookieErr == nil && previous.Value != session {
		server.sessions.revoke(previous.Value)
	}
	if isAdminUser {
		if adminToken, err := server.sessions.create(sessionAdmin, sessionHash, now); err == nil {
			server.setAdminCookie(writer, request, adminSessionCookie, adminToken, int(adminSessionLifetime/time.Second))
		}
	}
	server.setPythonCookie(writer, request, pythonLogoutCookie, "", -1)
	server.setPythonCookie(writer, request, pythonSessionCookie, session, int(pythonSessionLifetime/time.Second))
	if isAdminUser && sessionAdmin.MustResetPassword {
		http.Redirect(writer, request, adminResetURL(nextTarget), http.StatusSeeOther)
		return
	}
	http.Redirect(writer, request, nextTarget, http.StatusSeeOther)
}

func (server *server) renderPythonLogin(writer http.ResponseWriter, status int, message string, next string) {
	writer.Header().Set("Content-Type", "text/html; charset=utf-8")
	writer.WriteHeader(status)
	_ = pythonLoginTemplate.Execute(writer, pythonLoginData{LoginPath: server.currentPythonIDE().Path + "/login", Error: message, Next: next})
}

func (server *server) setPythonCookie(writer http.ResponseWriter, request *http.Request, name, value string, maxAge int) {
	http.SetCookie(writer, &http.Cookie{
		Name: name, Value: value, Path: server.currentPythonIDE().Path,
		HttpOnly: true, Secure: request.TLS != nil, SameSite: http.SameSiteStrictMode, MaxAge: maxAge,
	})
}

func setPythonSecurityHeaders(writer http.ResponseWriter) {
	writer.Header().Set("Cache-Control", "no-store")
	writer.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
	writer.Header().Set("Referrer-Policy", "no-referrer")
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	writer.Header().Set("X-Frame-Options", "DENY")
	writer.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
}

func (server *server) pythonSessionNeedsReset(request *http.Request) bool {
	if server.pythonLoggedOut(request) || server.store == nil || !server.store.HasAdmins() {
		return false
	}
	if sess, ok := server.authenticatedAdmin(request); ok {
		return server.store.AdminMustResetPassword(sess.AdminID)
	}
	if cookie, err := request.Cookie(pythonSessionCookie); err == nil {
		if sess, ok := server.sessions.lookup(cookie.Value, time.Now()); ok {
			if currentHash, exists := server.store.AdminPasswordHash(sess.AdminID); exists && (sess.PasswordHash == "" || sess.PasswordHash == currentHash) {
				return server.store.AdminMustResetPassword(sess.AdminID)
			}
		}
	}
	return false
}

func (server *server) pythonAuthenticated(request *http.Request) bool {
	if server.pythonLoggedOut(request) {
		return false
	}
	if sess, ok := server.authenticatedAdmin(request); ok {
		if server.store != nil && server.store.AdminMustResetPassword(sess.AdminID) {
			return false
		}
		return true
	}
	if cookie, err := request.Cookie(pythonSessionCookie); err == nil {
		if sess, ok := server.sessions.lookup(cookie.Value, time.Now()); ok {
			if server.store == nil || !server.store.HasAdmins() {
				return true
			}
			currentHash, exists := server.store.AdminPasswordHash(sess.AdminID)
			if exists && (sess.PasswordHash == "" || sess.PasswordHash == currentHash) {
				return !server.store.AdminMustResetPassword(sess.AdminID)
			}
		}
	}
	username, password, ok := request.BasicAuth()
	if !ok {
		return false
	}
	if server.store != nil && server.store.HasAdmins() {
		admin, matched := server.store.VerifyAdmin(username, password)
		return matched && !admin.MustResetPassword
	}
	return server.pythonCredentialsMatch(username, password)
}

func (server *server) pythonSessionUsername(request *http.Request) string {
	if server.pythonLoggedOut(request) {
		return ""
	}
	if sess, ok := server.authenticatedAdmin(request); ok {
		if server.store == nil || !server.store.AdminMustResetPassword(sess.AdminID) {
			return sess.Username
		}
	}
	if cookie, err := request.Cookie(pythonSessionCookie); err == nil {
		if sess, ok := server.sessions.lookup(cookie.Value, time.Now()); ok {
			return sess.Username
		}
	}
	if username, _, ok := request.BasicAuth(); ok {
		return strings.TrimSpace(username)
	}
	return ""
}

func (server *server) pythonLoggedOut(request *http.Request) bool {
	cookie, err := request.Cookie(pythonLogoutCookie)
	return err == nil && cookie.Value == "1"
}

func (server *server) pythonCredentialsMatch(username, password string) bool {
	if server.store != nil && server.store.HasAdmins() {
		_, ok := server.store.VerifyAdmin(username, password)
		return ok
	}
	config := server.currentPythonIDE()
	if config.Username == "" || config.PasswordHash == "" {
		return false
	}
	usernameHash, configuredUsernameHash := sha256.Sum256([]byte(username)), sha256.Sum256([]byte(config.Username))
	userOK := subtle.ConstantTimeCompare(usernameHash[:], configuredUsernameHash[:]) == 1
	passwordOK := bcrypt.CompareHashAndPassword([]byte(config.PasswordHash), []byte(password)) == nil
	return userOK && passwordOK
}

func (server *server) pythonConnectionViews() []pythonConnectionView {
	var views []pythonConnectionView
	for _, profile := range server.currentPresets().Profiles {
		for _, connection := range profile.Connections {
			metadata := server.plugins[connection.Tool].Metadata()
			views = append(views, pythonConnectionView{
				ID: connection.ID, Name: connection.Name, Tool: connection.Tool,
				Environment: connection.Environment, Profile: connection.Profile,
				Badge: metadata.Badge, ColorClass: metadata.ColorClass,
			})
		}
	}
	return views
}

func (server *server) runPythonRequest(writer http.ResponseWriter, request *http.Request) {
	mediaType, _, err := mime.ParseMediaType(request.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		writeJSON(writer, http.StatusUnsupportedMediaType, pythonRunResponse{Error: "Content-Type must be application/json"})
		return
	}
	request.Body = http.MaxBytesReader(writer, request.Body, maxPythonSourceBytes)
	decoder := json.NewDecoder(request.Body)
	decoder.DisallowUnknownFields()
	var input pythonRunRequest
	if err := decoder.Decode(&input); err != nil {
		writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "invalid request: " + err.Error()})
		return
	}
	if strings.TrimSpace(input.Script) == "" {
		writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "script cannot be empty"})
		return
	}
	server.servePythonRun(writer, request, input.Script, input.Args)
}

func (server *server) servePythonRun(writer http.ResponseWriter, request *http.Request, source string, args map[string]any) {
	// Script execution has no configured deadline. Clear the HTTP server's
	// general response-write deadline for this request as well, otherwise a
	// healthy long-running script would lose its response after 60 seconds.
	_ = http.NewResponseController(writer).SetWriteDeadline(time.Time{})
	if strings.Contains(request.Header.Get("Accept"), "text/event-stream") {
		server.streamPythonResult(writer, request, source, args)
		return
	}
	result, status := server.executePython(request.Context(), source, args)
	writeJSON(writer, status, result)
}

func (server *server) executePython(parent context.Context, source string, args map[string]any) (pythonRunResponse, int) {
	return server.executePythonWithOutput(parent, source, args, nil)
}

func (server *server) streamPythonResult(writer http.ResponseWriter, request *http.Request, source string, args map[string]any) {
	flusher, ok := writer.(http.Flusher)
	if !ok {
		writeJSON(writer, http.StatusInternalServerError, pythonRunResponse{Error: "streaming is unavailable"})
		return
	}
	writer.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	writer.Header().Set("X-Accel-Buffering", "no")
	writer.WriteHeader(http.StatusOK)
	writePythonSSE(writer, flusher, "start", map[string]any{})
	result, status := server.executePythonWithOutput(request.Context(), source, args, func(chunk string) {
		writePythonSSE(writer, flusher, "output", map[string]string{"chunkBase64": base64.StdEncoding.EncodeToString([]byte(chunk))})
	})
	if result.Error != "" {
		writePythonSSE(writer, flusher, "error", map[string]string{"message": result.Error})
	}
	writePythonSSE(writer, flusher, "done", map[string]any{
		"ok": status == http.StatusOK, "status": status,
		"truncated": result.Truncated,
	})
}

func writePythonSSE(writer io.Writer, flusher http.Flusher, event string, value any) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(writer, "event: %s\ndata: %s\n\n", event, encoded)
	flusher.Flush()
}

func (server *server) executePythonWithOutput(parent context.Context, source string, args map[string]any, onOutput func(string)) (pythonRunResponse, int) {
	python, err := exec.LookPath("python3")
	if err != nil {
		return pythonRunResponse{Error: "python3 is not installed on the Orby server"}, http.StatusServiceUnavailable
	}
	temporary, err := os.MkdirTemp("", "orby-python-")
	if err != nil {
		return pythonRunResponse{Error: "unable to prepare Python workspace"}, http.StatusInternalServerError
	}
	defer os.RemoveAll(temporary)
	scriptPath := temporary + "/runner.py"
	if args == nil {
		args = map[string]any{}
	}
	argsJSON, _ := json.Marshal(args)
	wrapper := pythonPrelude(server.pythonConnectionViews()) + "\nargs = _json.loads(" + strconv.Quote(string(argsJSON)) + ")\n" + `
try:
    exec(compile(` + strconv.Quote(source) + `, "<orby-workspace>", "exec"), globals(), globals())
except Exception as _script_error:
    print(str(_script_error) or _script_error.__class__.__name__, file=_sys.stderr)
    _sys.exit(1)
`
	if err := os.WriteFile(scriptPath, []byte(wrapper), 0o600); err != nil {
		return pythonRunResponse{Error: "unable to prepare Python script"}, http.StatusInternalServerError
	}

	requestReader, requestWriter, err := os.Pipe()
	if err != nil {
		return pythonRunResponse{Error: "unable to create preset bridge"}, http.StatusInternalServerError
	}
	defer requestReader.Close()
	defer requestWriter.Close()
	responseReader, responseWriter, err := os.Pipe()
	if err != nil {
		return pythonRunResponse{Error: "unable to create preset bridge"}, http.StatusInternalServerError
	}
	defer responseReader.Close()
	defer responseWriter.Close()

	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	command := exec.CommandContext(ctx, python, "-u", scriptPath)
	command.Dir = temporary
	command.Env = append(os.Environ(), "PYTHONIOENCODING=utf-8", "PYTHONUNBUFFERED=1")
	command.ExtraFiles = []*os.File{requestWriter, responseReader}
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Cancel = func() error {
		if command.Process == nil {
			return nil
		}
		return syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
	}
	command.WaitDelay = time.Second
	bufLimit := maxPythonOutputBytes
	if onOutput != nil {
		// SSE streams live chunks directly; retain only a 1 MiB tail check in RAM.
		bufLimit = 1 << 20
	}
	output := &limitedBuffer{limit: bufLimit, onWrite: onOutput}
	command.Stdout, command.Stderr = output, output
	if err := command.Start(); err != nil {
		return pythonRunResponse{Error: "unable to start Python: " + err.Error()}, http.StatusInternalServerError
	}
	_ = requestWriter.Close()
	_ = responseReader.Close()
	bridgeDone := make(chan struct{})
	go func() {
		defer close(bridgeDone)
		server.servePythonBridge(ctx, requestReader, responseWriter)
	}()
	waitErr := command.Wait()
	_ = requestReader.Close()
	_ = responseWriter.Close()
	<-bridgeDone
	result := pythonRunResponse{Output: output.String(), Truncated: output.Truncated()}
	if waitErr != nil {
		if strings.TrimSpace(result.Output) == "" {
			result.Error = "script exited with an error"
		}
		return result, http.StatusUnprocessableEntity
	}
	return result, http.StatusOK
}

func (server *server) servePythonBridge(ctx context.Context, reader io.Reader, writer io.Writer) {
	decoder := json.NewDecoder(reader)
	encoder := json.NewEncoder(writer)
	for {
		var request pythonBridgeRequest
		if err := decoder.Decode(&request); err != nil {
			return
		}
		response := server.runPresetForPython(ctx, request)
		if err := encoder.Encode(response); err != nil {
			return
		}
	}
}

func (server *server) runPresetForPython(ctx context.Context, bridge pythonBridgeRequest) pythonBridgeResponse {
	preset, ok := server.pythonPreset(bridge.Connection)
	if !ok {
		return pythonBridgeResponse{Error: fmt.Sprintf("unknown preset connection %q", bridge.Connection)}
	}
	plugin := server.plugins[preset.Tool]
	fields := maps.Clone(preset.Fields)
	connectionFields := map[string]bool{}
	for _, field := range plugin.Metadata().Fields {
		connectionFields[field.Key] = true
	}
	for key, value := range bridge.Fields {
		if !connectionFields[key] {
			fields[key] = value
		}
	}
	request := pluginapi.Request{
		Context: ctx, Query: bridge.Query, Format: strings.ToLower(strings.TrimSpace(bridge.Format)),
		ConnectionID: preset.ID, LeaseID: "python-ide", ConnectionName: preset.Name,
		Host: preset.Host, Port: preset.Port, Mode: preset.Mode, Environment: preset.Environment, Fields: fields,
	}
	if request.Format == "" {
		request.Format = plugin.Metadata().DefaultFormat
	}
	key, err := connectionKey(preset.Tool, request)
	if err != nil {
		return pythonBridgeResponse{Error: err.Error()}
	}
	connection, release, err := server.connections.Acquire(key, request.LeaseID, func() (pluginapi.Connection, error) {
		return plugin.Connect(request)
	})
	if err != nil {
		return pythonBridgeResponse{Error: err.Error()}
	}
	defer release()
	result, err := connection.Run(request)
	if err != nil {
		return pythonBridgeResponse{Error: err.Error()}
	}
	response := pythonBridgeResponse{OK: true, Tool: result.Tool, Query: result.Query, Format: result.Format, DurationMS: result.DurationMS}
	if result.HasCount {
		count := result.RowCount
		response.Count = &count
	}
	switch result.Format {
	case "raw":
		response.Data = result.Raw
	case "browse":
		response.Data = result.Browse
	case "json":
		if result.HasJSONValue {
			response.Data = result.JSONValue
		} else {
			response.Data = result.Rows
		}
	default:
		response.Data = result.Rows
	}
	return response
}

func (server *server) pythonPreset(identifier string) (presetConnection, bool) {
	identifier = strings.TrimSpace(identifier)
	for _, profile := range server.currentPresets().Profiles {
		for _, connection := range profile.Connections {
			if connection.ID == identifier || connection.Name == identifier {
				return connection, true
			}
		}
	}
	return presetConnection{}, false
}

type limitedBuffer struct {
	mu        sync.Mutex
	data      []byte
	limit     int
	truncated bool
	onWrite   func(string)
}

func (buffer *limitedBuffer) Write(value []byte) (int, error) {
	buffer.mu.Lock()
	defer buffer.mu.Unlock()
	if buffer.onWrite != nil {
		buffer.onWrite(string(value))
	}
	remaining := buffer.limit - len(buffer.data)
	if remaining < 0 {
		remaining = 0
	}
	keep := min(remaining, len(value))
	if keep > 0 {
		buffer.data = append(buffer.data, value[:keep]...)
	}
	if buffer.onWrite == nil && keep < len(value) {
		buffer.truncated = true
	}
	return len(value), nil
}

func (buffer *limitedBuffer) String() string {
	buffer.mu.Lock()
	defer buffer.mu.Unlock()
	return string(buffer.data)
}

func (buffer *limitedBuffer) Truncated() bool {
	buffer.mu.Lock()
	defer buffer.mu.Unlock()
	return buffer.truncated
}

func pythonPrelude(connections []pythonConnectionView) string {
	encoded, _ := json.Marshal(connections)
	return `import json as _json
import os as _os
import shlex as _shlex
import sys as _sys
import threading as _threading
import types as _types

_CONNECTIONS = ` + string(encoded) + `
_request_pipe = _os.fdopen(3, "w", encoding="utf-8", buffering=1)
_response_pipe = _os.fdopen(4, "r", encoding="utf-8", buffering=1)
_bridge_lock = _threading.Lock()

def connections():
    return [dict(item) for item in _CONNECTIONS]

class OrbyClient:
    def __init__(self, connection):
        self.connection = connection["id"]
        self.name = connection["name"]
        self.tool = connection["tool"]
        self.environment = connection["environment"]

    def result(self, query="", format="", **fields):
        request = {"connection": self.connection, "query": query, "format": format,
                   "fields": {str(key): str(value) for key, value in fields.items()}}
        with _bridge_lock:
            _request_pipe.write(_json.dumps(request, separators=(",", ":")) + "\n")
            response = _json.loads(_response_pipe.readline())
        if not response.get("ok"):
            raise RuntimeError(response.get("error", "Orby preset request failed"))
        return response

    def run(self, query="", format="", **fields):
        return self.result(query, format, **fields).get("data")

    def execute(self, *arguments, format="raw"):
        if self.tool != "redis":
            raise TypeError("execute() is available for Redis presets; use run() for structured plugins")
        return self.run(_shlex.join(str(argument) for argument in arguments), format=format)

def client(identifier):
    for connection in _CONNECTIONS:
        if identifier in (connection["id"], connection["name"]):
            return OrbyClient(connection)
    raise KeyError("unknown preset connection: " + str(identifier))

_module = _types.ModuleType("orby")
_module.client = client
_module.connections = connections
_module.OrbyClient = OrbyClient
_sys.modules["orby"] = _module
`
}
