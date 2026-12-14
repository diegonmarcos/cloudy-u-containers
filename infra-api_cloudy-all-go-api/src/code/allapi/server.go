package allapi

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"cloudyallapi/internal/ojson"
)

// Config is everything the server needs from its environment, injectable for tests.
type Config struct {
	Env     func(string) string
	Logf    func(string, ...any)
	PeerMap PeerMapOptions
}

// Server is the HTTP handler: the pipeline Fastify runs for a request (routing, the onRequest hooks in registration order,
// body parsing, validation, the handler), with Fastify's own 404 and error envelopes.
type Server struct {
	env  func(string) string
	logf func(string, ...any)

	Registry *Registry
	Reach    *ReachMap
	Up       *Upstream

	routes []*Route
	router *Router

	matomoBase, syncthingBase, mailuBase, ntfyBase, ollamaBase, radicaleBase string

	specOnce sync.Once
	specJSON []byte
	specYAML string
}

// New builds the server: loads the peer map, derives the service bases the route modules compute at import, and registers the routes.
func New(cfg Config) *Server {
	if cfg.Env == nil {
		cfg.Env = os.Getenv
	}
	if cfg.Logf == nil {
		cfg.Logf = func(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...) }
	}
	s := &Server{env: cfg.Env, logf: cfg.Logf, Up: NewUpstream()}
	pm := LoadPeerMap(cfg.Env, cfg.PeerMap, cfg.Logf)
	s.Registry = NewRegistry(pm)
	s.Reach = NewReachMap(pm)
	cfg.Logf("[definitions] loaded %d services from %s", len(s.Registry.order), pm.Source)
	cfg.Logf("[reach] loaded %d probe targets from %s", len(s.Reach.keys), pm.Source)
	base := func(name, fallback string) string {
		if b, ok := s.Registry.BaseURL(name); ok {
			return b
		}
		return fallback
	}
	s.matomoBase = base("matomo", "http://10.0.0.6:8080")
	s.syncthingBase = base("syncthing", "http://10.0.0.3:8384")
	s.mailuBase = base("maddy", "http://10.0.0.3:8444")
	s.ntfyBase = base("ntfy", "http://10.0.0.6:8090")
	s.ollamaBase = base("ollama", "http://10.0.0.8:11434")
	s.radicaleBase = base("radicale", "http://10.0.0.6:5232")
	s.routes = s.buildRoutes()
	s.router = NewRouter(s.routes)
	return s
}

// ---- per-request context ----

// Ctx is one request in flight.
type Ctx struct {
	S      *Server
	W      http.ResponseWriter
	R      *http.Request
	URL    string // req.url: the raw request target, query included
	Path   string
	Params map[string]string
	Query  *ojson.Obj
	Body   any
	Route  *Route
	is404  bool
}

func (c *Ctx) hdr() http.Header { return c.W.Header() }

// send writes one response. Fastify gives a 204 neither content-type nor content-length; a HEAD request gets the headers
// (content-length of the payload GET would send) and no body.
func (c *Ctx) send(status int, ctype string, body []byte) {
	h := c.hdr()
	if status == 204 || (status >= 100 && status < 200) {
		h.Del("Content-Type")
		h.Del("Content-Length")
		c.W.WriteHeader(status)
		return
	}
	if ctype != "" {
		h.Set("Content-Type", ctype)
	}
	h.Set("Content-Length", strconv.Itoa(len(body)))
	c.W.WriteHeader(status)
	if c.R.Method != http.MethodHead {
		_, _ = c.W.Write(body)
	}
}

const jsonType = "application/json; charset=utf-8"

// JSON is reply.code(status).send(value) for an object value.
func (c *Ctx) JSON(status int, v any) { c.send(status, jsonType, ojson.Marshal(v)) }

// Value is reply.code(status) + `return value` from an async handler: a string is sent as text/plain, anything else as JSON.
func (c *Ctx) Value(status int, v any) {
	if s, ok := v.(string); ok {
		c.send(status, "text/plain; charset=utf-8", []byte(s))
		return
	}
	c.JSON(status, v)
}

func obj(kv ...any) *ojson.Obj {
	o := ojson.NewObj()
	for i := 0; i+1 < len(kv); i += 2 {
		o.Set(kv[i].(string), kv[i+1])
	}
	return o
}

// Fail is the custom error handler (plugins/error-handler.ts): {error: message, statusCode}.
func (c *Ctx) Fail(status int, msg string) {
	c.JSON(status, obj("error", msg, "statusCode", ojson.Num(status)))
}

// defaultFail answers a failure of the static file server: headers of the error (Content-Range of a 416) and the same
// {error, statusCode} envelope, because the Swagger UI scope runs the application's error handler (checked by the parity harness).
func (c *Ctx) defaultFail(status int, code, msg string, headers map[string]string) {
	// the application's error handler replies with its own envelope and does not forward the error's headers (the Node service
	// answers a 416 without Content-Range), so `headers` is deliberately not sent
	_ = headers
	c.Fail(status, msg)
}

