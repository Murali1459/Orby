package main

import (
	"context"
	"encoding/json"
	"html/template"
	"io"
	"maps"
	"mime"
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
	slug = slugNonAlnum.ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-_")
	if len(slug) > 64 {
		slug = slug[:64]
	}
	return slug
}

func (server *server) scriptsDir() (string, error) {
	if server.store != nil {
		return server.store.ScriptsDir()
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

type savedScript struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Updated     int64  `json:"updated"`
	Description string `json:"description,omitempty"`
	SavedBy     string `json:"savedBy,omitempty"`
	UpdatedBy   string `json:"updatedBy,omitempty"`
	Author      string `json:"author"`
}

type scriptIntrospection struct {
	Args        []pythonArgSpec `json:"args"`
	Description string          `json:"description,omitempty"`
}

func readScriptHeaderDescription(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf, err := io.ReadAll(io.LimitReader(f, 8192))
	if err != nil || len(buf) == 0 {
		return ""
	}
	return extractScriptDescription(string(buf))
}

func extractScriptDescription(source string) string {
	src := strings.TrimPrefix(source, "\ufeff")
	if readme, ok := extractNamedLiteral(src, "README"); ok {
		return readme
	}
	if desc, ok := extractNamedLiteral(src, "DESCRIPTION"); ok {
		return desc
	}
	return extractLeadingDocstring(src)
}

func extractLeadingDocstring(src string) string {
	rest := src
	for {
		rest = strings.TrimLeft(rest, " \t\r\n")
		if !strings.HasPrefix(rest, "#") {
			break
		}
		if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
			rest = rest[nl+1:]
		} else {
			return ""
		}
	}
	if len(rest) >= 2 && (rest[0] == 'r' || rest[0] == 'R' || rest[0] == 'u' || rest[0] == 'U') && (rest[1] == '"' || rest[1] == '\'') {
		rest = rest[1:]
	}
	val, _, ok := consumePythonStringLiteral(rest)
	if !ok {
		return ""
	}
	return cleanPythonDoc(val)
}

func extractNamedLiteral(src, name string) (string, bool) {
	pos := 0
	for pos < len(src) {
		lineEnd := strings.IndexByte(src[pos:], '\n')
		var line string
		if lineEnd >= 0 {
			line = src[pos : pos+lineEnd]
		} else {
			line = src[pos:]
		}
		if strings.HasPrefix(line, name) {
			after := strings.TrimLeft(line[len(name):], " \t")
			if strings.HasPrefix(after, "=") {
				valStart := strings.TrimLeft(after[1:], " \t")
				offsetInLine := len(line) - len(valStart)
				tail := src[pos+offsetInLine:]
				if len(tail) >= 2 && (tail[0] == 'r' || tail[0] == 'R' || tail[0] == 'u' || tail[0] == 'U') && (tail[1] == '"' || tail[1] == '\'') {
					tail = tail[1:]
				}
				if val, _, ok := consumePythonStringLiteral(tail); ok {
					return cleanPythonDoc(val), true
				}
			}
		}
		if lineEnd < 0 {
			break
		}
		pos += lineEnd + 1
	}
	return "", false
}

func consumePythonStringLiteral(s string) (string, string, bool) {
	if s == "" {
		return "", s, false
	}
	for _, delim := range []string{`"""`, `'''`} {
		if strings.HasPrefix(s, delim) {
			body := s[3:]
			for i := 0; i < len(body); i++ {
				if body[i] == '\\' && i+1 < len(body) {
					i++
					continue
				}
				if strings.HasPrefix(body[i:], delim) {
					return body[:i], body[i+3:], true
				}
			}
			return "", s, false
		}
	}
	quote := s[0]
	if quote != '"' && quote != '\'' {
		return "", s, false
	}
	body := s[1:]
	for i := 0; i < len(body); i++ {
		if body[i] == '\\' && i+1 < len(body) {
			i++
			continue
		}
		if body[i] == '\n' {
			return "", s, false
		}
		if body[i] == quote {
			return body[:i], body[i+1:], true
		}
	}
	return "", s, false
}

