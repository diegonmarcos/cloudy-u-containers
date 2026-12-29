package router

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Facade is the router's agent-facing contract (#2110, 2.0.0), the Go port of mcp/facade.ts:
//
//	Search(query, limit)   ranked catalogue hits, or a domain overview for a broad query
//	Describe(name)         one tool's full entry
//	Call(name, args)       run one catalogued tool, or a raw backend tool named "<server>/<tool>"
//	ListServers()          the backends, aliases and catalogued tool counts
//
// Legacy names resolve too: "<server>/<tool>#<method>", the infra registry's dotted names and every server alias.
type Facade struct {
	Index  *SearchIndex
	Cat    *Catalogue
	Router *Router
	legacy map[string]*CatTool
}

// NewFacade indexes the catalogue and maps every legacy name (and server-alias spelling) to its tool.
func NewFacade(c *Catalogue, r *Router) *Facade {
	f := &Facade{Cat: c, Router: r, Index: NewSearchIndex(c), legacy: map[string]*CatTool{}}
	for i := range c.Tools {
		t := &c.Tools[i]
		for _, l := range t.Legacy {
			f.legacy[strings.ToLower(l)] = t
		}
		s := c.Servers[t.Backend.Server]
		for _, a := range s.Aliases {
			for _, l := range t.Legacy {
				if rest, ok := strings.CutPrefix(l, t.Backend.Server+"/"); ok {
					f.legacy[strings.ToLower(a+"/"+rest)] = t
				}
			}
		}
	}
	return f
}

// number mirrors JS Number(v) for a limit argument; ok=false means the default.
func number(v any) float64 {
	switch x := v.(type) {
	case nil:
		return LimitDefault
	case float64:
		return x
	case bool:
		if x {
			return 1
		}
		return 0
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return f
		}
		return math.NaN()
	}
	return math.NaN() // arrays and objects
}

// Search is search_tools: *Overview for a broad query, else *SearchResult.
func (f *Facade) Search(query, limit any) any {
	if IsBroad(query) {
		o := f.Index.Overview()
		return &o
	}
	r := f.Index.Search(query.(string), number(limit))
	return &r
}

// Raw is a backend tool named "<server>/<tool>" that the catalogue does not carry under its own name.
type Raw struct{ Server, Tool string }

func (f *Facade) resolve(name any) (*CatTool, *Raw, *Failure) {
	n, ok := name.(string)
	if !ok || strings.TrimSpace(n) == "" {
		return nil, nil, fail("name is required (find it with search_tools)")
	}
	k := strings.ToLower(strings.TrimSpace(n))
	if t, ok := f.Index.ByName[k]; ok {
		return t, nil, nil
	}
	if t, ok := f.legacy[k]; ok {
		return t, nil, nil
	}
	if slash := strings.Index(n, "/"); slash > 0 && !strings.Contains(n, "#") {
		return nil, &Raw{strings.TrimSpace(n[:slash]), strings.TrimSpace(n[slash+1:])}, nil
	}
	var near []string
	for _, h := range f.Index.Search(n, 5).Results {
		near = append(near, h.Name)
	}
	closest := ""
	if len(near) > 0 {
		closest = " Closest: " + strings.Join(near, ", ") + "."
	}
	return nil, nil, fail("unknown tool '%s'.%s Use search_tools {query} first.", n, closest)
}

type describedBackend struct {
	ToolBackend
	ServerAliases []string `json:"server_aliases"`
}

type example struct {
	Tool      string         `json:"tool"`
	Arguments map[string]any `json:"arguments"`
}

// Described is the describe_tool answer for a catalogued tool.
type Described struct {
	Name          string           `json:"name"`
	Group         string           `json:"group"`
	Access        string           `json:"access"`
	ReadOnlyGroup bool             `json:"read_only_group"`
	Description   string           `json:"description"`
	InputSchema   map[string]any   `json:"input_schema"`
	Backend       describedBackend `json:"backend"`
	LegacyNames   []string         `json:"legacy_names"`
	Example       example          `json:"example"`
}

// DescribedRaw is the describe_tool answer for a raw backend tool.
type DescribedRaw struct {
	Name string `json:"name"`
	Raw  bool   `json:"raw"`
	Note string `json:"note"`
}

// Describe is describe_tool: *Described, *DescribedRaw or *Failure.
func (f *Facade) Describe(name any) any {
	t, raw, fl := f.resolve(name)
	if fl != nil {
		return fl
	}
	if raw != nil {
		return &DescribedRaw{Name: raw.Server + "/" + raw.Tool, Raw: true, Note: "Raw backend tool (not catalogued under its own name). call_tool passes args straight through; the backend validates them. Prefer the catalogued names from search_tools."}
	}
	al := f.Cat.Servers[t.Backend.Server].Aliases
	if al == nil {
		al = []string{}
	}
	legacy := t.Legacy
	if legacy == nil {
		legacy = []string{}
	}
	return &Described{Name: t.Name, Group: t.Group, Access: t.Access, ReadOnlyGroup: t.ReadonlyGroup, Description: t.Description,
		InputSchema: t.InputSchema, Backend: describedBackend{t.Backend, al}, LegacyNames: legacy,
		Example: example{Tool: "call_tool", Arguments: map[string]any{"name": t.Name, "args": exampleArgs(t.InputSchema)}}}
}

func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

