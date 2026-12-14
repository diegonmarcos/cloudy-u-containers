package allapi

import (
	"math"
	"strconv"
	"strings"

	"cloudyallapi/internal/ojson"
)

// This file is the request validation Fastify does with Ajv v8: coerceTypes "array", useDefaults, removeAdditional true,
// allErrors false (the first error ends the check). Only the keywords the gateway's route schemas use are implemented:
// type, enum, minimum, maximum, required, properties, additionalProperties (schema form), items, default. Keyword order is
// Ajv's: type (with coercion), then enum, then the data type's keywords - for numbers maximum, minimum; for arrays items;
// for objects required, additionalProperties, properties.

// ValidationError is Ajv's single error as Fastify's default formatter renders it: `<dataVar><instancePath> <message>`.
type ValidationError struct {
	DataVar string
	Path    string // JSON pointer of the failing value ("" = the root)
	Message string
}

func (e *ValidationError) Error() string { return e.DataVar + e.Path + " " + e.Message }

// MarshalSchema parses a route schema literal; the schemas are constants, so a bad literal is a programming error.
func MarshalSchema(lit string) *ojson.Obj {
	v, err := ojson.Parse([]byte(lit))
	if err != nil {
		panic("allapi: bad schema literal: " + err.Error())
	}
	return v.(*ojson.Obj)
}

// Validate checks data against schema, returning the (possibly coerced, defaulted) data. dataVar names the request part.
func Validate(schema *ojson.Obj, data any, dataVar string) (any, *ValidationError) {
	out, err := validateNode(schema, data, "")
	if err != nil {
		err.DataVar = dataVar
		return data, err
	}
	return out, nil
}

func schemaType(s *ojson.Obj) (string, bool) {
	t, ok := s.Vals["type"].(string)
	return t, ok
}

func jsType(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case string:
		return "string"
	case ojson.Num, float64, int:
		_ = t
		return "number"
	case []any:
		return "array"
	case *ojson.Obj:
		return "object"
	}
	return "undefined"
}

func asFloat(v any) float64 {
	switch t := v.(type) {
	case ojson.Num:
		return float64(t)
	case float64:
		return t
	case int:
		return float64(t)
	}
	return math.NaN()
}

// matchesType is Ajv's data-type test for one schema type.
func matchesType(typ string, v any) bool {
	switch typ {
	case "string":
		_, ok := v.(string)
		return ok
	case "number":
		switch v.(type) {
		case ojson.Num, float64, int:
			f := asFloat(v)
			return !math.IsInf(f, 0) && !math.IsNaN(f)
		}
		return false
	case "boolean":
		_, ok := v.(bool)
		return ok
	case "object":
		_, ok := v.(*ojson.Obj)
		return ok
	case "array":
		_, ok := v.([]any)
		return ok
	case "null":
		return v == nil
	}
	return true
}

