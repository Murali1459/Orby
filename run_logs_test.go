package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestScriptRunLogStoreRetentionAndPersistence(t *testing.T) {
	dataDir := t.TempDir()
	base := time.Now().UTC().Truncate(time.Second)
	now := base.Add(-6 * 24 * time.Hour)

	store := newScriptRunLogStore(dataDir)
	defer store.Close()
	store.nowFn = func() time.Time { return now }

	oldRec := store.Record(scriptRunRecord{
		StartedAt:  now,
		DurationMS: 42,
		Source:     "runner",
		ScriptID:   "cleanup_keys",
		Actor:      "alice",
		Args:       map[string]any{"pattern": "tmp:*", "dryRun": true},
		Status:     "success",
	}, "old run stdout\n")

	// Also seed an already-expired run (8 days before real clock) to verify startup purge on reload.
	veryOldNow := base.Add(-8 * 24 * time.Hour)
	store.nowFn = func() time.Time { return veryOldNow }
	expiredAtBootRec := store.Record(scriptRunRecord{
		StartedAt:  veryOldNow,
		DurationMS: 11,
		Source:     "runner",
		ScriptID:   "boot_purge",
		Actor:      "charlie",
		Status:     "success",
	}, "should purge on boot\n")

	// Fresh run at current real time.
	now = base
	store.nowFn = func() time.Time { return now }
	freshRec := store.Record(scriptRunRecord{
		StartedAt:  now,
		DurationMS: 18,
		Source:     "ide",
		ScriptID:   "(inline)",
		Actor:      "bob",
		Args:       map[string]any{"limit": 25},
		Status:     "error",
		Error:      "exit status 1",
	}, "traceback line\n")

	// Reload from disk: boot_purge (>7d vs real clock) is purged on init, while 6-day-old oldRec and freshRec survive.
	reloaded := newScriptRunLogStore(dataDir)
	defer reloaded.Close()
	reloaded.nowFn = func() time.Time { return now }

	if _, _, ok := reloaded.GetLog(expiredAtBootRec.ID); ok {
		t.Fatalf("expected >7d run %s to be purged on disk reload", expiredAtBootRec.ID)
	}
	listed := reloaded.List("", "")
	if len(listed) != 2 {
		t.Fatalf("expected 2 non-expired runs after boot reload, got %d", len(listed))
	}
	if listed[0].ID != freshRec.ID || listed[1].ID != oldRec.ID {
		t.Fatalf("expected newest-first order [%s, %s], got [%s, %s]", freshRec.ID, oldRec.ID, listed[0].ID, listed[1].ID)
	}

	// Advance clock to 7 days + 1 minute after oldRec (freshRec is only ~1 day + 1 minute old).
	expiredAt := oldRec.StartedAt.Add(runLogRetention + time.Minute)
	reloaded.nowFn = func() time.Time { return expiredAt }

	remaining := reloaded.List("", "")
	if len(remaining) != 1 || remaining[0].ID != freshRec.ID {
		t.Fatalf("expected only fresh run %s after 7-day purge, got %+v", freshRec.ID, remaining)
	}
	if _, _, ok := reloaded.GetLog(oldRec.ID); ok {
		t.Fatalf("expected expired run %s to be absent from GetLog", oldRec.ID)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "run-logs", oldRec.ID+".log")); !os.IsNotExist(err) {
		t.Fatalf("expected expired log file %s.log to be purged, err=%v", oldRec.ID, err)
	}

	gotRec, gotLog, ok := reloaded.GetLog(freshRec.ID)
	if !ok {
		t.Fatalf("expected fresh run %s to remain readable", freshRec.ID)
	}
	if gotLog != "traceback line\n" {
		t.Fatalf("unexpected fresh log text: %q", gotLog)
	}
	if gotRec.Args["limit"] != float64(25) && gotRec.Args["limit"] != 25 {
		t.Fatalf("expected args limit=25 preserved after JSONL reload, got %#v", gotRec.Args)
	}
	if gotRec.Actor != "bob" {
		t.Fatalf("unexpected actor: %+v", gotRec)
	}

	// Search query and status filtering check.
	if res := reloaded.List("success", ""); len(res) != 0 {
		t.Fatalf("expected 0 success runs, got %d", len(res))
	}
	if res := reloaded.List("error", "25"); len(res) != 1 {
		t.Fatalf("expected args query '25' to match error run, got %d", len(res))
	}
}

