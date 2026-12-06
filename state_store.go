package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
	"golang.org/x/crypto/scrypt"
)

const (
	currentStateVersion       = 1
	backupFormatVersion       = 1
	backupEncryptionMagic     = "ORBYENC1"
	backupSaltBytes           = 16
	backupNonceBytes          = 12
	maxBackupUploadBytes      = 32 << 20
	maxBackupUnpackedBytes    = 64 << 20
	maxBackupScriptEntryBytes = maxPythonSourceBytes
)

var (
	errSetupAlreadyCompleted    = errors.New("initial admin already exists")
	errInvalidAdminInput        = errors.New("invalid admin username or password")
	errAdminNotFound            = errors.New("admin not found")
	errLastAdmin                = errors.New("cannot delete the last admin")
	errSameTemporaryPassword    = errors.New("new password must differ from your temporary password")
	errProfileNotFound          = errors.New("profile not found")
	errProfileNotEmpty          = errors.New("profile still contains connections")
	errConnectionNotFound       = errors.New("connection not found")
	errDuplicateConnectionID    = errors.New("a connection with this preset id already exists")
	errBackupPassphraseRequired = errors.New("backup is encrypted; passphrase is required")
	errBackupInvalidPassphrase  = errors.New("unable to decrypt backup with that passphrase")
)

var slugNonAlnum = regexp.MustCompile(`[^a-z0-9_-]+`)

type scriptMeta struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Updated     int64  `json:"updated"`
	Size        int64  `json:"size"`
	Description string `json:"description,omitempty"`
	SavedBy     string `json:"savedBy,omitempty"`
	UpdatedBy   string `json:"updatedBy,omitempty"`
}

func scriptAuthor(savedBy, updatedBy string) string {
	if u := strings.TrimSpace(updatedBy); u != "" {
		return u
	}
	if s := strings.TrimSpace(savedBy); s != "" {
		return s
	}
	return "Anonymous"
}

type backupManifest struct {
	FormatVersion int               `json:"formatVersion"`
	CreatedAt     string            `json:"createdAt"`
	AdminCount    int               `json:"adminCount"`
	ProfileCount  int               `json:"profileCount"`
	ConnCount     int               `json:"connectionCount"`
	ScriptCount   int               `json:"scriptCount"`
	Scripts       []string          `json:"scripts,omitempty"`
	Checksums     map[string]string `json:"checksums"`
}

type backupSummary struct {
	Encrypted    bool     `json:"encrypted"`
	CreatedAt    string   `json:"createdAt,omitempty"`
	AdminCount   int      `json:"adminCount"`
	ProfileCount int      `json:"profileCount"`
	ConnCount    int      `json:"connectionCount"`
	ScriptCount  int      `json:"scriptCount"`
	Scripts      []string `json:"scripts"`
}

type jsonStateStore struct {
	mu         sync.RWMutex
	statePath  string
	scriptsDir string
	knownTools map[string]bool
	state      presetConfigFile
	version    uint64
}

func resolveStatePaths() (statePath string, scriptsDir string, dataDir string, connectionsSrc string) {
	dataDir = strings.TrimSpace(os.Getenv("ORBY_DATA_DIR"))
	connectionsSrc = strings.TrimSpace(os.Getenv("CONNECTIONS_FILE"))
	if dataDir != "" {
		statePath = filepath.Join(dataDir, "state.json")
		scriptsDir = filepath.Join(dataDir, "python-scripts")
		if connectionsSrc == "" {
			connectionsSrc = "connections.json"
		}
		return statePath, scriptsDir, dataDir, connectionsSrc
	}
	if connectionsSrc == "" {
		connectionsSrc = "connections.json"
	}
	return connectionsSrc, "", "", connectionsSrc
}

func newJSONStateStore(knownTools map[string]bool) (*jsonStateStore, error) {
	statePath, scriptsDir, dataDir, connectionsSrc := resolveStatePaths()
	if dataDir != "" {
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return nil, fmt.Errorf("create data directory: %w", err)
		}
		if err := os.MkdirAll(scriptsDir, 0o700); err != nil {
			return nil, fmt.Errorf("create scripts directory: %w", err)
		}
	}

	loadTarget := statePath
	seededFromConnections := false
	if dataDir != "" {
		if _, err := os.Stat(statePath); errors.Is(err, os.ErrNotExist) {
			if _, srcErr := os.Stat(connectionsSrc); srcErr == nil {
				loadTarget = connectionsSrc
				seededFromConnections = true
			}
			if err := seedScriptsDirFromCwd(scriptsDir); err != nil {
				return nil, err
			}
		}
	}

	fileConfig, err := loadPresetFile(loadTarget, knownTools)
	if err != nil {
		return nil, err
	}
	if fileConfig.Version == 0 {
		fileConfig.Version = currentStateVersion
	}

	migratedLegacy := migrateLegacyPythonAdmin(&fileConfig)
	bootstrappedEnv, err := bootstrapAdminFromEnv(&fileConfig)
	if err != nil {
		return nil, err
	}

	store := &jsonStateStore{
		statePath:  statePath,
		scriptsDir: scriptsDir,
		knownTools: maps.Clone(knownTools),
		state:      fileConfig,
		version:    1,
	}

	if (dataDir != "" && (seededFromConnections || migratedLegacy)) || bootstrappedEnv {
		if err := store.persistLocked(); err != nil {
			return nil, fmt.Errorf("persist initial state: %w", err)
		}
	}
	return store, nil
}

