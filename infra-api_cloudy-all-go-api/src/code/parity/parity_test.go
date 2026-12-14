//go:build parity

// Parity harness: the Node service (infra-api_cloudy-all-api/src/code/api/index.ts under tsx, the reference; npm ci runs once
// here) and the Go port get identical environments (one fixture peer map, their own fake upstream services, the same tokens in
// the environment) and the SAME ordered request list. Status, selected headers and raw bodies must be identical, and so must
// everything the fakes saw. Requests from a non-mesh address (127.0.0.2) exercise the auth hook. PARITY_MUTATE=1 gives the Go
// side a different Matomo token; the harness must then report differing requests.
package parity

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"cloudyallapi/allapi"
	"cloudyallapi/swaggerui"
)

// ---- fake upstream ----

type hit struct {
	Method, URI, Body                                    string
	Auth, APIKey, Custom, Num, CType, Accept, TokenQuery string
}

type upstream struct {
	srv  *httptest.Server
	mu   sync.Mutex
	mode string
	hits []hit
}

const radicaleXML = `<?xml version='1.0' encoding='utf-8'?>
<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CR="urn:ietf:params:xml:ns:carddav"><response><href>/alice/</href><propstat><prop><resourcetype><collection /></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response><response><href>/alice/cal/</href><propstat><prop><displayname>Calendar &amp; Co</displayname><resourcetype><collection /><C:calendar /></resourcetype><getcontenttype>text/calendar</getcontenttype></prop><status>HTTP/1.1 200 OK</status></propstat></response><response><href>/alice/contacts/</href><propstat><prop><displayname>Contacts</displayname><resourcetype><collection /><CR:addressbook /></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat><propstat><prop><getcontenttype /></prop><status>HTTP/1.1 404 Not Found</status></propstat></response></multistatus>`

// xmlDocs are the documents the xml:<name> modes serve; each exercises a path of the fast-xml-parser port.
var xmlDocs = map[string]string{
	"radicale":  radicaleXML,
	"values":    "<?xml version=\"1.0\"?><r><n>42</n><f>3.50</f><z>007</z><h>0x1F</h><e>1e3</e><b>true</b><c>false</c><s> padded </s><neg>-5</neg><zero>0</zero><dot>1.</dot><sp>1 2</sp></r>",
	"attrs":     "<?xml version=\"1.0\"?><r a='1' b=\"two\" c = \"3\" d><x k=\"v\">text</x><x k=\"w\"/><x>t2</x><y/><z>  </z></r>",
	"entities":  "<?xml version=\"1.0\"?><r q=\"a&quot;b&amp;c\">&lt;tag&gt; &apos;x&apos; &#39;y&#39; &amp;amp; &unknown; &#x41;</r>",
	"cdata":     "<?xml version=\"1.0\"?><r><![CDATA[<raw> & 5 ]]><![CDATA[true]]><![CDATA[]]>tail</r>",
	"comment":   "<?xml version=\"1.0\"?><!-- c1 --><r><!-- c2 -->a<!-- c3 -->b</r>",
	"mixed":     "<?xml version=\"1.0\"?><r>one<i>x</i>two<i>y</i>three</r>",
	"repeat":    "<?xml version=\"1.0\"?><r><i>1</i><i>2</i><i>3</i><j>a</j><i>4</i></r>",
	"doctype":   "<?xml version=\"1.0\"?><!DOCTYPE r [<!ENTITY e \"expanded &amp; text\"><!ENTITY f \"F\"><!ELEMENT r (#PCDATA)><!ATTLIST r id ID #IMPLIED><!NOTATION n SYSTEM \"x\">]><r>&e; and &f;</r>",
	"doctype2":  "<?xml version=\"1.0\"?><!DOCTYPE r [<!ENTITY e SYSTEM \"file:///x\">]><r>x</r>",
	"doctype3":  "<?xml version=\"1.0\"?><!DOCTYPE r [<!-- c --><!BOGUS x>]><r>x</r>",
	"unclosed":  "<?xml version=\"1.0\"?><r><a>x</r>",
	"unclosed2": "<?xml version=\"1.0\"?><r",
	"stray":     "<?xml version=\"1.0\"?></r><x/>",
	"textroot":  "<?xml version=\"1.0\"?>just text",
	"pi":        "<?xml version=\"1.0\"?><?pi data?><r/>",
	"ns":        "<?xml version=\"1.0\"?><D:r xmlns:D=\"DAV:\"><D:a D:x=\"1\">v</D:a></D:r>",
	"empty":     "<?xml version=\"1.0\"?>",
	"text":      "<?xml version=\"1.0\"?><#text>x</#text>",
	"deep":      "<?xml version=\"1.0\"?>" + strings.Repeat("<a>", 102) + "x" + strings.Repeat("</a>", 102),
	"crlf":      "<?xml version=\"1.0\"?>\r\n<r>\r\nline1\r\nline2\r\n</r>",
	"proto":     "<?xml version=\"1.0\"?><r><__proto__>x</__proto__><a __proto__=\"1\" constructor=\"2\">y</a></r>",
	"unicode":   "<?xml version=\"1.0\"?><r>h\u00e9llo \u4e16\u754c \U0001F600</r>",
}

func newUpstream(t *testing.T) *upstream {
	u := &upstream{mode: "json"}
	u.srv = httptest.NewServer(http.HandlerFunc(u.serve))
	t.Cleanup(u.srv.Close)
	return u
}

func (u *upstream) set(m string) {
	u.mu.Lock()
	u.mode = m
	u.mu.Unlock()
}

