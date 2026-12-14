package allapi

import (
	"strings"

	"cloudyallapi/internal/ojson"
)

// This file is what @fastify/swagger 9.7.0 (openapi mode, default options) makes of the route schemas: the document served at
// /docs/json and, through the YAML emitter, at /docs/yaml. The route schemas are the single source: the same literals drive
// request validation (schema.go) and this document, as in the TS where Fastify hands one schema object to Ajv and to swagger.

// docInfo is the `openapi.info` / `openapi.tags` of api/app.ts.
const docInfoLiteral = `{"title":"C3 Services — Unified Service API Gateway","version":"1.0.0","description":"Unified gateway to all self-hosted service APIs. Proxies OpenAPI services and wraps custom REST/protocol services."}`

const docTagsLiteral = `[
{"name":"Registry","description":"Service catalog and API discovery"},
{"name":"Proxy","description":"Generic proxy for OpenAPI-compatible services"},
{"name":"Matomo","description":"Web analytics (Matomo)"},
{"name":"Syncthing","description":"File synchronization (Syncthing)"},
{"name":"Mailu","description":"Email server administration (Mailu)"},
{"name":"ntfy","description":"Push notifications (ntfy)"},
{"name":"Ollama","description":"LLM inference (Ollama)"},
{"name":"Radicale","description":"Calendar and contacts (Radicale CalDAV)"}
]`

// convertSchema is convertJsonSchemaToOpenapi3: $id, $schema and definitions dropped, `properties` and every nested value converted.
func convertSchema(v any) any {
	switch t := v.(type) {
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = convertSchema(e)
		}
		return out
	case *ojson.Obj:
		out := ojson.NewObj()
		for _, k := range t.Keys {
			if k == "$id" || k == "$schema" || k == "definitions" {
				continue
			}
			out.Set(k, convertSchema(t.Vals[k]))
		}
		return out
	}
	return v
}

// formatParamURL is formatParamUrl: `/user/:id` -> `/user/{id}`; `::` is a literal colon.
func formatParamURL(str string) string {
	const colonChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
	state := "skip"
	var path, param strings.Builder
	level, regexp := 0, 0
	rs := []rune(str)
	for i := 0; i < len(rs); i++ {
		ch := rs[i]
		switch state {
		case "colon":
			if strings.ContainsRune(colonChars, ch) {
				param.WriteRune(ch)
			} else if ch == '(' {
				state = "regexp"
				level++
			} else {
				state = "skip"
				path.WriteString("{" + param.String() + "}")
				path.WriteRune(ch)
				param.Reset()
			}
		case "regexp":
			if ch == '(' {
				level++
			} else if ch == ')' {
				level--
			}
			if level == 0 {
				state = "skip"
				if param.Len() == 0 {
					regexp++
					param.WriteString("regexp" + ojson.FormatNumber(float64(regexp)))
				}
				path.WriteString("{" + param.String() + "}")
				param.Reset()
			}
		default:
			switch {
			case ch == ':' && i+1 < len(rs) && rs[i+1] == ':':
				path.WriteRune(ch)
				i++
			case ch == ':':
				state = "colon"
			case ch == '(':
				state = "regexp"
				level++
			case ch == '*':
				path.WriteString("{*}")
			default:
				path.WriteRune(ch)
			}
		}
	}
	if state == "colon" && param.Len() > 0 {
		path.WriteString("{" + param.String() + "}")
	}
	return path.String()
}

// paramObjects is resolveCommonParams / plainJsonObjectToOpenapi3 for the `query` and `path` containers.
func paramObjects(container string, schema *ojson.Obj) []any {
	conv, _ := convertSchema(schema).(*ojson.Obj)
	props, _ := conv.Vals["properties"].(*ojson.Obj)
	if props == nil {
		return nil
	}
	required := map[string]bool{}
	if rq, ok := conv.Vals["required"].([]any); ok {
		for _, r := range rq {
			if s, ok := r.(string); ok {
				required[s] = true
			}
		}
	}
	var out []any
	for _, name := range props.Keys {
		el, _ := props.Vals[name].(*ojson.Obj)
		if el == nil {
			continue
		}
		// resolveLocalRef: the element gains `required` (last); schemaToMedia wraps it; the element's own required and
		// description are then removed from the schema, the description lifted onto the parameter.
		sch := el.Clone()
		desc, hasDesc := sch.Vals["description"]
		sch.Delete("required")
		sch.Delete("description")
		p := ojson.NewObj()
		p.Set("schema", sch)
		p.Set("in", container)
		p.Set("name", name)
		if container == "path" {
			p.Set("required", true)
		} else {
			p.Set("required", required[name])
		}
		if hasDesc && truthy(desc) {
			p.Set("description", desc)
		}
		out = append(out, p)
	}
	return out
}

