package allapi

import (
	"net/url"
	"strings"
	"unicode/utf8"

	"cloudyallapi/internal/ojson"
)

// Route is one registered route. Hide keeps it out of the OpenAPI document (schema.hide in the TS).
type Route struct {
	Method string
	Path   string // Fastify pattern: static segments, :param, trailing *
	Hide   bool
	Schema *ojson.Obj // the route's schema object (tags, summary, params, querystring, body, response), nil = none
	// Scope says which onRequest hooks the route's context carries: the application routes and Fastify's 404 handler run the
	// auth hook; the Swagger UI plugin scope was created before it was added and does not.
	Scope   string
	Handler func(*Ctx)

	segs []segment
}

type segment struct {
	kind  int // 0 static, 1 param, 2 wildcard
	value string
}

const (
	scopeApp  = "app"
	scopeDocs = "docs"
)

func compilePattern(p string) []segment {
	parts := strings.Split(p, "/")[1:]
	segs := make([]segment, 0, len(parts))
	for _, part := range parts {
		switch {
		case part == "*":
			segs = append(segs, segment{kind: 2})
		case strings.HasPrefix(part, ":"):
			segs = append(segs, segment{kind: 1, value: part[1:]})
		default:
			segs = append(segs, segment{kind: 0, value: part})
		}
	}
	return segs
}

// Router is find-my-way's lookup as Fastify configures it (case sensitive, no trailing-slash or duplicate-slash folding):
// per method, at every path segment a static child is tried before a parametric one, a parametric one before a wildcard, and a
// dead end backtracks. A parameter never matches an empty segment; a trailing `*` matches the rest of the path, empty included.
type Router struct {
	routes map[string][]*Route
}

// NewRouter indexes routes by method; every GET route also answers HEAD (Fastify's exposeHeadRoutes).
func NewRouter(routes []*Route) *Router {
	r := &Router{routes: map[string][]*Route{}}
	for _, rt := range routes {
		rt.segs = compilePattern(rt.Path)
		r.routes[rt.Method] = append(r.routes[rt.Method], rt)
		if rt.Method == "GET" {
			r.routes["HEAD"] = append(r.routes["HEAD"], rt)
		}
	}
	return r
}

// matchRoute reports whether one route matches the path segments and the raw (still encoded) parameter values.
func matchRoute(c *Route, parts []string) (map[string]string, bool) {
	params := map[string]string{}
	for i, sg := range c.segs {
		switch sg.kind {
		case 0:
			if i >= len(parts) || parts[i] != sg.value {
				return nil, false
			}
		case 1:
			// a parameter matches an empty segment only as the last one (`/radicale/events/` -> collection "")
			if i >= len(parts) || (parts[i] == "" && i != len(parts)-1) {
				return nil, false
			}
			params[sg.value] = parts[i]
		case 2:
			if i >= len(parts) {
				return nil, false
			}
			params["*"] = strings.Join(parts[i:], "/")
			return params, true
		}
	}
	if len(parts) != len(c.segs) {
		return nil, false
	}
	return params, true
}

// better reports whether a is explored before b: at the first segment where their kinds differ the lower kind wins.
func better(a, b *Route) bool {
	for i := 0; i < len(a.segs) && i < len(b.segs); i++ {
		if a.segs[i].kind != b.segs[i].kind {
			return a.segs[i].kind < b.segs[i].kind
		}
	}
	return len(a.segs) < len(b.segs)
}

// Match finds the route for a request path (query already removed) and its decoded parameters. badURL is true when a
// parameter cannot be percent-decoded (find-my-way's onBadUrl). Because the lookup tries static, then parametric, then wildcard
// children and backtracks on a dead end, its answer is the matching route whose segment kinds sort lowest.
func (r *Router) Match(method, path string) (rt *Route, params map[string]string, badURL bool) {
	if path == "" || path[0] != '/' {
		return nil, nil, false
	}
	parts := strings.Split(path, "/")[1:]
	var found *Route
	var foundParams map[string]string
	for _, c := range r.routes[method] {
		p, ok := matchRoute(c, parts)
		if !ok {
			continue
		}
		if found == nil || better(c, found) {
			found, foundParams = c, p
		}
	}
	if found == nil {
		return nil, nil, false
	}
	out := map[string]string{}
	for k, v := range foundParams {
		if k == "*" {
			out[k] = v
			continue
		}
		dec, ok := decodeComponent(v)
		if !ok {
			return nil, nil, true
		}
		out[k] = dec
	}
	return found, out, false
}

// decodeComponent is decodeURIComponent for a path parameter: ok=false on a malformed escape or invalid UTF-8.
func decodeComponent(s string) (string, bool) {
	if !strings.Contains(s, "%") {
		return s, true
	}
	d, err := url.PathUnescape(s)
	if err != nil || !utf8.ValidString(d) {
		return "", false
	}
	return d, true
}
