package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func newTestAdminServer(t *testing.T, dataDir string) *server {
	t.Helper()
	t.Setenv("ORBY_DATA_DIR", dataDir)
	t.Setenv("CONNECTIONS_FILE", filepath.Join(dataDir, "nonexistent.json"))
	srv, err := newServer()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	return srv
}

func doAdminSetupAndCookie(t *testing.T, srv *server, username, password string) *http.Cookie {
	t.Helper()
	form := url.Values{
		"username":        {username},
		"password":        {password},
		"confirmPassword": {password},
	}
	req := httptest.NewRequest(http.MethodPost, "/admin/setup", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp := httptest.NewRecorder()
	srv.ServeHTTP(resp, req)
	if resp.Code != http.StatusSeeOther {
		t.Fatalf("setup = %d %s", resp.Code, resp.Body.String())
	}
	for _, c := range resp.Result().Cookies() {
		if c.Name == adminSessionCookie && c.Value != "" {
			return c
		}
	}
	t.Fatal("missing admin session cookie after setup")
	return nil
}

func TestAdminSetupLoginMultiAdminAndUnifiedPythonAccess(t *testing.T) {
	dataDir := t.TempDir()
	srv := newTestAdminServer(t, dataDir)

	// Unconfigured server redirects /admin -> /admin/setup, and /admin/setup enforces minlength="6".
	req := httptest.NewRequest(http.MethodGet, "/admin", nil)
	resp := httptest.NewRecorder()
	srv.ServeHTTP(resp, req)
	if resp.Code != http.StatusSeeOther || resp.Header().Get("Location") != "/admin/setup" {
		t.Fatalf("initial /admin = %d loc=%q", resp.Code, resp.Header().Get("Location"))
	}
	setupPage := httptest.NewRecorder()
	srv.ServeHTTP(setupPage, httptest.NewRequest(http.MethodGet, "/admin/setup", nil))
	if !strings.Contains(setupPage.Body.String(), `name="password" type="password" autocomplete="new-password" minlength="6"`) {
		t.Fatalf("setup password field missing minlength=6: %s", setupPage.Body.String())
	}

	cookie1 := doAdminSetupAndCookie(t, srv, "alice", "secret123")

	// Login page must not enforce minlength="6" so legacy passwords < 6 chars can still sign in.
	loginPage := httptest.NewRecorder()
	srv.ServeHTTP(loginPage, httptest.NewRequest(http.MethodGet, "/admin/login", nil))
	if strings.Contains(loginPage.Body.String(), `name="password" type="password" autocomplete="current-password" minlength=`) {
		t.Fatalf("login password field should not enforce minlength: %s", loginPage.Body.String())
	}

	// /admin/setup cannot be re-run once an admin exists.
	dupSetup := httptest.NewRequest(http.MethodPost, "/admin/setup", strings.NewReader("username=bob&password=secret123&confirmPassword=secret123"))
	dupSetup.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	dupResp := httptest.NewRecorder()
	srv.ServeHTTP(dupResp, dupSetup)
	if dupResp.Code != http.StatusSeeOther || dupResp.Header().Get("Location") != "/admin" {
		t.Fatalf("duplicate setup = %d loc=%q", dupResp.Code, dupResp.Header().Get("Location"))
	}

	// Authenticated admin renders dashboard.
	dashReq := httptest.NewRequest(http.MethodGet, "/admin", nil)
	dashReq.AddCookie(cookie1)
	dashResp := httptest.NewRecorder()
	srv.ServeHTTP(dashResp, dashReq)
	if dashResp.Code != http.StatusOK || !strings.Contains(dashResp.Body.String(), "Admin Panel") {
		t.Fatalf("admin dashboard = %d", dashResp.Code)
	}

	// Create second admin in runtime.
	addReq := httptest.NewRequest(http.MethodPost, "/admin/api/admins", strings.NewReader(`{"username":"bob","password":"bobpassword"}`))
	addReq.Header.Set("Content-Type", "application/json")
	addReq.AddCookie(cookie1)
	addResp := httptest.NewRecorder()
	srv.ServeHTTP(addResp, addReq)
	if addResp.Code != http.StatusOK {
		t.Fatalf("create admin = %d %s", addResp.Code, addResp.Body.String())
	}
	var addPayload struct {
		Admin  adminUserView   `json:"admin"`
		Admins []adminUserView `json:"admins"`
	}
	if err := json.Unmarshal(addResp.Body.Bytes(), &addPayload); err != nil {
		t.Fatal(err)
	}
	if len(addPayload.Admins) != 2 || !addPayload.Admin.MustResetPassword {
		t.Fatalf("admins count=%d mustReset=%v", len(addPayload.Admins), addPayload.Admin.MustResetPassword)
	}

	// Second admin can sign in with temp password, and is redirected to /admin/reset-password.
	loginForm := url.Values{"username": {"bob"}, "password": {"bobpassword"}}
	loginReq := httptest.NewRequest(http.MethodPost, "/admin/login", strings.NewReader(loginForm.Encode()))
	loginReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	loginResp := httptest.NewRecorder()
	srv.ServeHTTP(loginResp, loginReq)
	if loginResp.Code != http.StatusSeeOther || loginResp.Header().Get("Location") != "/admin/reset-password" {
		t.Fatalf("bob login = %d loc=%q %s", loginResp.Code, loginResp.Header().Get("Location"), loginResp.Body.String())
	}
	var bobCookie *http.Cookie
	for _, c := range loginResp.Result().Cookies() {
		if c.Name == adminSessionCookie && c.Value != "" {
			bobCookie = c
		}
	}
	if bobCookie == nil {
		t.Fatal("missing session cookie for bob")
	}

	// Enable Python IDE live in runtime.
	pyReq := httptest.NewRequest(http.MethodPost, "/admin/api/python-ide", strings.NewReader(`{"enabled":true,"path":"/_orby/python"}`))
	pyReq.Header.Set("Content-Type", "application/json")
	pyReq.AddCookie(cookie1)
	pyResp := httptest.NewRecorder()
	srv.ServeHTTP(pyResp, pyReq)
	if pyResp.Code != http.StatusOK {
		t.Fatalf("enable python ide = %d %s", pyResp.Code, pyResp.Body.String())
	}

	// Before resetting his temp password, bob cannot access /admin, /admin/api/state, or /_orby/python.
	pendingDash := httptest.NewRequest(http.MethodGet, "/admin", nil)
	pendingDash.AddCookie(bobCookie)
	pendingDashResp := httptest.NewRecorder()
	srv.ServeHTTP(pendingDashResp, pendingDash)
	if pendingDashResp.Code != http.StatusSeeOther || pendingDashResp.Header().Get("Location") != "/admin/reset-password" {
		t.Fatalf("pending reset /admin = %d loc=%q", pendingDashResp.Code, pendingDashResp.Header().Get("Location"))
	}
	pendingAPI := httptest.NewRequest(http.MethodGet, "/admin/api/state", nil)
	pendingAPI.AddCookie(bobCookie)
	pendingAPIResp := httptest.NewRecorder()
	srv.ServeHTTP(pendingAPIResp, pendingAPI)
	if pendingAPIResp.Code != http.StatusForbidden {
		t.Fatalf("pending reset /admin/api/state = %d", pendingAPIResp.Code)
	}
	pendingIDE := httptest.NewRequest(http.MethodGet, "/_orby/python", nil)
	pendingIDE.AddCookie(bobCookie)
	pendingIDEResp := httptest.NewRecorder()
	srv.ServeHTTP(pendingIDEResp, pendingIDE)
	if pendingIDEResp.Code != http.StatusSeeOther || !strings.HasPrefix(pendingIDEResp.Header().Get("Location"), "/admin/reset-password") {
		t.Fatalf("pending reset /_orby/python = %d loc=%q", pendingIDEResp.Code, pendingIDEResp.Header().Get("Location"))
	}

	// Resetting to the exact same temp password must be rejected.
	sameResetForm := url.Values{"password": {"bobpassword"}, "confirmPassword": {"bobpassword"}}
	sameResetReq := httptest.NewRequest(http.MethodPost, "/admin/reset-password", strings.NewReader(sameResetForm.Encode()))
	sameResetReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	sameResetReq.AddCookie(bobCookie)
	sameResetResp := httptest.NewRecorder()
	srv.ServeHTTP(sameResetResp, sameResetReq)
	if sameResetResp.Code != http.StatusBadRequest {
		t.Fatalf("reset with same temp password = %d", sameResetResp.Code)
	}

	// Complete forced password reset -> rotates bobCookie and clears MustResetPassword.
	resetForm := url.Values{"password": {"bob-perm-pass"}, "confirmPassword": {"bob-perm-pass"}}
	resetReq := httptest.NewRequest(http.MethodPost, "/admin/reset-password", strings.NewReader(resetForm.Encode()))
	resetReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resetReq.AddCookie(bobCookie)
	resetResp := httptest.NewRecorder()
	srv.ServeHTTP(resetResp, resetReq)
	if resetResp.Code != http.StatusSeeOther || resetResp.Header().Get("Location") != "/admin" {
		t.Fatalf("reset password = %d loc=%q %s", resetResp.Code, resetResp.Header().Get("Location"), resetResp.Body.String())
	}
	var rotatedBobCookie *http.Cookie
	for _, c := range resetResp.Result().Cookies() {
		if c.Name == adminSessionCookie && c.Value != "" {
			rotatedBobCookie = c
		}
	}
	if rotatedBobCookie == nil {
		t.Fatal("missing rotated session cookie after password reset")
	}
	bobCookie = rotatedBobCookie
	if srv.store.AdminMustResetPassword(addPayload.Admin.ID) {
		t.Fatal("bob mustResetPassword remained true after reset")
	}

	// Now unified admin cookie unlocks /_orby/python and bob signs in with permanent password.
	ideReq := httptest.NewRequest(http.MethodGet, "/_orby/python", nil)
	ideReq.AddCookie(bobCookie)
	ideResp := httptest.NewRecorder()
	srv.ServeHTTP(ideResp, ideReq)
	if ideResp.Code != http.StatusOK || !strings.Contains(ideResp.Body.String(), "Orby Python Workspace") {
		t.Fatalf("unified python ide access = %d", ideResp.Code)
	}

	// Also obtain an orby_python_session cookie via /_orby/python/login for bob.
	pyLoginForm := url.Values{"username": {"bob"}, "password": {"bob-perm-pass"}}
	pyLoginReq := httptest.NewRequest(http.MethodPost, "/_orby/python/login", strings.NewReader(pyLoginForm.Encode()))
	pyLoginReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	pyLoginResp := httptest.NewRecorder()
	srv.ServeHTTP(pyLoginResp, pyLoginReq)
	var bobPyCookie *http.Cookie
	for _, c := range pyLoginResp.Result().Cookies() {
		if c.Name == pythonSessionCookie && c.Value != "" {
			bobPyCookie = c
		}
	}
	if bobPyCookie == nil {
		t.Fatal("missing python session cookie for bob")
	}

	// Delete bob; BOTH admin and python sessions must stop working immediately.
	delReq := httptest.NewRequest(http.MethodDelete, "/admin/api/admins/"+addPayload.Admin.ID, nil)
	delReq.AddCookie(cookie1)
	delResp := httptest.NewRecorder()
	srv.ServeHTTP(delResp, delReq)
	if delResp.Code != http.StatusOK {
		t.Fatalf("delete bob = %d %s", delResp.Code, delResp.Body.String())
	}

	revokedCheck := httptest.NewRequest(http.MethodGet, "/admin/api/state", nil)
	revokedCheck.AddCookie(bobCookie)
	revokedResp := httptest.NewRecorder()
	srv.ServeHTTP(revokedResp, revokedCheck)
	if revokedResp.Code != http.StatusUnauthorized {
		t.Fatalf("deleted admin retained session = %d", revokedResp.Code)
	}

	revokedPyCheck := httptest.NewRequest(http.MethodPost, "/_orby/python/scripts", strings.NewReader(`{"name":"test","source":"print(1)"}`))
	revokedPyCheck.Header.Set("Content-Type", "application/json")
	revokedPyCheck.AddCookie(bobPyCookie)
	revokedPyResp := httptest.NewRecorder()
	srv.ServeHTTP(revokedPyResp, revokedPyCheck)
	if revokedPyResp.Code != http.StatusUnauthorized {
		t.Fatalf("deleted admin retained python session = %d", revokedPyResp.Code)
	}

	// Snapshot backup before rotating alice's password, then rotate password & restore old backup:
	// the post-rotation cookie must be invalidated when rolling back to pre-rotation password hash.
	bReq := httptest.NewRequest(http.MethodPost, "/admin/api/backup", strings.NewReader(`{}`))
	bReq.Header.Set("Content-Type", "application/json")
	bReq.AddCookie(cookie1)
	bResp := httptest.NewRecorder()
	srv.ServeHTTP(bResp, bReq)
	if bResp.Code != http.StatusOK {
		t.Fatalf("pre-rotation backup = %d", bResp.Code)
	}
	oldBackup := bResp.Body.Bytes()

	aliceID := addPayload.Admins[0].ID
	pwReq := httptest.NewRequest(http.MethodPost, "/admin/api/admins/password", strings.NewReader(fmt.Sprintf(`{"id":%q,"password":"rotated-pass-1"}`, aliceID)))
	pwReq.Header.Set("Content-Type", "application/json")
	pwReq.AddCookie(cookie1)
	pwResp := httptest.NewRecorder()
	srv.ServeHTTP(pwResp, pwReq)
	if pwResp.Code != http.StatusOK {
		t.Fatalf("rotate alice password = %d %s", pwResp.Code, pwResp.Body.String())
	}
	var rotatedCookie *http.Cookie
	for _, c := range pwResp.Result().Cookies() {
		if c.Name == adminSessionCookie && c.Value != "" {
			rotatedCookie = c
		}
	}
	if rotatedCookie == nil {
		t.Fatal("missing rotated session cookie after self password update")
	}

	// Old cookie1 before password rotation must be invalid now.
	oldCheck := httptest.NewRequest(http.MethodGet, "/admin/api/state", nil)
	oldCheck.AddCookie(cookie1)
	oldCheckResp := httptest.NewRecorder()
	srv.ServeHTTP(oldCheckResp, oldCheck)
	if oldCheckResp.Code != http.StatusUnauthorized {
		t.Fatalf("pre-rotation cookie still accepted = %d", oldCheckResp.Code)
	}

	// Restore oldBackup using rotatedCookie; rotatedCookie must be invalidated since alice's hash rolled back!
	rbReq := makeBackupMultipartRequest(t, "/admin/api/restore", "file", "rollback.tar.gz", oldBackup, "")
	rbReq.AddCookie(rotatedCookie)
	rbResp := httptest.NewRecorder()
	srv.ServeHTTP(rbResp, rbReq)
	if rbResp.Code != http.StatusOK {
		t.Fatalf("restore rollback = %d %s", rbResp.Code, rbResp.Body.String())
	}
	postRollback := httptest.NewRequest(http.MethodGet, "/admin/api/state", nil)
	postRollback.AddCookie(rotatedCookie)
	postRollbackResp := httptest.NewRecorder()
	srv.ServeHTTP(postRollbackResp, postRollback)
	if postRollbackResp.Code != http.StatusUnauthorized {
		t.Fatalf("post-rotation cookie survived password rollback = %d", postRollbackResp.Code)
	}

	// Re-login with pre-rotation password and verify restart persistence with valid cookie.
	reloginForm := url.Values{"username": {"alice"}, "password": {"secret123"}}
	reloginReq := httptest.NewRequest(http.MethodPost, "/admin/login", strings.NewReader(reloginForm.Encode()))
	reloginReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	reloginResp := httptest.NewRecorder()
	srv.ServeHTTP(reloginResp, reloginReq)
	var freshCookie *http.Cookie
	for _, c := range reloginResp.Result().Cookies() {
		if c.Name == adminSessionCookie && c.Value != "" {
			freshCookie = c
		}
	}
	if freshCookie == nil {
		t.Fatal("failed to log in with restored password")
	}

	// Verify session & admin persistence across server restart.
	restarted := newTestAdminServer(t, dataDir)
	persistCheck := httptest.NewRequest(http.MethodGet, "/admin/api/state", nil)
	persistCheck.AddCookie(freshCookie)
	persistResp := httptest.NewRecorder()
	restarted.ServeHTTP(persistResp, persistCheck)
	if persistResp.Code != http.StatusOK {
		t.Fatalf("persisted session after restart = %d %s", persistResp.Code, persistResp.Body.String())
	}
}

func TestRuntimeConnectionManagementAndSSEBroadcast(t *testing.T) {
	dataDir := t.TempDir()
	srv := newTestAdminServer(t, dataDir)
	cookie := doAdminSetupAndCookie(t, srv, "admin", "password123")

	// Subscribe to /events SSE stream.
	eventsCtx, cancelEvents := context.WithCancel(t.Context())
	defer cancelEvents()
	eventsReq := httptest.NewRequest(http.MethodGet, "/events", nil).WithContext(eventsCtx)
	ch, unsubscribe := srv.broadcaster.Subscribe()
	defer unsubscribe()
	_ = eventsReq

	// Create profile.
	profReq := httptest.NewRequest(http.MethodPost, "/admin/api/profiles", strings.NewReader(`{"id":"prod-east","label":"Prod East"}`))
	profReq.Header.Set("Content-Type", "application/json")
	profReq.AddCookie(cookie)
	profResp := httptest.NewRecorder()
	srv.ServeHTTP(profResp, profReq)
	if profResp.Code != http.StatusOK {
		t.Fatalf("create profile = %d %s", profResp.Code, profResp.Body.String())
	}

	// Add Redis & Aerospike connections in runtime.
	redisBody := `{"profileId":"prod-east","name":"redis-stage","tool":"redis","host":"10.0.0.5","port":"6379","mode":"single","environment":"stage","fields":{"dbIndex":"2"}}`
	connReq := httptest.NewRequest(http.MethodPost, "/admin/api/connections", strings.NewReader(redisBody))
	connReq.Header.Set("Content-Type", "application/json")
	connReq.AddCookie(cookie)
	connResp := httptest.NewRecorder()
	srv.ServeHTTP(connResp, connReq)
	if connResp.Code != http.StatusOK {
		t.Fatalf("add redis connection = %d %s", connResp.Code, connResp.Body.String())
	}

	asBody := `{"profileId":"prod-east","name":"as-prod","tool":"aerospike","host":"10.0.0.8","port":"3000","mode":"cluster","environment":"prod","fields":{}}`
	asReq := httptest.NewRequest(http.MethodPost, "/admin/api/connections", strings.NewReader(asBody))
	asReq.Header.Set("Content-Type", "application/json")
	asReq.AddCookie(cookie)
	asResp := httptest.NewRecorder()
	srv.ServeHTTP(asResp, asReq)
	if asResp.Code != http.StatusOK {
		t.Fatalf("add aerospike connection = %d %s", asResp.Code, asResp.Body.String())
	}

	// Blank-ID create whose slug collides with an existing preset must return 409 instead of overwriting.
	dupBody := `{"profileId":"prod-east","name":"AS Prod","tool":"aerospike","host":"10.0.0.99","port":"3000","mode":"single","environment":"stage","fields":{},"create":true}`
	dupReq := httptest.NewRequest(http.MethodPost, "/admin/api/connections", strings.NewReader(dupBody))
	dupReq.Header.Set("Content-Type", "application/json")
	dupReq.AddCookie(cookie)
	dupResp := httptest.NewRecorder()
	srv.ServeHTTP(dupResp, dupReq)
	if dupResp.Code != http.StatusConflict {
		t.Fatalf("duplicate slug create = %d %s, want 409", dupResp.Code, dupResp.Body.String())
	}
	// Editing the existing preset explicitly (create: false with id) succeeds.
	editBody := `{"profileId":"prod-east","id":"preset:as-prod","name":"as-prod","tool":"aerospike","host":"10.0.0.8","port":"3001","mode":"cluster","environment":"prod","fields":{},"create":false}`
	editReq := httptest.NewRequest(http.MethodPost, "/admin/api/connections", strings.NewReader(editBody))
	editReq.Header.Set("Content-Type", "application/json")
	editReq.AddCookie(cookie)
	editResp := httptest.NewRecorder()
	srv.ServeHTTP(editResp, editReq)
	if editResp.Code != http.StatusOK {
		t.Fatalf("explicit edit = %d %s", editResp.Code, editResp.Body.String())
	}

	// Expect SSE version broadcast.
	select {
	case v := <-ch:
		if v < 2 {
			t.Fatalf("expected incremented version, got %d", v)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for live state broadcast")
	}

	// /bootstrap and / immediately reflect the new connections in runtime.
	bootResp := httptest.NewRecorder()
	srv.ServeHTTP(bootResp, httptest.NewRequest(http.MethodGet, "/bootstrap", nil))
	if bootResp.Code != http.StatusOK || !strings.Contains(bootResp.Body.String(), "redis-stage") || !strings.Contains(bootResp.Body.String(), "as-prod") {
		t.Fatalf("bootstrap missing runtime connections: %s", bootResp.Body.String())
	}

	// Server-side environment authority respects live-added preset environment.
	if got := srv.resolveEnvironment(queryRequest{ConnectionID: "preset:redis-stage", Environment: "prod"}); got != "stage" {
		t.Fatalf("resolveEnvironment(redis-stage) = %q, want stage", got)
	}
	if got := srv.resolveEnvironment(queryRequest{ConnectionID: "preset:as-prod", Environment: "stage"}); got != "prod" {
		t.Fatalf("resolveEnvironment(as-prod) = %q, want prod", got)
	}

	// Reloading server from disk retains profiles & connections.
	reloaded := newTestAdminServer(t, dataDir)
	boot2 := httptest.NewRecorder()
	reloaded.ServeHTTP(boot2, httptest.NewRequest(http.MethodGet, "/bootstrap", nil))
	if !strings.Contains(boot2.Body.String(), "preset:redis-stage") || !strings.Contains(boot2.Body.String(), "preset:as-prod") {
		t.Fatalf("restarted bootstrap missing persisted connections: %s", boot2.Body.String())
	}
}

func makeBackupMultipartRequest(t *testing.T, targetURL, fieldName, filename string, payload []byte, passphrase string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile(fieldName, filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(payload); err != nil {
		t.Fatal(err)
	}
	if passphrase != "" {
		if err := mw.WriteField("passphrase", passphrase); err != nil {
			t.Fatal(err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, targetURL, &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func TestFullBackupAndRestorePlainAndEncryptedIncludesScripts(t *testing.T) {
	srcDir := t.TempDir()
	srcSrv := newTestAdminServer(t, srcDir)
	cookie := doAdminSetupAndCookie(t, srcSrv, "migrator", "supersecret")

	// Add profile, connection, enable Python IDE, and save a Runner script.
	for _, tc := range []struct {
		path string
		body string
	}{
		{"/admin/api/profiles", `{"id":"cloud","label":"Cloud"}`},
		{"/admin/api/connections", `{"profileId":"cloud","name":"redis-cloud","tool":"redis","host":"redis.cloud","port":"6379","mode":"single","environment":"prod","fields":{"dbIndex":"1"}}`},
		{"/admin/api/python-ide", `{"enabled":true,"path":"/_orby/python"}`},
		{"/admin/api/scripts", `{"name":"audit-keys","source":"ARGS = {'limit': 10}\nprint('ok', args['limit'])\n"}`},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(cookie)
		resp := httptest.NewRecorder()
		srcSrv.ServeHTTP(resp, req)
		if resp.Code != http.StatusOK {
			t.Fatalf("%s = %d %s", tc.path, resp.Code, resp.Body.String())
		}
	}

	// 1. Export unencrypted .tar.gz backup.
	plainReq := httptest.NewRequest(http.MethodPost, "/admin/api/backup", strings.NewReader(`{}`))
	plainReq.Header.Set("Content-Type", "application/json")
	plainReq.AddCookie(cookie)
	plainResp := httptest.NewRecorder()
	srcSrv.ServeHTTP(plainResp, plainReq)
	if plainResp.Code != http.StatusOK {
		t.Fatalf("plain backup = %d %s", plainResp.Code, plainResp.Body.String())
	}
	plainArchive := plainResp.Body.Bytes()

	// 2. Export encrypted backup.
	encReq := httptest.NewRequest(http.MethodPost, "/admin/api/backup", strings.NewReader(`{"passphrase":"vault-key-99"}`))
	encReq.Header.Set("Content-Type", "application/json")
	encReq.AddCookie(cookie)
	encResp := httptest.NewRecorder()
	srcSrv.ServeHTTP(encResp, encReq)
	if encResp.Code != http.StatusOK {
		t.Fatalf("encrypted backup = %d %s", encResp.Code, encResp.Body.String())
	}
	encArchive := encResp.Body.Bytes()
	if !bytes.HasPrefix(encArchive, []byte(backupEncryptionMagic)) {
		t.Fatal("encrypted backup missing encryption header")
	}

	// 3. Spin up fresh target server on another directory (simulating new PC/cloud).
	dstDir := t.TempDir()
	dstSrv := newTestAdminServer(t, dstDir)
	dstCookie := doAdminSetupAndCookie(t, dstSrv, "temp-admin", "temppass1")

	// Inspect encrypted backup without passphrase -> 422 passphraseRequired.
	noPassReq := makeBackupMultipartRequest(t, "/admin/api/backup/inspect", "file", "backup.orby.enc", encArchive, "")
	noPassReq.AddCookie(dstCookie)
	noPassResp := httptest.NewRecorder()
	dstSrv.ServeHTTP(noPassResp, noPassReq)
	if noPassResp.Code != http.StatusUnprocessableEntity {
		t.Fatalf("encrypted inspect without passphrase = %d %s", noPassResp.Code, noPassResp.Body.String())
	}

	// Inspect encrypted backup with correct passphrase.
	okInspectReq := makeBackupMultipartRequest(t, "/admin/api/backup/inspect", "file", "backup.orby.enc", encArchive, "vault-key-99")
	okInspectReq.AddCookie(dstCookie)
	okInspectResp := httptest.NewRecorder()
	dstSrv.ServeHTTP(okInspectResp, okInspectReq)
	if okInspectResp.Code != http.StatusOK {
		t.Fatalf("encrypted inspect = %d %s", okInspectResp.Code, okInspectResp.Body.String())
	}
	var inspectPayload struct {
		Summary backupSummary `json:"summary"`
	}
	if err := json.Unmarshal(okInspectResp.Body.Bytes(), &inspectPayload); err != nil {
		t.Fatal(err)
	}
	expectedScripts := len(srcSrv.listScriptDetails())
	if !inspectPayload.Summary.Encrypted || inspectPayload.Summary.AdminCount != 1 || inspectPayload.Summary.ConnCount != 1 || inspectPayload.Summary.ScriptCount != expectedScripts {
		t.Fatalf("unexpected inspect summary = %#v (want %d scripts)", inspectPayload.Summary, expectedScripts)
	}
	foundAudit := false
	for _, s := range inspectPayload.Summary.Scripts {
		if s == "audit-keys" {
			foundAudit = true
			break
		}
	}
	if !foundAudit {
		t.Fatalf("inspect summary missing uploaded script audit-keys: %#v", inspectPayload.Summary.Scripts)
	}

	// Restore encrypted backup on destination server.
	restoreReq := makeBackupMultipartRequest(t, "/admin/api/restore", "file", "backup.orby.enc", encArchive, "vault-key-99")
	restoreReq.AddCookie(dstCookie)
	restoreResp := httptest.NewRecorder()
	dstSrv.ServeHTTP(restoreResp, restoreReq)
	if restoreResp.Code != http.StatusOK {
		t.Fatalf("restore = %d %s", restoreResp.Code, restoreResp.Body.String())
	}

	// Restored admin "migrator" can now sign in on destination server, and old "temp-admin" is gone.
	if _, ok := dstSrv.store.VerifyAdmin("temp-admin", "temppass1"); ok {
		t.Fatal("pre-restore admin should have been replaced")
	}
	if _, ok := dstSrv.store.VerifyAdmin("migrator", "supersecret"); !ok {
		t.Fatal("restored admin credentials did not work")
	}

	// Restored connection is live in /bootstrap.
	dstBoot := httptest.NewRecorder()
	dstSrv.ServeHTTP(dstBoot, httptest.NewRequest(http.MethodGet, "/bootstrap", nil))
	if !strings.Contains(dstBoot.Body.String(), "redis-cloud") || !strings.Contains(dstBoot.Body.String(), `"enabled":true`) {
		t.Fatalf("restored bootstrap missing expected state: %s", dstBoot.Body.String())
	}

	// Restored script exists in Runner /_orby/python/scripts.
	scriptsReq := httptest.NewRequest(http.MethodGet, "/_orby/python/scripts", nil)
	scriptsReq.SetBasicAuth("migrator", "supersecret")
	scriptsResp := httptest.NewRecorder()
	dstSrv.ServeHTTP(scriptsResp, scriptsReq)
	if scriptsResp.Code != http.StatusOK || !strings.Contains(scriptsResp.Body.String(), `"audit-keys"`) {
		t.Fatalf("restored runner scripts = %d %s", scriptsResp.Code, scriptsResp.Body.String())
	}

	// 4. Test CLI backup & restore on a third clean directory.
	cliBackupPath := filepath.Join(t.TempDir(), "cli-backup.tar.gz")
	if err := os.WriteFile(cliBackupPath, plainArchive, 0o600); err != nil {
		t.Fatal(err)
	}
	cliTargetDir := t.TempDir()
	t.Setenv("ORBY_DATA_DIR", cliTargetDir)
	handled, err := runCLI([]string{"restore", "--in", cliBackupPath})
	if !handled || err != nil {
		t.Fatalf("CLI restore failed: handled=%v err=%v", handled, err)
	}
	if _, err := os.Stat(filepath.Join(cliTargetDir, "python-scripts", "audit-keys.py")); err != nil {
		t.Fatalf("CLI restore missing script file: %v", err)
	}
}

func TestRestoreBackupRejectsPathTraversal(t *testing.T) {
	dir := t.TempDir()
	srv := newTestAdminServer(t, dir)

	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	badPayload := []byte("hacked")
	if err := tw.WriteHeader(&tar.Header{Name: "../evil.py", Mode: 0o600, Size: int64(len(badPayload))}); err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(tw, bytes.NewReader(badPayload)); err != nil {
		t.Fatal(err)
	}
	_ = tw.Close()
	_ = gz.Close()

	if _, _, err := srv.store.RestoreBackup(buf.Bytes(), ""); err == nil {
		t.Fatal("expected path traversal archive to be rejected")
	}

	// If committing state.json fails during restore, existing scripts must remain rolled back.
	if _, err := srv.store.SaveScript("keep-me", "print('original')\n"); err != nil {
		t.Fatal(err)
	}
	var validArchive bytes.Buffer
	if err := srv.store.ExportBackup("", &validArchive); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.SaveScript("keep-me", "print('current')\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.SaveScript("new-only", "print('stay')\n"); err != nil {
		t.Fatal(err)
	}
	origStatePath := srv.store.statePath
	srv.store.statePath = filepath.Join(t.TempDir(), "missing-parent", "state.json")
	// Force commitLocked failure by pointing statePath at a directory.
	badDir := filepath.Join(t.TempDir(), "is-a-dir")
	if err := os.MkdirAll(badDir, 0o700); err != nil {
		t.Fatal(err)
	}
	srv.store.statePath = badDir
	_, _, restoreErr := srv.store.RestoreBackup(validArchive.Bytes(), "")
	srv.store.statePath = origStatePath
	if restoreErr == nil {
		t.Fatal("expected restore to fail when statePath is unwritable")
	}
	scriptsDir, _ := srv.store.ScriptsDir()
	gotKeep, _ := os.ReadFile(filepath.Join(scriptsDir, "keep-me.py"))
	if string(gotKeep) != "print('current')\n" {
		t.Fatalf("keep-me.py was not rolled back: %q", gotKeep)
	}
}

func TestCrossSiteDeleteRejected(t *testing.T) {
	srv := newTestAdminServer(t, t.TempDir())
	cookie := doAdminSetupAndCookie(t, srv, "admin", "secret123")

	req := httptest.NewRequest(http.MethodDelete, "/admin/api/connections/preset:x", nil)
	req.AddCookie(cookie)
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	resp := httptest.NewRecorder()
	srv.ServeHTTP(resp, req)
	if resp.Code != http.StatusForbidden {
		t.Fatalf("cross-site DELETE = %d", resp.Code)
	}
}

func TestConcurrentMultiWriterStateStoreAndScripts(t *testing.T) {
	dataDir := t.TempDir()
	srv := newTestAdminServer(t, dataDir)
	cookie := doAdminSetupAndCookie(t, srv, "lead", "password123")

	// Pre-create shared profile.
	profReq := httptest.NewRequest(http.MethodPost, "/admin/api/profiles", strings.NewReader(`{"id":"concurrent","label":"Concurrent"}`))
	profReq.Header.Set("Content-Type", "application/json")
	profReq.AddCookie(cookie)
	profResp := httptest.NewRecorder()
	srv.ServeHTTP(profResp, profReq)
	if profResp.Code != http.StatusOK {
		t.Fatalf("seed profile = %d %s", profResp.Code, profResp.Body.String())
	}

	const workers = 10
	var wg sync.WaitGroup
	errCh := make(chan error, workers*4)

	// Parallel connection writers.
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload := fmt.Sprintf(`{"profileId":"concurrent","name":"conn-%d","tool":"redis","host":"127.0.0.1","port":"%d","mode":"single","environment":"prod","fields":{"dbIndex":"0"}}`, idx, 6400+idx)
			req := httptest.NewRequest(http.MethodPost, "/admin/api/connections", strings.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			req.AddCookie(cookie)
			resp := httptest.NewRecorder()
			srv.ServeHTTP(resp, req)
			if resp.Code != http.StatusOK {
				errCh <- fmt.Errorf("conn-%d status=%d body=%s", idx, resp.Code, resp.Body.String())
			}
		}(i)
	}

	// Parallel script writers.
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload := fmt.Sprintf(`{"name":"script-%d","source":"print(%d)\n"}`, idx, idx)
			req := httptest.NewRequest(http.MethodPost, "/admin/api/scripts", strings.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			req.AddCookie(cookie)
			resp := httptest.NewRecorder()
			srv.ServeHTTP(resp, req)
			if resp.Code != http.StatusOK {
				errCh <- fmt.Errorf("script-%d status=%d body=%s", idx, resp.Code, resp.Body.String())
			}
		}(i)
	}

	// Parallel admin creators.
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload := fmt.Sprintf(`{"username":"user-%d","password":"pw-user-%d"}`, idx, idx)
			req := httptest.NewRequest(http.MethodPost, "/admin/api/admins", strings.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			req.AddCookie(cookie)
			resp := httptest.NewRecorder()
			srv.ServeHTTP(resp, req)
			if resp.Code != http.StatusOK {
				errCh <- fmt.Errorf("admin-%d status=%d body=%s", idx, resp.Code, resp.Body.String())
			}
		}(i)
	}

	// Concurrent readers & backup exports during writes.
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			bootResp := httptest.NewRecorder()
			srv.ServeHTTP(bootResp, httptest.NewRequest(http.MethodGet, "/bootstrap", nil))
			if bootResp.Code != http.StatusOK {
				errCh <- fmt.Errorf("bootstrap status=%d", bootResp.Code)
				return
			}
			var decoded map[string]any
			if err := json.Unmarshal(bootResp.Body.Bytes(), &decoded); err != nil {
				errCh <- fmt.Errorf("bootstrap invalid json: %w", err)
				return
			}
			bReq := httptest.NewRequest(http.MethodPost, "/admin/api/backup", strings.NewReader(`{}`))
			bReq.Header.Set("Content-Type", "application/json")
			bReq.AddCookie(cookie)
			bResp := httptest.NewRecorder()
			srv.ServeHTTP(bResp, bReq)
			if bResp.Code != http.StatusOK {
				errCh <- fmt.Errorf("backup status=%d body=%s", bResp.Code, bResp.Body.String())
				return
			}
			if _, err := srv.store.InspectBackup(bResp.Body.Bytes(), ""); err != nil {
				errCh <- fmt.Errorf("concurrent backup unreadable: %w", err)
			}
		}()
	}

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	// Verify zero lost writes across all concurrent creators.
	state := srv.store.Presets()
	var conns []presetConnection
	for _, p := range state.Profiles {
		if p.ID == "concurrent" {
			conns = p.Connections
		}
	}
	if len(conns) != workers {
		t.Fatalf("connections written = %d, want %d (lost update!)", len(conns), workers)
	}
	if admins := srv.store.Admins(); len(admins) != 5 {
		t.Fatalf("admins written = %d, want 5", len(admins))
	}
	scripts, err := srv.store.ListScripts()
	if err != nil {
		t.Fatal(err)
	}
	if len(scripts) < workers {
		t.Fatalf("scripts count = %d, want >= %d", len(scripts), workers)
	}
}

func TestScriptSavedByAndUpdatedByTracking(t *testing.T) {
	srv := newTestAdminServer(t, t.TempDir())
	aliceCookie := doAdminSetupAndCookie(t, srv, "alice", "alice-pass")

	// Enable Python IDE so bob can update scripts via /_orby/python/scripts.
	pyReq := httptest.NewRequest(http.MethodPost, "/admin/api/python-ide", strings.NewReader(`{"enabled":true,"path":"/_orby/python"}`))
	pyReq.Header.Set("Content-Type", "application/json")
	pyReq.AddCookie(aliceCookie)
	pyResp := httptest.NewRecorder()
	srv.ServeHTTP(pyResp, pyReq)
	if pyResp.Code != http.StatusOK {
		t.Fatalf("enable python ide = %d %s", pyResp.Code, pyResp.Body.String())
	}

	// Pre-existing/legacy script without audit metadata shows Anonymous in Runner.
	dir, err := srv.store.ScriptsDir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "legacy.py"), []byte("print('legacy')\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	getLegacy := httptest.NewRecorder()
	srv.ServeHTTP(getLegacy, httptest.NewRequest(http.MethodGet, "/runner/scripts/legacy", nil))
	if getLegacy.Code != http.StatusOK || !strings.Contains(getLegacy.Body.String(), `"author":"Anonymous"`) {
		t.Fatalf("legacy runner get = %d %s", getLegacy.Code, getLegacy.Body.String())
	}

	// Alice uploads new script "alpha" -> savedBy=alice, updatedBy="", runner author=alice.
	upReq := httptest.NewRequest(http.MethodPost, "/admin/api/scripts", strings.NewReader(`{"name":"alpha","source":"print(1)\n"}`))
	upReq.Header.Set("Content-Type", "application/json")
	upReq.AddCookie(aliceCookie)
	upResp := httptest.NewRecorder()
	srv.ServeHTTP(upResp, upReq)
	if upResp.Code != http.StatusOK {
		t.Fatalf("upload alpha = %d %s", upResp.Code, upResp.Body.String())
	}
	getAlpha := httptest.NewRecorder()
	srv.ServeHTTP(getAlpha, httptest.NewRequest(http.MethodGet, "/runner/scripts/alpha", nil))
	var alphaDetail map[string]any
	if err := json.Unmarshal(getAlpha.Body.Bytes(), &alphaDetail); err != nil {
		t.Fatal(err)
	}
	if alphaDetail["savedBy"] != "alice" || alphaDetail["updatedBy"] != "" || alphaDetail["author"] != "alice" {
		t.Fatalf("alpha after create = %#v", alphaDetail)
	}

	// Create "bob" and activate his account, then bob updates "alpha" via Python IDE /_orby/python/scripts.
	addBobReq := httptest.NewRequest(http.MethodPost, "/admin/api/admins", strings.NewReader(`{"username":"bob","password":"bob-temp-1"}`))
	addBobReq.Header.Set("Content-Type", "application/json")
	addBobReq.AddCookie(aliceCookie)
	addBobResp := httptest.NewRecorder()
	srv.ServeHTTP(addBobResp, addBobReq)
	var addBob struct{ Admin adminUserView `json:"admin"` }
	_ = json.Unmarshal(addBobResp.Body.Bytes(), &addBob)
	if err := srv.store.UpdateAdminPassword(addBob.Admin.ID, "bob-perm-2", false); err != nil {
		t.Fatal(err)
	}
	bobLoginForm := url.Values{"username": {"bob"}, "password": {"bob-perm-2"}}
	bobLoginReq := httptest.NewRequest(http.MethodPost, "/admin/login", strings.NewReader(bobLoginForm.Encode()))
	bobLoginReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	bobLoginResp := httptest.NewRecorder()
	srv.ServeHTTP(bobLoginResp, bobLoginReq)
	var bobCookie *http.Cookie
	for _, c := range bobLoginResp.Result().Cookies() {
		if c.Name == adminSessionCookie {
			bobCookie = c
		}
	}

	pySaveReq := httptest.NewRequest(http.MethodPost, "/_orby/python/scripts", strings.NewReader(`{"name":"alpha","source":"print(2)\n"}`))
	pySaveReq.Header.Set("Content-Type", "application/json")
	pySaveReq.AddCookie(bobCookie)
	pySaveResp := httptest.NewRecorder()
	srv.ServeHTTP(pySaveResp, pySaveReq)
	if pySaveResp.Code != http.StatusOK {
		t.Fatalf("bob update alpha via IDE = %d %s", pySaveResp.Code, pySaveResp.Body.String())
	}

	// Runner /runner/scripts and /runner/scripts/alpha must show updatedBy ("bob") as author, while keeping savedBy ("alice").
	listResp := httptest.NewRecorder()
	srv.ServeHTTP(listResp, httptest.NewRequest(http.MethodGet, "/runner/scripts", nil))
	var listPayload struct {
		Scripts []savedScript `json:"scripts"`
	}
	if err := json.Unmarshal(listResp.Body.Bytes(), &listPayload); err != nil {
		t.Fatal(err)
	}
	foundAlpha, foundLegacy := false, false
	for _, s := range listPayload.Scripts {
		if s.ID == "alpha" {
			foundAlpha = true
			if s.SavedBy != "alice" || s.UpdatedBy != "bob" || s.Author != "bob" {
				t.Fatalf("alpha list item = %#v", s)
			}
		}
		if s.ID == "legacy" {
			foundLegacy = true
			if s.Author != "Anonymous" {
				t.Fatalf("legacy list item = %#v", s)
			}
		}
	}
	if !foundAlpha || !foundLegacy {
		t.Fatalf("missing scripts in list: alpha=%v legacy=%v", foundAlpha, foundLegacy)
	}

	// Backup & Restore preserves savedBy / updatedBy.
	var backupBuf bytes.Buffer
	if err := srv.store.ExportBackup("", &backupBuf); err != nil {
		t.Fatal(err)
	}
	delReq := httptest.NewRequest(http.MethodDelete, "/admin/api/scripts/alpha", nil)
	delReq.AddCookie(aliceCookie)
	srv.ServeHTTP(httptest.NewRecorder(), delReq)
	if _, _, err := srv.store.RestoreBackup(backupBuf.Bytes(), ""); err != nil {
		t.Fatal(err)
	}
	if audit := srv.store.ScriptAudit("alpha"); audit.SavedBy != "alice" || audit.UpdatedBy != "bob" {
		t.Fatalf("restored script audit = %#v", audit)
	}
}