// JSToNumber is the Number(string) conversion (also the unary plus): whitespace trimmed, "" is 0, 0x/0o/0b literals, decimal,
// exponent and Infinity; anything else NaN.
func JSToNumber(s string) float64 {
	t := jsTrim(s)
	if t == "" {
		return 0
	}
	if len(t) > 2 && t[0] == '0' {
		base := 0
		switch t[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			n, err := strconv.ParseUint(t[2:], base, 64)
			if err != nil {
				return math.NaN()
			}
			return float64(n)
		}
	}
	switch t {
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	for i := 0; i < len(t); i++ {
		c := t[i]
		if !(c >= '0' && c <= '9' || c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') {
			return math.NaN()
		}
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil {
		if ne, ok := err.(*strconv.NumError); ok && ne.Err == strconv.ErrRange {
			return f
		}
		return math.NaN()
	}
	return f
}

// coerce is Ajv's coerceData for one schema type: it returns the coerced value, or ok=false when the data cannot be coerced.
func coerce(typ string, v any) (any, bool) {
	// coerceTypes "array": a one-element array is unwrapped for a scalar target.
	if arr, isArr := v.([]any); isArr && typ != "array" && len(arr) == 1 {
		v = arr[0]
		if matchesType(typ, v) {
			return v, true
		}
	}
	switch typ {
	case "string":
		switch t := v.(type) {
		case ojson.Num, float64, int:
			return ojson.FormatNumber(asFloat(t)), true
		case bool:
			if t {
				return "true", true
			}
			return "false", true
		case nil:
			return "", true
		}
	case "number":
		switch t := v.(type) {
		case bool:
			if t {
				return ojson.Num(1), true
			}
			return ojson.Num(0), true
		case nil:
			return ojson.Num(0), true
		case string:
			if t != "" {
				if f := JSToNumber(t); !math.IsNaN(f) {
					return ojson.Num(f), true
				}
			}
		}
	case "boolean":
		switch t := v.(type) {
		case string:
			if t == "false" {
				return false, true
			}
			if t == "true" {
				return true, true
			}
		case ojson.Num, float64, int:
			if asFloat(t) == 0 {
				return false, true
			}
			if asFloat(t) == 1 {
				return true, true
			}
		case nil:
			return false, true
		}
	case "array":
		switch v.(type) {
		case string, ojson.Num, float64, int, bool, nil:
			return []any{v}, true
		}
	}
	return nil, false
}

func pointerEscape(k string) string {
	return strings.ReplaceAll(strings.ReplaceAll(k, "~", "~0"), "/", "~1")
}

func deepEqual(a, b any) bool {
	switch x := a.(type) {
	case *ojson.Obj:
		y, ok := b.(*ojson.Obj)
		if !ok || len(x.Vals) != len(y.Vals) {
			return false
		}
		for k, v := range x.Vals {
			w, ok := y.Vals[k]
			if !ok || !deepEqual(v, w) {
				return false
			}
		}
		return true
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !deepEqual(x[i], y[i]) {
				return false
			}
		}
		return true
	}
	if jsType(a) == "number" && jsType(b) == "number" {
		return asFloat(a) == asFloat(b)
	}
	return a == b
}

func validateNode(schema *ojson.Obj, data any, path string) (any, *ValidationError) {
	// useDefaults runs first for an object's properties (so a defaulted property satisfies `required`).
	if typ, ok := schemaType(schema); ok {
		if !matchesType(typ, data) {
			c, ok := coerce(typ, data)
			if !ok {
				return data, &ValidationError{Path: path, Message: "must be " + typ}
			}
			data = c
		}
	}
	if en, ok := schema.Vals["enum"].([]any); ok {
		found := false
		for _, e := range en {
			if deepEqual(e, data) {
				found = true
				break
			}
		}
		if !found {
			return data, &ValidationError{Path: path, Message: "must be equal to one of the allowed values"}
		}
	}
	switch jsType(data) {
	case "number":
		f := asFloat(data)
		if m, ok := schema.Vals["maximum"]; ok && f > asFloat(m) {
			return data, &ValidationError{Path: path, Message: "must be <= " + ojson.FormatNumber(asFloat(m))}
		}
		if m, ok := schema.Vals["minimum"]; ok && f < asFloat(m) {
			return data, &ValidationError{Path: path, Message: "must be >= " + ojson.FormatNumber(asFloat(m))}
		}
	case "array":
		if items, ok := schema.Vals["items"].(*ojson.Obj); ok {
			arr := data.([]any)
			out := make([]any, len(arr))
			for i, e := range arr {
				v, err := validateNode(items, e, path+"/"+strconv.Itoa(i))
				if err != nil {
					return data, err
				}
				out[i] = v
			}
			data = out
		}
	case "object":
		obj := data.(*ojson.Obj)
		props, _ := schema.Vals["properties"].(*ojson.Obj)
		// useDefaults: missing properties take their schema default.
		if props != nil {
			var filled *ojson.Obj
			for _, k := range props.Keys {
				ps, ok := props.Vals[k].(*ojson.Obj)
				if !ok {
					continue
				}
				if d, has := ps.Vals["default"]; has {
					if _, present := obj.Vals[k]; !present {
						if filled == nil {
							filled = obj.Clone()
						}
						filled.Set(k, d)
					}
				}
			}
			if filled != nil {
				obj = filled
				data = obj
			}
		}
		if req, ok := schema.Vals["required"].([]any); ok {
			for _, r := range req {
				name, _ := r.(string)
				if _, present := obj.Vals[name]; !present {
					return data, &ValidationError{Path: path, Message: "must have required property '" + name + "'"}
				}
			}
		}
		out := obj.Clone()
		if ap, ok := schema.Vals["additionalProperties"].(*ojson.Obj); ok {
			for _, k := range jsKeyOrder(obj) {
				if props != nil {
					if _, declared := props.Vals[k]; declared {
						continue
					}
				}
				v, err := validateNode(ap, obj.Vals[k], path+"/"+pointerEscape(k))
				if err != nil {
					return data, err
				}
				out.Set(k, v)
			}
		}
		if props != nil {
			for _, k := range props.Keys {
				ps, ok := props.Vals[k].(*ojson.Obj)
				if !ok {
					continue
				}
				v, present := obj.Vals[k]
				if !present {
					continue
				}
				nv, err := validateNode(ps, v, path+"/"+pointerEscape(k))
				if err != nil {
					return data, err
				}
				out.Set(k, nv)
			}
		}
		data = out
	}
	return data, nil
}
