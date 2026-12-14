package allapi

import (
	"encoding/base64"
	"math"
	"strings"
	"time"

	"cloudyallapi/internal/ojson"
)

// The route schemas, as the TS declares them. One literal per route feeds both the request validation and the OpenAPI document.
const (
	paramService = `{"type":"object","properties":{"service":{"type":"string"}},"required":["service"]}`

	schemaList = `{"tags":["Registry"],"summary":"List all services with API status","response":{"200":{"type":"object","properties":{
"services":{"type":"array","items":{"type":"object","properties":{"name":{"type":"string"},"displayName":{"type":"string"},"description":{"type":"string"},"vm":{"type":"string"},"apiType":{"type":"string"},"endpointCount":{"type":"number"},"hasSpec":{"type":"boolean"}}}},
"total":{"type":"number"}}}}}`

	schemaService = `{"tags":["Registry"],"summary":"Get service detail","params":` + paramService + `}`

	schemaReach = `{"tags":["Registry"],"summary":"Probe service reachability via its WG-mesh /health endpoint","params":` + paramService + `,"response":{
"200":{"type":"object","properties":{"service":{"type":"string"},"reachable":{"type":"boolean"},"status":{"type":"number"}}},
"404":{"type":"object","properties":{"error":{"type":"string"},"reachable":{"type":"boolean"}}}}}`

	schemaSpec = `{"tags":["Registry"],"summary":"Get OpenAPI spec for a service","params":` + paramService + `}`

	schemaProxy = `{"tags":["Proxy"],"summary":"Proxy request to an OpenAPI service","params":` + paramService + `,"body":{"type":"object","properties":{
"method":{"type":"string","enum":["GET","POST","PUT","PATCH","DELETE"]},
"path":{"type":"string","description":"API path (e.g. /api/v1/users)"},
"body":{"description":"Request body (for POST/PUT/PATCH)"},
"headers":{"type":"object","additionalProperties":{"type":"string"},"description":"Extra headers"}},"required":["method","path"]}}`

	matomoQuery = `{"type":"object","properties":{"idSite":{"type":"string","default":"1"},"period":{"type":"string","default":"day"},"date":{"type":"string","default":"today"}}}`
	matomoLive  = `{"type":"object","properties":{"idSite":{"type":"string","default":"1"},"period":{"type":"string","default":"day"},"date":{"type":"string","default":"today"},"segment":{"type":"string"}}}`

	schemaNtfyPublish = `{"tags":["ntfy"],"summary":"Publish a notification","body":{"type":"object","properties":{
"topic":{"type":"string"},"message":{"type":"string"},"title":{"type":"string"},"priority":{"type":"number","minimum":1,"maximum":5},"tags":{"type":"array","items":{"type":"string"}}},"required":["topic","message"]}}`

	schemaOllamaGenerate = `{"tags":["Ollama"],"summary":"Generate text completion","body":{"type":"object","properties":{
"model":{"type":"string"},"prompt":{"type":"string"},"stream":{"type":"boolean","default":false}},"required":["model","prompt"]}}`

	schemaOllamaChat = `{"tags":["Ollama"],"summary":"Chat completion","body":{"type":"object","properties":{
"model":{"type":"string"},
"messages":{"type":"array","items":{"type":"object","properties":{"role":{"type":"string"},"content":{"type":"string"}},"required":["role","content"]}}},"required":["model","messages"]}}`

	paramCollection  = `{"type":"object","properties":{"collection":{"type":"string"}},"required":["collection"]}`
	schemaRadEvents  = `{"tags":["Radicale"],"summary":"Get events from a calendar collection","params":` + paramCollection + `}`
	propfindBodyText = "<?xml version=\"1.0\" encoding=\"utf-8\" ?>\n<D:propfind xmlns:D=\"DAV:\">\n  <D:prop>\n    <D:displayname/>\n    <D:resourcetype/>\n    <D:getcontenttype/>\n  </D:prop>\n</D:propfind>"
)

func simple(tag, summary string) string {
	return `{"tags":["` + tag + `"],"summary":"` + summary + `"}`
}

func withQuery(tag, summary, q string) string {
	return `{"tags":["` + tag + `"],"summary":"` + summary + `","querystring":` + q + `}`
}

func sc(lit string) *ojson.Obj { return MarshalSchema(lit) }

