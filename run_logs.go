package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	runLogRetention     = 7 * 24 * time.Hour
	maxRunLogBytes      = 256 << 10
	maxTotalRunLogBytes = 100 << 20
	maxRunLogRecords    = 2000
	maxArgStringLen     = 4096
)

var runLogIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

type pythonRunMeta struct {
	Source   string
	ScriptID string
}

type scriptRunRecord struct {
	ID         string         `json:"id"`
	StartedAt  time.Time      `json:"startedAt"`
	DurationMS int64          `json:"durationMs"`
	Source     string         `json:"source"`
	ScriptID   string         `json:"scriptId"`
	Actor      string         `json:"actor"`
	Args       map[string]any `json:"args,omitempty"`
	Status     string         `json:"status"`
	Error      string         `json:"error,omitempty"`
	LogBytes   int            `json:"logBytes"`
	Truncated  bool           `json:"truncated,omitempty"`
	output     string
}

type scriptRunLogStore struct {
	mu            sync.Mutex
	indexPath     string
	logsDir       string
	records       []scriptRunRecord
	nowFn         func() time.Time
	maxTotalBytes int64
	stopCh        chan struct{}
	stopOnce      sync.Once
}

func newScriptRunLogStore(dataDir string) *scriptRunLogStore {
	store := &scriptRunLogStore{
		nowFn:         time.Now,
		maxTotalBytes: maxTotalRunLogBytes,
		stopCh:        make(chan struct{}),
	}
	store.init(dataDir)
	return store
}

func (store *scriptRunLogStore) now() time.Time {
	if store.nowFn != nil {
		return store.nowFn().UTC()
	}
	return time.Now().UTC()
}

func (store *scriptRunLogStore) init(dataDir string) {
	dataDir = strings.TrimSpace(dataDir)
	if dataDir != "" {
		store.indexPath = filepath.Join(dataDir, "script-runs.jsonl")
		store.logsDir = filepath.Join(dataDir, "run-logs")
		_ = os.MkdirAll(store.logsDir, 0o700)
		store.loadFromDisk()
	}
	go store.purgeLoop()
}

func (store *scriptRunLogStore) Close() {
	store.stopOnce.Do(func() {
		if store.stopCh != nil {
			close(store.stopCh)
		}
	})
}

func (store *scriptRunLogStore) purgeLoop() {
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-store.stopCh:
			return
		case <-ticker.C:
			store.PurgeExpired()
		}
	}
}

func (store *scriptRunLogStore) loadFromDisk() {
	f, err := os.Open(store.indexPath)
	if err == nil {
		scanner := bufio.NewScanner(f)
		scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var rec scriptRunRecord
			if json.Unmarshal([]byte(line), &rec) == nil && runLogIDPattern.MatchString(rec.ID) {
				store.records = append(store.records, rec)
			}
		}
		_ = f.Close()
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.purgeExpiredLocked(store.now()) {
		_ = store.rewriteIndexLocked()
	}
	store.pruneOrphanLogFilesLocked(store.now())
}

func (store *scriptRunLogStore) PurgeExpired() int {
	store.mu.Lock()
	defer store.mu.Unlock()
	now := store.now()
	before := len(store.records)
	changed := store.purgeExpiredLocked(now)
	if changed {
		_ = store.rewriteIndexLocked()
	}
	store.pruneOrphanLogFilesLocked(now)
	return before - len(store.records)
}

func (store *scriptRunLogStore) purgeExpiredLocked(now time.Time) bool {
	cutoff := now.Add(-runLogRetention)
	kept := make([]scriptRunRecord, 0, len(store.records))
	changed := false
	for _, rec := range store.records {
		if rec.StartedAt.Before(cutoff) {
			store.removeLogFileLocked(rec.ID)
			changed = true
			continue
		}
		kept = append(kept, rec)
	}
	if len(kept) > maxRunLogRecords {
		excess := len(kept) - maxRunLogRecords
		for _, rec := range kept[:excess] {
			store.removeLogFileLocked(rec.ID)
		}
		kept = slices.Clone(kept[excess:])
		changed = true
	}
	kept, trimmedBySize := store.trimOldestBytesLocked(kept)
	if trimmedBySize {
		changed = true
	}
	store.records = kept
	return changed
}

func (store *scriptRunLogStore) trimOldestBytesLocked(kept []scriptRunRecord) ([]scriptRunRecord, bool) {
	limit := store.maxTotalBytes
	if limit <= 0 || len(kept) <= 1 {
		return kept, false
	}
	var total int64
	for _, rec := range kept {
		total += int64(rec.LogBytes)
	}
	if total <= limit {
		return kept, false
	}
	drop := 0
	for len(kept)-drop > 1 && total > limit {
		total -= int64(kept[drop].LogBytes)
		store.removeLogFileLocked(kept[drop].ID)
		drop++
	}
	return slices.Clone(kept[drop:]), drop > 0
}

func (store *scriptRunLogStore) TotalBytes() int64 {
	store.mu.Lock()
	defer store.mu.Unlock()
	var total int64
	for _, rec := range store.records {
		total += int64(rec.LogBytes)
	}
	return total
}

func (store *scriptRunLogStore) pruneOrphanLogFilesLocked(now time.Time) {
	if store.logsDir == "" {
		return
	}
	active := make(map[string]bool, len(store.records))
	for _, rec := range store.records {
		active[rec.ID+".log"] = true
	}
	cutoff := now.Add(-runLogRetention)
	entries, err := os.ReadDir(store.logsDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".log") {
			continue
		}
		if active[entry.Name()] {
			continue
		}
		if info, err := entry.Info(); err == nil && info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(store.logsDir, entry.Name()))
		}
	}
}