func cleanPythonDoc(raw string) string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(raw, "\n")
	if len(lines) == 0 {
		return ""
	}
	minIndent := -1
	for i := 1; i < len(lines); i++ {
		trimmed := strings.TrimLeft(lines[i], " \t")
		if trimmed == "" {
			continue
		}
		indent := len(lines[i]) - len(trimmed)
		if minIndent < 0 || indent < minIndent {
			minIndent = indent
		}
	}
	lines[0] = strings.TrimSpace(lines[0])
	if minIndent > 0 {
		for i := 1; i < len(lines); i++ {
			if len(lines[i]) >= minIndent {
				lines[i] = lines[i][minIndent:]
			} else {
				lines[i] = ""
			}
		}
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

type pythonArgSpec struct {
	Name        string `json:"name"`
	Type        string `json:"type"`
	Default     any    `json:"default"`
	Help        string `json:"help,omitempty"`
	Label       string `json:"label,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
	Required    bool   `json:"required,omitempty"`
	Choices     []any  `json:"choices,omitempty"`
}

type pythonSavedRunRequest struct {
	ScriptID string         `json:"scriptId"`
	Args     map[string]any `json:"args,omitempty"`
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
			if server.store != nil {
				items, listErr := server.store.ListScripts()
				if listErr != nil {
					writeJSON(writer, http.StatusInternalServerError, pythonRunResponse{Error: "unable to list scripts"})
					return
				}
				scripts := make([]savedScript, 0, len(items))
				for _, item := range items {
					scripts = append(scripts, savedScript{
						ID:          item.ID,
						Name:        item.Name,
						Updated:     item.Updated,
						Description: item.Description,
						SavedBy:     item.SavedBy,
						UpdatedBy:   item.UpdatedBy,
						Author:      scriptAuthor(item.SavedBy, item.UpdatedBy),
					})
				}
				writeJSON(writer, http.StatusOK, map[string]any{"scripts": scripts})
				return
			}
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
				scripts = append(scripts, savedScript{
					ID:          id,
					Name:        id,
					Updated:     updated,
					Description: readScriptHeaderDescription(filepath.Join(dir, entry.Name())),
					Author:      "Anonymous",
				})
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
			if server.store != nil {
				savedID, saveErr := server.store.SaveScriptBy(input.Name, input.Source, server.pythonSessionUsername(request))
				if saveErr != nil {
					writeJSON(writer, http.StatusInternalServerError, pythonRunResponse{Error: "unable to save script"})
					return
				}
				id = savedID
			} else if err := writeFileAtomic(filepath.Join(dir, id+".py"), []byte(input.Source), 0o600); err != nil {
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
		info, _ := server.introspectScript(request.Context(), string(source))
		desc := info.Description
		if desc == "" {
			desc = extractScriptDescription(string(source))
		}
		var audit scriptAuditMeta
		if server.store != nil {
			audit = server.store.ScriptAudit(id)
		}
		writeJSON(writer, http.StatusOK, map[string]any{
			"id":          id,
			"name":        id,
			"source":      string(source),
			"args":        info.Args,
			"description": desc,
			"savedBy":     audit.SavedBy,
			"updatedBy":   audit.UpdatedBy,
			"author":      scriptAuthor(audit.SavedBy, audit.UpdatedBy),
		})
	case http.MethodDelete:
		if server.store != nil {
			if err := server.store.DeleteScript(id); err != nil {
				writeJSON(writer, http.StatusNotFound, pythonRunResponse{Error: "script not found"})
				return
			}
		} else if err := os.Remove(path); err != nil {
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
    elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id == "ARGS" and node.value is not None:
        spec = ast.literal_eval(node.value)
out = []
if isinstance(spec, dict):
    for name, value in spec.items():
        if isinstance(value, dict):
            default = value.get("default")
            choices = value.get("choices") or value.get("options") or []
            if not isinstance(choices, list):
                choices = []
            typ = value.get("type")
            if not typ:
                if choices:
                    typ = "select"
                elif isinstance(default, (list, dict)):
                    typ = "json"
                elif default is None:
                    typ = "str"
                else:
                    typ = type(default).__name__
            item = {
                "name": str(name),
                "type": str(typ),
                "default": default,
                "help": str(value.get("help") or ""),
                "label": str(value.get("label") or ""),
                "placeholder": str(value.get("placeholder") or ""),
                "required": bool(value.get("required", False)),
            }
            if choices:
                item["choices"] = choices
            out.append(item)
        else:
            default = value
            if isinstance(default, (list, dict)):
                typ = "json"
            elif default is None:
                typ = "str"
            else:
                typ = type(default).__name__
            out.append({"name": str(name), "type": typ, "default": default, "help": ""})
if not out:
    seen = {}
    for node in ast.walk(tree):
        key = None
        default = None
        if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id == "args":
            if isinstance(node.slice, ast.Constant) and isinstance(node.slice.value, str):
                key = node.slice.value
        elif (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "args"
            and node.func.attr == "get"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and isinstance(node.args[0].value, str)
        ):
            key = node.args[0].value
            if len(node.args) > 1:
                try:
                    default = ast.literal_eval(node.args[1])
                except Exception:
                    default = None
        if key and key not in seen:
            if isinstance(default, (list, dict)):
                typ = "json"
            elif default is None:
                typ = "str"
            else:
                typ = type(default).__name__
            item = {"name": key, "type": typ, "default": default, "help": ""}
            seen[key] = item
            out.append(item)
doc = ast.get_docstring(tree) or ""
explicit_desc = ""
explicit_readme = ""
for node in tree.body:
    if isinstance(node, ast.Assign):
        for target in node.targets:
            if isinstance(target, ast.Name) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                if target.id == "DESCRIPTION" and not explicit_desc:
                    explicit_desc = node.value.value.strip()
                elif target.id == "README" and not explicit_readme:
                    explicit_readme = node.value.value.strip()
description = explicit_readme or explicit_desc or doc.strip()
print(json.dumps({"args": out, "description": description}))
`

func (server *server) introspectScript(parent context.Context, source string) (scriptIntrospection, error) {
	python, err := exec.LookPath("python3")
	if err != nil {
		return scriptIntrospection{Args: []pythonArgSpec{}}, err
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, python, "-I", "-u", "-c", pythonArgsIntrospector)
	command.Stdin = strings.NewReader(source)
	output, err := command.Output()
	if err != nil {
		return scriptIntrospection{Args: []pythonArgSpec{}}, err
	}
	var res scriptIntrospection
	if err := json.Unmarshal(output, &res); err != nil {
		return scriptIntrospection{Args: []pythonArgSpec{}}, err
	}
	if res.Args == nil {
		res.Args = []pythonArgSpec{}
	}
	return res, nil
}

func (server *server) introspectArgs(parent context.Context, source string) ([]pythonArgSpec, error) {
	res, err := server.introspectScript(parent, source)
	return res.Args, err
}

func (server *server) pythonArgs(writer http.ResponseWriter, request *http.Request) {
	request.Body = http.MaxBytesReader(writer, request.Body, maxPythonSourceBytes)
	var input struct {
		Script string `json:"script"`
	}
	if err := json.NewDecoder(request.Body).Decode(&input); err != nil {
		writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "invalid request"})
		return
	}
	if _, err := exec.LookPath("python3"); err != nil {
		writeJSON(writer, http.StatusServiceUnavailable, pythonRunResponse{Error: "python3 is not installed on the Orby server"})
		return
	}
	args, err := server.introspectArgs(request.Context(), input.Script)
	if err != nil {
		writeJSON(writer, http.StatusOK, map[string]any{"args": []pythonArgSpec{}, "error": "no ARGS declaration found"})
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"args": args})
}