// validateRequest is Fastify's validate(): params, then body, then the query string; the first failure answers 400.
func (c *Ctx) validateRequest() bool {
	if c.Route == nil || c.Route.Schema == nil {
		return true
	}
	if ps, ok := c.Route.Schema.Vals["params"].(*ojson.Obj); ok {
		pobj := ojson.NewObj()
		for k, v := range c.Params {
			pobj.Set(k, v)
		}
		if _, err := Validate(ps, pobj, "params"); err != nil {
			c.Fail(400, err.Error())
			return false
		}
	}
	if bs, ok := c.Route.Schema.Vals["body"].(*ojson.Obj); ok {
		v, err := Validate(bs, c.Body, "body")
		if err != nil {
			c.Fail(400, err.Error())
			return false
		}
		c.Body = v
	}
	if qs, ok := c.Route.Schema.Vals["querystring"].(*ojson.Obj); ok {
		v, err := Validate(qs, c.Query, "querystring")
		if err != nil {
			c.Fail(400, err.Error())
			return false
		}
		c.Query = v.(*ojson.Obj)
	}
	return true
}

func (s *Server) buildRoutes() []*Route {
	var routes []*Route
	add := func(method, path, schema string, hide bool, h func(*Ctx)) {
		rt := &Route{Method: method, Path: path, Hide: hide, Scope: scopeApp}
		if schema != "" {
			rt.Schema = sc(schema)
		}
		rt.Handler = func(c *Ctx) {
			if !c.validateRequest() {
				return
			}
			h(c)
		}
		routes = append(routes, rt)
	}

	// Swagger UI plugin routes are registered first (the plugin is registered before the routes), in its own scope.
	routes = append(routes, s.docsRoutes()...)

	// registry.ts
	add("GET", "/health", `{"hide":true}`, true, func(c *Ctx) {
		c.JSON(200, obj("status", "ok", "service", "c3-services-mcp-api", "version", "1.0.0"))
	})
	add("GET", "/", schemaList, false, s.listServices)
	add("GET", "/:service", schemaService, false, func(c *Ctx) {
		svc := s.Registry.Get(c.Params["service"])
		if svc == nil {
			c.JSON(404, obj("error", "Service '"+c.Params["service"]+"' not found"))
			return
		}
		c.JSON(200, svc.Obj())
	})
	add("GET", "/:service/reach", schemaReach, false, s.reach)
	add("GET", "/:service/spec", schemaSpec, false, s.spec)

	// proxy.ts
	add("POST", "/:service/proxy", schemaProxy, false, s.proxy)

	// matomo.ts
	for _, m := range []struct{ path, summary, method, q string }{
		{"/matomo/visits", "Get visit summary", "VisitsSummary.get", matomoQuery},
		{"/matomo/sites", "List all tracked sites", "SitesManager.getSitesWithAtLeastViewAccess", ""},
		{"/matomo/actions", "Get page view and action stats", "Actions.get", matomoQuery},
		{"/matomo/referrers", "Get referrer stats", "Referrers.get", matomoQuery},
		{"/matomo/live", "Get last visits (live)", "Live.getLastVisitsDetails", matomoLive},
	} {
		m := m
		schema := simple("Matomo", m.summary)
		if m.q != "" {
			schema = withQuery("Matomo", m.summary, m.q)
		}
		add("GET", m.path, schema, false, func(c *Ctx) { s.matomo(c, m.method, m.q != "", m.path == "/matomo/live") })
	}

	// syncthing.ts
	for _, m := range []struct{ path, summary, upstream string }{
		{"/syncthing/status", "Get system status", "/rest/system/status"},
		{"/syncthing/config", "Get current configuration", "/rest/config"},
	} {
		m := m
		add("GET", m.path, simple("Syncthing", m.summary), false, func(c *Ctx) { c.Value(200, s.syncthingGet(m.upstream)) })
	}
	add("GET", "/syncthing/folders", simple("Syncthing", "List all synced folders with status"), false, s.syncthingFolders)
	add("GET", "/syncthing/devices", simple("Syncthing", "List connected devices"), false, func(c *Ctx) {
		c.Value(200, s.syncthingGet("/rest/system/connections"))
	})

	// mailu.ts
	for _, m := range []struct{ path, summary, upstream string }{
		{"/mailu/domains", "List all mail domains", "/api/v1/domain"},
		{"/mailu/users", "List all mail users", "/api/v1/user"},
		{"/mailu/aliases", "List all mail aliases", "/api/v1/alias"},
	} {
		m := m
		add("GET", m.path, simple("Mailu", m.summary), false, func(c *Ctx) { c.Value(200, s.mailuGet(m.upstream)) })
	}

	// ntfy.ts
	add("GET", "/ntfy/health", simple("ntfy", "Check ntfy server health"), false, func(c *Ctx) {
		res := s.Up.Request("GET", s.ntfyBase+"/v1/health", "", 0, nil)
		s.passThrough(c, res)
	})
	add("POST", "/ntfy/publish", schemaNtfyPublish, false, s.ntfyPublish)

	// ollama.ts
	add("GET", "/ollama/models", simple("Ollama", "List available models"), false, func(c *Ctx) {
		res := s.Up.Request("GET", s.ollamaBase+"/api/tags", "", 0, nil)
		s.passThrough(c, res)
	})
	add("POST", "/ollama/generate", schemaOllamaGenerate, false, func(c *Ctx) {
		b := c.Body.(*ojson.Obj)
		payload := obj("model", b.Vals["model"], "prompt", b.Vals["prompt"], "stream", false)
		s.passThrough(c, s.Up.Request("POST", s.ollamaBase+"/api/generate", string(ojson.Marshal(payload)), 120*time.Second, nil))
	})
	add("POST", "/ollama/chat", schemaOllamaChat, false, func(c *Ctx) {
		b := c.Body.(*ojson.Obj)
		payload := obj("model", b.Vals["model"], "messages", b.Vals["messages"], "stream", false)
		s.passThrough(c, s.Up.Request("POST", s.ollamaBase+"/api/chat", string(ojson.Marshal(payload)), 120*time.Second, nil))
	})

	// radicale.ts
	add("GET", "/radicale/calendars", simple("Radicale", "List calendars"), false, func(c *Ctx) { s.radicale(c, "") })
	add("GET", "/radicale/contacts", simple("Radicale", "List contact collections"), false, func(c *Ctx) { s.radicale(c, "") })
	add("GET", "/radicale/events/:collection", schemaRadEvents, false, func(c *Ctx) { s.radicale(c, c.Params["collection"]+"/") })
	return routes
}

