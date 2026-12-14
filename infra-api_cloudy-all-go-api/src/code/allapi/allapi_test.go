package allapi

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cloudyallapi/internal/ojson"
	"cloudyallapi/swaggerui"
)

// fixture: one upstream behind every service of a small peer map.
func fixtureServer(t *testing.T, handler http.HandlerFunc, env map[string]string) (*Server, *httptest.Server) {
	t.Helper()
	up := httptest.NewServer(handler)
	t.Cleanup(up.Close)
	port := strings.TrimPrefix(up.URL, "http://127.0.0.1:")
	svc := func(name, extra string) string {
		return `"` + name + `":{"ip":"127.0.0.1","ports":{"app":` + port + `},"vm":"vm1","healthcheck":"/hc"` + extra + `}`
	}
	api := `,"api":{"has_api":true,"type":"openapi","endpoint_count":4,"display_name":"D","description":"d","auth":"bearer","spec_url":"` + up.URL + `/spec.json"}`
	pm := `{"services":{` + strings.Join([]string{
		svc("alpha", api), svc("matomo", api), svc("ntfy", api), svc("ollama", api), svc("radicale", api), svc("syncthing", api), svc("maddy", api),
		svc("mcponly", `,"mcp":{"has_mcp":true,"tools_count":3,"transport":"http"}`), svc("plain", `,"api":{"has_api":false}`),
		`"1":{"ip":"127.0.0.1","ports":{"app":` + port + `},"api":{"has_api":true}}`,
	}, ",") + `}}`
	file := filepath.Join(t.TempDir(), "peer.json")
	if err := os.WriteFile(file, []byte(pm), 0o644); err != nil {
		t.Fatal(err)
	}
	e := map[string]string{"PEER_MAP_FILE": file}
	for k, v := range env {
		e[k] = v
	}
	s := New(Config{Env: func(k string) string { return e[k] }, Logf: func(string, ...any) {}, PeerMap: PeerMapOptions{DeployedRoot: t.TempDir()}})
	return s, up
}

type resp struct {
	status int
	h      http.Header
	body   string
}

func call(s *Server, method, target, remote string, hdr map[string]string, body string) resp {
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, target, rd)
	req.RequestURI = target
	if remote != "" {
		req.RemoteAddr = remote + ":1234"
	} else {
		req.RemoteAddr = "127.0.0.1:1234"
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	return resp{rec.Code, rec.Header(), rec.Body.String()}
}

var jsonCT = map[string]string{"Content-Type": "application/json"}

func TestEmbeddedPeerMapLoads(t *testing.T) {
	s := New(Config{Env: func(string) string { return "" }, Logf: func(string, ...any) {}, PeerMap: PeerMapOptions{DeployedRoot: t.TempDir()}})
	if n := len(s.Registry.List()); n < 40 {
		t.Fatalf("only %d services loaded from the embedded snapshot", n)
	}
	if b, ok := s.Registry.BaseURL("matomo"); !ok || b != "http://10.0.0.6:8080" {
		t.Errorf("matomo base %q %v", b, ok)
	}
	if _, ok := s.Reach.URL("matomo"); !ok {
		t.Error("matomo has no probe target")
	}
	if !strings.Contains(s.Registry.Source, "embedded snapshot") {
		t.Errorf("source %q", s.Registry.Source)
	}
}

