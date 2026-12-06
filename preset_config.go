package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"golang.org/x/crypto/bcrypt"
)

type presetConfig struct {
	Profiles  []presetProfile `json:"profiles"`
	PythonIDE pythonIDEConfig `json:"-"`
}

// pythonIDEConfig is deliberately excluded from JSON marshaling. The index
// handler sends presetConfig to every browser, so including credentials here
// without json:"-" would disclose the IDE password to unauthenticated users.
type pythonIDEConfig struct {
	Enabled      bool   `json:"enabled"`
	Path         string `json:"path"`
	Username     string `json:"username"`
	PasswordHash string `json:"passwordHash"`
}

type pythonIDEPublic struct {
	Enabled bool   `json:"enabled"`
	Path    string `json:"path"`
}

func (config presetConfig) publicPythonIDE() pythonIDEPublic {
	return pythonIDEPublic{Enabled: config.PythonIDE.Enabled, Path: config.PythonIDE.Path}
}

type adminUser struct {
	ID                string `json:"id"`
	Username          string `json:"username"`
	PasswordHash      string `json:"passwordHash"`
	MustResetPassword bool   `json:"mustResetPassword,omitempty"`
	CreatedAt         string `json:"createdAt,omitempty"`
	UpdatedAt         string `json:"updatedAt,omitempty"`
}

type adminUserView struct {
	ID                string `json:"id"`
	Username          string `json:"username"`
	MustResetPassword bool   `json:"mustResetPassword,omitempty"`
	CreatedAt         string `json:"createdAt,omitempty"`
	UpdatedAt         string `json:"updatedAt,omitempty"`
}

type scriptAuditMeta struct {
	SavedBy   string `json:"savedBy,omitempty"`
	UpdatedBy string `json:"updatedBy,omitempty"`
}

type presetConfigFile struct {
	Version   int                        `json:"version,omitempty"`
	Admins    []adminUser                `json:"admins,omitempty"`
	Profiles  []presetProfile            `json:"profiles"`
	PythonIDE pythonIDEConfig            `json:"pythonIde"`
	Scripts   map[string]scriptAuditMeta `json:"scripts,omitempty"`
}

type presetProfile struct {
	ID          string             `json:"id"`
	Label       string             `json:"label"`
	Connections []presetConnection `json:"connections,omitempty"`
}

type presetConnection struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Tool string `json:"tool"`
	// Environment is "prod" (default; read-only) or "stage" (writes
	// permitted). It is the server's own authority on this connection: the
	// browser cannot override it by forging a form field on /query.
	Environment string            `json:"environment"`
	Profile     string            `json:"profile"`
	Host        string            `json:"host"`
	Port        string            `json:"port"`
	Mode        string            `json:"mode"`
	Fields      map[string]string `json:"fields"`
	Preset      bool              `json:"preset"`
}

// connectionByID returns the preset connection with the given id, if any.
func (config presetConfig) connectionByID(id string) (presetConnection, bool) {
	for _, profile := range config.Profiles {
		for _, connection := range profile.Connections {
			if connection.ID == id {
				return connection, true
			}
		}
	}
	return presetConnection{}, false
}

func loadPresetFile(path string, knownTools map[string]bool) (presetConfigFile, error) {
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return presetConfigFile{}, nil
		}
		return presetConfigFile{}, fmt.Errorf("load preset connections: %w", err)
	}
	defer file.Close()

	var fileConfig presetConfigFile
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&fileConfig); err != nil {
		if errors.Is(err, io.EOF) {
			return presetConfigFile{}, nil
		}
		return presetConfigFile{}, fmt.Errorf("load preset connections: %w", err)
	}
	if err := validateStateFile(&fileConfig, knownTools); err != nil {
		return presetConfigFile{}, fmt.Errorf("load preset connections: %w", err)
	}
	return fileConfig, nil
}

func loadPresetConfig(path string, knownTools map[string]bool) (presetConfig, error) {
	fileConfig, err := loadPresetFile(path, knownTools)
	if err != nil {
		return presetConfig{}, err
	}
	return presetConfig{Profiles: fileConfig.Profiles, PythonIDE: fileConfig.PythonIDE}, nil
}

func validateStateFile(fileConfig *presetConfigFile, knownTools map[string]bool) error {
	if err := validateAdminUsers(fileConfig.Admins); err != nil {
		return err
	}
	config := presetConfig{Profiles: fileConfig.Profiles, PythonIDE: fileConfig.PythonIDE}
	if err := validatePresetConfigWithAdmins(&config, knownTools, len(fileConfig.Admins) > 0); err != nil {
		return err
	}
	fileConfig.Profiles = config.Profiles
	fileConfig.PythonIDE = config.PythonIDE
	for id, meta := range fileConfig.Scripts {
		cleanID := strings.TrimSpace(id)
		if !scriptIDPattern.MatchString(cleanID) {
			return fmt.Errorf("invalid script audit id %q", id)
		}
		meta.SavedBy = strings.TrimSpace(meta.SavedBy)
		meta.UpdatedBy = strings.TrimSpace(meta.UpdatedBy)
		if meta.SavedBy == "" && meta.UpdatedBy == "" {
			delete(fileConfig.Scripts, id)
		} else {
			fileConfig.Scripts[cleanID] = meta
		}
	}
	return nil
}