func (c *Ctx) notFound() {
	c.JSON(404, obj("message", fmt.Sprintf("Route %s:%s not found", c.R.Method, c.URL), "error", "Not Found", "statusCode", ojson.Num(404)))
}

// ---- vary helper (the `vary` module's append) ----

func addVary(h http.Header, field string) {
	cur := h.Values("Vary")
	if len(cur) == 0 {
		h.Set("Vary", field)
		return
	}
	joined := strings.Join(cur, ", ")
	if joined == "*" {
		return
	}
	for _, f := range strings.Split(joined, ",") {
		if strings.EqualFold(strings.TrimSpace(f), field) {
			return
		}
	}
	h.Set("Vary", joined+", "+field)
}

// cors is @fastify/cors 10.1.0 with {origin: true, credentials: true} (hook onRequest, strictPreflight): it reports whether the
// request is answered (every OPTIONS request is).
func (s *Server) cors(c *Ctx) bool {
	h := c.hdr()
	addVary(h, "Origin")
	origin := c.R.Header.Get("Origin")
	if origin != "" {
		h.Set("Access-Control-Allow-Origin", origin)
	}
	h.Set("Access-Control-Allow-Credentials", "true")
	if c.R.Method != http.MethodOptions {
		return false
	}
	if origin == "" || c.R.Header.Get("Access-Control-Request-Method") == "" {
		c.send(400, "text/plain", []byte("Invalid Preflight Request"))
		return true
	}
	h.Set("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE")
	addVary(h, "Access-Control-Request-Headers")
	if vals, ok := c.R.Header["Access-Control-Request-Headers"]; ok {
		h.Set("Access-Control-Allow-Headers", strings.Join(vals, ", "))
	}
	h.Set("Content-Length", "0")
	c.W.WriteHeader(204)
	return true
}

// ---- auth (api/plugins/auth.ts) ----

func isPublicPath(u string) bool {
	if strings.HasPrefix(u, "/docs") {
		return true
	}
	switch u {
	case "/health", "/docs", "/docs/", "/docs/json", "/docs/yaml":
		return true
	}
	return false
}

func remoteIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

func isMeshRequest(r *http.Request) bool {
	ip := remoteIP(r)
	return strings.HasPrefix(ip, "10.0.0.") || strings.HasPrefix(ip, "172.") || ip == "127.0.0.1" || ip == "::1"
}

// auth returns false when it answered 401.
func (s *Server) auth(c *Ctx) bool {
	if isPublicPath(c.URL) || isMeshRequest(c.R) {
		return true
	}
	if c.R.Header.Get("X-Auth-User") != "" || c.R.Header.Get("Remote-User") != "" {
		return true
	}
	s.logf(`{"level":"warn","msg":"AUTH REJECTED — 401","url":%q,"ip":%q,"hasXAuthUser":%t,"hasRemoteUser":%t}`,
		c.URL, remoteIP(c.R), c.R.Header.Get("X-Auth-User") != "", c.R.Header.Get("Remote-User") != "")
	c.JSON(401, obj("error", "Unauthorized — use bearer token via Caddy"))
	return false
}

// ---- query string (fast-querystring) ----

func fastDecode(s string) string {
	d, err := url.PathUnescape(s)
	if err != nil || !utf8.ValidString(d) || d == "" {
		return s
	}
	return d
}

// ParseQuery is fast-querystring's parse: pairs split on &, `+` is a space, a repeated key becomes an array, a bare key is "".
func ParseQuery(in string) *ojson.Obj {
	out := ojson.NewObj()
	for _, pair := range strings.Split(in, "&") {
		if pair == "" {
			continue
		}
		k, v, hasEq := strings.Cut(pair, "=")
		if !hasEq && k == "" {
			continue
		}
		dec := func(x string) string {
			x = strings.ReplaceAll(x, "+", " ")
			if strings.Contains(x, "%") {
				x = fastDecode(x)
			}
			return x
		}
		key := dec(k)
		val := ""
		if hasEq {
			val = dec(v)
		}
		if cur, ok := out.Vals[key]; ok {
			if arr, isArr := cur.([]any); isArr {
				out.Vals[key] = append(arr, val)
			} else {
				out.Vals[key] = []any{cur, val}
			}
		} else {
			out.Set(key, val)
		}
	}
	return out
}

// ---- body parsing (Fastify's default content-type parsers: application/json and text/plain) ----

const bodyLimit = 1048576

var mediaTypeRe = regexp.MustCompile("^[a-z0-9!#$%&'*+.^_`|~-]+/[a-z0-9!#$%&'*+.^_`|~-]+$")

// hasForbiddenProto is secure-json-parse's check with the default actions ("error"): a `__proto__` key anywhere, or an object
// whose own `constructor` is an object carrying its own `prototype`.
func hasForbiddenProto(v any) bool {
	switch t := v.(type) {
	case *ojson.Obj:
		for _, k := range t.Keys {
			if k == "__proto__" {
				return true
			}
		}
		if cv, ok := t.Vals["constructor"].(*ojson.Obj); ok {
			if _, has := cv.Vals["prototype"]; has {
				return true
			}
		}
		for _, k := range t.Keys {
			if hasForbiddenProto(t.Vals[k]) {
				return true
			}
		}
	case []any:
		for _, e := range t {
			if hasForbiddenProto(e) {
				return true
			}
		}
	}
	return false
}