func seedScriptsDirFromCwd(destDir string) error {
	wd, err := os.Getwd()
	if err != nil {
		return nil
	}
	srcDir := filepath.Join(wd, "python-scripts")
	if filepath.Clean(srcDir) == filepath.Clean(destDir) {
		return nil
	}
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read existing python-scripts: %w", err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".py") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".py")
		if !scriptIDPattern.MatchString(id) {
			continue
		}
		destPath := filepath.Join(destDir, entry.Name())
		if _, err := os.Stat(destPath); err == nil {
			continue
		}
		content, err := os.ReadFile(filepath.Join(srcDir, entry.Name()))
		if err != nil {
			return fmt.Errorf("seed python script %s: %w", entry.Name(), err)
		}
		if err := writeFileAtomic(destPath, content, 0o600); err != nil {
			return fmt.Errorf("seed python script %s: %w", entry.Name(), err)
		}
		if info, err := entry.Info(); err == nil {
			_ = os.Chtimes(destPath, info.ModTime(), info.ModTime())
		}
	}
	return nil
}

func migrateLegacyPythonAdmin(cfg *presetConfigFile) bool {
	if len(cfg.Admins) > 0 {
		return false
	}
	username := strings.TrimSpace(cfg.PythonIDE.Username)
	hash := strings.TrimSpace(cfg.PythonIDE.PasswordHash)
	if username == "" || username == "replace-me" || hash == "" {
		return false
	}
	if _, err := bcrypt.Cost([]byte(hash)); err != nil {
		return false
	}
	now := time.Now().UTC().Format(time.RFC3339)
	id, err := randomHexID(8)
	if err != nil {
		id = "admin-1"
	}
	cfg.Admins = append(cfg.Admins, adminUser{
		ID:           "admin:" + id,
		Username:     username,
		PasswordHash: hash,
		CreatedAt:    now,
		UpdatedAt:    now,
	})
	return true
}

func bootstrapAdminFromEnv(cfg *presetConfigFile) (bool, error) {
	if len(cfg.Admins) > 0 {
		return false, nil
	}
	username := strings.TrimSpace(os.Getenv("ORBY_ADMIN_USER"))
	password := os.Getenv("ORBY_ADMIN_PASSWORD")
	if username == "" || password == "" {
		return false, nil
	}
	admin, err := newAdminUser(username, password)
	if err != nil {
		return false, fmt.Errorf("ORBY_ADMIN_USER / ORBY_ADMIN_PASSWORD: %w", err)
	}
	cfg.Admins = append(cfg.Admins, admin)
	return true, nil
}