func TestExecutionLogsRecordedAndExposedInAdminAPI(t *testing.T) {
	srv := newTestAdminServer(t, t.TempDir())
	adminCookie := doAdminSetupAndCookie(t, srv, "lead", "password123")

	// Enable Python IDE so both Runner and IDE execution paths can be tested.
	enableReq := httptest.NewRequest(http.MethodPost, "/admin/api/python-ide", strings.NewReader(`{"enabled":true,"path":"/_orby/python"}`))
	enableReq.Header.Set("Content-Type", "application/json")
	enableReq.AddCookie(adminCookie)
	enableResp := httptest.NewRecorder()
	srv.ServeHTTP(enableResp, enableReq)
	if enableResp.Code != http.StatusOK {
		t.Fatalf("enable python-ide status=%d body=%s", enableResp.Code, enableResp.Body.String())
	}

	// Upload a saved Runner script.
	scriptPayload := `{"name":"hello_args","source":"import sys\nprint('runner-hello', flush=True)\nprint('runner-err', file=sys.stderr, flush=True)\n"}`
	upReq := httptest.NewRequest(http.MethodPost, "/admin/api/scripts", strings.NewReader(scriptPayload))
	upReq.Header.Set("Content-Type", "application/json")
	upReq.AddCookie(adminCookie)
	upResp := httptest.NewRecorder()
	srv.ServeHTTP(upResp, upReq)
	if upResp.Code != http.StatusOK {
		t.Fatalf("upload script status=%d body=%s", upResp.Code, upResp.Body.String())
	}

	// 1. Run via Runner anonymously with arguments.
	runReq := httptest.NewRequest(http.MethodPost, "/runner", strings.NewReader(`{"scriptId":"hello_args","args":{"env":"stage","retries":3}}`))
	runReq.Header.Set("Content-Type", "application/json")
	runReq.RemoteAddr = "198.51.100.7:54321"
	runResp := httptest.NewRecorder()
	srv.ServeHTTP(runResp, runReq)
	if runResp.Code != http.StatusOK {
		t.Fatalf("POST /runner status=%d body=%s", runResp.Code, runResp.Body.String())
	}

	// 2. Run inline script via Python IDE authenticated with admin cookie.
	ideReq := httptest.NewRequest(http.MethodPost, "/_orby/python", strings.NewReader(`{"script":"print('ide-output-ok')","args":{"dryRun":true}}`))
	ideReq.Header.Set("Content-Type", "application/json")
	ideReq.AddCookie(adminCookie)
	ideReq.RemoteAddr = "127.0.0.1:4242"
	ideResp := httptest.NewRecorder()
	srv.ServeHTTP(ideResp, ideReq)
	if ideResp.Code != http.StatusOK {
		t.Fatalf("POST /_orby/python status=%d body=%s", ideResp.Code, ideResp.Body.String())
	}

	// Query Admin API execution logs list.
	listReq := httptest.NewRequest(http.MethodGet, "/admin/api/runs", nil)
	listReq.AddCookie(adminCookie)
	listResp := httptest.NewRecorder()
	srv.ServeHTTP(listResp, listReq)
	if listResp.Code != http.StatusOK {
		t.Fatalf("GET /admin/api/runs status=%d body=%s", listResp.Code, listResp.Body.String())
	}
	var listBody struct {
		Runs          []scriptRunRecord `json:"runs"`
		RetentionDays int               `json:"retentionDays"`
		TotalBytes    int64             `json:"totalBytes"`
		MaxTotalBytes int64             `json:"maxTotalBytes"`
	}
	if err := json.Unmarshal(listResp.Body.Bytes(), &listBody); err != nil {
		t.Fatalf("decode runs list: %v", err)
	}
	if listBody.RetentionDays != 7 {
		t.Fatalf("expected retentionDays=7, got %d", listBody.RetentionDays)
	}
	if listBody.MaxTotalBytes != maxTotalRunLogBytes {
		t.Fatalf("expected maxTotalBytes=%d, got %d", maxTotalRunLogBytes, listBody.MaxTotalBytes)
	}
	if listBody.TotalBytes <= 0 {
		t.Fatalf("expected positive totalBytes, got %d", listBody.TotalBytes)
	}
	if len(listBody.Runs) != 2 {
		t.Fatalf("expected 2 execution runs, got %d (%+v)", len(listBody.Runs), listBody.Runs)
	}

	ideRun := listBody.Runs[0]
	runnerRun := listBody.Runs[1]
	if ideRun.Source != "ide" || ideRun.Actor != "lead" || ideRun.Args["dryRun"] != true {
		t.Fatalf("unexpected IDE run metadata: %+v", ideRun)
	}
	if runnerRun.Source != "runner" || runnerRun.ScriptID != "hello_args" || runnerRun.Actor != "Anonymous" {
		t.Fatalf("unexpected Runner run metadata: %+v", runnerRun)
	}
	if runnerRun.Args["env"] != "stage" {
		t.Fatalf("expected runner args env=stage, got %#v", runnerRun.Args)
	}

	// Fetch individual run log output via Admin API.
	detailReq := httptest.NewRequest(http.MethodGet, "/admin/api/runs/"+runnerRun.ID, nil)
	detailReq.AddCookie(adminCookie)
	detailResp := httptest.NewRecorder()
	srv.ServeHTTP(detailResp, detailReq)
	if detailResp.Code != http.StatusOK {
		t.Fatalf("GET /admin/api/runs/%s status=%d body=%s", runnerRun.ID, detailResp.Code, detailResp.Body.String())
	}
	var detailBody struct {
		Run scriptRunRecord `json:"run"`
		Log string          `json:"log"`
	}
	if err := json.Unmarshal(detailResp.Body.Bytes(), &detailBody); err != nil {
		t.Fatalf("decode run detail: %v", err)
	}
	if !strings.Contains(detailBody.Log, "runner-hello") || !strings.Contains(detailBody.Log, "runner-err") {
		t.Fatalf("expected runner stdout/stderr in captured log, got %q", detailBody.Log)
	}
}

