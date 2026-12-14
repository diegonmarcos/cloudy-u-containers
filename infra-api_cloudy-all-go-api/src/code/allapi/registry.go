package allapi

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	"cloudyallapi/internal/ojson"
)

// This file is registry/{definitions,index,peer-map,reach}.ts: the service catalogue the gateway serves is data-driven from
// the container's own derived peer map (build-<name>.json, the `.services` map the derive stamps for every container).

// embeddedPeerMap is the snapshot of the derived peer map (1_cloud-configs/dist/build-cloudy-all-api.json of the fleet
// repository), carried so the Go image, which has no /app, still knows the fleet. A peer map found at a Node-compatible
// path or named by PEER_MAP_FILE always wins over it.
//
//go:embed data/build-cloudy-all-api.json
var embeddedPeerMap []byte

// ---- JavaScript value helpers (the TS reads untyped JSON; `??`, truthiness and template literals have JS semantics) ----

// isNullish is `v == null`: absent or JSON null.
func isNullish(v any) bool { return v == nil }

// truthy is JS truthiness over a parsed JSON value.
func truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case ojson.Num:
		return t != 0 && !math.IsNaN(float64(t))
	case float64:
		return t != 0 && !math.IsNaN(t)
	}
	return true
}

// jsString is String(v) / `${v}` for the shapes a JSON file can hold.
func jsString(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case undefinedValue:
		return "undefined"
	case string:
		return t
	case bool:
		if t {
			return "true"
		}
		return "false"
	case ojson.Num:
		return ojson.FormatNumber(float64(t))
	case float64:
		return ojson.FormatNumber(t)
	case int:
		return fmt.Sprint(t)
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			if e == nil {
				continue
			}
			parts[i] = jsString(e)
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// undefinedValue is a JS undefined that must still print (`${undefined}`).
type undefinedValue struct{}

// getKey is obj[key] on a value that may not be an object (the TS uses optional chaining): absent -> nil, found=false.
func getKey(v any, key string) (any, bool) {
	o, ok := v.(*ojson.Obj)
	if !ok || o == nil {
		return nil, false
	}
	x, ok := o.Vals[key]
	return x, ok
}

func isObj(v any) bool { _, ok := v.(*ojson.Obj); return ok }

// coalesce is `a ?? b`.
func coalesce(a, b any) any {
	if !isNullish(a) {
		return a
	}
	return b
}

// ---- types ----

// Service is registry/types.ts ServiceDefinition. Values keep their JSON types because the TS never validates them.
type Service struct {
	Name        string
	DisplayName any
	Description any
	VM          any // nil = undefined (omitted when serialised)
	WgIP        any
	Port        float64
	Domain      any // nil = absent
	BaseURL     string
	API         *ojson.Obj // nil = absent
	MCP         *ojson.Obj // nil = absent
}

// Obj is the object JSON.stringify(svc) writes: the key order of the TS object literal and its conditional spreads.
func (s *Service) Obj() *ojson.Obj {
	o := ojson.NewObj()
	o.Set("name", s.Name)
	o.Set("displayName", undef(s.DisplayName))
	o.Set("description", undef(s.Description))
	o.Set("vm", undef(s.VM))
	o.Set("wgIp", undef(s.WgIP))
	o.Set("port", ojson.Num(s.Port))
	o.Set("baseUrl", s.BaseURL)
	if s.Domain != nil {
		o.Set("domain", s.Domain)
	}
	if s.API != nil {
		o.Set("api", s.API)
	}
	if s.MCP != nil {
		o.Set("mcp", s.MCP)
	}
	return o
}

// undef turns the "absent" marker into ojson's omitted member. A JSON null stays null.
func undef(v any) any {
	if _, ok := v.(undefinedValue); ok {
		return ojson.Undefined{}
	}
	return v
}

// Registry is registry/index.ts ServiceRegistry.
type Registry struct {
	order    []string
	services map[string]*Service
	Source   string
}

// List is registry.list(): insertion order.
func (r *Registry) List() []*Service {
	out := make([]*Service, 0, len(r.order))
	for _, n := range r.order {
		out = append(out, r.services[n])
	}
	return out
}

// Get is registry.get(name).
func (r *Registry) Get(name string) *Service { return r.services[name] }

// BaseURL is registry.getBaseUrl(name): http://<wgIp>:<port>, "" and false for an unknown service.
func (r *Registry) BaseURL(name string) (string, bool) {
	s := r.services[name]
	if s == nil {
		return "", false
	}
	return "http://" + jsString(s.WgIP) + ":" + ojson.FormatNumber(s.Port), true
}

// ---- peer map location (registry/peer-map.ts) ----

// deployedRoot is the image root the TS checks first.
const deployedRoot = "/app"

// FindDeclarationRoot is findDeclarationRoot: the nearest ancestor of start that holds a build.json, or "".
func FindDeclarationRoot(start string) string {
	dir, err := filepath.Abs(start)
	if err != nil {
		return ""
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "build.json")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

// PeerMapOptions are the inputs of the lookup, so a test can fabricate a container layout.
type PeerMapOptions struct {
	DeployedRoot string // default /app
	EntryPoint   string // the program being run; its directory is where the development root is searched from
}

// DeclarationRoots is declarationRoots().
func DeclarationRoots(o PeerMapOptions) []string {
	root := o.DeployedRoot
	if root == "" {
		root = deployedRoot
	}
	if o.EntryPoint != "" {
		if dev := FindDeclarationRoot(filepath.Dir(o.EntryPoint)); dev != "" {
			return []string{root, dev}
		}
	}
	return []string{root}
}

// PeerMapCandidates is peerMapCandidates(): build-<name>.json beside each build.json whose "name" is readable. It returns an error
// (the TS throws) when no root yields a readable declaration: a guessed filename would give an empty registry that reports nothing.
func PeerMapCandidates(o PeerMapOptions) ([]string, error) {
	roots := DeclarationRoots(o)
	var cands []string
	for _, root := range roots {
		own := filepath.Join(root, "build.json")
		raw, err := os.ReadFile(own)
		if err != nil {
			continue
		}
		var decl struct {
			Name string `json:"name"`
		}
		if json.Unmarshal(raw, &decl) != nil {
			// A build.json we cannot parse tells us nothing about the peer map's name; try the next root.
			continue
		}
		if decl.Name != "" {
			cands = append(cands, filepath.Join(root, "build-"+decl.Name+".json"))
		}
	}
	if len(cands) == 0 {
		return nil, fmt.Errorf("peer map name is underivable: no build.json with a \"name\" was readable in any of %s. Refusing to guess a filename - a guessed name yields an empty registry that reports no error, which is the failure this module exists to prevent", strings.Join(roots, ", "))
	}
	return cands, nil
}

// DescribeCandidates is describeCandidates().
func DescribeCandidates(c []string) string { return "tried: " + strings.Join(c, ", ") }

// ---- loading ----

// PeerMap is one loaded peer map: where it came from and its `.services` entries in file order.
type PeerMap struct {
	Source   string
	Names    []string
	Services map[string]*ojson.Obj
}

// LoadPeerMap resolves the peer map. Order: PEER_MAP_FILE (explicit), the Node-compatible candidates (/app/build-<name>.json and
// the development tree), then the embedded snapshot. logf receives the loader's own diagnostics (the TS writes them to stderr).
func LoadPeerMap(env func(string) string, o PeerMapOptions, logf func(string, ...any)) *PeerMap {
	var cands []string
	if p := env("PEER_MAP_FILE"); p != "" {
		cands = append(cands, p)
	}
	if c, err := PeerMapCandidates(o); err == nil {
		cands = append(cands, c...)
	} else if env("PEER_MAP_FILE") == "" {
		logf("[definitions] %v", err)
	}
	for _, p := range cands {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		pm, err := parsePeerMap(raw, p)
		if err != nil {
			logf("[definitions] failed to parse %s: %v", p, err)
			continue
		}
		return pm
	}
	pm, err := parsePeerMap(embeddedPeerMap, "embedded snapshot (data/build-cloudy-all-api.json)")
	if err != nil {
		logf("[definitions] embedded peer map unreadable: %v", err)
		return &PeerMap{Source: "none", Services: map[string]*ojson.Obj{}}
	}
	logf("[definitions] peer map unreadable at %s - using the embedded snapshot", DescribeCandidates(cands))
	return pm
}

func parsePeerMap(raw []byte, source string) (*PeerMap, error) {
	v, err := ojson.Parse([]byte(ojson.ReplaceInvalidUTF8(raw)))
	if err != nil {
		return nil, err
	}
	pm := &PeerMap{Source: source, Services: map[string]*ojson.Obj{}}
	root, ok := v.(*ojson.Obj)
	if !ok {
		return pm, nil
	}
	sv, _ := root.Get("services")
	svc, ok := sv.(*ojson.Obj)
	if !ok {
		return pm, nil
	}
	for _, k := range jsKeyOrder(svc) {
		if e, ok := svc.Vals[k].(*ojson.Obj); ok {
			pm.Names = append(pm.Names, k)
			pm.Services[k] = e
		} else {
			// Object.entries gives the entry, and the TS then reads fields of a non-object: an empty entry is the closest equal.
			pm.Names = append(pm.Names, k)
			pm.Services[k] = ojson.NewObj()
		}
	}
	return pm, nil
}

// jsKeyOrder is Object.keys order: integer-like keys ascending first, then the rest in insertion order.
func jsKeyOrder(o *ojson.Obj) []string {
	var ints, rest []string
	for _, k := range o.Keys {
		if isArrayIndex(k) {
			ints = append(ints, k)
		} else {
			rest = append(rest, k)
		}
	}
	// stable numeric sort of the integer keys
	for i := 1; i < len(ints); i++ {
		for j := i; j > 0 && cmpIndex(ints[j-1], ints[j]) > 0; j-- {
			ints[j-1], ints[j] = ints[j], ints[j-1]
		}
	}
	return append(ints, rest...)
}

func isArrayIndex(k string) bool {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return false
	}
	var n uint64
	for _, c := range k {
		if c < '0' || c > '9' {
			return false
		}
		n = n*10 + uint64(c-'0')
	}
	return n < 4294967295
}

func cmpIndex(a, b string) int {
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}

// pickPort is pickPort/pickAppPort: ports.app when it is a number, else the first numeric port, else 0.
func pickPort(ports any) float64 {
	po, ok := ports.(*ojson.Obj)
	if !ok {
		return 0
	}
	if v, ok := po.Vals["app"]; ok {
		if n, ok := num(v); ok {
			return n
		}
	}
	for _, k := range jsKeyOrder(po) {
		if n, ok := num(po.Vals[k]); ok {
			return n
		}
	}
	return 0
}

func num(v any) (float64, bool) {
	switch t := v.(type) {
	case ojson.Num:
		return float64(t), true
	case float64:
		return t, true
	}
	return 0, false
}

// NewRegistry is definitions.ts loadRegistry() + the ServiceRegistry constructor.
func NewRegistry(pm *PeerMap) *Registry {
	r := &Registry{services: map[string]*Service{}, Source: pm.Source}
	for _, name := range pm.Names {
		s := pm.Services[name]
		api, _ := s.Get("api")
		mcp, _ := s.Get("mcp")
		hasAPI := false
		if v, ok := getKey(api, "has_api"); ok && v == true {
			hasAPI = true
		}
		hasMCP := false
		if v, ok := getKey(mcp, "has_mcp"); ok && v == true {
			hasMCP = true
		}
		if !hasAPI && !hasMCP {
			continue
		}
		ports, _ := s.Get("ports")
		port := pickPort(ports)
		if port == 0 {
			continue
		}
		get := func(o any, k string) any { v, _ := getKey(o, k); return v }
		ip, ipOK := s.Get("ip")
		var wgIP any = ip
		if !ipOK {
			wgIP = undefinedValue{}
		}
		vm, vmOK := s.Get("vm")
		var vmV any = vm
		if !vmOK {
			vmV = undefinedValue{}
		}
		sDesc, _ := s.Get("description")
		apiDisp, mcpDisp := get(api, "display_name"), get(mcp, "display_name")
		def := &Service{Name: name, WgIP: wgIP, VM: vmV, Port: port}
		def.DisplayName = coalesce(coalesce(apiDisp, mcpDisp), name)
		def.Description = coalesce(coalesce(coalesce(sDesc, get(api, "description")), get(mcp, "description")), "")
		def.BaseURL = "http://" + jsString(wgIP) + ":" + ojson.FormatNumber(port)
		if d, _ := s.Get("domain"); truthy(d) {
			def.Domain = strings.SplitN(jsString(d), "/", 2)[0]
		}
		if hasAPI && isObj(api) {
			o := ojson.NewObj()
			o.Set("type", coalesce(get(api, "type"), "custom-rest"))
			if v := get(api, "spec_url"); truthy(v) {
				o.Set("specUrl", v)
			} else if v := get(api, "api_url"); truthy(v) {
				o.Set("specUrl", v)
			}
			if v := get(api, "spec_path"); truthy(v) {
				o.Set("specPath", v)
			}
			if v := get(api, "base_path"); truthy(v) {
				o.Set("basePath", v)
			}
			o.Set("endpointCount", coalesce(get(api, "endpoint_count"), ojson.Num(0)))
			o.Set("description", coalesce(get(api, "description"), ""))
			if v := get(api, "auth"); truthy(v) {
				o.Set("auth", v)
			}
			def.API = o
		}
		if hasMCP && isObj(mcp) {
			o := ojson.NewObj()
			o.Set("transport", coalesce(get(mcp, "transport"), "streamable-http"))
			if v := get(mcp, "endpoint_path"); truthy(v) {
				o.Set("endpointPath", v)
			}
			o.Set("toolsCount", coalesce(get(mcp, "tools_count"), ojson.Num(0)))
			o.Set("resourcesCount", coalesce(get(mcp, "resources_count"), ojson.Num(0)))
			o.Set("promptsCount", coalesce(get(mcp, "prompts_count"), ojson.Num(0)))
			o.Set("description", coalesce(get(mcp, "description"), ""))
			if v := get(mcp, "auth"); truthy(v) {
				o.Set("auth", v)
			}
			if v := get(mcp, "sdk"); truthy(v) {
				o.Set("sdk", v)
			}
			def.MCP = o
		}
		if _, dup := r.services[name]; !dup {
			r.order = append(r.order, name)
		}
		r.services[name] = def
	}
	return r
}

// ReachMap is reach.ts: the health-probe URL of every container that declares ip, an app port and a healthcheck.
type ReachMap struct {
	urls map[string]string
	keys []string
}

// NewReachMap builds the map from the same peer map.
func NewReachMap(pm *PeerMap) *ReachMap {
	m := &ReachMap{urls: map[string]string{}}
	for _, name := range pm.Names {
		s := pm.Services[name]
		ports, _ := s.Get("ports")
		port := pickPort(ports)
		ip, _ := s.Get("ip")
		hc, _ := s.Get("healthcheck")
		if !truthy(ip) || port == 0 || !truthy(hc) {
			continue
		}
		if _, dup := m.urls[name]; !dup {
			m.keys = append(m.keys, name)
		}
		m.urls[name] = "http://" + jsString(ip) + ":" + ojson.FormatNumber(port) + jsString(hc)
	}
	return m
}

// URL is getReachUrl: "" and false when the container is unknown or declares no healthcheck.
func (m *ReachMap) URL(name string) (string, bool) {
	u, ok := m.urls[name]
	return u, ok
}

// Names is reachServiceNames().
func (m *ReachMap) Names() []string { return append([]string(nil), m.keys...) }