func (u *upstream) serve(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	u.mu.Lock()
	mode := u.mode
	u.hits = append(u.hits, hit{Method: r.Method, URI: r.URL.RequestURI(), Body: string(b), Auth: r.Header.Get("Authorization"), APIKey: r.Header.Get("X-Api-Key"),
		Custom: r.Header.Get("X-Custom"), Num: r.Header.Get("X-Num"), CType: strings.Join(r.Header.Values("Content-Type"), "|"), Accept: r.Header.Get("Accept")})
	u.mu.Unlock()
	js := func(status int, body string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
	switch {
	case mode == "json":
		js(200, `{"a":1,"list":[1,2,{"b":null}],"folders":[{"id":"f1"}],"s":"\u00e9","big":12345678901234567890}`)
	case mode == "json-spaced":
		js(200, "  \n\t{\"a\": 1,\n \"b\" : [ 1 , 2 ]}\n  ")
	case mode == "null":
		js(200, "null")
	case mode == "str":
		js(200, `"quoted \" text"`)
	case mode == "num":
		js(200, "42")
	case mode == "zero":
		js(200, "0")
	case mode == "false":
		js(200, "false")
	case mode == "true":
		js(200, "true")
	case mode == "array":
		js(200, "[1,2]")
	case mode == "text":
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "plain text\n")
	case mode == "empty":
		w.WriteHeader(200)
	case mode == "204":
		w.WriteHeader(204)
	case mode == "304":
		w.WriteHeader(304)
	case mode == "301":
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(301)
		_, _ = io.WriteString(w, "moved")
	case mode == "308":
		w.Header().Set("Location", "https://example.invalid/")
		js(308, `{"moved":true}`)
	case mode == "404":
		js(404, `{"error":"nf"}`)
	case mode == "404text":
		w.WriteHeader(404)
		_, _ = io.WriteString(w, "nope")
	case mode == "500":
		w.WriteHeader(500)
		_, _ = io.WriteString(w, "boom")
	case mode == "errkey":
		js(200, `{"error":"upstream said","folders":[1]}`)
	case mode == "foldersnull":
		js(200, `{"folders":null}`)
	case mode == "nofolders":
		js(200, `{"x":1}`)
	case mode == "gzip":
		var gz bytes.Buffer
		zw := gzip.NewWriter(&gz)
		_, _ = zw.Write([]byte(`{"zipped":true}`))
		_ = zw.Close()
		w.Header().Set("Content-Encoding", "gzip")
		_, _ = w.Write(gz.Bytes())
	case mode == "badutf8":
		w.WriteHeader(200)
		_, _ = w.Write([]byte("ok \xff\xfe bytes"))
	case mode == "reset":
		if hj, ok := w.(http.Hijacker); ok {
			c, _, _ := hj.Hijack()
			_ = c.Close()
		}
	case mode == "garbage":
		if hj, ok := w.(http.Hijacker); ok {
			c, _, _ := hj.Hijack()
			_, _ = c.Write([]byte("garbage\r\n\r\n"))
			_ = c.Close()
		}
	case strings.HasPrefix(mode, "xml:"):
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(207)
		_, _ = io.WriteString(w, xmlDocs[strings.TrimPrefix(mode, "xml:")])
	case mode == "xml404":
		w.WriteHeader(404)
		_, _ = io.WriteString(w, xmlDocs["radicale"])
	default:
		js(200, `{"mode":"`+mode+`"}`)
	}
}

func (u *upstream) snapshot() []hit {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]hit(nil), u.hits...)
}

// ---- fixture peer map ----

func peerMap(port int) string {
	p := fmt.Sprint(port)
	ent := func(name, extra string) string {
		return `"` + name + `":{"ip":"127.0.0.1","ports":{"app":` + p + `},"vm":"oci-apps"` + extra + `}`
	}
	api := func(typ, extra string) string {
		return `,"api":{"has_api":true,"has_web_ui":false,"type":"` + typ + `","base_path":"/x","endpoint_count":3,"display_name":"API ` + typ + `","description":"desc ` + typ + `","auth":"bearer"` + extra + `}`
	}
	mcp := `,"mcp":{"has_mcp":true,"transport":"streamable-http","endpoint_path":"/mcp","tools_count":7,"resources_count":1,"prompts_count":2,"display_name":"MCP thing","description":"mcp desc","auth":"bearer","sdk":"ts-sdk"}`
	parts := []string{
		ent("alpha", `,"healthcheck":"/health","domain":"alpha.example.org/api/v1","description":"Alpha service"`+api("openapi", `,"spec_url":"http://127.0.0.1:`+p+`/openapi.json","spec_path":"/openapi.json"`)),
		ent("beta", `,"description":"Beta MCP only"`+mcp+`,"api":{"has_api":false,"api_path":null}`),
		ent("gamma", `,"healthcheck":"/g"`+`,"api":{"has_api":true,"type":"no-api","endpoint_count":0,"description":"none"}`+strings.Replace(mcp, `,"mcp"`, `,"mcp"`, 1)),
		ent("delta", `,"description":"Delta with api_url"`+`,"api":{"has_api":true,"api_url":"http://127.0.0.1:`+p+`/delta-spec","description":"delta api"}`),
		`"dead":{"ip":"127.0.0.1","ports":{"app":1},"vm":"oci-apps","healthcheck":"/h","api":{"has_api":true,"type":"custom-rest","endpoint_count":1}}`,
		`"noport":{"ip":"127.0.0.1","ports":{},"vm":"oci-apps","api":{"has_api":true}}`,
		ent("plain", `,"healthcheck":"/ping","api":{"has_api":false}`),
		ent("nohc", `,"api":{"has_api":false}`),
		`"novm":{"ip":"127.0.0.1","ports":{"main":` + p + `},"api":{"has_api":true,"type":"custom-rest","display_name":7,"endpoint_count":"9"},"description":"No vm"}`,
		ent("matomo", `,"healthcheck":"/","domain":"analytics.example.org/matomo"`+api("custom-rest", "")),
		ent("maddy", `,"description":"mail"`+api("custom-rest", "")),
		ent("ntfy", `,"healthcheck":"/","description":"push"`+api("custom-rest", "")),
		ent("syncthing", `,"description":"sync"`+api("custom-rest", "")),
		ent("ollama", `,"description":"llm"`+api("custom-rest", "")),
		ent("radicale", `,"description":"cal"`+api("custom-rest", "")),
		`"1234":{"ip":"127.0.0.1","ports":{"app":` + p + `},"vm":"x","api":{"has_api":true}}`,
	}
	return `{"_warning":"parity fixture","services":{` + strings.Join(parts, ",") + `}}`
}

// ---- instances ----

type inst struct {
	url string
	up  *upstream
}

func freePort(t *testing.T) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	_, p, _ := net.SplitHostPort(l.Addr().String())
	return p
}

var fixtureEnv = map[string]string{
	"MATOMO_API_TOKEN": "tok en&=/\u00e9", "SYNCTHING_API_KEY": "st-key", "MAILU_API_KEY": "mailu-key",
	"RADICALE_USER": "alice", "RADICALE_PASSWORD": "p:w d", "ALPHA_API_TOKEN": "alpha-tok",
}

// ---- requests ----

type spec struct {
	Method  string
	Path    string
	Headers map[string]string
	Body    string
	Mode    string // upstream behaviour for this request ("" = json)
	Other   bool   // send from 127.0.0.2: not a mesh address, so the auth hook applies
	Loose   bool   // compare the status only
}

type rec struct {
	Status  int
	Headers map[string]string
	Body    string
}

var cmpHeaders = []string{"Content-Type", "Content-Length", "Cache-Control", "Etag", "Last-Modified", "Accept-Ranges", "Content-Range", "Location",
	"Vary", "Access-Control-Allow-Origin", "Access-Control-Allow-Credentials", "Access-Control-Allow-Methods", "Access-Control-Allow-Headers",
	"Access-Control-Expose-Headers", "Access-Control-Max-Age", "Content-Security-Policy", "X-Content-Type-Options"}

var afterMs = regexp.MustCompile(`after \d+ ms`)