func newAdminUser(username, password string) (adminUser, error) {
	username = strings.TrimSpace(username)
	if len(username) < 2 || len(username) > 64 || strings.ContainsAny(username, "\r\n\t") {
		return adminUser{}, fmt.Errorf("%w: username must be 2 to 64 characters", errInvalidAdminInput)
	}
	if len(password) < 6 || len(password) > 128 {
		return adminUser{}, fmt.Errorf("%w: password must be 6 to 128 characters", errInvalidAdminInput)
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return adminUser{}, err
	}
	id, err := randomHexID(8)
	if err != nil {
		return adminUser{}, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	return adminUser{
		ID:           "admin:" + id,
		Username:     username,
		PasswordHash: string(hash),
		CreatedAt:    now,
		UpdatedAt:    now,
	}, nil
}

func randomHexID(bytesLen int) (string, error) {
	buf := make([]byte, bytesLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func cloneStateFile(src presetConfigFile) presetConfigFile {
	out := presetConfigFile{
		Version:   src.Version,
		PythonIDE: src.PythonIDE,
	}
	if len(src.Scripts) > 0 {
		out.Scripts = maps.Clone(src.Scripts)
	}
	if len(src.Admins) > 0 {
		out.Admins = slices.Clone(src.Admins)
	}
	if len(src.Profiles) > 0 {
		out.Profiles = make([]presetProfile, len(src.Profiles))
		for i, profile := range src.Profiles {
			clonedProfile := profile
			if len(profile.Connections) > 0 {
				clonedProfile.Connections = make([]presetConnection, len(profile.Connections))
				for j, conn := range profile.Connections {
					clonedConn := conn
					clonedConn.Fields = maps.Clone(conn.Fields)
					if clonedConn.Fields == nil {
						clonedConn.Fields = map[string]string{}
					}
					clonedProfile.Connections[j] = clonedConn
				}
			}
			out.Profiles[i] = clonedProfile
		}
	}
	return out
}

func (store *jsonStateStore) Version() uint64 {
	store.mu.RLock()
	defer store.mu.RUnlock()
	return store.version
}

func (store *jsonStateStore) Presets() presetConfig {
	store.mu.RLock()
	defer store.mu.RUnlock()
	cloned := cloneStateFile(store.state)
	return presetConfig{Profiles: cloned.Profiles, PythonIDE: cloned.PythonIDE}
}

func (store *jsonStateStore) PublicPythonIDE() pythonIDEPublic {
	store.mu.RLock()
	defer store.mu.RUnlock()
	return pythonIDEPublic{
		Enabled: store.state.PythonIDE.Enabled,
		Path:    store.state.PythonIDE.Path,
	}
}

func (store *jsonStateStore) PythonIDE() pythonIDEConfig {
	store.mu.RLock()
	defer store.mu.RUnlock()
	return store.state.PythonIDE
}

func adminView(admin adminUser) adminUserView {
	return adminUserView{
		ID:                admin.ID,
		Username:          admin.Username,
		MustResetPassword: admin.MustResetPassword,
		CreatedAt:         admin.CreatedAt,
		UpdatedAt:         admin.UpdatedAt,
	}
}

func (store *jsonStateStore) Admins() []adminUserView {
	store.mu.RLock()
	defer store.mu.RUnlock()
	views := make([]adminUserView, 0, len(store.state.Admins))
	for _, admin := range store.state.Admins {
		views = append(views, adminView(admin))
	}
	return views
}

func (store *jsonStateStore) HasAdmins() bool {
	store.mu.RLock()
	defer store.mu.RUnlock()
	return len(store.state.Admins) > 0
}

func (store *jsonStateStore) HasAdminID(id string) bool {
	_, ok := store.AdminPasswordHash(id)
	return ok
}

func (store *jsonStateStore) AdminMustResetPassword(id string) bool {
	store.mu.RLock()
	defer store.mu.RUnlock()
	for _, admin := range store.state.Admins {
		if admin.ID == id {
			return admin.MustResetPassword
		}
	}
	return false
}

func (store *jsonStateStore) AdminPasswordHash(id string) (string, bool) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	for _, admin := range store.state.Admins {
		if admin.ID == id {
			return admin.PasswordHash, true
		}
	}
	return "", false
}

func (store *jsonStateStore) VerifyAdmin(username, password string) (adminUserView, bool) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	usernameHash := sha256.Sum256([]byte(username))
	for _, admin := range store.state.Admins {
		targetHash := sha256.Sum256([]byte(admin.Username))
		userOK := subtle.ConstantTimeCompare(usernameHash[:], targetHash[:]) == 1
		if !userOK {
			continue
		}
		if bcrypt.CompareHashAndPassword([]byte(admin.PasswordHash), []byte(password)) == nil {
			return adminView(admin), true
		}
	}
	return adminUserView{}, false
}

func (store *jsonStateStore) BootstrapAdmin(username, password string) (adminUserView, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.state.Admins) > 0 {
		return adminUserView{}, errSetupAlreadyCompleted
	}
	return store.createAdminLocked(username, password, false)
}

func (store *jsonStateStore) CreateAdmin(username, password string) (adminUserView, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	return store.createAdminLocked(username, password, true)
}

func (store *jsonStateStore) createAdminLocked(username, password string, mustReset bool) (adminUserView, error) {
	admin, err := newAdminUser(username, password)
	if err != nil {
		return adminUserView{}, err
	}
	admin.MustResetPassword = mustReset
	next := cloneStateFile(store.state)
	next.Version = currentStateVersion
	next.Admins = append(next.Admins, admin)
	if err := store.commitLocked(next); err != nil {
		return adminUserView{}, err
	}
	return adminView(admin), nil
}

