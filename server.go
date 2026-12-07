package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	pluginapi "orby/plugins"
	aerospikeplugin "orby/plugins/aerospike"
	redisplugin "orby/plugins/redis"
)

type server struct {
	pageTemplate  *template.Template
	blockTemplate *template.Template
	staticHandler http.Handler
	plugins       map[string]pluginapi.Plugin
	presets       presetConfig
	store         *jsonStateStore
	runLogs       *scriptRunLogStore
	connections   *connectionPool
	sessions      adminSessionStore
	broadcaster   *stateBroadcaster
}

func newServer() (*server, error) {
	pageTemplate, blockTemplate, err := loadTemplates()
	if err != nil {
		return nil, err
	}
	registry := map[string]pluginapi.Plugin{}
	for _, plugin := range []pluginapi.Plugin{aerospikeplugin.New(), redisplugin.New()} {
		registry[plugin.Metadata().Name] = plugin
	}
	knownTools := make(map[string]bool, len(registry))
	for name := range registry {
		knownTools[name] = true
	}
	store, err := newJSONStateStore(knownTools)
	if err != nil {
		return nil, err
	}
	dataDir := strings.TrimSpace(os.Getenv("ORBY_DATA_DIR"))
	sessionsPath := ""
	if dataDir != "" {
		sessionsPath = filepath.Join(dataDir, "sessions.json")
	}
	app := &server{
		pageTemplate: pageTemplate, blockTemplate: blockTemplate,
		staticHandler: staticHandler,
		plugins:       registry, store: store,
		runLogs:     newScriptRunLogStore(dataDir),
		connections: newConnectionPool(10 * time.Minute),
		broadcaster: newStateBroadcaster(),
	}
	app.sessions.init(sessionsPath)
	return app, nil
}

func (server *server) currentPresets() presetConfig {
	if server.store != nil {
		return server.store.Presets()
	}
	return server.presets
}

func (server *server) currentPythonIDE() pythonIDEConfig {
	if server.store != nil {
		return server.store.PythonIDE()
	}
	return server.presets.PythonIDE
}

func (server *server) stateVersion() uint64 {
	if server.store != nil {
		return server.store.Version()
	}
	return 1
}

func (server *server) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	if !requestOriginAllowed(request) {
		http.Error(writer, "cross-site request rejected", http.StatusForbidden)
		return
	}
	pythonIDE := server.currentPythonIDE()
	switch {
	case request.URL.Path == "/admin" || strings.HasPrefix(request.URL.Path, "/admin/"):
		server.adminHandler(writer, request)
	case request.URL.Path == "/events":
		server.eventsStream(writer, request)
	case request.URL.Path == "/runner" || strings.HasPrefix(request.URL.Path, "/runner/"):
		server.runnerHandler(writer, request)
	case pythonIDE.Enabled && (request.URL.Path == pythonIDE.Path || strings.HasPrefix(request.URL.Path, pythonIDE.Path+"/")):
		server.pythonIDE(writer, request)
	case request.URL.Path == "/":
		server.index(writer, request)
	case request.URL.Path == "/experimental" || strings.HasPrefix(request.URL.Path, "/experimental/"):
		server.experimental(writer, request)
	case request.URL.Path == "/bootstrap":
		server.bootstrap(writer, request)
	case request.URL.Path == "/query":
		server.query(writer, request)
	case request.URL.Path == "/plugin-options":
		server.pluginOptions(writer, request)
	case request.URL.Path == "/connect":
		server.connect(writer, request)
	case request.URL.Path == "/disconnect":
		server.disconnect(writer, request)
	case request.URL.Path == "/connection-status":
		server.connectionStatus(writer, request)
	case strings.HasPrefix(request.URL.Path, "/static/"):
		writer.Header().Set("Cache-Control", "no-cache")
		server.staticHandler.ServeHTTP(writer, request)
	default:
		http.NotFound(writer, request)
	}
}

func requireMethod(writer http.ResponseWriter, request *http.Request, method string) bool {
	if request.Method == method {
		return true
	}
	writer.Header().Set("Allow", method)
	http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
	return false
}

func requestOriginAllowed(request *http.Request) bool {
	switch request.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	}
	return !strings.EqualFold(request.Header.Get("Sec-Fetch-Site"), "cross-site")
}

func (server *server) index(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodGet) {
		return
	}
	encoded, _ := json.Marshal(server.toolList())
	presets, _ := json.Marshal(server.currentPresets())
	writer.Header().Set("Content-Type", "text/html; charset=utf-8")
	data := struct {
		ToolsJSON   template.JS
		PresetsJSON template.JS
	}{template.JS(encoded), template.JS(presets)}
	if err := server.pageTemplate.ExecuteTemplate(writer, "page.html", data); err != nil {
		http.Error(writer, err.Error(), http.StatusInternalServerError)
	}
}