// passThrough is `reply.code(result.status || 502); return result.data ?? { error: result.error }`.
func (s *Server) passThrough(c *Ctx, res HTTPResult) {
	status := res.Status
	if status == 0 {
		status = 502
	}
	if res.Data != nil {
		c.Value(status, res.Data)
		return
	}
	e := obj("error", ojson.Undefined{})
	if res.Error != "" {
		e.Set("error", res.Error)
	}
	c.JSON(status, e)
}

// ---- registry.ts ----

func fjsString(v any) any {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	}
	return jsString(v)
}

func fjsNumber(v any) any {
	switch t := v.(type) {
	case ojson.Num, float64:
		return t
	case nil:
		return ojson.Num(0)
	case bool:
		if t {
			return ojson.Num(1)
		}
		return ojson.Num(0)
	case string:
		f := JSToNumber(t)
		if math.IsNaN(f) {
			return ojson.Num(math.NaN())
		}
		return ojson.Num(f)
	}
	return ojson.Num(math.NaN())
}

func (s *Server) listServices(c *Ctx) {
	var items []any
	for _, svc := range s.Registry.List() {
		apiType := any("no-api")
		if svc.API != nil {
			apiType = coalesce(svc.API.Vals["type"], nil)
			if apiType == nil {
				apiType = "no-api"
				if svc.MCP != nil {
					apiType = "mcp"
				}
			}
		} else if svc.MCP != nil {
			apiType = "mcp"
		}
		var endpoints any = ojson.Num(0)
		switch {
		case svc.API != nil && svc.API.Vals["endpointCount"] != nil:
			endpoints = svc.API.Vals["endpointCount"]
		case svc.MCP != nil && svc.MCP.Vals["toolsCount"] != nil:
			endpoints = svc.MCP.Vals["toolsCount"]
		}
		hasSpec := false
		if svc.API != nil {
			if v, ok := svc.API.Vals["specUrl"]; ok && truthy(v) {
				hasSpec = true
			}
		}
		// Serialised through the response schema: declared properties only, in schema order, coerced to their types;
		// an undefined `vm` is omitted.
		vm := any(ojson.Undefined{})
		if _, undefinedVM := svc.VM.(undefinedValue); !undefinedVM {
			vm = fjsString(svc.VM)
		}
		items = append(items, obj(
			"name", svc.Name,
			"displayName", fjsString(svc.DisplayName),
			"description", fjsString(svc.Description),
			"vm", vm,
			"apiType", fjsString(apiType),
			"endpointCount", fjsNumber(endpoints),
			"hasSpec", hasSpec,
		))
	}
	if items == nil {
		items = []any{}
	}
	c.JSON(200, obj("services", items, "total", ojson.Num(len(items))))
}