func clientFor(other bool) *http.Client {
	d := &net.Dialer{}
	if other {
		d.LocalAddr = &net.TCPAddr{IP: net.ParseIP("127.0.0.2")}
	}
	return &http.Client{
		Transport:     &http.Transport{DialContext: d.DialContext, DisableCompression: true, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       60 * time.Second,
	}
}

func do(t *testing.T, base string, s spec, port int) rec {
	t.Helper()
	m := s.Method
	if m == "" {
		m = "GET"
	}
	var body io.Reader
	if s.Body != "" {
		body = strings.NewReader(s.Body)
	}
	req, err := http.NewRequest(m, base+s.Path, body)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range s.Headers {
		req.Header.Set(k, v)
	}
	res, err := clientFor(s.Other).Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", m, s.Path, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	r := rec{Status: res.StatusCode, Headers: map[string]string{}}
	norm := func(x string) string {
		if port <= 0 {
			return x
		}
		return strings.ReplaceAll(x, fmt.Sprint(port), "PORT")
	}
	for _, h := range cmpHeaders {
		if v := res.Header.Values(h); len(v) > 0 {
			// net/http cannot send a content-length on a 204 or 304, nor a content-type on a 304 (Node sends them): not compared
			if (h == "Content-Length" && (res.StatusCode == 204 || res.StatusCode == 304)) || (h == "Content-Type" && res.StatusCode == 304) {
				continue
			}
			r.Headers[h] = norm(strings.Join(v, ", "))
		}
	}
	if len(b) > 65536 {
		sum := sha256.Sum256(b)
		r.Body = fmt.Sprintf("sha256:%s len=%d", hex.EncodeToString(sum[:]), len(b))
	} else {
		r.Body = norm(string(b))
	}
	orig := r.Body
	r.Body = afterMs.ReplaceAllString(r.Body, "after N ms")
	// the Node image's curl (7.88.1) says "Couldn't connect to server", newer curl "Could not connect to server"
	r.Body = strings.ReplaceAll(r.Body, "Could not connect to server", "Couldn't connect to server")
	if r.Body != orig && r.Headers["Content-Length"] != "" {
		r.Headers["Content-Length"] = fmt.Sprint(len(r.Body))
	}
	return r
}

func requests() []spec {
	j := map[string]string{"Content-Type": "application/json"}
	jp := func(path, body string) spec { return spec{Method: "POST", Path: path, Headers: j, Body: body} }
	g := func(path, mode string) spec { return spec{Path: path, Mode: mode} }
	var rs []spec
	add := func(s ...spec) { rs = append(rs, s...) }

	// registry
	add(spec{Path: "/health"}, spec{Method: "HEAD", Path: "/health"}, spec{Path: "/health?x=1"}, spec{Path: "/health/"}, spec{Path: "/"}, spec{Method: "HEAD", Path: "/"}, spec{Path: "/?x=1"},
		spec{Path: "/alpha"}, spec{Method: "HEAD", Path: "/alpha"}, spec{Path: "/beta"}, spec{Path: "/gamma"}, spec{Path: "/delta"}, spec{Path: "/dead"}, spec{Path: "/novm"}, spec{Path: "/noport"},
		spec{Path: "/plain"}, spec{Path: "/missing"}, spec{Path: "/Alpha"}, spec{Path: "/alpha/"}, spec{Path: "/al%70ha"}, spec{Path: "/%E2%82%AC"}, spec{Path: "/a%2Fb"}, spec{Path: "/a%20b"},
		spec{Path: "/1234"}, spec{Path: "/favicon.ico"}, spec{Path: "/matomo"}, spec{Path: "/%C3%BC"}, spec{Path: "//health"}, spec{Path: "/alpha//reach"})
	// reach
	for _, m := range []string{"json", "500", "301", "empty", "404"} {
		add(g("/alpha/reach", m))
	}
	add(g("/dead/reach", ""), g("/plain/reach", ""), g("/nohc/reach", ""), g("/beta/reach", ""), g("/missing/reach", ""), g("/gamma/reach", ""), g("/novm/reach", ""), g("/alpha/reach/", ""), g("/matomo/reach", "json"), g("/ntfy/reach?x=1", "json"), g("/docs/reach", ""), g("/a%2Fb/reach", ""))
	add(spec{Method: "HEAD", Path: "/alpha/reach"}, spec{Method: "POST", Path: "/alpha/reach", Headers: j, Body: "{}"})
	// spec
	for _, m := range []string{"json", "text", "empty", "null", "500", "num", "zero", "false", "true", "str", "array", "json-spaced", "gzip", "badutf8", "reset", "garbage"} {
		add(g("/alpha/spec", m))
	}
	add(g("/beta/spec", ""), g("/delta/spec", "json"), g("/missing/spec", ""), g("/dead/spec", ""), g("/gamma/spec", ""), g("/plain/spec", ""), g("/docs/spec", ""), g("/novm/spec", ""))

	// proxy
	proxy := func(svc, body, mode string) spec { s := jp("/"+svc+"/proxy", body); s.Mode = mode; return s }
	for _, m := range []string{"json", "text", "empty", "204", "304", "301", "404", "404text", "500", "null", "str", "num", "zero", "false", "gzip", "badutf8", "reset", "garbage", "json-spaced"} {
		add(proxy("alpha", `{"method":"GET","path":"/x?q=1"}`, m))
	}
	add(proxy("alpha", `{"method":"POST","path":"/p","body":{"a":1,"b":[1,2]}}`, ""),
		proxy("alpha", `{"method":"PUT","path":"/p","body":"abc"}`, ""),
		proxy("alpha", `{"method":"PATCH","path":"/p","body":[1,{"x":null}]}`, ""),
		proxy("alpha", `{"method":"POST","path":"/p","body":0}`, ""),
		proxy("alpha", `{"method":"POST","path":"/p","body":false}`, ""),
		proxy("alpha", `{"method":"POST","path":"/p","body":""}`, ""),
		proxy("alpha", `{"method":"POST","path":"/p","body":null}`, ""),
		proxy("alpha", `{"method":"POST","path":"/p","body":5}`, ""),
		proxy("alpha", `{"method":"DELETE","path":"/p","body":{"ignored":true}}`, ""),
		proxy("alpha", `{"method":"GET","path":"/h","headers":{"X-Custom":"v1","X-Num":5}}`, ""),
		proxy("alpha", `{"method":"GET","path":"/h","headers":{"Authorization":"mine","X-Custom":"v2"}}`, ""),
		proxy("alpha", `{"method":"GET","path":"/h","headers":{"authorization":"lower","X-Custom":["one"]}}`, ""),
		proxy("alpha", `{"method":"GET","path":"/h","headers":{"X-Custom":true,"X-Num":null}}`, ""),
		proxy("alpha", `{"method":"GET","path":5}`, ""),
		proxy("alpha", `{"method":"GET","path":""}`, ""),
		proxy("alpha", `{"method":"GET","path":"/x","extra":1}`, ""),
		proxy("beta", `{"method":"GET","path":"/x"}`, ""),
		proxy("gamma", `{"method":"GET","path":"/x"}`, ""),
		proxy("novm", `{"method":"GET","path":"/x"}`, ""),
		proxy("missing", `{"method":"GET","path":"/x"}`, ""),
		proxy("dead", `{"method":"GET","path":"/x"}`, ""),
		proxy("dead", `{"method":"POST","path":"/x","body":{"a":1}}`, ""),
		proxy("matomo", `{"method":"GET","path":"/"}`, ""),
		proxy("docs", `{"method":"GET","path":"/"}`, ""),
		// validation
		proxy("alpha", `{"path":"/x"}`, ""), proxy("alpha", `{"method":"GET"}`, ""), proxy("alpha", `{}`, ""), proxy("alpha", `{"method":"TRACE","path":"/x"}`, ""),
		proxy("alpha", `{"method":5,"path":"/x"}`, ""), proxy("alpha", `{"method":"get","path":"/x"}`, ""), proxy("alpha", `{"method":["GET"],"path":"/x"}`, ""),
		proxy("alpha", `{"method":["GET","POST"],"path":"/x"}`, ""), proxy("alpha", `{"method":"GET","path":{"a":1}}`, ""), proxy("alpha", `{"method":"GET","path":["/a","/b"]}`, ""),
		proxy("alpha", `{"method":"GET","path":"/x","headers":[1]}`, ""), proxy("alpha", `{"method":"GET","path":"/x","headers":"s"}`, ""),
		proxy("alpha", `{"method":"GET","path":"/x","headers":{"a":{"b":1}}}`, ""), proxy("alpha", `{"method":"GET","path":"/x","headers":{"a/b":{}}}`, ""),
		proxy("alpha", `{"method":"GET","path":"/x","headers":{"a~b":[1,2]}}`, ""), proxy("alpha", `{"method":"GET","path":"/x","headers":null}`, ""),
		proxy("alpha", `[1]`, ""), proxy("alpha", `null`, ""), proxy("alpha", `"str"`, ""), proxy("alpha", `5`, ""), proxy("alpha", `true`, ""),
		proxy("alpha", `{bad`, ""), proxy("alpha", `{"__proto__":{"x":1},"method":"GET","path":"/x"}`, ""), proxy("alpha", `{"constructor":{"prototype":{}},"method":"GET","path":"/x"}`, ""),
		proxy("alpha", `{"a":{"__proto__":1}}`, ""), proxy("alpha", `{"method":"GET","path":"/x"} trailing`, ""), proxy("alpha", ` `, ""), proxy("alpha", ``, ""),
		spec{Method: "POST", Path: "/alpha/proxy"},
		spec{Method: "POST", Path: "/alpha/proxy", Body: `{"method":"GET","path":"/x"}`},
		spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Content-Type": "text/plain"}, Body: `{"method":"GET","path":"/x"}`},
		spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Content-Type": "application/xml"}, Body: `<a/>`},
		spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Content-Type": "application/json; charset=utf-8"}, Body: `{"method":"GET","path":"/x"}`},
		spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Content-Type": "Application/JSON"}, Body: `{"method":"GET","path":"/x"}`},
		spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Content-Type": "not a type"}, Body: `x`},
		spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Content-Type": "application/vnd.api+json"}, Body: `{}`},
		spec{Method: "GET", Path: "/alpha/proxy"}, spec{Method: "PUT", Path: "/alpha/proxy", Headers: j, Body: `{}`}, spec{Method: "DELETE", Path: "/alpha/proxy"},
		spec{Method: "POST", Path: "/alpha/proxy/", Headers: j, Body: `{}`}, spec{Method: "HEAD", Path: "/alpha/proxy"})

	// matomo
	for _, m := range []string{"json", "text", "404", "null", "empty", "num", "500", "gzip"} {
		add(g("/matomo/visits", m))
	}
	add(g("/matomo/visits?idSite=3&period=week&date=2024-01-01", ""), g("/matomo/visits?idSite=&period=&date=", ""), g("/matomo/visits?idSite=1&idSite=2", ""),
		g("/matomo/visits?idSite=a%20b+c&period=%E2%82%AC", ""), g("/matomo/visits?idSite=%zz", ""), g("/matomo/visits?unknown=1&idSite", ""),
		g("/matomo/visits?idSite=a&idSite", ""), g("/matomo/visits?=x&&&a=b=c", ""), g("/matomo/visits?idSite=%E4", ""), g("/matomo/visits/", ""), g("/matomo/visits?__proto__=1", ""),
		g("/matomo/sites", ""), g("/matomo/sites?idSite=9", ""), g("/matomo/actions", ""), g("/matomo/actions?date=yesterday", ""), g("/matomo/referrers", ""), g("/matomo/referrers?period=month", ""),
		g("/matomo/live", ""), g("/matomo/live?segment=visitorType==new;country!=fr", ""), g("/matomo/live?segment=", ""), g("/matomo/live?segment=a&segment=b", ""), g("/matomo/live?idSite=2&segment=x%26y", ""),
		spec{Method: "HEAD", Path: "/matomo/visits"}, spec{Method: "POST", Path: "/matomo/visits", Headers: j, Body: "{}"}, spec{Method: "DELETE", Path: "/matomo/sites"})

	// syncthing
	for _, p := range []string{"/syncthing/status", "/syncthing/config", "/syncthing/devices", "/syncthing/folders"} {
		for _, m := range []string{"json", "text", "404", "null", "empty", "array", "num", "str", "true", "errkey", "foldersnull", "nofolders", "500", "204"} {
			add(g(p, m))
		}
	}
	add(spec{Method: "HEAD", Path: "/syncthing/folders"}, g("/syncthing/folders/", ""), g("/syncthing/nope", ""))
	// mailu
	for _, p := range []string{"/mailu/domains", "/mailu/users", "/mailu/aliases"} {
		for _, m := range []string{"json", "404", "text", "null"} {
			add(g(p, m))
		}
	}
	add(g("/mailu", ""), g("/mailu/other", ""))
	// ntfy
	for _, m := range []string{"json", "text", "empty", "404", "500", "null", "204", "reset"} {
		add(g("/ntfy/health", m))
	}
	npub := func(body string) spec { s := jp("/ntfy/publish", body); return s }
	add(npub(`{"topic":"t","message":"m"}`), npub(`{"topic":"t","message":"m","title":"T","priority":4,"tags":["a","b"]}`), npub(`{"topic":"t","message":"m","title":""}`),
		npub(`{"topic":"t","message":"m","priority":"3"}`), npub(`{"topic":"t","message":"m","priority":true}`), npub(`{"topic":"t","message":"m","priority":0}`),
		npub(`{"topic":"t","message":"m","priority":6}`), npub(`{"topic":"t","message":"m","priority":5.5}`), npub(`{"topic":"t","message":"m","priority":"x"}`),
		npub(`{"topic":"t","message":"m","priority":null}`), npub(`{"topic":"t","message":"m","priority":""}`), npub(`{"topic":"t","message":"m","priority":" 2 "}`),
		npub(`{"topic":"t","message":"m","priority":"0x3"}`), npub(`{"topic":"t","message":"m","priority":[4]}`), npub(`{"topic":"t","message":"m","priority":{"a":1}}`),
		npub(`{"topic":"t","message":"m","tags":"solo"}`), npub(`{"topic":"t","message":"m","tags":[]}`), npub(`{"topic":"t","message":"m","tags":[1,true,null]}`),
		npub(`{"topic":"t","message":"m","tags":[["x"]]}`), npub(`{"topic":"t","message":"m","tags":{"a":1}}`), npub(`{"topic":"t","message":"m","tags":5}`), npub(`{"topic":"t","message":"m","tags":null}`),
		npub(`{"topic":5,"message":true}`), npub(`{"topic":null,"message":null}`), npub(`{"topic":"t"}`), npub(`{"message":"m"}`), npub(`{}`), npub(`{"topic":{"a":1},"message":"m"}`),
		npub(`{"topic":["a"],"message":"m"}`), npub(`{"topic":["a","b"],"message":"m"}`), npub(`{"topic":"t","message":"m","title":5}`), npub(`{"topic":"t","message":"m","title":["T"]}`),
		npub(`{"topic":"t","message":"m","extra":{"deep":1}}`), npub(`{"topic":"\u00e9\"\\","message":"line\nbreak"}`), npub(`[]`), npub(`null`),
		spec{Method: "POST", Path: "/ntfy/publish", Headers: map[string]string{"Content-Type": "text/plain"}, Body: "hello"},
		g("/ntfy/publish", ""), spec{Method: "PUT", Path: "/ntfy/publish", Headers: j, Body: "{}"}, spec{Method: "POST", Path: "/ntfy/health", Headers: j, Body: "{}"})
	for _, m := range []string{"404", "500", "text", "empty", "null"} {
		s := npub(`{"topic":"t","message":"m"}`)
		s.Mode = m
		add(s)
	}

	// ollama
	for _, m := range []string{"json", "404", "text", "null"} {
		add(g("/ollama/models", m))
	}
	add(jp("/ollama/generate", `{"model":"m","prompt":"p"}`), jp("/ollama/generate", `{"model":"m","prompt":"p","stream":true}`), jp("/ollama/generate", `{"model":"m","prompt":"p","stream":"yes"}`),
		jp("/ollama/generate", `{"model":"m","prompt":"p","stream":"true"}`), jp("/ollama/generate", `{"model":"m","prompt":"p","stream":1}`), jp("/ollama/generate", `{"model":"m","prompt":"p","stream":2}`),
		jp("/ollama/generate", `{"model":"m","prompt":"p","stream":null}`), jp("/ollama/generate", `{"model":5,"prompt":false}`), jp("/ollama/generate", `{"model":"m"}`), jp("/ollama/generate", `{"prompt":"p"}`),
		jp("/ollama/generate", `{"model":"m","prompt":"p","options":{"x":1}}`), jp("/ollama/generate", `{"model":"m","prompt":"p\u00e9"}`), jp("/ollama/generate", `{}`), jp("/ollama/generate", `[]`),
		jp("/ollama/chat", `{"model":"m","messages":[{"role":"user","content":"hi"}]}`), jp("/ollama/chat", `{"model":"m","messages":[]}`),
		jp("/ollama/chat", `{"model":"m","messages":{"role":"user","content":"hi"}}`), jp("/ollama/chat", `{"model":"m","messages":[{"role":"user"}]}`),
		jp("/ollama/chat", `{"model":"m","messages":[{"role":"user","content":"a"},{"content":"b"}]}`), jp("/ollama/chat", `{"model":"m","messages":[{"role":1,"content":2,"extra":true}]}`),
		jp("/ollama/chat", `{"model":"m","messages":"text"}`), jp("/ollama/chat", `{"model":"m","messages":null}`), jp("/ollama/chat", `{"model":"m","messages":[null]}`),
		jp("/ollama/chat", `{"model":"m","messages":[["x"]]}`), jp("/ollama/chat", `{"messages":[]}`), jp("/ollama/chat", `{"model":"m"}`), jp("/ollama/chat", `{"model":"m","messages":[{"role":{"a":1},"content":"x"}]}`))
	for _, m := range []string{"404", "500", "text"} {
		s := jp("/ollama/chat", `{"model":"m","messages":[{"role":"user","content":"hi"}]}`)
		s.Mode = m
		add(s)
	}

	// radicale
	for _, p := range []string{"/radicale/calendars", "/radicale/contacts", "/radicale/events/cal", "/radicale/events/a%20b", "/radicale/events/%E2%82%AC"} {
		for _, m := range []string{"xml:radicale", "json", "text", "404", "xml404", "null", "empty", "500"} {
			add(g(p, m))
		}
	}
	for name := range xmlDocs {
		add(g("/radicale/calendars", "xml:"+name))
	}
	add(g("/radicale/events", ""), g("/radicale/events/", ""), g("/radicale/events/a/b", ""), g("/radicale/calendars/", ""), spec{Method: "HEAD", Path: "/radicale/calendars"})

	// 404s, methods, bodies on unknown routes
	add(spec{Path: "/nope"}, spec{Path: "/nope/deep/path"}, spec{Path: "/nope?a=b&c=d"}, spec{Method: "HEAD", Path: "/nope"}, spec{Method: "DELETE", Path: "/health"}, spec{Method: "POST", Path: "/health"},
		spec{Method: "PUT", Path: "/"}, spec{Method: "PATCH", Path: "/alpha"}, spec{Method: "POST", Path: "/", Headers: j, Body: "{}"}, spec{Method: "GET", Path: "/ntfy/proxy"},
		spec{Method: "POST", Path: "/ntfy/reach", Headers: j, Body: "{}"}, spec{Method: "GET", Path: "/ntfy/publish/x"}, spec{Method: "TRACE", Path: "/health"},
		spec{Method: "POST", Path: "/nope", Headers: j, Body: `{bad`}, spec{Method: "POST", Path: "/nope", Headers: j, Body: ``}, spec{Method: "POST", Path: "/nope", Headers: j, Body: `{"ok":1}`},
		spec{Method: "POST", Path: "/nope", Headers: map[string]string{"Content-Type": "text/plain"}, Body: "x"}, spec{Method: "POST", Path: "/nope", Headers: map[string]string{"Content-Type": "application/xml"}, Body: "<x/>"},
		spec{Method: "POST", Path: "/nope", Body: "raw no content type"}, spec{Method: "PUT", Path: "/nope", Headers: j, Body: `{"__proto__":1}`}, spec{Method: "DELETE", Path: "/nope", Headers: j, Body: `{}`},
		spec{Method: "POST", Path: "/nope", Headers: map[string]string{"Content-Type": "not a type"}, Body: "x"})

	// CORS
	origin := map[string]string{"Origin": "https://c3.example.org"}
	pre := map[string]string{"Origin": "https://c3.example.org", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type"}
	add(spec{Method: "OPTIONS", Path: "/health"}, spec{Method: "OPTIONS", Path: "/health", Headers: pre}, spec{Method: "OPTIONS", Path: "/nope", Headers: pre}, spec{Method: "OPTIONS", Path: "/alpha/proxy", Headers: pre},
		spec{Method: "OPTIONS", Path: "/health", Headers: map[string]string{"Origin": "https://c3.example.org"}}, spec{Method: "OPTIONS", Path: "/health", Headers: map[string]string{"Access-Control-Request-Method": "GET"}},
		spec{Method: "OPTIONS", Path: "/health", Headers: map[string]string{"Origin": "https://c3.example.org", "Access-Control-Request-Method": "GET"}},
		spec{Method: "OPTIONS", Path: "/docs", Headers: pre}, spec{Method: "OPTIONS", Path: "/docs/static/index.css", Headers: pre}, spec{Method: "OPTIONS", Path: "/", Headers: pre, Other: true},
		spec{Path: "/health", Headers: origin}, spec{Path: "/nope", Headers: origin}, spec{Path: "/alpha", Headers: origin}, spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Origin": "null", "Content-Type": "application/json"}, Body: `{}`},
		spec{Path: "/docs/json", Headers: origin}, spec{Path: "/docs/static/index.css", Headers: origin}, spec{Method: "OPTIONS", Path: "/health", Headers: pre, Other: true})

	// auth: a non-mesh address needs X-Auth-User or Remote-User, except the public paths
	other := func(path string, h map[string]string) spec { return spec{Path: path, Headers: h, Other: true} }
	xau := map[string]string{"X-Auth-User": "me"}
	add(other("/health", nil), other("/health?x=1", nil), other("/health/", nil), other("/", nil), other("/alpha", nil), other("/nope", nil), other("/matomo/visits", nil), other("/docs", nil),
		other("/docs/", nil), other("/docs/json", nil), other("/docs/yaml", nil), other("/docsx", nil), other("/docs/nope", nil), other("/docs/static/index.css", nil), other("/docs/reach", nil),
		other("/", xau), other("/alpha", xau), other("/nope", xau), other("/", map[string]string{"Remote-User": "me"}), other("/", map[string]string{"X-Auth-User": ""}), other("/", map[string]string{"X-Auth-User": " "}),
		other("/alpha", map[string]string{"Origin": "https://c3.example.org"}),
		spec{Method: "POST", Path: "/alpha/proxy", Headers: j, Body: `{"method":"GET","path":"/x"}`, Other: true},
		spec{Method: "POST", Path: "/alpha/proxy", Headers: map[string]string{"Content-Type": "application/json", "X-Auth-User": "me"}, Body: `{"method":"GET","path":"/x"}`, Other: true},
		spec{Method: "POST", Path: "/nope", Headers: j, Body: `{bad`, Other: true}, spec{Method: "HEAD", Path: "/alpha", Other: true}, spec{Method: "DELETE", Path: "/alpha", Other: true})

	// docs
	add(spec{Path: "/docs"}, spec{Path: "/docs/"}, spec{Path: "/docs?x=1"}, spec{Path: "/docs/?x=1"}, spec{Method: "HEAD", Path: "/docs"}, spec{Method: "HEAD", Path: "/docs/"}, spec{Path: "/docs//"}, spec{Path: "/DOCS"}, spec{Method: "POST", Path: "/docs", Headers: j, Body: "{}"},
		spec{Path: "/docs/json"}, spec{Method: "HEAD", Path: "/docs/json"}, spec{Path: "/docs/json?x=1"}, spec{Path: "/docs/json/"}, spec{Path: "/docs/yaml"}, spec{Method: "HEAD", Path: "/docs/yaml"}, spec{Path: "/docs/yml"},
		spec{Path: "/docs/static/index.html"}, spec{Path: "/docs/static/index.html?x=1"}, spec{Method: "HEAD", Path: "/docs/static/index.html"}, spec{Path: "/docs/static/swagger-initializer.js"},
		spec{Method: "HEAD", Path: "/docs/static/swagger-initializer.js"}, spec{Path: "/docs/static/"}, spec{Path: "/docs/static/?x=1"}, spec{Path: "/docs/static"}, spec{Method: "HEAD", Path: "/docs/static/"},
		spec{Path: "/docs/static/nope.js"}, spec{Path: "/docs/static/a/b.js"}, spec{Path: "/docs/static/index.css/x"}, spec{Path: "/docs/static/%00"}, spec{Path: "/docs/static/%2e%2e/json"},
		spec{Path: "/docs/static/..%2fjson"}, spec{Path: "/docs/static/%2e%2e%2fjson"}, spec{Path: "/docs/static/index%2ecss"}, spec{Path: "/docs/static/index%20.css"}, spec{Path: "/docs/static/INDEX.CSS"},
		spec{Path: "/docs/static/.hidden"}, spec{Path: "/docs/static/%E2%82%AC"}, spec{Path: "/docs/static//index.css"}, spec{Path: "/docs/static/./index.css"}, spec{Path: "/docs/static/index.css?v=1"},
		spec{Method: "POST", Path: "/docs/static/index.css", Headers: j, Body: "{}"}, spec{Method: "DELETE", Path: "/docs/static/index.css"})
	for _, f := range swaggerui.StaticNames() {
		add(spec{Path: "/docs/static/" + f}, spec{Method: "HEAD", Path: "/docs/static/" + f})
	}
	// conditional and range requests on one file
	f := "/docs/static/index.css"
	hv := func(k, v string) spec { return spec{Path: f, Headers: map[string]string{k: v}} }
	size := 202
	add(hv("Range", "bytes=0-9"), hv("Range", "bytes=-5"), hv("Range", "bytes=5-"), hv("Range", "bytes=0-1,3-4"), hv("Range", "bytes=0-1,1-4"), hv("Range", "bytes=9999999-"), hv("Range", "bytes=5-2"),
		hv("Range", "bytes=0-"), hv("Range", fmt.Sprintf("bytes=0-%d", size-1)), hv("Range", fmt.Sprintf("bytes=0-%d", size+50)), hv("Range", "bytes=abc"), hv("Range", "bytes=5"), hv("Range", "bytes=-"), hv("Range", "bytes=-0"),
		hv("Range", "items=0-1"), hv("Range", " bytes=0-1"), hv("Range", "bytes=0-1,"), hv("Range", "bytes=1-1"), hv("Range", "bytes= 1-2"), hv("Range", "bytes=-9999"),
		hv("If-None-Match", fmt.Sprintf(`W/"%x-%x"`, size, swaggerui.ModTimeMS)), hv("If-None-Match", "*"), hv("If-None-Match", `"nope"`), hv("If-None-Match", fmt.Sprintf(`W/"nope", W/"%x-%x"`, size, swaggerui.ModTimeMS)),
		hv("If-Modified-Since", "Sat, 26 Oct 1985 08:15:00 GMT"), hv("If-Modified-Since", "Sat, 26 Oct 1985 08:14:59 GMT"), hv("If-Modified-Since", "Sun, 27 Oct 1985 08:15:00 GMT"), hv("If-Modified-Since", "garbage"),
		hv("If-Match", "*"), hv("If-Match", `"nope"`), hv("If-Unmodified-Since", "Sat, 26 Oct 1985 08:15:00 GMT"), hv("If-Unmodified-Since", "Fri, 25 Oct 1985 08:15:00 GMT"), hv("If-Unmodified-Since", "garbage"),
		hv("If-Range", `W/"nope"`), hv("If-Range", "Sun, 27 Oct 1985 08:15:00 GMT"), hv("Cache-Control", "no-cache"), hv("Accept-Encoding", "gzip, br"), hv("Accept", "text/html"))
	add(spec{Path: f, Headers: map[string]string{"Range": "bytes=0-9", "If-Range": "Sun, 27 Oct 1985 08:15:00 GMT"}}, spec{Path: f, Headers: map[string]string{"Range": "bytes=0-9", "If-Range": "Fri, 25 Oct 1985 08:15:00 GMT"}},
		spec{Path: f, Headers: map[string]string{"If-None-Match": "*", "Cache-Control": "no-cache"}}, spec{Method: "HEAD", Path: f, Headers: map[string]string{"Range": "bytes=0-9"}},
		spec{Method: "HEAD", Path: f, Headers: map[string]string{"If-None-Match": "*"}}, spec{Path: "/docs/static/swagger-ui.css", Headers: map[string]string{"Range": "bytes=100-199"}})
	return rs
}

func ensureNode(t *testing.T, nodeCode string) string {
	tsx := filepath.Join(nodeCode, "node_modules", ".bin", "tsx")
	if _, err := os.Stat(tsx); err != nil {
		cmd := exec.Command("npm", "ci", "--no-audit", "--no-fund")
		cmd.Dir = nodeCode
		if out, err := cmd.CombinedOutput(); err != nil {
			if os.Getenv("PARITY_REQUIRE") == "" {
				t.Skipf("npm ci unavailable: %v", err)
			}
			t.Fatalf("npm ci: %v\n%s", err, out)
		}
	}
	return tsx
}

func copyTree(t *testing.T, src, dst string) {
	t.Helper()
	err := filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		if rel == "." {
			return nil
		}
		if info.IsDir() && rel == "node_modules" {
			return filepath.SkipDir
		}
		out := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(out, 0o755)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(out, b, 0o644)
	})
	if err != nil {
		t.Fatal(err)
	}
}