func (server *server) experimental(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodGet) {
		return
	}
	if request.URL.Path == "/experimental" {
		http.Redirect(writer, request, "/experimental/", http.StatusTemporaryRedirect)
		return
	}
	if !strings.HasPrefix(request.URL.Path, "/experimental/") {
		http.NotFound(writer, request)
		return
	}
	if request.URL.Path == "/experimental/" {
		request.URL.Path = "/static/experimental/"
	} else {
		request.URL.Path = "/static" + request.URL.Path
	}
	writer.Header().Set("Cache-Control", "no-cache")
	server.staticHandler.ServeHTTP(writer, request)
}

func (server *server) bootstrap(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodGet) {
		return
	}
	current := server.currentPresets()
	writeJSON(writer, http.StatusOK, struct {
		Tools     []toolMetadata  `json:"tools"`
		Presets   presetConfig    `json:"presets"`
		PythonIDE pythonIDEPublic `json:"pythonIde"`
		Version   uint64          `json:"version"`
	}{Tools: server.toolList(), Presets: current, PythonIDE: current.publicPythonIDE(), Version: server.stateVersion()})
}

func (server *server) toolList() []toolMetadata {
	names := make([]string, 0, len(server.plugins))
	for name := range server.plugins {
		names = append(names, name)
	}
	sort.Strings(names)
	tools := make([]toolMetadata, len(names))
	for index, name := range names {
		tools[index] = server.plugins[name].Metadata()
	}
	return tools
}

func (server *server) metadataFor(name string) (toolMetadata, bool) {
	plugin, ok := server.plugins[name]
	if !ok {
		return toolMetadata{Name: name, DefaultFormat: "raw"}, false
	}
	return plugin.Metadata(), true
}

func (server *server) query(writer http.ResponseWriter, request *http.Request) {
	if !requireMethod(writer, request, http.MethodPost) {
		return
	}
	if err := request.ParseForm(); err != nil {
		http.Error(writer, err.Error(), http.StatusBadRequest)
		return
	}
	jsonOutput := wantsJSON(request)
	toolName := request.Form.Get("tool")
	tool, known := server.metadataFor(toolName)
	query := requestFromValues(request.Form)
	query.Environment = server.resolveEnvironment(query)
	if !known {
		server.writeQueryError(writer, tool, query, fmt.Sprintf("unknown plugin %q", toolName), jsonOutput)
		return
	}
	plugin := server.plugins[toolName]
	key, err := connectionKey(toolName, query)
	if err != nil {
		server.writeQueryError(writer, tool, query, err.Error(), jsonOutput)
		return
	}
	connection, release, err := server.acquireConnection(key, query, plugin)
	if err != nil {
		server.writeQueryError(writer, tool, query, err.Error(), jsonOutput)
		return
	}
	defer release()
	// A browser abort cancels request.Context(), which is the Cancel control: the
	// UI aborts the query request, and net/http cancels the plugin's Run context.
	ctx, cancel := context.WithCancel(request.Context())
	query.Context = ctx
	defer cancel()
	result, err := connection.Run(query)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			server.writeCancelled(writer, tool, query, "Query cancelled", jsonOutput)
			return
		}
		server.writeQueryError(writer, tool, query, err.Error(), jsonOutput)
		return
	}
	server.writeQueryResponse(writer, tool, query, result, "success", jsonOutput)
}

// resolveEnvironment is the sole authority on whether writes are allowed: for
// a preset connection it returns connections.json's own declared value,
// ignoring whatever the browser submitted, so a forged "environment=stage"
// form field can never escalate a preset the operator configured as prod. An
// ad-hoc (non-preset) connection has no server-side record to defer to, so
// the client's own input is trusted (normalized, defaulting to "prod").
func (server *server) resolveEnvironment(query queryRequest) string {
	if isPresetConnectionID(query.ConnectionID) {
		if preset, ok := server.currentPresets().connectionByID(query.ConnectionID); ok {
			return preset.Environment
		}
		return "prod"
	}
	return normalizeEnvironment(query.Environment)
}

func (server *server) writeCancelled(writer http.ResponseWriter, tool toolMetadata, request queryRequest, message string, jsonOutput bool) {
	server.writeQueryResponse(writer, tool, request, queryResult{
		Tool: tool.Name, Query: request.Query, Format: request.Format, Profile: request.ConnectionName, Error: message,
	}, "cancelled", jsonOutput)
}

func (server *server) writeQueryError(writer http.ResponseWriter, tool toolMetadata, request queryRequest, message string, jsonOutput bool) {
	if request.Format == "" {
		request.Format = tool.DefaultFormat
	}
	server.writeQueryResponse(writer, tool, request, queryResult{Tool: tool.Name, Query: request.Query, Format: request.Format, Profile: request.ConnectionName, Error: message}, "error", jsonOutput)
}

func (server *server) Close() {
	server.connections.Close()
	if server.broadcaster != nil {
		server.broadcaster.Close()
	}
	if server.runLogs != nil {
		server.runLogs.Close()
	}
}

func writeJSON(writer http.ResponseWriter, status int, value any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)
	json.NewEncoder(writer).Encode(value)
}
