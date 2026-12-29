// Package server exposes the router as three MCP tools over stateless Streamable HTTP (and stdio):
// a fresh session per request, no state kept between requests (the router holds none).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"

	"cloudy-all-mcp/router"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func text(v any) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: router.JSON(v)}}}
}

// passthrough: a child's own CallToolResult goes through untouched, a router failure becomes an
// isError result, anything else is rendered as JSON text.
func passthrough(v any) *mcp.CallToolResult {
	switch x := v.(type) {
	case *mcp.CallToolResult:
		if x != nil {
			return x
		}
		return text(nil)
	case *router.Failure:
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: x.Text}}}
	}
	return text(v)
}

// Surface is the router's ENTIRE tools/list (#2110, 2.0.0): fixed, small, the only thing an agent loads. The
// serialized array stays under SurfaceBudgetBytes. The old list_tools / call stay callable for existing clients but
// are never listed (legacyHidden). Byte-for-byte the TypeScript router's surface.ts.
const SurfaceBudgetBytes = 2048

var SurfaceNames = []string{"search_tools", "describe_tool", "call_tool", "list_servers"}
var legacyHidden = map[string]bool{"list_tools": true, "call": true}

const schemaURI = "http://json-schema.org/draft-07/schema#"

func surface() []*mcp.Tool {
	return []*mcp.Tool{
		{
			Name:        "search_tools",
			Description: "Find a fleet tool (GCP, OCI, Cloudflare, GitHub, VMs, Docker, mail, drive, phones, Workspace...). Loop: search_tools a keyword, describe_tool the best hit, call_tool it. Never assume a tool is missing before searching.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{"type": "string", "description": "what you need, e.g. 'grant gcp iam role'"},
					"limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 10, "default": 5},
				},
				"required": []string{"query"},
			},
		},
		{
			Name:        "describe_tool",
			Description: "Full description, access (read/write/admin), identity and input schema of one tool.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{"name": map[string]any{"type": "string"}}, "required": []string{"name"}},
		},
		{
			Name:        "call_tool",
			Description: "Run one tool by name with args per its schema. Raw backend tool: name '<server>/<tool>'.",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{"name": map[string]any{"type": "string"}, "args": map[string]any{"type": "object"}},
				"required":   []string{"name"},
			},
		},
		{
			Name:        "list_servers",
			Description: "Backend servers behind this router, their aliases and tool counts.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
	}
}

// SurfaceBytes is the serialized size of the listed surface (JSON.stringify of the array, no HTML escaping).
func SurfaceBytes() int {
	return len(strings.TrimSuffix(router.JSONCompact(surface()), "\n"))
}

// argsOf is a tools/call argument object, lenient like the TypeScript low-level server: absent or a non-object is empty.
func argsOf(raw json.RawMessage) map[string]any {
	m := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &m)
	}
	if m == nil {
		m = map[string]any{}
	}
	return m
}

// New builds the MCP server: the fixed search surface over the facade, plus the hidden legacy list_tools / call.
func New(r *router.Router, f *router.Facade) *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: router.Self, Version: "2.0.0"}, nil)
	h := map[string]mcp.ToolHandler{
		"search_tools": func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			a := argsOf(req.Params.Arguments)
			return passthrough(f.Search(a["query"], a["limit"])), nil
		},
		"describe_tool": func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return passthrough(f.Describe(argsOf(req.Params.Arguments)["name"])), nil
		},
		"call_tool": func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			a := argsOf(req.Params.Arguments)
			key, _ := req.Params.Meta["c3/idempotencyKey"].(string)
			return passthrough(f.Call(router.WithCallOptions(ctx, router.CallOptions{Key: key}), a["name"], argValue(a))), nil
		},
		"list_servers": func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return text(f.ListServers()), nil
		},
	}
	for _, t := range surface() {
		s.AddTool(t, h[t.Name])
	}
	// Hidden legacy surface (pre-#2110 clients, fetch-backends.mjs): callable, never listed.
	s.AddTool(&mcp.Tool{Name: "list_tools", Description: "legacy", InputSchema: map[string]any{"type": "object"}},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return passthrough(r.ListTools(ctx, argsOf(req.Params.Arguments)["server"])), nil
		})
	s.AddTool(&mcp.Tool{Name: "call", Description: "legacy", InputSchema: map[string]any{"type": "object"}},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			a := argsOf(req.Params.Arguments)
			return passthrough(r.Call(ctx, a["server"], a["tool"], argValue(a))), nil
		})
	s.AddReceivingMiddleware(hideLegacy, toolErrors)
	return s
}