func TestPeerMapCandidates(t *testing.T) {
	root := t.TempDir()
	tree := filepath.Join(root, "svc", "src")
	if err := os.MkdirAll(filepath.Join(tree, "code", "api"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tree, "build.json"), []byte(`{"name":"my-svc"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := FindDeclarationRoot(filepath.Join(tree, "code", "api")); got != tree {
		t.Errorf("declaration root %q, want %q", got, tree)
	}
	orphan := t.TempDir()
	if got := FindDeclarationRoot(orphan); got != "" && !strings.HasPrefix(orphan, got) {
		t.Errorf("an orphan directory resolved to %q", got)
	}
	c, err := PeerMapCandidates(PeerMapOptions{DeployedRoot: filepath.Join(root, "none"), EntryPoint: filepath.Join(tree, "code", "api", "index")})
	if err != nil || len(c) != 1 || c[0] != filepath.Join(tree, "build-my-svc.json") {
		t.Errorf("candidates %v %v", c, err)
	}
	// no derivable declaration RAISES, it never returns a quiet empty list
	if _, err := PeerMapCandidates(PeerMapOptions{DeployedRoot: filepath.Join(root, "none")}); err == nil || !strings.Contains(err.Error(), "peer map name is underivable") {
		t.Errorf("expected the underivable error, got %v", err)
	}
	if DescribeCandidates([]string{"/app/build-x.json"}) != "tried: /app/build-x.json" {
		t.Error("describeCandidates")
	}
	// an unparsable build.json tells nothing about the name: the next root is tried
	bad := filepath.Join(root, "bad")
	_ = os.MkdirAll(bad, 0o755)
	_ = os.WriteFile(filepath.Join(bad, "build.json"), []byte(`{nope`), 0o644)
	if _, err := PeerMapCandidates(PeerMapOptions{DeployedRoot: bad}); err == nil {
		t.Error("an unparsable declaration must not yield a guessed name")
	}
}

func TestRouterPrecedence(t *testing.T) {
	h := func(*Ctx) {}
	rt := NewRouter([]*Route{
		{Method: "GET", Path: "/", Handler: h}, {Method: "GET", Path: "/health", Handler: h}, {Method: "GET", Path: "/:service", Handler: h}, {Method: "GET", Path: "/:service/reach", Handler: h},
		{Method: "GET", Path: "/matomo/visits", Handler: h}, {Method: "POST", Path: "/:service/proxy", Handler: h}, {Method: "POST", Path: "/ntfy/publish", Handler: h},
		{Method: "GET", Path: "/docs/static/*", Handler: h}, {Method: "GET", Path: "/radicale/events/:collection", Handler: h},
	})
	cases := []struct {
		method, path, want string
	}{
		{"GET", "/health", "/health"}, {"GET", "/other", "/:service"}, {"GET", "/matomo/visits", "/matomo/visits"}, {"GET", "/matomo/reach", "/:service/reach"},
		{"POST", "/ntfy/proxy", "/:service/proxy"}, {"POST", "/ntfy/publish", "/ntfy/publish"}, {"GET", "/ntfy/publish", ""}, {"GET", "/health/", ""}, {"GET", "/", "/"},
		{"GET", "/docs/static/", "/docs/static/*"}, {"GET", "/docs/static/a/b", "/docs/static/*"}, {"GET", "/docs/static", ""}, {"HEAD", "/health", "/health"},
		{"GET", "/radicale/events/x", "/radicale/events/:collection"}, {"GET", "/radicale/events/", "/radicale/events/:collection"}, {"GET", "//health", ""}, {"GET", "/a//reach", ""}, {"DELETE", "/health", ""},
	}
	for _, c := range cases {
		r, _, bad := rt.Match(c.method, c.path)
		got := ""
		if r != nil {
			got = r.Path
		}
		if got != c.want || bad {
			t.Errorf("%s %s -> %q (bad %v), want %q", c.method, c.path, got, bad, c.want)
		}
	}
	if _, p, _ := rt.Match("GET", "/a%20b"); p["service"] != "a b" {
		t.Errorf("param not decoded: %v", p)
	}
	if _, _, bad := rt.Match("GET", "/a%ffb"); !bad {
		t.Error("invalid UTF-8 in a parameter is a bad URL")
	}
}

func TestValidation(t *testing.T) {
	body := sc(schemaNtfyPublish).Vals["body"].(*ojson.Obj)
	check := func(in, want string) {
		t.Helper()
		v, _ := ojson.Parse([]byte(in))
		_, err := Validate(body, v, "body")
		got := ""
		if err != nil {
			got = err.Error()
		}
		if got != want {
			t.Errorf("%s -> %q, want %q", in, got, want)
		}
	}
	check(`{"topic":"t","message":"m"}`, "")
	check(`{"topic":"t"}`, "body must have required property 'message'")
	check(`{}`, "body must have required property 'topic'")
	check(`[]`, "body must be object")
	check(`null`, "body must be object")
	check(`"s"`, "body must be object")
	check(`{"topic":{"a":1},"message":"m"}`, "body/topic must be string")
	check(`{"topic":"t","message":"m","priority":6}`, "body/priority must be <= 5")
	check(`{"topic":"t","message":"m","priority":0}`, "body/priority must be >= 1")
	check(`{"topic":"t","message":"m","priority":"x"}`, "body/priority must be number")
	check(`{"topic":"t","message":"m","priority":"3"}`, "")
	check(`{"topic":"t","message":"m","tags":{"a":1}}`, "body/tags must be array")
	check(`{"topic":"t","message":"m","tags":[["x"]]}`, "")
	check(`{"topic":"t","message":"m","tags":[["x","y"]]}`, "body/tags/0 must be string")
	check(`{"topic":5,"message":true}`, "")
	// coercion results
	v, _ := ojson.Parse([]byte(`{"topic":5,"message":true,"priority":"3","tags":"solo","title":null}`))
	out, err := Validate(body, v, "body")
	if err != nil {
		t.Fatal(err)
	}
	if got := string(ojson.Marshal(out)); got != `{"topic":"5","message":"true","priority":3,"tags":["solo"],"title":""}` {
		t.Errorf("coerced body %s", got)
	}
	// defaults and the proxy headers' additionalProperties
	gen := sc(schemaOllamaGenerate).Vals["body"].(*ojson.Obj)
	v, _ = ojson.Parse([]byte(`{"model":"m","prompt":"p"}`))
	out, _ = Validate(gen, v, "body")
	if got := string(ojson.Marshal(out)); got != `{"model":"m","prompt":"p","stream":false}` {
		t.Errorf("defaults %s", got)
	}
	px := sc(schemaProxy).Vals["body"].(*ojson.Obj)
	v, _ = ojson.Parse([]byte(`{"method":"GET","path":"/","headers":{"a/b":{"x":1}}}`))
	if _, err := Validate(px, v, "body"); err == nil || err.Error() != "body/headers/a~1b must be string" {
		t.Errorf("pointer escaping: %v", err)
	}
}

func TestOpenAPIShape(t *testing.T) {
	s, _ := fixtureServer(t, func(http.ResponseWriter, *http.Request) {}, nil)
	r := call(s, "GET", "/docs/json", "", nil, "")
	if r.status != 200 || r.h.Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("docs/json: %d %v", r.status, r.h)
	}
	v, err := ojson.Parse([]byte(r.body))
	if err != nil {
		t.Fatal(err)
	}
	root := v.(*ojson.Obj)
	if strings.Join(root.Keys, ",") != "openapi,info,components,paths,tags" {
		t.Errorf("document keys %v", root.Keys)
	}
	paths := root.Vals["paths"].(*ojson.Obj)
	ops := 0
	for _, p := range paths.Keys {
		ops += len(paths.Vals[p].(*ojson.Obj).Keys)
	}
	if ops != 25 {
		t.Errorf("%d operations, want 25 (endpoint_count)", ops)
	}
	if paths.Keys[0] != "/" || paths.Keys[1] != "/{service}" || paths.Keys[2] != "/{service}/reach" {
		t.Errorf("path order %v", paths.Keys[:4])
	}
	proxy := paths.Vals["/{service}/proxy"].(*ojson.Obj).Vals["post"].(*ojson.Obj)
	if strings.Join(proxy.Keys, ",") != "summary,tags,requestBody,parameters,responses" {
		t.Errorf("proxy operation keys %v", proxy.Keys)
	}
	if got := string(ojson.Marshal(proxy.Vals["parameters"])); got != `[{"schema":{"type":"string"},"in":"path","name":"service","required":true}]` {
		t.Errorf("path parameter %s", got)
	}
	visits := paths.Vals["/matomo/visits"].(*ojson.Obj).Vals["get"].(*ojson.Obj)
	if got := string(ojson.Marshal(visits.Vals["parameters"].([]any)[0])); got != `{"schema":{"type":"string","default":"1"},"in":"query","name":"idSite","required":false}` {
		t.Errorf("query parameter %s", got)
	}
	if _, hidden := paths.Vals["/health"]; hidden {
		t.Error("/health is hidden")
	}
}

func TestYAMLEmitter(t *testing.T) {
	doc := ojson.NewObj()
	doc.Set("a", "x")
	doc.Set("200", "y")
	doc.Set("n", ojson.Num(1))
	doc.Set("one", "1")
	doc.Set("yes", "true")
	doc.Set("empty", ojson.NewObj())
	doc.Set("list", []any{ojson.Num(1), "two", obj("k", "v", "k2", "v2")})
	info := ojson.NewObj()
	info.Set("description", "Unified gateway to all self-hosted service APIs. Proxies OpenAPI services and wraps custom REST/protocol services.")
	doc.Set("info", info)
	want := "a: x\n\"200\": y\nn: 1\none: \"1\"\nyes: \"true\"\nempty: {}\nlist:\n  - 1\n  - two\n  - k: v\n    k2: v2\ninfo:\n  description: Unified gateway to all self-hosted service APIs. Proxies OpenAPI\n    services and wraps custom REST/protocol services.\n"
	if got := MarshalYAML(doc); got != want {
		t.Errorf("yaml\n got: %q\nwant: %q", got, want)
	}
}

func TestParseXML(t *testing.T) {
	got, err := ParseXML(`<?xml version="1.0"?><a><b>1</b><b>x</b><c k="v">t</c><d/><e>true</e></a>`)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"?xml":{"@_version":"1.0"},"a":{"b":[1,"x"],"c":{"#text":"t","@_k":"v"},"d":"","e":true}}`
	if s := string(ojson.Marshal(got)); s != want {
		t.Errorf("xml\n got: %s\nwant: %s", s, want)
	}
	if _, err := ParseXML(`<r><a>x</r>`); err != nil {
		t.Logf("mismatched close tag: %v", err)
	}
	if _, err := ParseXML(`<r`); err == nil || err.Error() != "Cannot read properties of undefined (reading 'tagName')" {
		t.Errorf("unclosed tag: %v", err)
	}
	if _, err := ParseXML("<?xml version=\"1.0\"?><r><!-- c"); err == nil || err.Error() != "Comment is not closed." {
		t.Errorf("unclosed comment: %v", err)
	}
	for in, want := range map[string]string{"42": "42", "007": "7", "0x1F": "31", "3.50": "3.5", "1e3": "1000", "-5": "-5", "1 2": `"1 2"`, "1.": "1"} {
		doc, err := ParseXML("<r>" + in + "</r>")
		if err != nil {
			t.Fatal(err)
		}
		if got := string(ojson.Marshal(doc.(*ojson.Obj).Vals["r"])); got != want {
			t.Errorf("text %q -> %s, want %s", in, got, want)
		}
	}
}

func TestUpstreamBehaviour(t *testing.T) {
	var seen []string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		seen = append(seen, r.Method+" "+r.URL.RequestURI()+" "+string(b)+" "+strings.Join(r.Header.Values("Content-Type"), "|")+" ae="+r.Header.Get("Accept-Encoding"))
		switch {
		case strings.HasPrefix(r.URL.Path, "/redir"):
			w.Header().Set("Location", "/other")
			w.WriteHeader(302)
			_, _ = io.WriteString(w, " moved \n")
		case r.URL.Path == "/slow":
			time.Sleep(600 * time.Millisecond)
		case r.URL.Path == "/json":
			_, _ = io.WriteString(w, " \n{\"a\": 1}\n ")
		default:
			w.WriteHeader(404)
			_, _ = io.WriteString(w, "no")
		}
	}))
	defer up.Close()
	u := NewUpstream()
	r := u.Request("GET", up.URL+"/redir", "", 0, nil)
	if !r.OK || r.Status != 302 || r.Raw != "moved" || r.Error != "" {
		t.Errorf("redirect: %+v", r)
	}
	r = u.Request("GET", up.URL+"/json", "", 0, nil)
	if got := string(ojson.Marshal(r.Data)); got != `{"a":1}` || r.Raw != `{"a": 1}` {
		t.Errorf("json: %s %q", got, r.Raw)
	}
	r = u.Request("GET", up.URL+"/nf", "", 0, nil)
	if r.OK || r.Status != 404 || r.Error != "HTTP 404" || r.Data != "no" {
		t.Errorf("404: %+v", r)
	}
	// a body only for POST/PUT/PATCH; a caller Content-Type is sent in addition to the default one
	u.Request("DELETE", up.URL+"/d", `{"x":1}`, 0, nil)
	u.Request("POST", up.URL+"/p", `{"x":1}`, 0, []Header{{"Content-Type", "text/x"}})
	if seen[len(seen)-2] != "DELETE /d  application/json ae=" || seen[len(seen)-1] != `POST /p {"x":1} application/json|text/x ae=` {
		t.Errorf("wire: %q", seen[len(seen)-2:])
	}
	// the dot segments of the path are removed, the query is kept untouched
	u.Request("GET", up.URL+"/a/b/../c/./d?x=%20+1", "", 0, nil)
	if !strings.HasPrefix(seen[len(seen)-1], "GET /a/c/d?x=%20+1 ") {
		t.Errorf("target: %q", seen[len(seen)-1])
	}
	r = u.Request("GET", up.URL+"/slow", "", 100*time.Millisecond, nil)
	if r.OK || r.Status != 0 || r.Error != "curl failed" {
		t.Errorf("timeout: %+v", r)
	}
	r = u.Request("GET", "http://127.0.0.1:1/x", "", 0, nil)
	if r.Status != 0 || r.Error != "curl: (7) Failed to connect to 127.0.0.1 port 1 after 0 ms: Couldn't connect to server\n" {
		t.Errorf("refused: %+v", r)
	}
	for url, want := range map[string]string{
		"http://127.0.0.1:1/a b":     "curl: (3) URL rejected: Malformed input to a URL function\n",
		"http://127.0.0.1:99999/":    "curl: (3) URL rejected: Port number was not a decimal number between 0 and 65535\n",
		"http://127.0.0.1:12x/":      "curl: (3) URL rejected: Port number was not a decimal number between 0 and 65535\n",
		"http://:80/":                "curl: (3) URL rejected: No host part in the URL\n",
		"ftp://example.invalid/":     "curl: (1) Protocol \"ftp\" not supported\n",
		"http://nonexistent.invalid": "curl: (6) Could not resolve host: nonexistent.invalid\n",
	} {
		if r := u.Request("GET", url, "", 2*time.Second, nil); r.Error != want {
			if strings.Contains(url, "nonexistent") && r.Error != "" && r.Status == 0 {
				continue // a sandbox without a resolver answers differently; the message shape is covered elsewhere
			}
			t.Errorf("%s: %q, want %q", url, r.Error, want)
		}
	}
}