func (server *server) runSavedScriptRequest(writer http.ResponseWriter, request *http.Request) {
	mediaType, _, err := mime.ParseMediaType(request.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		writeJSON(writer, http.StatusUnsupportedMediaType, pythonRunResponse{Error: "Content-Type must be application/json"})
		return
	}
	request.Body = http.MaxBytesReader(writer, request.Body, maxPythonSourceBytes)
	decoder := json.NewDecoder(request.Body)
	decoder.DisallowUnknownFields()
	var input pythonSavedRunRequest
	if err := decoder.Decode(&input); err != nil {
		writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "invalid request: " + err.Error()})
		return
	}
	if !scriptIDPattern.MatchString(input.ScriptID) {
		writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "invalid script id"})
		return
	}
	dir, err := server.scriptsDir()
	if err != nil {
		writeJSON(writer, http.StatusInternalServerError, pythonRunResponse{Error: "unable to open scripts directory"})
		return
	}
	sourceBytes, err := os.ReadFile(filepath.Join(dir, input.ScriptID+".py"))
	if err != nil {
		writeJSON(writer, http.StatusNotFound, pythonRunResponse{Error: "script not found"})
		return
	}
	source := string(sourceBytes)
	resolvedArgs := maps.Clone(input.Args)
	if resolvedArgs == nil {
		resolvedArgs = map[string]any{}
	}
	if specs, err := server.introspectArgs(request.Context(), source); err == nil {
		for _, spec := range specs {
			val, exists := resolvedArgs[spec.Name]
			if !exists && spec.Default != nil {
				resolvedArgs[spec.Name] = spec.Default
				val = spec.Default
				exists = true
			}
			if spec.Required && (!exists || val == nil || strings.TrimSpace(asString(val)) == "") {
				writeJSON(writer, http.StatusBadRequest, pythonRunResponse{Error: "missing required argument: " + spec.Name})
				return
			}
		}
	}
	server.servePythonRun(writer, request, source, resolvedArgs, pythonRunMeta{
		Source:   "runner",
		ScriptID: input.ScriptID,
	})
}