func validateAdminUsers(admins []adminUser) error {
	ids := map[string]bool{}
	usernames := map[string]bool{}
	for index := range admins {
		admin := &admins[index]
		admin.ID = strings.TrimSpace(admin.ID)
		admin.Username = strings.TrimSpace(admin.Username)
		if admin.ID == "" || admin.Username == "" {
			return fmt.Errorf("admin id and username are required")
		}
		if ids[admin.ID] {
			return fmt.Errorf("duplicate admin id %q", admin.ID)
		}
		if usernames[admin.Username] {
			return fmt.Errorf("duplicate admin username %q", admin.Username)
		}
		if _, err := bcrypt.Cost([]byte(admin.PasswordHash)); err != nil {
			return fmt.Errorf("admin %q passwordHash must be a valid bcrypt hash", admin.Username)
		}
		ids[admin.ID] = true
		usernames[admin.Username] = true
	}
	return nil
}

func validatePresetConfig(config *presetConfig, knownTools map[string]bool) error {
	return validatePresetConfigWithAdmins(config, knownTools, false)
}

func validatePresetConfigWithAdmins(config *presetConfig, knownTools map[string]bool, hasAdmins bool) error {
	if err := validatePythonIDEConfigWithAdmins(&config.PythonIDE, hasAdmins); err != nil {
		return err
	}
	profileIDs := map[string]bool{}
	connectionIDs := map[string]bool{}
	connectionNames := map[string]bool{}
	for profileIndex := range config.Profiles {
		profile := &config.Profiles[profileIndex]
		profile.ID, profile.Label = strings.TrimSpace(profile.ID), strings.TrimSpace(profile.Label)
		if profile.ID == "" || profile.Label == "" {
			return fmt.Errorf("profile id and label are required")
		}
		if profile.ID == "saved" {
			return fmt.Errorf("profile id \"saved\" is reserved")
		}
		if profileIDs[profile.ID] {
			return fmt.Errorf("duplicate profile id %q", profile.ID)
		}
		profileIDs[profile.ID] = true

		for connectionIndex := range profile.Connections {
			connection := &profile.Connections[connectionIndex]
			connection.ID = strings.TrimSpace(connection.ID)
			connection.Name = strings.TrimSpace(connection.Name)
			connection.Tool = strings.TrimSpace(connection.Tool)
			connection.Host = strings.TrimSpace(connection.Host)
			connection.Port = strings.TrimSpace(connection.Port)
			connection.Mode = strings.TrimSpace(connection.Mode)
			if connection.ID == "" || connection.Name == "" || connection.Tool == "" || connection.Host == "" {
				return fmt.Errorf("profile %q has a connection with missing required fields", profile.ID)
			}
			if !strings.HasPrefix(connection.ID, "preset:") {
				return fmt.Errorf("connection id %q must start with \"preset:\"", connection.ID)
			}
			if connectionIDs[connection.ID] {
				return fmt.Errorf("duplicate connection id %q", connection.ID)
			}
			if connectionNames[connection.Name] {
				return fmt.Errorf("duplicate connection name %q", connection.Name)
			}
			if !knownTools[connection.Tool] {
				return fmt.Errorf("connection %q uses unknown tool %q", connection.Name, connection.Tool)
			}
			if connection.Mode != "single" && connection.Mode != "cluster" {
				return fmt.Errorf("connection %q has invalid mode %q", connection.Name, connection.Mode)
			}
			connection.Environment = strings.ToLower(strings.TrimSpace(connection.Environment))
			if connection.Environment == "" {
				connection.Environment = "prod"
			}
			if connection.Environment != "prod" && connection.Environment != "stage" {
				return fmt.Errorf("connection %q has invalid environment %q", connection.Name, connection.Environment)
			}
			port, err := strconv.Atoi(connection.Port)
			if err != nil || port < 1 || port > 65535 {
				return fmt.Errorf("connection %q has invalid port %q", connection.Name, connection.Port)
			}
			if connection.Fields == nil {
				connection.Fields = map[string]string{}
			}
			connection.Profile, connection.Preset = profile.ID, true
			connectionIDs[connection.ID], connectionNames[connection.Name] = true, true
		}
	}
	return nil
}

func validatePythonIDEConfigWithAdmins(config *pythonIDEConfig, hasAdmins bool) error {
	if !config.Enabled {
		return nil
	}
	config.Path = strings.TrimSpace(config.Path)
	config.Username = strings.TrimSpace(config.Username)
	if config.Path == "" {
		config.Path = "/_orby/python"
	}
	if !strings.HasPrefix(config.Path, "/") || strings.ContainsAny(config.Path, "?#") || config.Path == "/" {
		return fmt.Errorf("python IDE path must be an absolute HTTP path")
	}
	reserved := map[string]bool{
		"/query": true, "/connect": true, "/disconnect": true,
		"/connection-status": true, "/plugin-options": true, "/bootstrap": true,
		"/events": true, "/admin": true,
	}
	if reserved[config.Path] || strings.HasPrefix(config.Path, "/static/") || strings.HasPrefix(config.Path, "/admin/") || strings.HasPrefix(config.Path, "/experimental") {
		return fmt.Errorf("python IDE path %q conflicts with an existing route", config.Path)
	}
	if config.Username == "" && config.PasswordHash == "" {
		return nil
	}
	if config.Username == "" || config.PasswordHash == "" {
		return fmt.Errorf("python IDE username and passwordHash must both be set when configuring legacy credentials")
	}
	if _, err := bcrypt.Cost([]byte(config.PasswordHash)); err != nil {
		return fmt.Errorf("python IDE passwordHash must be a valid bcrypt hash")
	}
	return nil
}