func TestAuthAndCORS(t *testing.T) {
	s, _ := fixtureServer(t, func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, `{}`) }, nil)
	if r := call(s, "GET", "/alpha", "10.0.0.7", nil, ""); r.status != 200 {
		t.Errorf("mesh: %d", r.status)
	}
	r := call(s, "GET", "/alpha", "203.0.113.9", nil, "")
	if r.status != 401 || r.body != "{\"error\":\"Unauthorized \u2014 use bearer token via Caddy\"}" {
		t.Errorf("non-mesh: %d %s", r.status, r.body)
	}
	if r := call(s, "GET", "/alpha", "203.0.113.9", map[string]string{"X-Auth-User": "me"}, ""); r.status != 200 {
		t.Errorf("X-Auth-User: %d", r.status)
	}
	if r := call(s, "GET", "/alpha", "203.0.113.9", map[string]string{"Remote-User": "me"}, ""); r.status != 200 {
		t.Errorf("Remote-User: %d", r.status)
	}
	for _, p := range []string{"/health", "/docs", "/docs/", "/docs/json", "/docs/yaml", "/docsfoo", "/docs/x"} {
		if r := call(s, "GET", p, "203.0.113.9", nil, ""); r.status == 401 {
			t.Errorf("%s must be public", p)
		}
	}
	if r := call(s, "GET", "/health?x=1", "203.0.113.9", nil, ""); r.status != 401 {
		t.Errorf("/health?x=1 is not a public path: %d", r.status)
	}
	if r := call(s, "GET", "/nope", "203.0.113.9", nil, ""); r.status != 401 {
		t.Errorf("the 404 handler runs the auth hook: %d", r.status)
	}
	pre := map[string]string{"Origin": "https://x.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization"}
	r = call(s, "OPTIONS", "/anything", "203.0.113.9", pre, "")
	if r.status != 204 || r.h.Get("Access-Control-Allow-Origin") != "https://x.example" || r.h.Get("Access-Control-Allow-Credentials") != "true" ||
		r.h.Get("Access-Control-Allow-Methods") != "GET,HEAD,PUT,PATCH,POST,DELETE" || r.h.Get("Access-Control-Allow-Headers") != "authorization" ||
		r.h.Get("Vary") != "Origin, Access-Control-Request-Headers" || r.h.Get("Content-Length") != "0" {
		t.Errorf("preflight: %d %v", r.status, r.h)
	}
	r = call(s, "OPTIONS", "/health", "", map[string]string{"Origin": "https://x.example"}, "")
	if r.status != 400 || r.body != "Invalid Preflight Request" || r.h.Get("Content-Type") != "text/plain" {
		t.Errorf("strict preflight: %d %q %v", r.status, r.body, r.h)
	}
	r = call(s, "GET", "/alpha", "", map[string]string{"Origin": "https://x.example"}, "")
	if r.h.Get("Access-Control-Allow-Origin") != "https://x.example" || r.h.Get("Vary") != "Origin" {
		t.Errorf("simple request: %v", r.h)
	}
}