func asString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	default:
		b, err := json.Marshal(x)
		if err != nil {
			return ""
		}
		return string(b)
	}
}

func (server *server) runnerHandler(writer http.ResponseWriter, request *http.Request) {
	setPythonSecurityHeaders(writer)
	rel := strings.TrimPrefix(request.URL.Path, "/runner")
	switch {
	case rel == "" || rel == "/":
		switch request.Method {
		case http.MethodGet:
			server.pythonRunnerPage(writer, request)
		case http.MethodPost:
			server.runSavedScriptRequest(writer, request)
		default:
			writer.Header().Set("Allow", "GET, POST")
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
		}
	case rel == "/scripts" || strings.HasPrefix(rel, "/scripts/"):
		if request.Method != http.MethodGet {
			writer.Header().Set("Allow", "GET")
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		server.pythonScripts(writer, request, rel)
	default:
		http.NotFound(writer, request)
	}
}

func (server *server) pythonRunnerPage(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Content-Type", "text/html; charset=utf-8")
	if err := pythonRunnerTemplate.Execute(writer, map[string]any{
		"BasePath": "/runner",
	}); err != nil {
		http.Error(writer, "unable to render runner", http.StatusInternalServerError)
	}
}

var pythonRunnerTemplate = template.Must(template.New("python-runner").Parse(`<!doctype html>
<html lang="en" data-theme="void">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="orby-base" content="{{.BasePath}}">
  <title>Orby Script Runner</title>
  <link rel="icon" href="/static/icons/orby.svg" type="image/svg+xml">
  <script src="/static/experimental/init.js"></script>
  <link rel="stylesheet" href="/static/experimental/tokens.css?v=6">
  <link rel="stylesheet" href="/static/void_select.css?v=1">
  <link rel="stylesheet" href="/static/python_runner.css?v=13">
</head>
<body class="runner-body">
  <svg class="sprite" aria-hidden="true" focusable="false">
    <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4.5 4.5"/></symbol>
    <symbol id="i-play" viewBox="0 0 24 24"><path d="M8 5.5 18.5 12 8 18.5Z" fill="currentColor" stroke="none"/></symbol>
    <symbol id="i-stop" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></symbol>
    <symbol id="i-copy" viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></symbol>
    <symbol id="i-trash" viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></symbol>
    <symbol id="i-refresh" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 6.7M20 4v7h-7"/></symbol>
    <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
    <symbol id="i-x" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></symbol>
    <symbol id="i-code" viewBox="0 0 24 24"><path d="m8 9-4 3 4 3M16 9l4 3-4 3M13 6l-2 12"/></symbol>
    <symbol id="i-arrow" viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></symbol>
  </svg>

  <div class="runner-shell">
    <header class="topbar runner-topbar">
      <div class="topbar-left">
        <a class="brand" href="/experimental/" aria-label="Back to Orby query workbench">
          <span class="brand-orb" aria-hidden="true">
            <img src="/static/icons/orby.svg" alt="">
            <span class="brand-ring" aria-hidden="true"></span>
          </span>
          <span class="brand-type"><strong>Orby</strong><small>script runner</small></span>
        </a>
        <span class="runner-pill" id="active-script-pill" hidden></span>
      </div>
      <div class="topbar-right">
        <span class="status-chip" id="run-state" data-state="idle">
          <span class="dot"></span>
          <span id="run-state-text">Ready</span>
          <span class="runner-elapsed" id="run-elapsed" hidden>0.0s</span>
        </span>
        <a class="ghost-btn" href="/experimental/" title="Return to query workbench">
          <svg class="i runner-back-arrow"><use href="#i-arrow"/></svg>
          <span>Workbench</span>
        </a>
      </div>
    </header>

    <main class="runner-workspace">
      <aside class="runner-rail" aria-label="Saved scripts">
        <div class="runner-pane-head">
          <div class="runner-pane-title">
            <span class="eyebrow">Library</span>
            <h2>Saved scripts</h2>
          </div>
          <div class="runner-head-actions">
            <span class="tab-badge" id="script-count">0</span>
            <button type="button" class="icon-btn" id="refresh-scripts" aria-label="Refresh scripts" title="Refresh scripts">
              <svg class="i"><use href="#i-refresh"/></svg>
            </button>
          </div>
        </div>
        <div class="runner-search-wrap">
          <label class="search-field">
            <svg class="i"><use href="#i-search"/></svg>
            <input id="script-filter" type="search" placeholder="Filter scripts…" autocomplete="off" spellcheck="false" aria-label="Filter scripts">
          </label>
        </div>
        <div id="script-list" class="runner-script-list"></div>
      </aside>

      <section class="runner-config-pane" aria-label="Script parameters">
        <div class="runner-pane-head">
          <div class="runner-pane-title">
            <span class="eyebrow">Parameters <span class="runner-author" id="selected-script-author" hidden></span></span>
            <h2 id="selected-script-name">Select a script</h2>
          </div>
          <div class="runner-head-actions">
            <button type="button" class="ghost-btn" id="reset-args" hidden>Reset</button>
            <button type="button" class="ghost-btn" id="toggle-source" aria-expanded="false" hidden>
              <svg class="i"><use href="#i-code"/></svg>
              <span>Source</span>
            </button>
          </div>
        </div>

        <div id="script-source-wrap" class="runner-source-wrap" hidden>
          <pre id="script-preview" class="runner-preview"></pre>
        </div>

        <form id="args-form" class="runner-form" novalidate>
          <div id="script-readme" class="runner-readme" hidden>
            <div class="runner-readme-head">
              <span class="eyebrow">README</span>
            </div>
            <div id="script-readme-body" class="runner-readme-body"></div>
          </div>
          <div id="args-fields" class="runner-args">
            <div class="runner-empty">Pick a saved script on the left to load its arguments.</div>
          </div>
        </form>

        <footer class="runner-form-foot">
          <span class="runner-hint"><kbd>⌘</kbd><kbd>↵</kbd> run</span>
          <button id="run" type="button" class="runner-run-btn" disabled>
            <span class="runner-run-orb" aria-hidden="true">
              <svg class="i run-play"><use href="#i-play"/></svg>
              <svg class="i run-stop"><use href="#i-stop"/></svg>
            </span>
            <span id="run-label">Run script</span>
          </button>
        </footer>
      </section>

      <section class="runner-output-pane" aria-label="Output">
        <div class="runner-pane-head">
          <div class="runner-pane-title">
            <span class="eyebrow">Console</span>
            <h2>Output</h2>
          </div>
          <div class="runner-head-actions">
            <span class="runner-out-meta" id="output-stats">0 lines</span>
            <button type="button" class="ghost-btn" id="copy-output" aria-label="Copy output" title="Copy output" disabled>
              <svg class="i"><use href="#i-copy"/></svg>
              <span>Copy</span>
            </button>
            <button type="button" class="icon-btn" id="clear-output" aria-label="Clear output" title="Clear output" disabled>
              <svg class="i"><use href="#i-trash"/></svg>
            </button>
          </div>
        </div>
        <pre id="output" class="runner-output" data-state="idle">Select a saved script and click Run.</pre>
        <div id="output-notice" class="runner-notice" hidden></div>
      </section>
    </main>
  </div>

  <div id="script-hover-tip" class="runner-hover-tip" role="tooltip" hidden>
    <div class="runner-hover-head">
      <strong id="hover-tip-title"></strong>
      <span id="hover-tip-author" class="runner-hover-author"></span>
    </div>
    <p id="hover-tip-body"></p>
  </div>

  <script src="/static/vendor/orby-editor.js?v=3"></script>
  <script src="/static/void_select.js?v=1"></script>
  <script src="/static/python_runner.js?v=8"></script>
</body>
</html>`))