func TestScriptRunLogStoreSizeLimitEvictsOldest(t *testing.T) {
	dataDir := t.TempDir()
	store := newScriptRunLogStore(dataDir)
	defer store.Close()
	if store.maxTotalBytes != 100<<20 {
		t.Fatalf("expected default 100 MiB log cap, got %d", store.maxTotalBytes)
	}
	store.maxTotalBytes = 100

	r1 := store.Record(scriptRunRecord{ScriptID: "one", Status: "success"}, strings.Repeat("a", 40))
	r2 := store.Record(scriptRunRecord{ScriptID: "two", Status: "success"}, strings.Repeat("b", 45))
	if total := store.TotalBytes(); total != 85 {
		t.Fatalf("expected 85 bytes before cap breach, got %d", total)
	}

	// Recording a 50-byte log pushes total to 135 > 100, so oldest (40B) is evicted leaving 95B.
	r3 := store.Record(scriptRunRecord{ScriptID: "three", Status: "success"}, strings.Repeat("c", 50))
	if total := store.TotalBytes(); total != 95 {
		t.Fatalf("expected 95 bytes after oldest eviction, got %d", total)
	}
	if _, _, ok := store.GetLog(r1.ID); ok {
		t.Fatalf("expected oldest run %s to be evicted when size exceeded limit", r1.ID)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "run-logs", r1.ID+".log")); !os.IsNotExist(err) {
		t.Fatalf("expected evicted log file %s.log removed, err=%v", r1.ID, err)
	}

	listed := store.List("", "")
	if len(listed) != 2 || listed[0].ID != r3.ID || listed[1].ID != r2.ID {
		t.Fatalf("expected [%s, %s] to remain, got %+v", r3.ID, r2.ID, listed)
	}
}