func TestBodyRules(t *testing.T) {
	s, _ := fixtureServer(t, func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, `{}`) }, nil)
	cases := []struct {
		ct, body string
		status   int
		msg      string
	}{
		{"application/json", ``, 400, "Body cannot be empty when content-type is set to 'application/json'"},
		{"application/json", `{bad`, 400, "Body is not valid JSON but content-type is set to 'application/json'"},
		{"application/json", `{"__proto__":1}`, 400, "Body is not valid JSON but content-type is set to 'application/json'"},
		{"application/xml", `<a/>`, 415, "Unsupported Media Type"},
		{"text/plain", `x`, 400, "body must be object"},
		{"application/json", strings.Repeat("a", bodyLimit+1), 413, "Request body is too large"},
	}
	for _, c := range cases {
		r := call(s, "POST", "/ntfy/publish", "", map[string]string{"Content-Type": c.ct}, c.body)
		want := fmt.Sprintf(`{"error":%q,"statusCode":%d}`, c.msg, c.status)
		if r.status != c.status || r.body != want {
			t.Errorf("%s %.20q -> %d %s, want %d %s", c.ct, c.body, r.status, r.body, c.status, want)
		}
	}
	// a body on an unknown route is parsed first; an unsupported media type there is not an error
	if r := call(s, "POST", "/nope", "", map[string]string{"Content-Type": "application/xml"}, "<x/>"); r.status != 404 {
		t.Errorf("404 with xml: %d", r.status)
	}
	if r := call(s, "POST", "/nope", "", jsonCT, "{bad"); r.status != 400 {
		t.Errorf("404 with bad json: %d", r.status)
	}
}