func (store *jsonStateStore) UpdateAdminPassword(id, newPassword string, mustReset bool) error {
	if len(newPassword) < 6 || len(newPassword) > 128 {
		return fmt.Errorf("%w: password must be 6 to 128 characters", errInvalidAdminInput)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	next := cloneStateFile(store.state)
	targetIdx := -1
	for i := range next.Admins {
		if next.Admins[i].ID == id {
			targetIdx = i
			break
		}
	}
	if targetIdx < 0 {
		return errAdminNotFound
	}
	if !mustReset && next.Admins[targetIdx].MustResetPassword && bcrypt.CompareHashAndPassword([]byte(next.Admins[targetIdx].PasswordHash), []byte(newPassword)) == nil {
		return errSameTemporaryPassword
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(newPassword), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	next.Admins[targetIdx].PasswordHash = string(hash)
	next.Admins[targetIdx].MustResetPassword = mustReset
	next.Admins[targetIdx].UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	return store.commitLocked(next)
}

func (store *jsonStateStore) DeleteAdmin(id string) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.state.Admins) <= 1 {
		for _, a := range store.state.Admins {
			if a.ID == id {
				return errLastAdmin
			}
		}
		return errAdminNotFound
	}
	next := cloneStateFile(store.state)
	filtered := make([]adminUser, 0, len(next.Admins))
	found := false
	for _, a := range next.Admins {
		if a.ID == id {
			found = true
			continue
		}
		filtered = append(filtered, a)
	}
	if !found {
		return errAdminNotFound
	}
	next.Admins = filtered
	return store.commitLocked(next)
}

func sanitizeSlug(raw string) string {
	slug := strings.ToLower(strings.TrimSpace(raw))
	slug = slugNonAlnum.ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-_")
	if len(slug) > 48 {
		slug = slug[:48]
	}
	return slug
}

func (store *jsonStateStore) UpsertProfile(id, label string) (presetProfile, error) {
	label = strings.TrimSpace(label)
	id = sanitizeSlug(id)
	if id == "" && label != "" {
		id = sanitizeSlug(label)
	}
	if id == "" || label == "" {
		return presetProfile{}, fmt.Errorf("profile id and label are required")
	}
	if id == "saved" {
		return presetProfile{}, fmt.Errorf(`profile id "saved" is reserved`)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	next := cloneStateFile(store.state)
	var saved presetProfile
	updated := false
	for i := range next.Profiles {
		if next.Profiles[i].ID == id {
			next.Profiles[i].Label = label
			saved = next.Profiles[i]
			updated = true
			break
		}
	}
	if !updated {
		saved = presetProfile{ID: id, Label: label}
		next.Profiles = append(next.Profiles, saved)
	}
	if err := store.commitLocked(next); err != nil {
		return presetProfile{}, err
	}
	return saved, nil
}

func (store *jsonStateStore) DeleteProfile(id string, cascade bool) ([]presetConnection, error) {
	id = strings.TrimSpace(id)
	store.mu.Lock()
	defer store.mu.Unlock()
	next := cloneStateFile(store.state)
	filtered := make([]presetProfile, 0, len(next.Profiles))
	var removed []presetConnection
	found := false
	for _, profile := range next.Profiles {
		if profile.ID == id {
			found = true
			if len(profile.Connections) > 0 && !cascade {
				return nil, errProfileNotEmpty
			}
			removed = slices.Clone(profile.Connections)
			continue
		}
		filtered = append(filtered, profile)
	}
	if !found {
		return nil, errProfileNotFound
	}
	next.Profiles = filtered
	if err := store.commitLocked(next); err != nil {
		return nil, err
	}
	return removed, nil
}

func (store *jsonStateStore) UpsertConnection(profileID string, conn presetConnection, createOnly bool) (presetConnection, *presetConnection, error) {
	profileID = strings.TrimSpace(profileID)
	conn.Name = strings.TrimSpace(conn.Name)
	conn.ID = strings.TrimSpace(conn.ID)
	autoID := conn.ID == ""
	if autoID && conn.Name != "" {
		slug := sanitizeSlug(conn.Name)
		if slug != "" {
			conn.ID = "preset:" + slug
		}
	}
	if conn.ID != "" && !strings.HasPrefix(conn.ID, "preset:") {
		conn.ID = "preset:" + strings.TrimPrefix(conn.ID, "preset:")
	}
	conn.Profile = profileID
	conn.Preset = true
	if conn.Fields == nil {
		conn.Fields = map[string]string{}
	}

	store.mu.Lock()
	defer store.mu.Unlock()
	next := cloneStateFile(store.state)
	targetIdx := -1
	for i := range next.Profiles {
		if next.Profiles[i].ID == profileID {
			targetIdx = i
			break
		}
	}
	if targetIdx == -1 {
		return presetConnection{}, nil, errProfileNotFound
	}

	var previous *presetConnection
	for i := range next.Profiles {
		filtered := make([]presetConnection, 0, len(next.Profiles[i].Connections))
		for _, existing := range next.Profiles[i].Connections {
			if existing.ID == conn.ID {
				if createOnly || autoID {
					return presetConnection{}, nil, fmt.Errorf("%w (%s)", errDuplicateConnectionID, conn.ID)
				}
				copyPrev := existing
				previous = &copyPrev
				continue
			}
			filtered = append(filtered, existing)
		}
		next.Profiles[i].Connections = filtered
	}
	next.Profiles[targetIdx].Connections = append(next.Profiles[targetIdx].Connections, conn)

	if err := store.commitLocked(next); err != nil {
		return presetConnection{}, nil, err
	}
	for _, c := range store.state.Profiles[targetIdx].Connections {
		if c.ID == conn.ID {
			return c, previous, nil
		}
	}
	return conn, previous, nil
}

func (store *jsonStateStore) DeleteConnection(id string) (presetConnection, error) {
	id = strings.TrimSpace(id)
	store.mu.Lock()
	defer store.mu.Unlock()
	next := cloneStateFile(store.state)
	var removed presetConnection
	found := false
	for i := range next.Profiles {
		filtered := make([]presetConnection, 0, len(next.Profiles[i].Connections))
		for _, existing := range next.Profiles[i].Connections {
			if existing.ID == id {
				removed = existing
				found = true
				continue
			}
			filtered = append(filtered, existing)
		}
		next.Profiles[i].Connections = filtered
	}
	if !found {
		return presetConnection{}, errConnectionNotFound
	}
	if err := store.commitLocked(next); err != nil {
		return presetConnection{}, err
	}
	return removed, nil
}

func (store *jsonStateStore) UpdatePythonIDE(enabled bool, path string) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	next := cloneStateFile(store.state)
	next.PythonIDE.Enabled = enabled
	trimmed := strings.TrimSpace(path)
	if trimmed != "" {
		next.PythonIDE.Path = trimmed
	}
	return store.commitLocked(next)
}

