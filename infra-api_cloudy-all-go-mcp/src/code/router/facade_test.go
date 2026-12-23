package router

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// Port of mcp/facade.test.ts (infra-api_cloudy-all-mcp): the 2.0.0 search surface contract.

func facadeWithBackend(t *testing.T) (*Facade, *fakeBackend) {
	t.Helper()
	c, err := LoadCatalogue()
	if err != nil {
		t.Fatal(err)
	}
	fb := &fakeBackend{tools: map[string][]string{}}
	for _, tl := range c.Tools {
		fb.tools[tl.Backend.Server] = append(fb.tools[tl.Backend.Server], tl.Backend.Tool)
	}
	for k := range fb.tools {
		fb.tools[k] = append(fb.tools[k], "c3_ops", "superapp")
	}
	r, err := New(DefaultCatalog(), fb, Options{SelfName: Self})
	if err != nil {
		t.Fatal(err)
	}
	return NewFacade(c, r), fb
}

func top(f *Facade, q string) string {
	r := f.Search(q, float64(5)).(*SearchResult)
	if len(r.Results) == 0 {
		return ""
	}
	return r.Results[0].Name
}

func TestFreshAgentFindsGcpIamAndPhoneAppsInOneSearch(t *testing.T) {
	f, _ := facadeWithBackend(t)
	if g := top(f, "grant a GCP IAM role"); g != "gcp.iam.grant_role" {
		t.Fatalf("top hit %s", g)
	}
	r := f.Search("grant a GCP IAM role", float64(5)).(*SearchResult)
	if r.Results[0].Access != "admin" || r.Results[0].InputSchema["properties"].(map[string]any)["role"] == nil {
		t.Fatalf("%+v", r.Results[0])
	}
	if g := top(f, "list phone apps"); g != "phone.apps.list" {
		t.Fatalf("top hit %s", g)
	}
}

func TestSearchLimitsAndBroadQueryOverview(t *testing.T) {
	f, _ := facadeWithBackend(t)
	if n := len(f.Search("docker", nil).(*SearchResult).Results); n != 5 {
		t.Fatalf("default limit gave %d", n)
	}
	if n := len(f.Search("docker", float64(50)).(*SearchResult).Results); n != LimitMax {
		t.Fatalf("max limit gave %d", n)
	}
	for _, q := range []any{"*", "", "all", nil} {
		o, ok := f.Search(q, float64(10)).(*Overview)
		if !ok || !o.Overview || o.TotalTools != len(f.Cat.Tools) {
			t.Fatalf("query %v: %+v", q, o)
		}
		if b, _ := json.Marshal(o); len(b) >= 4096 {
			t.Fatalf("overview is %d B", len(b))
		}
	}
}

func TestDescribeAndParamsModes(t *testing.T) {
	f, fb := facadeWithBackend(t)
	d := f.Describe("gcp.run_cli").(*Described)
	if !strings.Contains(d.Description, "Access: ADMIN") || !strings.Contains(d.Description, "Runs as:") || d.InputSchema["properties"].(map[string]any)["command"] == nil {
		t.Fatalf("%+v", d)
	}
	last := func() call { return fb.calls[len(fb.calls)-1] }
	f.Call(ctx, "gcp.run_cli", map[string]any{"command": "projects list"})
	if want := (call{"cloudy-c3-mcp", "infra_obs", map[string]any{"method": "vps_gcloud", "params": map[string]any{"command": "projects list"}}}); !reflect.DeepEqual(last(), want) {
		t.Fatalf("object mode: %+v", last())
	}
	f.Call(ctx, "workspace.calendar.list_calendars", map[string]any{"user_google_email": "x@y.z"})
	if last().a["params"] != `{"user_google_email":"x@y.z"}` {
		t.Fatalf("json_string mode: %+v", last())
	}
	f.Call(ctx, "gpersonal.gmail_search", map[string]any{"query": "is:unread"})
	if !reflect.DeepEqual(last().a, map[string]any{"query": "is:unread", "method": "gmail_search"}) {
		t.Fatalf("flat mode: %+v", last())
	}
	f.Call(ctx, "code.pub.graph.search", map[string]any{"query": "caddy"})
	if want := (call{"cloudy-cgc-pub-mcp", "cgc.codegraph.search", map[string]any{"query": "caddy"}}); !reflect.DeepEqual(last(), want) {
		t.Fatalf("direct mode: %+v", last())
	}
}

func TestWrappersBuildTheCommandAndRefuseInjection(t *testing.T) {
	f, fb := facadeWithBackend(t)
	f.Call(ctx, "gcp.iam.grant_role", map[string]any{"project": "my-proj-1", "member": "user:a@b.com", "role": "roles/editor"})
	got := fb.calls[len(fb.calls)-1].a["params"].(map[string]any)["command"]
	if got != "projects add-iam-policy-binding my-proj-1 --member=user:a@b.com --role=roles/editor --condition=None --format=json" {
		t.Fatalf("command %v", got)
	}
	n := len(fb.calls)
	bad := f.Call(ctx, "gcp.iam.grant_role", map[string]any{"project": "my-proj-1", "member": "user:a@b.com --impersonate-service-account=x", "role": "roles/editor"})
	if isFail(bad) == nil || len(fb.calls) != n {
		t.Fatalf("injection reached the backend: %v", bad)
	}
	if v := validate(map[string]any{"properties": map[string]any{"a": map[string]any{"type": "string"}}, "required": []any{"a"}, "additionalProperties": false}, map[string]any{}); v != "missing required param 'a'" {
		t.Fatalf("validate: %s", v)
	}
}