func TestRoutesAgainstFakeUpstream(t *testing.T) {
	var last string
	s, up := fixtureServer(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		last = r.Method + " " + r.URL.RequestURI() + " " + string(b) + " auth=" + r.Header.Get("Authorization") + " key=" + r.Header.Get("X-API-Key")
		switch r.URL.Path {
		case "/spec.json":
			_, _ = io.WriteString(w, `{"openapi":"3.0.0"}`)
		case "/hc":
			_, _ = io.WriteString(w, `ok`)
		case "/rest/config":
			_, _ = io.WriteString(w, `"just a string"`)
		default:
			_, _ = io.WriteString(w, `{"ok":true}`)
		}
	}, map[string]string{"MATOMO_API_TOKEN": "t k", "SYNCTHING_API_KEY": "sk", "MAILU_API_KEY": "mk", "ALPHA_API_TOKEN": "at", "RADICALE_USER": "al", "RADICALE_PASSWORD": "pw"})
	r := call(s, "GET", "/", "", nil, "")
	if r.status != 200 || !strings.Contains(r.body, `"name":"alpha"`) || !strings.Contains(r.body, `"apiType":"openapi"`) || !strings.Contains(r.body, `"apiType":"mcp"`) {
		t.Errorf("list: %d %s", r.status, r.body)
	}
	if !strings.HasPrefix(r.body, `{"services":[{"name":"1",`) {
		t.Errorf("integer-like keys come first in JS object order: %.60s", r.body)
	}
	if r := call(s, "GET", "/alpha/reach", "", nil, ""); r.body != `{"service":"alpha","reachable":true,"status":200}` {
		t.Errorf("reach: %s", r.body)
	}
	if r := call(s, "GET", "/nohc/reach", "", nil, ""); r.status != 404 || r.body != `{"error":"Service 'nohc' not found or declares no healthcheck","reachable":false}` {
		t.Errorf("reach 404: %d %s", r.status, r.body)
	}
	if r := call(s, "GET", "/alpha/spec", "", nil, ""); r.body != `{"openapi":"3.0.0"}` {
		t.Errorf("spec: %s", r.body)
	}
	if r := call(s, "GET", "/mcponly/spec", "", nil, ""); r.status != 404 || r.body != `{"error":"Service 'mcponly' has no OpenAPI spec"}` {
		t.Errorf("no spec: %d %s", r.status, r.body)
	}
	call(s, "POST", "/alpha/proxy", "", jsonCT, `{"method":"POST","path":"/p?q=1","body":{"a":1},"headers":{"X-Custom":5}}`)
	if last != `POST /p?q=1 {"a":1} auth=Bearer at key=` {
		t.Errorf("proxy upstream: %q", last)
	}
	if r := call(s, "POST", "/mcponly/proxy", "", jsonCT, `{"method":"GET","path":"/"}`); r.status != 400 || r.body != `{"error":"Service 'mcponly' has no API"}` {
		t.Errorf("proxy no api: %d %s", r.status, r.body)
	}
	call(s, "GET", "/matomo/live?segment=a%3Db&idSite=2", "", nil, "")
	if !strings.Contains(last, "GET /?module=API&method=Live.getLastVisitsDetails&format=JSON&token_auth=t+k&idSite=2&period=day&date=today&segment=a%3Db ") {
		t.Errorf("matomo upstream: %q", last)
	}
	call(s, "GET", "/syncthing/status", "", nil, "")
	if !strings.Contains(last, "key=sk") {
		t.Errorf("syncthing key: %q", last)
	}
	call(s, "GET", "/mailu/domains", "", nil, "")
	if !strings.Contains(last, "auth=mk") {
		t.Errorf("mailu authorization is the bare key: %q", last)
	}
	call(s, "GET", "/radicale/calendars", "", nil, "")
	if !strings.Contains(last, "PROPFIND /al/") || !strings.Contains(last, "auth=Basic YWw6cHc=") {
		t.Errorf("radicale: %q", last)
	}
	// `"error" in config` on a string is a TypeError, answered 500
	if r := call(s, "GET", "/syncthing/folders", "", nil, ""); r.status != 500 || r.body != `{"error":"Cannot use 'in' operator to search for 'error' in just a string","statusCode":500}` {
		t.Errorf("folders on a string: %d %s", r.status, r.body)
	}
	if r := call(s, "POST", "/ntfy/publish", "", jsonCT, `{"topic":"t","message":"m","priority":9}`); r.status != 400 || r.body != `{"error":"body/priority must be <= 5","statusCode":400}` {
		t.Errorf("validation: %d %s", r.status, r.body)
	}
	if r := call(s, "GET", "/nope/deeper?x=1", "", nil, ""); r.status != 404 || r.body != `{"message":"Route GET:/nope/deeper?x=1 not found","error":"Not Found","statusCode":404}` {
		t.Errorf("404: %d %s", r.status, r.body)
	}
	_ = up
}