func (store *jsonStateStore) ScriptsDir() (string, error) {
	if store.scriptsDir != "" {
		if err := os.MkdirAll(store.scriptsDir, 0o700); err != nil {
			return "", err
		}
		return store.scriptsDir, nil
	}
	wd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(wd, "python-scripts")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func (store *jsonStateStore) ListScripts() ([]scriptMeta, error) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	dir, err := store.ScriptsDir()
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	items := make([]scriptMeta, 0)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".py") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".py")
		if !scriptIDPattern.MatchString(id) {
			continue
		}
		var updated, size int64
		if info, infoErr := entry.Info(); infoErr == nil {
			updated = info.ModTime().UnixMilli()
			size = info.Size()
		}
		meta := store.state.Scripts[id]
		items = append(items, scriptMeta{
			ID:          id,
			Name:        id,
			Updated:     updated,
			Size:        size,
			Description: readScriptHeaderDescription(filepath.Join(dir, entry.Name())),
			SavedBy:     meta.SavedBy,
			UpdatedBy:   meta.UpdatedBy,
		})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
	return items, nil
}

func (store *jsonStateStore) ScriptAudit(id string) scriptAuditMeta {
	store.mu.RLock()
	defer store.mu.RUnlock()
	return store.state.Scripts[id]
}

func (store *jsonStateStore) SaveScript(name, source string) (string, error) {
	return store.SaveScriptBy(name, source, "")
}

func (store *jsonStateStore) SaveScriptBy(name, source, actor string) (string, error) {
	id := scriptSlug(name)
	if !scriptIDPattern.MatchString(id) || strings.TrimSpace(source) == "" {
		return "", fmt.Errorf("a valid script name and non-empty source are required")
	}
	if len(source) > maxPythonSourceBytes {
		return "", fmt.Errorf("script exceeds maximum size")
	}
	actor = strings.TrimSpace(actor)
	store.mu.Lock()
	defer store.mu.Unlock()
	dir, err := store.ScriptsDir()
	if err != nil {
		return "", err
	}
	destPath := filepath.Join(dir, id+".py")
	_, fileExistsErr := os.Stat(destPath)
	fileExisted := fileExistsErr == nil
	existingMeta, hasMeta := store.state.Scripts[id]
	if err := writeFileAtomic(destPath, []byte(source), 0o600); err != nil {
		return "", err
	}
	if actor != "" {
		next := cloneStateFile(store.state)
		if next.Scripts == nil {
			next.Scripts = map[string]scriptAuditMeta{}
		}
		if !fileExisted && !hasMeta {
			next.Scripts[id] = scriptAuditMeta{SavedBy: actor}
		} else {
			next.Scripts[id] = scriptAuditMeta{
				SavedBy:   existingMeta.SavedBy,
				UpdatedBy: actor,
			}
		}
		if err := store.commitLocked(next); err != nil {
			return "", err
		}
	}
	return id, nil
}

func (store *jsonStateStore) DeleteScript(id string) error {
	if !scriptIDPattern.MatchString(id) {
		return fmt.Errorf("invalid script id")
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	dir, err := store.ScriptsDir()
	if err != nil {
		return err
	}
	if err := os.Remove(filepath.Join(dir, id+".py")); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("script not found")
		}
		return err
	}
	if _, hasMeta := store.state.Scripts[id]; hasMeta {
		next := cloneStateFile(store.state)
		delete(next.Scripts, id)
		if err := store.commitLocked(next); err != nil {
			return err
		}
	}
	return nil
}