func exampleArgs(schema map[string]any) map[string]any {
	out := map[string]any{}
	req, _ := schema["required"].([]any)
	props, _ := schema["properties"].(map[string]any)
	for _, r := range req {
		k, _ := r.(string)
		typ := "value"
		if p, ok := props[k].(map[string]any); ok && p["type"] != nil {
			typ = jsString(p["type"])
		}
		out[k] = "<" + typ + ">"
	}
	return out
}

// validate is the minimal JSON-schema check for wrapper params (required, type string, pattern, no unknown keys).
func validate(schema map[string]any, args map[string]any) string {
	props, _ := schema["properties"].(map[string]any)
	req, _ := schema["required"].([]any)
	for _, r := range req {
		k, _ := r.(string)
		if v, ok := args[k]; !ok || v == "" {
			return fmt.Sprintf("missing required param '%s'", k)
		}
	}
	keys := make([]string, 0, len(args))
	for k := range args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := args[k]
		p, ok := props[k].(map[string]any)
		if !ok {
			if schema["additionalProperties"] == false {
				return fmt.Sprintf("unknown param '%s'", k)
			}
			continue
		}
		if p["type"] == "string" {
			if _, isStr := v.(string); !isStr {
				return fmt.Sprintf("param '%s' must be a string", k)
			}
		}
		if pat, _ := p["pattern"].(string); pat != "" {
			if re, err := regexp.Compile(pat); err == nil && !re.MatchString(jsString(v)) {
				return fmt.Sprintf("param '%s' does not match %s", k, pat)
			}
		}
	}
	return ""
}

var tplParam = regexp.MustCompile(`\{(\w+)\}`)

// BackendCall is the backend call built from a catalogued tool: its server, tool and the backend's own argument shape.
type BackendCall struct {
	Server, Tool string
	Args         map[string]any
}

// BuildCall builds the backend call of a catalogued tool (exported for tests).
func BuildCall(t *CatTool, args map[string]any) (*BackendCall, *Failure) {
	b := t.Backend
	a := args
	if len(b.Template) > 0 {
		if v := validate(t.InputSchema, args); v != "" {
			return nil, fail("%s: %s", t.Name, v)
		}
		a = map[string]any{}
		for k, tpl := range b.Template {
			a[k] = tplParam.ReplaceAllStringFunc(tpl, func(m string) string {
				p := m[1 : len(m)-1]
				if v, ok := args[p]; ok {
					return jsString(v)
				}
				return "undefined"
			})
		}
	}
	method := func() any {
		if b.Method == "" {
			return nil
		}
		return b.Method
	}
	switch b.ParamsMode {
	case "direct":
		return &BackendCall{b.Server, b.Tool, a}, nil
	case "object":
		out := map[string]any{"params": a}
		if m := method(); m != nil {
			out["method"] = m
		}
		return &BackendCall{b.Server, b.Tool, out}, nil
	case "json_string":
		raw, _ := json.Marshal(a)
		out := map[string]any{"params": string(raw)}
		if m := method(); m != nil {
			out["method"] = m
		}
		return &BackendCall{b.Server, b.Tool, out}, nil
	case "flat":
		out := map[string]any{}
		for k, v := range a {
			out[k] = v
		}
		if m := method(); m != nil {
			out["method"] = m
		}
		return &BackendCall{b.Server, b.Tool, out}, nil
	case "local":
		return nil, fail("%s: served only by the TypeScript router itself (mesh address), not by the Go shadow", t.Name)
	}
	return nil, fail("%s: unknown params_mode %s", t.Name, b.ParamsMode)
}

// Call is call_tool. args: nil = absent, JSONNull{} = explicit null, otherwise the decoded JSON value.
func (f *Facade) Call(ctx context.Context, name, args any) any {
	var a map[string]any
	switch v := args.(type) {
	case nil:
		a = map[string]any{}
	case map[string]any:
		a = v
	default:
		return fail("args must be an object")
	}
	t, raw, fl := f.resolve(name)
	if fl != nil {
		return fl
	}
	if raw != nil {
		return f.Router.Call(ctx, raw.Server, raw.Tool, a)
	}
	c, fl := BuildCall(t, a)
	if fl != nil {
		return fl
	}
	o := callOptions(ctx)
	o.Read = t.Access == "read"
	return f.Router.Call(WithCallOptions(ctx, o), c.Server, c.Tool, c.Args)
}

// ServerRow is one row of the 2.0.0 list_servers.
type ServerRow struct {
	Name           string   `json:"name"`
	Aliases        []string `json:"aliases"`
	Description    string   `json:"description"`
	CataloguedTool int      `json:"catalogued_tools"`
}

// ServerList is the 2.0.0 list_servers answer.
type ServerList struct {
	Servers    []ServerRow `json:"servers"`
	TotalTools int         `json:"total_tools"`
	Hint       string      `json:"hint"`
}

// ListServers is list_servers: every catalogue server in catalogue order with its tool count.
func (f *Facade) ListServers() ServerList {
	counts := map[string]int{}
	for _, t := range f.Cat.Tools {
		counts[t.Backend.Server]++
	}
	rows := []ServerRow{}
	for _, n := range f.Cat.ServerOrder {
		s := f.Cat.Servers[n]
		al := s.Aliases
		if al == nil {
			al = []string{}
		}
		rows = append(rows, ServerRow{n, al, s.Description, counts[n]})
	}
	return ServerList{Servers: rows, TotalTools: len(f.Cat.Tools), Hint: `search_tools {query} finds a tool across every server; raw backend tools: call_tool {name:"<server>/<tool>"}.`}
}
