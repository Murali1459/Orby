package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"html/template"
	"net/http"
	"sort"
	"strings"
	"time"

	pluginapi "orby/plugins"
)

type blockData struct {
	ToolName, ToolClass, ToolBadge, Query, Profile, Format, FormatLabel string
	StatusLabel, ResultStatus, Timestamp, StateJSON, VirtualKind        string
	ConnectionID, LeaseID, ConnectionName, Host, Port, Mode             string
	Environment                                                         string
	FieldsJSON                                                          string
	CountLabel                                                          string
	DurationMS                                                          int64
	IsError                                                             bool
	OutputJSON                                                          template.JS
}

type virtualOutput struct {
	Kind    string                `json:"kind"`
	Text    string                `json:"text,omitempty"`
	Heads   []string              `json:"heads,omitempty"`
	Rows    [][]string            `json:"rows,omitempty"`
	Preview any                   `json:"preview,omitempty"`
	Browse  *pluginapi.BrowseView `json:"browse,omitempty"`
}

const jsonPreviewRows = 500

type queryConnectionJSON struct {
	ID          string            `json:"id"`
	LeaseID     string            `json:"leaseId"`
	Name        string            `json:"name"`
	Host        string            `json:"host"`
	Port        string            `json:"port"`
	Mode        string            `json:"mode"`
	Environment string            `json:"environment"`
	Fields      map[string]string `json:"fields"`
}

type queryJSONResponse struct {
	Tool       string              `json:"tool"`
	Query      string              `json:"query"`
	Format     string              `json:"format"`
	Status     string              `json:"status"`
	Error      string              `json:"error,omitempty"`
	DurationMS int64               `json:"durationMs"`
	Count      int                 `json:"count"`
	HasCount   bool                `json:"hasCount"`
	CountLabel string              `json:"countLabel,omitempty"`
	Timestamp  string              `json:"timestamp"`
	Profile    string              `json:"profile"`
	Connection queryConnectionJSON `json:"connection"`
	Output     virtualOutput       `json:"output"`
}

func (server *server) writeQueryResponse(writer http.ResponseWriter, tool toolMetadata, request queryRequest, result queryResult, status string, jsonOutput bool) {
	if jsonOutput {
		server.writeQueryJSON(writer, tool, request, result, status)
		return
	}
	server.writeQueryResult(writer, tool, request, result, status)
}

func wantsJSON(request *http.Request) bool {
	return strings.Contains(strings.ToLower(request.Header.Get("Accept")), "application/json")
}

func (server *server) writeQueryJSON(writer http.ResponseWriter, tool toolMetadata, request queryRequest, result queryResult, status string) {
	data := blockFor(tool, request, result, status)
	output := virtualOutput{Kind: data.VirtualKind}
	if err := json.Unmarshal([]byte(data.OutputJSON), &output); err != nil {
		output = virtualOutput{Kind: "error", Text: "Unable to encode query output"}
	}
	fields := map[string]string{}
	if err := json.Unmarshal([]byte(data.FieldsJSON), &fields); err != nil {
		fields = map[string]string{}
	}
	writeJSON(writer, http.StatusOK, queryJSONResponse{
		Tool: data.ToolName, Query: data.Query, Format: data.Format, Status: data.ResultStatus,
		Error: result.Error, DurationMS: data.DurationMS, Count: result.RowCount, HasCount: result.HasCount,
		CountLabel: data.CountLabel, Timestamp: data.Timestamp, Profile: data.Profile,
		Connection: queryConnectionJSON{
			ID: data.ConnectionID, LeaseID: data.LeaseID, Name: data.ConnectionName,
			Host: data.Host, Port: data.Port, Mode: data.Mode, Environment: data.Environment, Fields: fields,
		},
		Output: output,
	})
}

func (server *server) writeQueryResult(writer http.ResponseWriter, tool toolMetadata, request queryRequest, result queryResult, status string) {
	data := blockFor(tool, request, result, status)
	var output bytes.Buffer
	if err := server.blockTemplate.ExecuteTemplate(&output, "cmd_block.html", data); err != nil {
		http.Error(writer, err.Error(), http.StatusInternalServerError)
		return
	}
	writer.Header().Set("Content-Type", "text/html; charset=utf-8")
	writer.Header().Set("X-Orby-Result", status)
	writer.Write(output.Bytes())
}