func (store *jsonStateStore) commitLocked(next presetConfigFile) error {
	if next.Version == 0 {
		next.Version = currentStateVersion
	}
	if err := validateStateFile(&next, store.knownTools); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if err := writeFileAtomic(store.statePath, encoded, 0o600); err != nil {
		return err
	}
	store.state = next
	store.version++
	return nil
}

func (store *jsonStateStore) persistLocked() error {
	next := cloneStateFile(store.state)
	return store.commitLocked(next)
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(mode); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

type scriptFile struct {
	name    string
	id      string
	content []byte
	modTime time.Time
}

func (store *jsonStateStore) readScriptsLocked() ([]scriptFile, error) {
	dir, err := store.ScriptsDir()
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var scripts []scriptFile
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".py") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".py")
		if !scriptIDPattern.MatchString(id) {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return nil, err
		}
		modTime := time.Now().UTC()
		if info, infoErr := entry.Info(); infoErr == nil {
			modTime = info.ModTime().UTC()
		}
		scripts = append(scripts, scriptFile{
			name:    entry.Name(),
			id:      id,
			content: data,
			modTime: modTime,
		})
	}
	sort.Slice(scripts, func(i, j int) bool { return scripts[i].name < scripts[j].name })
	return scripts, nil
}

func (store *jsonStateStore) ExportBackup(passphrase string, w io.Writer) error {
	store.mu.RLock()
	stateCopy := cloneStateFile(store.state)
	scripts, err := store.readScriptsLocked()
	store.mu.RUnlock()
	if err != nil {
		return fmt.Errorf("read scripts for backup: %w", err)
	}
	if stateCopy.Version == 0 {
		stateCopy.Version = currentStateVersion
	}
	stateJSON, err := json.MarshalIndent(stateCopy, "", "  ")
	if err != nil {
		return err
	}
	stateJSON = append(stateJSON, '\n')

	connCount := 0
	for _, profile := range stateCopy.Profiles {
		connCount += len(profile.Connections)
	}
	checksums := map[string]string{
		"state.json": sha256Hex(stateJSON),
	}
	scriptNames := make([]string, 0, len(scripts))
	for _, script := range scripts {
		entryPath := "python-scripts/" + script.name
		checksums[entryPath] = sha256Hex(script.content)
		scriptNames = append(scriptNames, script.id)
	}

	manifest := backupManifest{
		FormatVersion: backupFormatVersion,
		CreatedAt:     time.Now().UTC().Format(time.RFC3339),
		AdminCount:    len(stateCopy.Admins),
		ProfileCount:  len(stateCopy.Profiles),
		ConnCount:     connCount,
		ScriptCount:   len(scripts),
		Scripts:       scriptNames,
		Checksums:     checksums,
	}
	manifestJSON, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	manifestJSON = append(manifestJSON, '\n')

	var archive bytes.Buffer
	gz := gzip.NewWriter(&archive)
	tw := tar.NewWriter(gz)
	now := time.Now().UTC()

	if err := writeTarEntry(tw, "manifest.json", manifestJSON, now); err != nil {
		return err
	}
	if err := writeTarEntry(tw, "state.json", stateJSON, now); err != nil {
		return err
	}
	for _, script := range scripts {
		if err := writeTarEntry(tw, "python-scripts/"+script.name, script.content, script.modTime); err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}

	payload := archive.Bytes()
	if passphrase != "" {
		payload, err = encryptBackupPayload(payload, passphrase)
		if err != nil {
			return err
		}
	}
	_, err = w.Write(payload)
	return err
}