func (s *Server) reach(c *Ctx) {
	name := c.Params["service"]
	u, ok := s.Reach.URL(name)
	if !ok {
		c.JSON(404, obj("error", "Service '"+name+"' not found or declares no healthcheck", "reachable", false))
		return
	}
	res := s.Up.Request("GET", u, "", 5*time.Second, nil)
	c.JSON(200, obj("service", name, "reachable", res.OK, "status", ojson.Num(res.Status)))
}

func (s *Server) spec(c *Ctx) {
	name := c.Params["service"]
	svc := s.Registry.Get(name)
	if svc == nil {
		c.JSON(404, obj("error", "Service '"+name+"' not found"))
		return
	}
	var specURL any
	if svc.API != nil {
		specURL = svc.API.Vals["specUrl"]
	}
	if !truthy(specURL) {
		c.JSON(404, obj("error", "Service '"+name+"' has no OpenAPI spec"))
		return
	}
	res := s.Up.Request("GET", jsString(specURL), "", 10*time.Second, nil)
	var data any
	if res.OK {
		data = res.Data
	}
	if !truthy(data) {
		c.JSON(502, obj("error", "Failed to fetch spec from service"))
		return
	}
	c.Value(200, data)
}

// ---- proxy.ts ----

func (s *Server) proxy(c *Ctx) {
	name := c.Params["service"]
	baseURL, ok := s.Registry.BaseURL(name)
	if !ok {
		c.JSON(404, obj("error", "Service '"+name+"' not found"))
		return
	}
	svc := s.Registry.Get(name)
	if svc.API == nil || svc.API.Vals["type"] == "no-api" {
		c.JSON(400, obj("error", "Service '"+name+"' has no API"))
		return
	}
	b := c.Body.(*ojson.Obj)
	method, _ := b.Vals["method"].(string)
	path, _ := b.Vals["path"].(string)
	fullURL := baseURL + path

	var headers []Header
	index := map[string]int{}
	if h, ok := b.Vals["headers"].(*ojson.Obj); ok {
		for _, k := range jsKeyOrder(h) {
			index[k] = len(headers)
			headers = append(headers, Header{Key: k, Value: jsString(h.Vals[k])})
		}
	}
	if tok := s.env(strings.ToUpper(name) + "_API_TOKEN"); tok != "" {
		if i, ok := index["Authorization"]; ok {
			headers[i].Value = "Bearer " + tok
		} else {
			headers = append(headers, Header{Key: "Authorization", Value: "Bearer " + tok})
		}
	}
	body := ""
	if bv := b.Vals["body"]; truthy(bv) {
		body = string(ojson.Marshal(bv))
	}
	res := s.Up.Request(method, fullURL, body, 30*time.Second, headers)
	s.passThrough(c, res)
}

// ---- matomo.ts ----

// formEncode is URLSearchParams serialisation: application/x-www-form-urlencoded, space as +.
func formEncode(pairs [][2]string) string {
	enc := func(s string) string {
		var b strings.Builder
		for _, by := range []byte(s) {
			switch {
			case by >= 'a' && by <= 'z', by >= 'A' && by <= 'Z', by >= '0' && by <= '9', by == '*', by == '-', by == '.', by == '_':
				b.WriteByte(by)
			case by == ' ':
				b.WriteByte('+')
			default:
				b.WriteString("%" + strings.ToUpper(string("0123456789abcdef"[by>>4])+string("0123456789abcdef"[by&15])))
			}
		}
		return b.String()
	}
	parts := make([]string, len(pairs))
	for i, p := range pairs {
		parts[i] = enc(p[0]) + "=" + enc(p[1])
	}
	return strings.Join(parts, "&")
}