func blockFor(tool toolMetadata, request queryRequest, result queryResult, status string) blockData {
	format := strings.ToLower(strings.TrimSpace(result.Format))
	if result.Error == "" && format != "json" && format != "table" && format != "raw" && format != "browse" {
		if result.IsRaw {
			format = "raw"
		} else {
			format = "json"
		}
	}
	statusLabel, resultStatus := "SUCCESS", "success"
	isError := false
	switch status {
	case "error":
		statusLabel, resultStatus, isError = "ERROR", "error", true
	case "cancelled":
		statusLabel, resultStatus = "CANCELLED", "cancelled"
	}
	state := result.State
	if state == nil {
		state = map[string]string{}
	}
	encodedState, _ := json.Marshal(state)
	fields, _ := json.Marshal(request.Fields)
	if len(fields) == 0 {
		fields = []byte("{}")
	}
	payload := virtualOutput{Kind: format}
	switch {
	case isError || status == "cancelled":
		payload.Kind, payload.Text = "error", result.Error
	case format == "browse":
		payload.Browse = result.Browse
	case format == "table":
		payload.Heads, payload.Rows = tableData(result.Rows)
	case format == "raw":
		payload.Text = result.Raw
	default:
		value := any(result.Rows)
		if result.HasJSONValue {
			value = result.JSONValue
		}
		encoded, err := pluginapi.MarshalJSON(value, "  ")
		if err != nil {
			encoded = []byte(err.Error())
		}
		payload.Text = string(encoded)
		payload.Preview = previewValue(value, jsonPreviewRows)
	}
	outputJSON, _ := json.Marshal(payload)
	return blockData{ToolName: tool.Name, ToolClass: tool.ColorClass, ToolBadge: tool.Badge, Query: result.Query, Profile: pluginapi.ProfileName(result.Profile), Format: format, FormatLabel: strings.ToUpper(format), StatusLabel: statusLabel, ResultStatus: resultStatus, Timestamp: time.Now().Format("15:04:05"), StateJSON: string(encodedState), ConnectionID: request.ConnectionID, LeaseID: request.LeaseID, ConnectionName: request.ConnectionName, Host: request.Host, Port: request.Port, Mode: request.Mode, Environment: normalizeEnvironment(request.Environment), FieldsJSON: string(fields), VirtualKind: payload.Kind, CountLabel: resultCountLabel(result, isError), DurationMS: result.DurationMS, IsError: isError, OutputJSON: template.JS(outputJSON)}
}

func previewValue(value any, limit int) any {
	switch rows := value.(type) {
	case []map[string]any:
		if len(rows) > limit {
			return rows[:limit]
		}
		return rows
	case []any:
		if len(rows) > limit {
			return rows[:limit]
		}
		return rows
	default:
		return value
	}
}

func resultCountLabel(result queryResult, isError bool) string {
	if isError || !result.HasCount {
		return ""
	}
	unit := result.CountUnit
	if unit == "" {
		unit = "record"
	}
	if result.RowCount != 1 {
		unit += "s"
	}
	return fmt.Sprintf("%d %s", result.RowCount, unit)
}

func tableData(rows []map[string]any) ([]string, [][]string) {
	heads := []string{}
	seen := map[string]bool{}
	for _, row := range rows {
		for key := range row {
			if !seen[key] {
				seen[key] = true
				heads = append(heads, key)
			}
		}
	}
	sort.Strings(heads)
	values := make([][]string, len(rows))
	for index, row := range rows {
		for _, head := range heads {
			value := ""
			if item, ok := row[head]; ok {
				value = tableValue(item)
			}
			values[index] = append(values[index], value)
		}
	}
	return heads, values
}

func tableValue(value any) string {
	switch value.(type) {
	case map[string]any, []any:
		if encoded, err := pluginapi.MarshalJSON(value, ""); err == nil {
			return string(encoded)
		}
	}
	return fmt.Sprint(value)
}