func writeTarEntry(tw *tar.Writer, name string, data []byte, modTime time.Time) error {
	header := &tar.Header{
		Name:    name,
		Mode:    0o600,
		Size:    int64(len(data)),
		ModTime: modTime,
	}
	if err := tw.WriteHeader(header); err != nil {
		return err
	}
	_, err := tw.Write(data)
	return err
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func encryptBackupPayload(plaintext []byte, passphrase string) ([]byte, error) {
	salt := make([]byte, backupSaltBytes)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	key, err := scrypt.Key([]byte(passphrase), salt, 32768, 8, 1, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, backupNonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	sealed := gcm.Seal(nil, nonce, plaintext, []byte(backupEncryptionMagic))
	out := make([]byte, 0, len(backupEncryptionMagic)+len(salt)+len(nonce)+len(sealed))
	out = append(out, backupEncryptionMagic...)
	out = append(out, salt...)
	out = append(out, nonce...)
	out = append(out, sealed...)
	return out, nil
}

func decryptBackupPayload(data []byte, passphrase string) ([]byte, bool, error) {
	if !bytes.HasPrefix(data, []byte(backupEncryptionMagic)) {
		return data, false, nil
	}
	if passphrase == "" {
		return nil, true, errBackupPassphraseRequired
	}
	headerLen := len(backupEncryptionMagic) + backupSaltBytes + backupNonceBytes
	if len(data) <= headerLen {
		return nil, true, fmt.Errorf("backup file is truncated")
	}
	salt := data[len(backupEncryptionMagic) : len(backupEncryptionMagic)+backupSaltBytes]
	nonce := data[len(backupEncryptionMagic)+backupSaltBytes : headerLen]
	ciphertext := data[headerLen:]

	key, err := scrypt.Key([]byte(passphrase), salt, 32768, 8, 1, 32)
	if err != nil {
		return nil, true, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, true, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, true, err
	}
	plain, err := gcm.Open(nil, nonce, ciphertext, []byte(backupEncryptionMagic))
	if err != nil {
		return nil, true, errBackupInvalidPassphrase
	}
	return plain, true, nil
}

type parsedBackup struct {
	summary backupSummary
	state   presetConfigFile
	scripts []scriptFile
}

func (store *jsonStateStore) parseBackup(data []byte, passphrase string) (parsedBackup, error) {
	if len(data) == 0 {
		return parsedBackup{}, fmt.Errorf("backup payload is empty")
	}
	if len(data) > maxBackupUploadBytes {
		return parsedBackup{}, fmt.Errorf("backup exceeds maximum allowed size")
	}
	archiveBytes, encrypted, err := decryptBackupPayload(data, passphrase)
	if err != nil {
		return parsedBackup{}, err
	}

	gz, err := gzip.NewReader(bytes.NewReader(archiveBytes))
	if err != nil {
		return parsedBackup{}, fmt.Errorf("invalid backup archive: %w", err)
	}
	defer gz.Close()

	limited := io.LimitReader(gz, maxBackupUnpackedBytes+1)
	tr := tar.NewReader(limited)

	var totalBytes int64
	var stateBytes []byte
	var manifestBytes []byte
	var scripts []scriptFile
	seenEntries := map[string]bool{}

	for {
		header, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return parsedBackup{}, fmt.Errorf("read backup entry: %w", err)
		}
		if header.Typeflag == tar.TypeDir {
			continue
		}
		if header.Typeflag != tar.TypeReg {
			return parsedBackup{}, fmt.Errorf("backup contains unsupported file type for %q", header.Name)
		}
		cleanName := filepath.ToSlash(filepath.Clean(header.Name))
		if cleanName == "." || strings.HasPrefix(cleanName, "/") || strings.HasPrefix(cleanName, "../") || strings.Contains(cleanName, "/../") {
			return parsedBackup{}, fmt.Errorf("invalid backup path %q", header.Name)
		}
		if seenEntries[cleanName] {
			return parsedBackup{}, fmt.Errorf("duplicate backup entry %q", cleanName)
		}
		seenEntries[cleanName] = true
		if header.Size < 0 || header.Size > maxBackupUnpackedBytes {
			return parsedBackup{}, fmt.Errorf("backup entry %q exceeds size limit", cleanName)
		}
		totalBytes += header.Size
		if totalBytes > maxBackupUnpackedBytes {
			return parsedBackup{}, fmt.Errorf("uncompressed backup exceeds size limit")
		}
		content, err := io.ReadAll(io.LimitReader(tr, header.Size+1))
		if err != nil {
			return parsedBackup{}, fmt.Errorf("read %q: %w", cleanName, err)
		}
		if int64(len(content)) != header.Size {
			return parsedBackup{}, fmt.Errorf("truncated backup entry %q", cleanName)
		}

		switch {
		case cleanName == "manifest.json":
			manifestBytes = content
		case cleanName == "state.json":
			stateBytes = content
		case strings.HasPrefix(cleanName, "python-scripts/"):
			fileName := strings.TrimPrefix(cleanName, "python-scripts/")
			if strings.Contains(fileName, "/") || !strings.HasSuffix(fileName, ".py") {
				return parsedBackup{}, fmt.Errorf("invalid script path %q in backup", cleanName)
			}
			id := strings.TrimSuffix(fileName, ".py")
			if !scriptIDPattern.MatchString(id) {
				return parsedBackup{}, fmt.Errorf("invalid script id %q in backup", id)
			}
			if len(content) > maxBackupScriptEntryBytes {
				return parsedBackup{}, fmt.Errorf("script %q exceeds max size", fileName)
			}
			scripts = append(scripts, scriptFile{
				name:    fileName,
				id:      id,
				content: content,
				modTime: header.ModTime.UTC(),
			})
		default:
			return parsedBackup{}, fmt.Errorf("unexpected backup entry %q", cleanName)
		}
	}

	if len(stateBytes) == 0 {
		return parsedBackup{}, fmt.Errorf("backup is missing state.json")
	}

	var manifest backupManifest
	if len(manifestBytes) > 0 {
		if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
			return parsedBackup{}, fmt.Errorf("invalid backup manifest: %w", err)
		}
		if manifest.FormatVersion != backupFormatVersion {
			return parsedBackup{}, fmt.Errorf("unsupported backup format version %d", manifest.FormatVersion)
		}
		if expected, ok := manifest.Checksums["state.json"]; ok && expected != sha256Hex(stateBytes) {
			return parsedBackup{}, fmt.Errorf("backup checksum mismatch for state.json")
		}
		for _, script := range scripts {
			key := "python-scripts/" + script.name
			if expected, ok := manifest.Checksums[key]; ok && expected != sha256Hex(script.content) {
				return parsedBackup{}, fmt.Errorf("backup checksum mismatch for %s", key)
			}
		}
	}

	var parsedState presetConfigFile
	dec := json.NewDecoder(bytes.NewReader(stateBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&parsedState); err != nil {
		return parsedBackup{}, fmt.Errorf("invalid state.json in backup: %w", err)
	}
	if parsedState.Version == 0 {
		parsedState.Version = currentStateVersion
	}
	if err := validateStateFile(&parsedState, store.knownTools); err != nil {
		return parsedBackup{}, fmt.Errorf("invalid configuration in backup: %w", err)
	}

	sort.Slice(scripts, func(i, j int) bool { return scripts[i].name < scripts[j].name })
	scriptIDs := make([]string, 0, len(scripts))
	for _, script := range scripts {
		scriptIDs = append(scriptIDs, script.id)
	}
	connCount := 0
	for _, profile := range parsedState.Profiles {
		connCount += len(profile.Connections)
	}
	return parsedBackup{
		summary: backupSummary{
			Encrypted:    encrypted,
			CreatedAt:    manifest.CreatedAt,
			AdminCount:   len(parsedState.Admins),
			ProfileCount: len(parsedState.Profiles),
			ConnCount:    connCount,
			ScriptCount:  len(scripts),
			Scripts:      scriptIDs,
		},
		state:   parsedState,
		scripts: scripts,
	}, nil
}

func (store *jsonStateStore) InspectBackup(data []byte, passphrase string) (backupSummary, error) {
	parsed, err := store.parseBackup(data, passphrase)
	if err != nil {
		return backupSummary{}, err
	}
	return parsed.summary, nil
}

func (store *jsonStateStore) RestoreBackup(data []byte, passphrase string) (backupSummary, []presetConnection, error) {
	parsed, err := store.parseBackup(data, passphrase)
	if err != nil {
		return backupSummary{}, nil, err
	}

	store.mu.Lock()
	defer store.mu.Unlock()

	scriptsDir, err := store.ScriptsDir()
	if err != nil {
		return backupSummary{}, nil, fmt.Errorf("open scripts directory: %w", err)
	}

	prevScripts, _ := store.readScriptsLocked()
	var oldConnections []presetConnection
	for _, profile := range store.state.Profiles {
		oldConnections = append(oldConnections, profile.Connections...)
	}

	rollbackScripts := func() {
		prevByName := make(map[string]scriptFile, len(prevScripts))
		for _, s := range prevScripts {
			prevByName[s.name] = s
			dest := filepath.Join(scriptsDir, s.name)
			_ = writeFileAtomic(dest, s.content, 0o600)
			if !s.modTime.IsZero() {
				_ = os.Chtimes(dest, s.modTime, s.modTime)
			}
		}
		for _, s := range parsed.scripts {
			if _, existed := prevByName[s.name]; !existed {
				_ = os.Remove(filepath.Join(scriptsDir, s.name))
			}
		}
	}

	restoredNames := make(map[string]bool, len(parsed.scripts))
	for _, script := range parsed.scripts {
		restoredNames[script.name] = true
		dest := filepath.Join(scriptsDir, script.name)
		if err := writeFileAtomic(dest, script.content, 0o600); err != nil {
			rollbackScripts()
			return backupSummary{}, nil, fmt.Errorf("restore script %s: %w", script.name, err)
		}
		if !script.modTime.IsZero() {
			_ = os.Chtimes(dest, script.modTime, script.modTime)
		}
	}

	if err := store.commitLocked(parsed.state); err != nil {
		rollbackScripts()
		return backupSummary{}, nil, err
	}

	if entries, err := os.ReadDir(scriptsDir); err == nil {
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".py") {
				continue
			}
			id := strings.TrimSuffix(entry.Name(), ".py")
			if scriptIDPattern.MatchString(id) && !restoredNames[entry.Name()] {
				_ = os.Remove(filepath.Join(scriptsDir, entry.Name()))
			}
		}
	}

	return parsed.summary, oldConnections, nil
}
