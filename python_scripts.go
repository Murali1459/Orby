package main

import (
	"context"
	"encoding/json"
	"html/template"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var scriptIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

func scriptSlug(name string) string {
	slug := strings.ToLower(strings.TrimSpace(name))
	slug = regexp.MustCompile(`[^a-z0-9_-]+`).ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-_")
	if len(slug) > 64 {
		slug = slug[:64]
	}
	return slug
}

func (server *server) scriptsDir() (string, error) {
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

type savedScript struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Updated int64  `json:"updated"`
}

func (server *server) pythonScripts(writer http.ResponseWriter, request *http.Request, rel string) {
	dir, err := server.scriptsDir()
	if err != nil {
		writeJSON(writer, http.StatusInternalServerError, pythonRunResponse{Error: "unable to open scripts directory"})
		return
	}
	if rel == "/scripts" {
		switch request.Method {
		case http.MethodGet:
			entries, err := os.ReadDir(dir)
			if err != nil {
				writeJSON(writer, http.StatusInternalServerError, pythonRunResponse{Error: "unable to list scripts"})
				return
			}
			scripts := []savedScript{}
			for _, entry := range entries {
				if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".py") {
					continue
				}
				id := strings.TrimSuffix(entry.Name(), ".py")
				if !scriptIDPattern.MatchString(id) {
					continue
				}
				info, err := entry.Info()
				updated := int64(0)
				if err == nil {
					updated = info.ModTime().UnixMilli()
				}
				scripts = append(scripts, savedScript{ID: id, Name: id, Updated: updated})
			}
			sort.Slice(scripts, func(i, j int) bool { return scripts[i].Name < scripts[j].Name })
			writeJSON(writer, http.StatusOK, map[string]any{"scripts": scripts})
		case http.MethodPost:
			request.Body = http.MaxBytesReader(writer, request.Body, maxPythonSourceBytes)
			var input struct {
				Name   string `json:"name"`
				Source string `json:"source"`
			}
			if err := json.NewDecoder(request.Body).Decode(&input); err != nil {
				writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "invalid request"})
				return
			}
			id := scriptSlug(input.Name)
			if !scriptIDPattern.MatchString(id) || strings.TrimSpace(input.Source) == "" {
				writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "a valid name and non-empty source are required"})
				return
			}
			if err := os.WriteFile(filepath.Join(dir, id+".py"), []byte(input.Source), 0o600); err != nil {
				writeJSON(writer, http.StatusInternalServerError, pythonRunResponse{Error: "unable to save script"})
				return
			}
			writeJSON(writer, http.StatusOK, map[string]any{"id": id})
		default:
			writer.Header().Set("Allow", "GET, POST")
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}

	id := strings.TrimPrefix(rel, "/scripts/")
	if !scriptIDPattern.MatchString(id) {
		writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "invalid script id"})
		return
	}
	path := filepath.Join(dir, id+".py")
	switch request.Method {
	case http.MethodGet:
		source, err := os.ReadFile(path)
		if err != nil {
			writeJSON(writer, http.StatusNotFound, pythonRunResponse{Error: "script not found"})
			return
		}
		writeJSON(writer, http.StatusOK, map[string]any{"id": id, "source": string(source)})
	case http.MethodDelete:
		if err := os.Remove(path); err != nil {
			writeJSON(writer, http.StatusNotFound, pythonRunResponse{Error: "script not found"})
			return
		}
		writeJSON(writer, http.StatusOK, map[string]any{"ok": true})
	default:
		writer.Header().Set("Allow", "GET, DELETE")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
	}
}

const pythonArgsIntrospector = `import ast, json, sys
tree = ast.parse(sys.stdin.read())
spec = {}
for node in tree.body:
    if isinstance(node, ast.Assign):
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "ARGS":
                spec = ast.literal_eval(node.value)
out = []
if isinstance(spec, dict):
    for name, value in spec.items():
        if isinstance(value, dict):
            default = value.get("default")
            typ = value.get("type") or type(default).__name__
            help_text = value.get("help", "")
        else:
            default = value
            typ = type(default).__name__
            help_text = ""
        out.append({"name": str(name), "type": typ, "default": default, "help": help_text})
print(json.dumps(out))
`

func (server *server) pythonArgs(writer http.ResponseWriter, request *http.Request) {
	request.Body = http.MaxBytesReader(writer, request.Body, maxPythonSourceBytes)
	var input struct {
		Script string `json:"script"`
	}
	if err := json.NewDecoder(request.Body).Decode(&input); err != nil {
		writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "invalid request"})
		return
	}
	python, err := exec.LookPath("python3")
	if err != nil {
		writeJSON(writer, http.StatusServiceUnavailable, pythonRunResponse{Error: "python3 is not installed on the Orby server"})
		return
	}
	ctx, cancel := context.WithTimeout(request.Context(), 10*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, python, "-I", "-u", "-c", pythonArgsIntrospector)
	command.Stdin = strings.NewReader(input.Script)
	output, err := command.Output()
	if err != nil {
		writeJSON(writer, http.StatusOK, map[string]any{"args": []any{}, "error": "no ARGS declaration found"})
		return
	}
	var args []any
	if json.Unmarshal(output, &args) != nil {
		args = []any{}
	}
	writeJSON(writer, http.StatusOK, map[string]any{"args": args})
}

func (server *server) pythonRunnerPage(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Content-Type", "text/html; charset=utf-8")
	if err := pythonRunnerTemplate.Execute(writer, map[string]any{
		"BasePath": server.presets.PythonIDE.Path,
		"LogoutPath": server.presets.PythonIDE.Path + "/logout",
	}); err != nil {
		http.Error(writer, "unable to render runner", http.StatusInternalServerError)
	}
}

var pythonRunnerTemplate = template.Must(template.New("python-runner").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orby Script Runner</title><link rel="icon" href="/static/icons/orby.svg" type="image/svg+xml">
<link rel="stylesheet" href="/static/style.css"><link rel="stylesheet" href="/static/experimental/tokens.css?v=2"><link rel="stylesheet" href="/static/python_ide.css?v=2"><link rel="stylesheet" href="/static/python_runner.css?v=2"></head>
<body class="runner-body"><header class="python-topbar"><a class="operator-brand" href="{{.BasePath}}" aria-label="Back to editor"><span class="brand-mark" aria-hidden="true"><img src="/static/icons/orby.svg" alt=""></span><span class="brand-copy"><strong>Orby</strong><small>script runner</small></span></a><span class="python-context">Run saved scripts</span><div class="python-runtime"><span id="run-state" data-state="idle"><span class="status-dot"></span><span id="run-state-text">Ready</span></span><button id="theme-toggle" class="python-theme" type="button" aria-label="Switch theme"><span class="theme-moon">☾</span><span class="theme-sun">☀</span></button><a class="python-logout" href="{{.BasePath}}">Editor</a></div></header>
<main class="runner-workspace"><section class="pane runner-form-pane"><div class="pane-label"><span>Script</span><small>ARGS</small></div><div class="runner-controls"><div class="runner-scripts"><label class="preset-search"><input id="script-filter" type="search" placeholder="Filter scripts…" autocomplete="off" aria-label="Filter scripts"></label><div id="script-list" class="preset-list"></div></div><div id="args-form" class="runner-args"></div><button id="run" type="button">Run</button></div><pre id="script-preview" class="runner-preview"></pre></section><section class="pane output-pane"><div class="pane-label"><span>Live output</span><small>SSE</small></div><pre id="output" data-state="idle">Ready.</pre></section></main>
<script src="/static/python_runner.js?v=2"></script></body></html>`))