func TestStaticFiles(t *testing.T) {
	s, _ := fixtureServer(t, func(http.ResponseWriter, *http.Request) {}, nil)
	data, _ := swaggerui.Static("index.css")
	etag := fmt.Sprintf(`W/"%x-%x"`, len(data), swaggerui.ModTimeMS)
	r := call(s, "GET", "/docs/static/index.css", "", nil, "")
	if r.status != 200 || r.body != string(data) || r.h.Get("ETag") != etag || r.h.Get("Last-Modified") != "Sat, 26 Oct 1985 08:15:00 GMT" ||
		r.h.Get("Cache-Control") != "public, max-age=0" || r.h.Get("Accept-Ranges") != "bytes" || r.h.Get("Content-Type") != "text/css; charset=utf-8" {
		t.Errorf("static: %d %v", r.status, r.h)
	}
	if r := call(s, "GET", "/docs/static/index.css", "", map[string]string{"If-None-Match": etag}, ""); r.status != 304 || r.body != "" {
		t.Errorf("304: %d", r.status)
	}
	r = call(s, "GET", "/docs/static/index.css", "", map[string]string{"Range": "bytes=0-9"}, "")
	if r.status != 206 || r.body != string(data[:10]) || r.h.Get("Content-Range") != fmt.Sprintf("bytes 0-9/%d", len(data)) {
		t.Errorf("206: %d %v", r.status, r.h)
	}
	r = call(s, "GET", "/docs/static/index.css", "", map[string]string{"Range": "bytes=99999-"}, "")
	if r.status != 416 || r.body != `{"statusCode":416,"error":"Range Not Satisfiable","message":"Range Not Satisfiable"}` {
		t.Errorf("416: %d %s", r.status, r.body)
	}
	if r := call(s, "HEAD", "/docs/static/index.css", "", nil, ""); r.status != 200 || r.body != "" || r.h.Get("Content-Length") != fmt.Sprint(len(data)) {
		t.Errorf("HEAD: %d %v", r.status, r.h)
	}
	if r := call(s, "GET", "/docs/static/", "", nil, ""); r.status != 200 || !strings.HasPrefix(r.body, "<!-- HTML for static distribution bundle build -->") {
		t.Errorf("index: %d", r.status)
	}
	if r := call(s, "GET", "/docs/static/missing.js", "", nil, ""); r.status != 404 || !strings.Contains(r.body, "Route GET:/docs/static/missing.js not found") {
		t.Errorf("missing: %d %s", r.status, r.body)
	}
	if r := call(s, "GET", "/docs/static/index.html", "", nil, ""); r.status != 302 || r.h.Get("Location") != "/docs/" {
		t.Errorf("redirect: %d %v", r.status, r.h)
	}
	r = call(s, "GET", "/docs", "", nil, "")
	if !strings.Contains(r.body, `href="/docs/static/swagger-ui.css"`) {
		t.Errorf("index without slash: %s", r.body)
	}
	r = call(s, "GET", "/docs/", "", nil, "")
	if !strings.Contains(r.body, `href="./static/swagger-ui.css"`) {
		t.Errorf("index with slash: %s", r.body)
	}
	r = call(s, "GET", "/docs/static/swagger-initializer.js", "", nil, "")
	if !strings.Contains(r.body, "data:image/svg+xml;base64,") || !strings.Contains(r.body, "validatorUrl: null,") || !strings.Contains(r.body, "ui.initOAuth({})") {
		t.Errorf("initializer: %.200s", r.body)
	}
}

func TestSwaggerUILicences(t *testing.T) {
	names := swaggerui.Licences()
	for _, want := range []string{"fastify-swagger-ui/LICENSE", "swagger-ui-dist/LICENSE", "swagger-ui-dist/NOTICE", "swagger-ui-dist/swagger-ui-bundle.js.LICENSE.txt", "swagger-ui-dist/swagger-ui-standalone-preset.js.LICENSE.txt"} {
		found := false
		for _, n := range names {
			found = found || n == want
		}
		if !found {
			t.Errorf("licence file %s missing from the vendored set %v", want, names)
		}
	}
	apache, _ := swaggerui.Licence("swagger-ui-dist/LICENSE")
	if !strings.Contains(string(apache), "Apache License") || !strings.Contains(string(apache), "Version 2.0") {
		t.Error("the Apache-2.0 text is not the licence text")
	}
	mit, _ := swaggerui.Licence("fastify-swagger-ui/LICENSE")
	if !strings.HasPrefix(string(mit), "MIT License") {
		t.Error("the MIT text is not the licence text")
	}
	if len(swaggerui.StaticNames()) != 12 {
		t.Errorf("%d vendored static files, want 12", len(swaggerui.StaticNames()))
	}
}