// parseBody applies handleRequest's body rules; it reports an error as (status, message).
func (s *Server) parseBody(c *Ctx, is404 bool) (status int, msg string) {
	switch c.R.Method {
	case "POST", "PUT", "PATCH", "DELETE", "OPTIONS":
	default:
		return 0, ""
	}
	ct, hasCT := c.R.Header["Content-Type"]
	var data []byte
	read := func() (int, string) {
		if cl := c.R.Header.Get("Content-Length"); cl != "" {
			if n, err := strconv.ParseInt(cl, 10, 64); err == nil && n > bodyLimit {
				return 413, "Request body is too large"
			}
		}
		d, err := io.ReadAll(io.LimitReader(c.R.Body, bodyLimit+1))
		if err != nil {
			return 400, "Request body could not be read"
		}
		if len(d) > bodyLimit {
			return 413, "Request body is too large"
		}
		data = d
		return 0, ""
	}
	if !hasCT {
		cl := c.R.Header.Get("Content-Length")
		if len(c.R.TransferEncoding) == 0 && (cl == "" || cl == "0") {
			return 0, "" // no body to parse
		}
		if is404 {
			return 0, ""
		}
		return 415, "Unsupported Media Type"
	}
	mt := strings.ToLower(jsTrim(strings.SplitN(ct[0], ";", 2)[0]))
	if !mediaTypeRe.MatchString(mt) {
		return 415, "Unsupported Media Type"
	}
	switch mt {
	case "application/json":
		if st, m := read(); st != 0 {
			return st, m
		}
		if len(data) == 0 {
			return 400, "Body cannot be empty when content-type is set to 'application/json'"
		}
		v, err := ojson.Parse(data)
		if err != nil || hasForbiddenProto(v) {
			return 400, "Body is not valid JSON but content-type is set to 'application/json'"
		}
		c.Body = v
	case "text/plain":
		if st, m := read(); st != 0 {
			return st, m
		}
		c.Body = ojson.ReplaceInvalidUTF8(data)
	default:
		if is404 {
			return 0, ""
		}
		return 415, "Unsupported Media Type"
	}
	return 0, ""
}

// ServeHTTP is the whole pipeline.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	target := r.RequestURI
	if target == "" {
		target = r.URL.RequestURI()
	}
	path, rawQuery, _ := strings.Cut(target, "?")
	c := &Ctx{S: s, W: w, R: r, URL: target, Path: path}
	rt, params, bad := s.router.Match(r.Method, path)
	if bad {
		// find-my-way's onBadUrl: answered before any hook runs
		body := ojson.Marshal(obj("error", "Bad Request", "code", "FST_ERR_BAD_URL", "message", fmt.Sprintf("'%s' is not a valid url component", path), "statusCode", ojson.Num(400)))
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(400)
		_, _ = w.Write(body)
		return
	}
	// onRequest hook 1: CORS. It answers every OPTIONS request, and runs for the 404 handler too.
	if s.cors(c) {
		return
	}
	// onRequest hook 2: auth. The application routes and the 404 handler carry it; the Swagger UI scope does not.
	if rt == nil || rt.Scope == scopeApp {
		if !s.auth(c) {
			return
		}
	}
	c.Route, c.Params, c.is404 = rt, params, rt == nil
	if st, msg := s.parseBody(c, rt == nil); st != 0 {
		if rt != nil && rt.Scope == scopeDocs {
			c.defaultFail(st, fastifyCode(st, msg), msg, nil)
		} else {
			c.Fail(st, msg)
		}
		return
	}
	if rt == nil {
		c.notFound()
		return
	}
	c.Query = ParseQuery(rawQuery)
	rt.Handler(c)
}

// fastifyCode names the FST_ERR code of a body-parsing failure.
func fastifyCode(status int, msg string) string {
	switch msg {
	case "Unsupported Media Type":
		return "FST_ERR_CTP_INVALID_MEDIA_TYPE"
	case "Request body is too large":
		return "FST_ERR_CTP_BODY_TOO_LARGE"
	case "Body cannot be empty when content-type is set to 'application/json'":
		return "FST_ERR_CTP_EMPTY_JSON_BODY"
	case "Body is not valid JSON but content-type is set to 'application/json'":
		return "FST_ERR_CTP_INVALID_JSON_BODY"
	}
	return ""
}

// nodeStatusText is http.STATUS_CODES (Node's table, which Fastify's default error handler names the error with).
func nodeStatusText(status int) string {
	switch status {
	case 413:
		return "Payload Too Large"
	case 414:
		return "URI Too Long"
	case 416:
		return "Range Not Satisfiable"
	case 422:
		return "Unprocessable Entity"
	}
	return http.StatusText(status)
}