func TestLegacyNamesAndRawToolsStayCallable(t *testing.T) {
	f, fb := facadeWithBackend(t)
	last := func() call { return fb.calls[len(fb.calls)-1] }
	f.Call(ctx, "cloud-infra-mcp/infra_obs#vps_gcloud", map[string]any{"command": "auth"})
	if last().a["method"] != "vps_gcloud" {
		t.Fatalf("%+v", last())
	}
	f.Call(ctx, "obs.debug.vps_gcloud", map[string]any{"command": "auth"})
	if last().t != "infra_obs" {
		t.Fatalf("%+v", last())
	}
	f.Call(ctx, "cloud-infra-mcp/c3_ops", map[string]any{"method": "x"})
	if want := (call{"cloudy-c3-mcp", "c3_ops", map[string]any{"method": "x"}}); !reflect.DeepEqual(last(), want) {
		t.Fatalf("%+v", last())
	}
	if isFail(f.Describe("no.such.tool")) == nil {
		t.Fatal("unknown tool must fail")
	}
	if f1 := isFail(f.Call(ctx, "obs.metrics", JSONNull{})); f1 == nil || f1.Text != "args must be an object" {
		t.Fatalf("%v", f1)
	}
}

func TestEveryCatalogueTupleResolvesAndServersAreOrdered(t *testing.T) {
	f, _ := facadeWithBackend(t)
	for _, tl := range f.Cat.Tools {
		if got, _, fl := f.resolve(tl.Name); fl != nil || got.Name != tl.Name {
			t.Fatalf("%s does not resolve", tl.Name)
		}
		if _, ok := f.Cat.Servers[tl.Backend.Server]; !ok {
			t.Fatalf("%s: unknown server %s", tl.Name, tl.Backend.Server)
		}
	}
	ls := f.ListServers()
	if len(ls.Servers) != len(f.Cat.Servers) || ls.TotalTools != len(f.Cat.Tools) {
		t.Fatalf("%+v", ls)
	}
}

func TestVerdictFailsOnDeadServerFifthToolBudgetAndDrift(t *testing.T) {
	names := []string{"search_tools", "describe_tool", "call_tool", "list_servers"}
	ok := func() ProbeReport {
		n := 1
		return ProbeReport{Surface: SurfaceReport{Names: names, Bytes: 100, Budget: 2048}, SnapshotMissing: map[string][]string{},
			Servers: map[string]ServerProbe{"a": {URLs: []UrlResult{{URL: "http://a", OK: true, Tools: &n}}}}}
	}
	if v := Verdict(ok(), names); len(v) != 0 {
		t.Fatalf("%v", v)
	}
	dead := ok()
	dead.Servers["a"] = ServerProbe{URLs: append(dead.Servers["a"].URLs, UrlResult{URL: "https://c3-pvt/a/mcp", Error: "initialize HTTP 404"})}
	extra := ok()
	extra.Surface.Names = append(append([]string{}, names...), "list_tools")
	big := ok()
	big.Surface.Bytes = 4096
	drift := ok()
	drift.SnapshotMissing = map[string][]string{"a": {"new_tool"}}
	for n, r := range map[string]ProbeReport{"dead": dead, "extra": extra, "big": big, "drift": drift} {
		if v := Verdict(r, names); len(v) != 1 {
			t.Fatalf("%s: %v", n, v)
		}
	}
}

func TestDefaultCatalogIsTheCatalogueServersInOrder(t *testing.T) {
	c, _ := LoadCatalogue()
	d := DefaultCatalog()
	if len(c.Servers) != len(c.ServerOrder) {
		t.Fatalf("%d %d", len(c.Servers), len(c.ServerOrder))
	}
	// Every catalogue server is a routed backend, in order, except the router's own local tools: that entry
	// is Self and only Self, and it declares no url.
	var backends, local []string
	for _, n := range c.ServerOrder {
		if s := c.Servers[n]; s.Local {
			if len(s.URLs) != 0 {
				t.Fatalf("local server %s declares urls %v", n, s.URLs)
			}
			local = append(local, n)
		} else {
			backends = append(backends, n)
		}
	}
	if len(local) != 1 || local[0] != Self {
		t.Fatalf("local servers %v, want only %s", local, Self)
	}
	if len(d) != len(backends) {
		t.Fatalf("%d %d", len(d), len(backends))
	}
	for i, n := range backends {
		if d[i].Name != n {
			t.Fatalf("order differs at %d: %s vs %s", i, d[i].Name, n)
		}
		if len(d[i].URLs) == 0 {
			t.Fatalf("backend %s has no url", n)
		}
	}
}