func goRoot(t *testing.T) (nodeCode string) {
	root, _ := filepath.Abs("../../../..")
	return filepath.Join(root, "infra-api_cloudy-all-api", "src", "code")
}

// TestStaticAssetsMatchNpm: the Swagger UI files embedded in the Go binary are the files of the installed @fastify/swagger-ui package, byte for byte.
func TestStaticAssetsMatchNpm(t *testing.T) {
	nodeCode := goRoot(t)
	ensureNode(t, nodeCode)
	dir := filepath.Join(nodeCode, "node_modules", "@fastify", "swagger-ui", "static")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var npmNames []string
	for _, e := range entries {
		if e.IsDir() {
			t.Fatalf("unexpected directory in the npm static folder: %s", e.Name())
		}
		npmNames = append(npmNames, e.Name())
		want, _ := os.ReadFile(filepath.Join(dir, e.Name()))
		got, ok := swaggerui.Static(e.Name())
		if !ok {
			t.Errorf("%s: in the npm package, missing from the embedded copy", e.Name())
			continue
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s: the embedded copy differs from the npm package", e.Name())
		}
	}
	if !reflect.DeepEqual(npmNames, swaggerui.StaticNames()) {
		t.Errorf("file sets differ: npm %v, embedded %v", npmNames, swaggerui.StaticNames())
	}
	pkg, _ := os.ReadFile(filepath.Join(nodeCode, "node_modules", "@fastify", "swagger-ui", "package.json"))
	if !strings.Contains(string(pkg), `"version": "`+swaggerui.FastifySwaggerUIVersion+`"`) {
		t.Errorf("the vendored copy is %s, the lockfile installs another version: refresh swaggerui/static", swaggerui.FastifySwaggerUIVersion)
	}
}