// argValue maps the "args" key to the Router's convention: nil = absent, JSONNull{} = explicit null.
func argValue(a map[string]any) any {
	v, ok := a["args"]
	if !ok {
		return nil
	}
	if v == nil {
		return router.JSONNull{}
	}
	return v
}

// hideLegacy removes the legacy tools from tools/list.
func hideLegacy(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
		res, err := next(ctx, method, req)
		if l, ok := res.(*mcp.ListToolsResult); ok && err == nil && method == "tools/list" {
			kept := make([]*mcp.Tool, 0, len(l.Tools))
			for _, t := range l.Tools {
				if !legacyHidden[t.Name] {
					kept = append(kept, t)
				}
			}
			l.Tools = kept
		}
		return res, err
	}
}

// toolErrors makes argument and unknown-tool failures of tools/call tool-level error results, the way the
// TypeScript SDK reports them ({"isError":true,"content":[{"type":"text","text":"MCP error -32602: ..."}]}),
// instead of JSON-RPC errors.
func toolErrors(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
		res, err := next(ctx, method, req)
		if method != "tools/call" || err == nil {
			return res, err
		}
		var je *jsonrpc.Error
		if !errors.As(err, &je) || je.Code != jsonrpc.CodeInvalidParams {
			return res, err
		}
		msg := je.Message
		if strings.HasPrefix(msg, "unknown tool") {
			name := ""
			if r, ok := req.(*mcp.CallToolRequest); ok && r.Params != nil {
				name = r.Params.Name
			}
			return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: fmt.Sprintf("unknown tool '%s'. This router exposes search_tools, describe_tool, call_tool, list_servers.", name)}}}, nil
		}
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: "MCP error -32602: " + msg}}}, nil
	}
}

// probeHandler is GET /probe (#2110): initialize + tools/list on every declared backend url, the router's own surface,
// drift against the catalogue snapshot. Public urls are probed with the CALLER's bearer (the path a real client takes).
func probeHandler(f *router.Facade) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		own := firstNonEmpty(os.Getenv("ROUTER_BEARER"), os.Getenv("FLEET_BEARER"))
		caller := ""
		if h := strings.Fields(req.Header.Get("Authorization")); len(h) == 2 && h[0] == "Bearer" {
			caller = h[1]
		}
		rep := router.ProbeAll(req.Context(), &http.Client{}, f.Cat, f.Cat.SnapshotTools, firstNonEmpty(caller, own), own)
		rep.Surface = router.SurfaceReport{Names: SurfaceNames, Bytes: SurfaceBytes(), Budget: SurfaceBudgetBytes}
		problems := router.Verdict(rep, SurfaceNames)
		warnings := []string{}
		if rep.RouterBearerOK != nil && !*rep.RouterBearerOK {
			warnings = append(warnings, "the router's own ROUTER_BEARER is refused by the c3-pvt gate: its public fallback is down (mesh routes unaffected); rotate it in the vault")
		}
		w.Header().Set("Content-Type", "application/json")
		if len(problems) > 0 {
			w.WriteHeader(503)
		}
		_, _ = w.Write([]byte(router.JSONCompact(map[string]any{"ok": len(problems) == 0, "problems": problems, "warnings": warnings, "report": rep})))
	}
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

// Handler serves /health, GET /probe and the stateless Streamable HTTP endpoint /mcp (404 JSON elsewhere).
func Handler(s *mcp.Server, f *router.Facade) http.Handler {
	mcpH := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return s }, &mcp.StreamableHTTPOptions{Stateless: true, DisableLocalhostProtection: true})
	probe := probeHandler(f)
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch {
		case req.URL.Path == "/health":
			w.WriteHeader(200)
			_, _ = w.Write([]byte("ok"))
		case req.URL.Path == "/probe" && req.Method == http.MethodGet:
			probe(w, req)
		case req.URL.Path == "/mcp":
			mcpH.ServeHTTP(w, req)
		default:
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":"Not Found"}`))
		}
	})
}
