package redis

import (
	"context"
	"fmt"
	"strings"
	"time"

	"orby/plugins"
)

type address = plugins.Address
type queryRequest = plugins.Request
type queryResult = plugins.Result

type Plugin struct{}

func New() plugins.Plugin { return Plugin{} }

func (Plugin) Metadata() plugins.Metadata {
	return plugins.Metadata{
		Name: "redis", Label: "Redis", Badge: "REDIS", ColorClass: "tool-redis", Icon: "/static/icons/redis.svg",
		DefaultFormat: "raw", Formats: []string{"json", "table", "raw"},
		Composer: plugins.Composer{Elements: []plugins.ComposerElement{
			{Kind: "literal", Text: "❯", Decorative: true},
			{Kind: "input", Name: "query", Placeholder: "Enter Redis command", Grow: true},
		}},
		Fields:   []plugins.Field{{Label: "DB Index", Key: "dbIndex", Default: "0", InputType: "number"}},
		Commands: allRedisCommands,
	}
}

func (Plugin) Connect(request plugins.Request) (plugins.Connection, error) {
	cluster := strings.EqualFold(strings.TrimSpace(request.Mode), "cluster")
	db, err := redisDB(request.Fields)
	if err != nil {
		return nil, err
	}
	if cluster && db != 0 {
		return nil, fmt.Errorf("redis cluster supports DB index 0 only")
	}
	addresses, err := plugins.ParseSeeds(request.Host, request.Port, "Redis")
	if err != nil {
		return nil, err
	}
	client, err := redisClientFactory(cluster, addresses, db)
	if err != nil {
		return nil, err
	}
	if err := client.Ping(); err != nil {
		_ = client.Close()
		return nil, err
	}
	return &connection{client: client}, nil
}

type connection struct{ client redisClient }

func (connection *connection) Run(request plugins.Request) (plugins.Result, error) {
	return runRedisWithClient(request, connection.client)
}

func (connection *connection) Close() error { return connection.client.Close() }

// writesAllowed reports whether request's environment permits write commands.
// Anything other than an exact, server-resolved "stage" defaults to read-only.
func writesAllowed(request queryRequest) bool {
	return strings.EqualFold(strings.TrimSpace(request.Environment), "stage")
}

func runRedisWithClient(request queryRequest, client redisClient) (queryResult, error) {
	ctx := request.Context
	if ctx == nil {
		ctx = context.Background()
	}
	started := time.Now()
	script, err := splitScript(request.Query, writesAllowed(request))
	if err != nil {
		return queryResult{}, err
	}
	format := request.Format
	if format == "" {
		format = "raw"
	}
	if format != "json" && format != "table" && format != "raw" && format != "browse" {
		return queryResult{}, fmt.Errorf("unsupported Redis format %q", format)
	}
	if len(script) > 1 {
		return runRedisScript(ctx, client, request, script, started)
	}
	tokens := script[0]
	if strings.EqualFold(tokens[0], "BROWSE") {
		return runBrowse(ctx, client, request)
	}
	value, err := client.Execute(ctx, tokens)
	if err != nil {
		return queryResult{}, err
	}
	jsonValue := redisJSON(value)
	result := queryResult{Tool: "redis", Query: request.Query, Format: format, Profile: plugins.ProfileName(request.ConnectionName), DurationMS: time.Since(started).Milliseconds(), State: map[string]string{"query": request.Query}, Succeeded: true, CountUnit: "item"}
	result.RowCount, result.HasCount = redisCollectionCount(jsonValue)
	switch format {
	case "table":
		result.Rows = redisRows(jsonValue)
	case "json":
		result.JSONValue, result.HasJSONValue = jsonValue, true
	case "raw":
		result.Raw, result.IsRaw = redisRaw(value), true
	}
	return result, nil
}

// runRedisScript executes each line of a multi-line script in order and renders
// one native reply per command, prefixed by the command itself. A failing line
// records an (error) reply and the script continues, like redis-cli stdin.
func runRedisScript(ctx context.Context, client redisClient, request queryRequest, script [][]string, started time.Time) (queryResult, error) {
	var out strings.Builder
	succeeded := true
	for index, tokens := range script {
		if index > 0 {
			out.WriteString("\n")
		}
		out.WriteString("> " + strings.Join(tokens, " ") + "\n")
		if strings.EqualFold(tokens[0], "BROWSE") {
			line := request
			line.Query = strings.Join(tokens, " ")
			browsed, err := runBrowse(ctx, client, line)
			if err != nil {
				out.WriteString("(error) " + err.Error() + "\n")
				succeeded = false
				continue
			}
			out.WriteString(fmt.Sprintf("(browse) %d groups\n", len(browsed.Rows)))
			continue
		}
		value, err := client.Execute(ctx, tokens)
		if err != nil {
			out.WriteString("(error) " + err.Error() + "\n")
			succeeded = false
			continue
		}
		out.WriteString(redisRaw(value) + "\n")
	}
	return queryResult{
		Tool: "redis", Query: request.Query, Format: "raw",
		Profile: plugins.ProfileName(request.ConnectionName), DurationMS: time.Since(started).Milliseconds(),
		State: map[string]string{"query": request.Query}, Succeeded: succeeded,
		CountUnit: "command", RowCount: len(script), HasCount: true,
		Raw: out.String(), IsRaw: true,
	}, nil
}