func TestParity(t *testing.T) {
	nodeCode := goRoot(t)
	tsx := ensureNode(t, nodeCode)
	mutate := os.Getenv("PARITY_MUTATE") != ""
	work := t.TempDir()

	// Node reference: the service sources copied beside a fixture declaration, so the peer-map lookup (nearest build.json above
	// the entry point) finds the fixture; node_modules is shared.
	ref := filepath.Join(work, "ref")
	refCode := filepath.Join(ref, "code")
	_ = os.MkdirAll(refCode, 0o755)
	for _, d := range []string{"api", "registry", "shared"} {
		_ = os.MkdirAll(filepath.Join(refCode, d), 0o755)
		copyTree(t, filepath.Join(nodeCode, d), filepath.Join(refCode, d))
	}
	for _, f := range []string{"package.json", "tsconfig.json"} {
		b, _ := os.ReadFile(filepath.Join(nodeCode, f))
		_ = os.WriteFile(filepath.Join(refCode, f), b, 0o644)
	}
	if err := os.Symlink(filepath.Join(nodeCode, "node_modules"), filepath.Join(refCode, "node_modules")); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(ref, "build.json"), []byte(`{"name":"parity-fixture"}`), 0o644)

	nodeUp := newUpstream(t)
	goUp := newUpstream(t)
	var nodePort, goPort int
	fmt.Sscan(strings.TrimPrefix(nodeUp.srv.URL, "http://127.0.0.1:"), &nodePort)
	fmt.Sscan(strings.TrimPrefix(goUp.srv.URL, "http://127.0.0.1:"), &goPort)
	_ = os.WriteFile(filepath.Join(ref, "build-parity-fixture.json"), []byte(peerMap(nodePort)), 0o644)
	goMap := filepath.Join(work, "go-peer-map.json")
	_ = os.WriteFile(goMap, []byte(peerMap(goPort)), 0o644)

	port := freePort(t)
	cmd := exec.Command(tsx, filepath.Join(refCode, "api", "index.ts"))
	cmd.Dir = refCode
	cmd.Env = append(os.Environ(), "NODE_ENV=production", "HOST=127.0.0.1", "PORT="+port)
	for k, v := range fixtureEnv {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	var logb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &logb, &logb
	if err := cmd.Start(); err != nil {
		if os.Getenv("PARITY_REQUIRE") == "" {
			t.Skipf("node unavailable: %v", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	node := &inst{url: "http://127.0.0.1:" + port, up: nodeUp}
	deadline := time.Now().Add(90 * time.Second)
	for {
		res, err := http.Get(node.url + "/health")
		if err == nil {
			res.Body.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("node service did not start: %s", logb.String())
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !strings.Contains(logb.String(), "loaded") {
		t.Logf("node log: %s", logb.String())
	}

	// Go port
	genv := map[string]string{"PEER_MAP_FILE": goMap}
	for k, v := range fixtureEnv {
		genv[k] = v
	}
	if mutate {
		genv["MATOMO_API_TOKEN"] = "mutant"
	}
	gs := httptest.NewServer(allapi.New(allapi.Config{Env: func(k string) string { return genv[k] }, Logf: func(f string, a ...any) { t.Logf(f, a...) }}))
	t.Cleanup(gs.Close)
	goI := &inst{url: gs.URL, up: goUp}

	// The static-file oracle. @fastify/static 9.1.1 registered inside the /docs prefix (as @fastify/swagger-ui does) cannot find
	// any file: its handler strips the plugin-relative prefix "/static" from the full request URL "/docs/static/..." and answers
	// 404 for everything, so the live Node service's Swagger UI loads no stylesheet or script. The Go port serves the files, as the
	// plugin is meant to. Its behaviour is checked against the same package registered at the top level, where it works.
	oraclePort := freePort(t)
	// The files' mtime decides Last-Modified, the ETag and every conditional answer. npm gives them the install time; the Go binary
	// carries the tarball's own 1985 mtime. The oracle serves a copy of the package folder stamped with that same time, so only the
	// logic is compared.
	oracleRoot := filepath.Join(work, "oracle-static")
	_ = os.MkdirAll(oracleRoot, 0o755)
	stamp := time.UnixMilli(swaggerui.ModTimeMS)
	for _, n := range swaggerui.StaticNames() {
		b, _ := swaggerui.Static(n)
		_ = os.WriteFile(filepath.Join(oracleRoot, n), b, 0o644)
		_ = os.Chtimes(filepath.Join(oracleRoot, n), stamp, stamp)
	}
	oracle := exec.Command("node", filepath.Join(work, "static-oracle.cjs"), nodeCode, oraclePort, oracleRoot)
	_ = os.WriteFile(filepath.Join(work, "static-oracle.cjs"), []byte(staticOracle), 0o644)
	oracle.Stdout, oracle.Stderr = &logb, &logb
	if err := oracle.Start(); err != nil {
		t.Fatalf("static oracle: %v", err)
	}
	t.Cleanup(func() { _ = oracle.Process.Kill(); _, _ = oracle.Process.Wait() })
	oracleURL := "http://127.0.0.1:" + oraclePort
	for dl := time.Now().Add(60 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if res, err := http.Get(oracleURL + "/docs/static/index.css"); err == nil {
			res.Body.Close()
			break
		}
		if time.Now().After(dl) {
			t.Fatalf("static oracle did not start: %s", logb.String())
		}
	}

	diffs, total := 0, 0
	for i, rs := range requests() {
		m := rs.Mode
		if m == "" {
			m = "json"
		}
		nodeUp.set(m)
		goUp.set(m)
		a := do(t, node.url, rs, nodePort)
		b := do(t, goI.url, rs, goPort)
		if isStaticWildcard(rs) {
			o := do(t, oracleURL, rs, 0)
			total++
			// Go against the working plugin: everything but the CORS headers the oracle has no hook for
			gh := map[string]string{}
			for k, v := range b.Headers {
				if k != "Vary" && !strings.HasPrefix(k, "Access-Control-") {
					gh[k] = v
				}
			}
			if b.Status != o.Status || b.Body != o.Body || !reflect.DeepEqual(gh, o.Headers) {
				diffs++
				t.Errorf("static request %d %s %s differs from the working @fastify/static\n  oracle: %d %v %q\n  go:     %d %v %q", i, rs.Method, rs.Path, o.Status, o.Headers, trunc(o.Body), b.Status, gh, trunc(b.Body))
			}
			// the live Node service: the documented 404, or (once the defect is fixed upstream) the same answer as the oracle
			if !(a.Status == 404 && strings.HasPrefix(a.Headers["Content-Type"], "application/json")) && !(a.Status == o.Status && a.Body == o.Body) {
				diffs++
				t.Errorf("static request %d %s %s: the Node service answers neither the known 404 nor the oracle's answer\n  node: %d %v %q", i, rs.Method, rs.Path, a.Status, a.Headers, trunc(a.Body))
			}
			continue
		}
		total++
		if rs.Loose {
			a.Body, b.Body = "", ""
		}
		if !reflect.DeepEqual(a, b) {
			diffs++
			t.Errorf("request %d %s %s (mode %q) differs\n  node: %d %v %q\n  go:   %d %v %q", i, rs.Method, rs.Path, m, a.Status, a.Headers, trunc(a.Body), b.Status, b.Headers, trunc(b.Body))
		}
	}

	// everything the fakes saw, in order
	nh, gh := normHits(node.up.snapshot(), nodePort), normHits(goI.up.snapshot(), goPort)
	if len(nh) != len(gh) {
		diffs++
		t.Errorf("the fakes saw %d (node) and %d (go) upstream requests", len(nh), len(gh))
	}
	for i := 0; i < len(nh) && i < len(gh); i++ {
		if nh[i] != gh[i] {
			diffs++
			t.Errorf("upstream request %d differs\n  node: %+v\n  go:   %+v", i, nh[i], gh[i])
			break
		}
	}
	if diffs > 0 {
		t.Fatalf("%d of %d requests differ", diffs, total)
	}
	t.Logf("parity: %d requests + the fakes' view identical", total)
	fmt.Println("PARITY OK", total)
}

// normHits makes the two fakes' records comparable: the fixture ports differ and the spec URL carries them.
func normHits(h []hit, port int) []hit {
	out := make([]hit, len(h))
	for i, x := range h {
		x.URI = strings.ReplaceAll(x.URI, fmt.Sprint(port), "PORT")
		x.Body = strings.ReplaceAll(x.Body, fmt.Sprint(port), "PORT")
		out[i] = x
	}
	return out
}

func trunc(s string) string {
	if len(s) > 400 {
		return s[:400] + "..."
	}
	return s
}

// isStaticWildcard: the files served by the @fastify/static wildcard (the swagger-ui plugin's own routes for index.html and the
// initializer are separate Fastify routes and work in the Node service).
func isStaticWildcard(s spec) bool {
	if s.Other || !strings.HasPrefix(s.Path, "/docs/static/") {
		return false
	}
	p, _, _ := strings.Cut(s.Path, "?")
	if (p == "/docs/static/index.html" || p == "/docs/static/swagger-initializer.js") && (s.Method == "" || s.Method == "GET" || s.Method == "HEAD") {
		return false
	}
	return s.Method == "" || s.Method == "GET" || s.Method == "HEAD"
}

const staticOracle = `
const path = require('node:path')
const base = process.argv[2]
const need = (m) => require(require.resolve(m, { paths: [base] }))
const app = need('fastify')({ logger: false })
const fastifyStatic = need('@fastify/static')
const root = process.argv[4]
app.register(fastifyStatic, { root, prefix: '/docs/static', decorateReply: false })
app.listen({ port: Number(process.argv[3]), host: '127.0.0.1' })
`