func (store *scriptRunLogStore) removeLogFileLocked(id string) {
	if store.logsDir == "" || !runLogIDPattern.MatchString(id) {
		return
	}
	_ = os.Remove(filepath.Join(store.logsDir, id+".log"))
}

func (store *scriptRunLogStore) rewriteIndexLocked() error {
	if store.indexPath == "" {
		return nil
	}
	var buf strings.Builder
	for _, rec := range store.records {
		b, err := json.Marshal(rec)
		if err != nil {
			continue
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	return writeFileAtomic(store.indexPath, []byte(buf.String()), 0o600)
}

func (store *scriptRunLogStore) appendIndexLocked(rec scriptRunRecord) error {
	if store.indexPath == "" {
		return nil
	}
	b, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	if dir := filepath.Dir(store.indexPath); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(store.indexPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	_, writeErr := f.Write(append(b, '\n'))
	closeErr := f.Close()
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}

func (store *scriptRunLogStore) Record(rec scriptRunRecord, output string) scriptRunRecord {
	now := store.now()
	if rec.StartedAt.IsZero() {
		rec.StartedAt = now
	} else {
		rec.StartedAt = rec.StartedAt.UTC()
	}
	if strings.TrimSpace(rec.Actor) == "" {
		rec.Actor = "Anonymous"
	}
	if strings.TrimSpace(rec.ScriptID) == "" {
		rec.ScriptID = "(inline)"
	}
	if strings.TrimSpace(rec.Source) == "" {
		rec.Source = "runner"
	}
	rec.Args = sanitizeRunArgs(rec.Args)

	suffix, err := randomHexID(4)
	if err != nil {
		suffix = fmt.Sprintf("%x", now.UnixNano())
	}
	rec.ID = fmt.Sprintf("run-%s-%s", now.Format("20060102t150405"), suffix)

	if len(output) > maxRunLogBytes {
		output = output[:maxRunLogBytes] + "\n...[log truncated at 256 KiB]\n"
		rec.Truncated = true
	}
	rec.LogBytes = len(output)

	store.mu.Lock()
	defer store.mu.Unlock()

	if store.logsDir != "" {
		_ = writeFileAtomic(filepath.Join(store.logsDir, rec.ID+".log"), []byte(output), 0o600)
	} else {
		rec.output = output
	}

	store.records = append(store.records, rec)
	if store.purgeExpiredLocked(now) {
		_ = store.rewriteIndexLocked()
	} else {
		_ = store.appendIndexLocked(rec)
	}
	return rec
}

func (store *scriptRunLogStore) List(statusFilter, query string) []scriptRunRecord {
	statusFilter = strings.ToLower(strings.TrimSpace(statusFilter))
	query = strings.ToLower(strings.TrimSpace(query))

	store.mu.Lock()
	defer store.mu.Unlock()
	if store.purgeExpiredLocked(store.now()) {
		_ = store.rewriteIndexLocked()
	}
	out := make([]scriptRunRecord, 0, len(store.records))
	for i := len(store.records) - 1; i >= 0; i-- {
		rec := store.records[i]
		if statusFilter != "" && rec.Status != statusFilter {
			continue
		}
		if query != "" && !runMatchesQuery(rec, query) {
			continue
		}
		out = append(out, cloneRunRecord(rec))
	}
	return out
}

func (store *scriptRunLogStore) GetLog(id string) (scriptRunRecord, string, bool) {
	if !runLogIDPattern.MatchString(id) {
		return scriptRunRecord{}, "", false
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.purgeExpiredLocked(store.now()) {
		_ = store.rewriteIndexLocked()
	}
	for i := len(store.records) - 1; i >= 0; i-- {
		rec := store.records[i]
		if rec.ID != id {
			continue
		}
		if store.logsDir != "" {
			data, err := os.ReadFile(filepath.Join(store.logsDir, id+".log"))
			if err != nil {
				return cloneRunRecord(rec), rec.output, true
			}
			return cloneRunRecord(rec), string(data), true
		}
		return cloneRunRecord(rec), rec.output, true
	}
	return scriptRunRecord{}, "", false
}

func cloneRunRecord(rec scriptRunRecord) scriptRunRecord {
	cloned := rec
	cloned.output = ""
	if rec.Args != nil {
		cloned.Args = sanitizeRunArgs(rec.Args)
	}
	return cloned
}

func runMatchesQuery(rec scriptRunRecord, q string) bool {
	if strings.Contains(strings.ToLower(rec.ScriptID), q) ||
		strings.Contains(strings.ToLower(rec.Actor), q) ||
		strings.Contains(strings.ToLower(rec.Source), q) ||
		strings.Contains(strings.ToLower(rec.Error), q) {
		return true
	}
	if len(rec.Args) > 0 {
		if b, err := json.Marshal(rec.Args); err == nil && strings.Contains(strings.ToLower(string(b)), q) {
			return true
		}
	}
	return false
}

func sanitizeRunArgs(args map[string]any) map[string]any {
	if len(args) == 0 {
		return nil
	}
	out := make(map[string]any, len(args))
	for k, v := range args {
		out[k] = clampArgValue(v)
	}
	return out
}

func clampArgValue(v any) any {
	switch x := v.(type) {
	case string:
		if len(x) > maxArgStringLen {
			return x[:maxArgStringLen] + "…[truncated]"
		}
		return x
	case []any:
		cp := make([]any, len(x))
		for i, item := range x {
			cp[i] = clampArgValue(item)
		}
		return cp
	case map[string]any:
		cp := make(map[string]any, len(x))
		for k, val := range x {
			cp[k] = clampArgValue(val)
		}
		return cp
	default:
		return v
	}
}