// operation is prepareOpenapiMethod for the schema keys the gateway uses.
func operation(schema *ojson.Obj) *ojson.Obj {
	op := ojson.NewObj()
	var params []any
	if schema != nil {
		if v, ok := schema.Vals["summary"]; ok && truthy(v) {
			op.Set("summary", v)
		}
		if v, ok := schema.Vals["tags"]; ok && truthy(v) {
			op.Set("tags", v)
		}
		if q, ok := schema.Vals["querystring"].(*ojson.Obj); ok {
			params = append(params, paramObjects("query", q)...)
		}
		if b, ok := schema.Vals["body"].(*ojson.Obj); ok {
			// Fastify requires a body (at least {}) when schema.body is defined, so requestBody.required is always true.
			content := ojson.NewObj()
			media := ojson.NewObj()
			media.Set("schema", convertSchema(b))
			content.Set("application/json", media)
			rb := ojson.NewObj()
			rb.Set("required", true)
			rb.Set("content", content)
			op.Set("requestBody", rb)
		}
		if p, ok := schema.Vals["params"].(*ojson.Obj); ok {
			params = append(params, paramObjects("path", p)...)
		}
		if len(params) > 0 {
			op.Set("parameters", params)
		}
	}
	responses := ojson.NewObj()
	var resp *ojson.Obj
	if schema != nil {
		resp, _ = schema.Vals["response"].(*ojson.Obj)
	}
	if resp == nil {
		d := ojson.NewObj()
		d.Set("description", "Default Response")
		responses.Set("200", d)
	} else {
		for _, code := range jsKeyOrder(resp) {
			raw, _ := resp.Vals[code].(*ojson.Obj)
			c := code
			if c != "default" {
				c = strings.ToUpper(c)
			}
			r := ojson.NewObj()
			desc := any("Default Response")
			if raw != nil {
				if d, ok := raw.Vals["description"]; ok && truthy(d) {
					desc = d
				}
			}
			r.Set("description", desc)
			if raw == nil || raw.Vals["type"] != "null" {
				resolved := convertSchema(raw)
				if ro, ok := resolved.(*ojson.Obj); ok {
					ro.Delete("x-response-description")
				}
				media := ojson.NewObj()
				media.Set("schema", resolved)
				content := ojson.NewObj()
				content.Set("application/json", media)
				r.Set("content", content)
			}
			responses.Set(c, r)
		}
	}
	op.Set("responses", responses)
	return op
}

// BuildSpec is fastify.swagger(): every non-hidden route of the table, in registration order.
func BuildSpec(routes []*Route) *ojson.Obj {
	info, _ := ojson.Parse([]byte(docInfoLiteral))
	tags, _ := ojson.Parse([]byte(docTagsLiteral))
	root := ojson.NewObj()
	root.Set("openapi", "3.0.3")
	root.Set("info", info)
	components := ojson.NewObj()
	components.Set("schemas", ojson.NewObj())
	root.Set("components", components)
	paths := ojson.NewObj()
	root.Set("paths", paths)
	root.Set("tags", tags)
	for _, rt := range routes {
		if rt.Hide || rt.Method == "HEAD" || rt.Method == "OPTIONS" {
			continue
		}
		url := formatParamURL(rt.Path)
		item := ojson.NewObj()
		if existing, ok := paths.Vals[url].(*ojson.Obj); ok {
			item = existing.Clone()
		}
		item.Set(strings.ToLower(rt.Method), operation(rt.Schema))
		paths.Set(url, item)
	}
	return root
}