func queryString(q *ojson.Obj, key, def string) string {
	if v, ok := q.Vals[key]; ok && v != nil {
		if s, isStr := v.(string); isStr {
			return s
		}
		return jsString(v)
	}
	return def
}

func (s *Server) matomo(c *Ctx, method string, withParams, live bool) {
	pairs := [][2]string{{"module", "API"}, {"method", method}, {"format", "JSON"}, {"token_auth", s.env("MATOMO_API_TOKEN")}}
	if withParams {
		pairs = append(pairs, [2]string{"idSite", queryString(c.Query, "idSite", "1")}, [2]string{"period", queryString(c.Query, "period", "day")}, [2]string{"date", queryString(c.Query, "date", "today")})
		if live {
			if seg := queryString(c.Query, "segment", ""); seg != "" {
				pairs = append(pairs, [2]string{"segment", seg})
			}
		}
	}
	res := s.Up.Request("GET", s.matomoBase+"/?"+formEncode(pairs), "", 0, nil)
	if res.OK {
		c.Value(200, res.Data)
		return
	}
	c.JSON(200, errStatus(res))
}

// errStatus is `{ error: result.error, status: result.status }`.
func errStatus(res HTTPResult) *ojson.Obj {
	e := obj("error", ojson.Undefined{}, "status", ojson.Num(res.Status))
	if res.Error != "" {
		e.Set("error", res.Error)
	}
	return e
}

// ---- syncthing.ts / mailu.ts ----

func (s *Server) syncthingGet(path string) any {
	res := s.Up.Request("GET", s.syncthingBase+path, "", 10*time.Second, []Header{{"X-API-Key", s.env("SYNCTHING_API_KEY")}})
	if res.OK {
		return res.Data
	}
	return errStatus(res)
}

func (s *Server) syncthingFolders(c *Ctx) {
	config := s.syncthingGet("/rest/config")
	switch t := config.(type) {
	case *ojson.Obj:
		if _, has := t.Vals["error"]; has {
			c.JSON(200, t)
			return
		}
		folders := coalesce(t.Vals["folders"], []any{})
		c.JSON(200, obj("folders", folders))
	case []any:
		c.JSON(200, obj("folders", []any{}))
	default:
		// `"error" in config` on a primitive: a TypeError, answered 500 by the error handler.
		c.Fail(500, "Cannot use 'in' operator to search for 'error' in "+jsString(config))
	}
}

func (s *Server) mailuGet(path string) any {
	res := s.Up.Request("GET", s.mailuBase+path, "", 10*time.Second, []Header{{"Authorization", s.env("MAILU_API_KEY")}})
	if res.OK {
		return res.Data
	}
	return errStatus(res)
}

// ---- ntfy.ts ----

func (s *Server) ntfyPublish(c *Ctx) {
	b := c.Body.(*ojson.Obj)
	payload := obj("topic", b.Vals["topic"], "message", b.Vals["message"])
	if v := b.Vals["title"]; truthy(v) {
		payload.Set("title", v)
	}
	if v := b.Vals["priority"]; truthy(v) {
		payload.Set("priority", v)
	}
	if v, ok := b.Vals["tags"]; ok && truthy(v) {
		payload.Set("tags", v)
	}
	s.passThrough(c, s.Up.Request("POST", s.ntfyBase, string(ojson.Marshal(payload)), 0, nil))
}

// ---- radicale.ts ----

func (s *Server) radicale(c *Ctx, collection string) {
	user := s.env("RADICALE_USER")
	pass := s.env("RADICALE_PASSWORD")
	auth := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
	headers := []Header{{"Authorization", "Basic " + auth}}
	// propfindBodyText is always set, so the XML Content-Type header always follows; only POST/PUT/PATCH carry a body, so for PROPFIND
	// the body never goes on the wire (rawHttpRequest's rule).
	headers = append(headers, Header{"Content-Type", "application/xml; charset=utf-8"})
	path := "/" + user + "/" + collection
	res := s.Up.Request("PROPFIND", s.radicaleBase+path, propfindBodyText, 10*time.Second, headers)
	if !res.OK {
		c.JSON(200, errStatus(res))
		return
	}
	if strings.Contains(res.Raw, "<?xml") {
		parsed, err := ParseXML(res.Raw)
		if err != nil {
			c.Fail(500, err.Error())
			return
		}
		c.Value(200, parsed)
		return
	}
	c.Value(200, res.Data)
}
