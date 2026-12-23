package router

import (
	"encoding/json"
	"errors"
)

// Self is this router's own name.
const Self = "cloudy-all-mcp"

// DefaultCatalog is the fleet servers the router fronts, from the embedded catalogue (#2110): mesh first, public
// bearer route second, the same list as the TypeScript router's catalog.ts (one declaration, catalogue.rules.json).
func DefaultCatalog() []ServerEntry {
	c, err := LoadCatalogue()
	if err != nil {
		panic("router: embedded catalogue.json: " + err.Error())
	}
	out := make([]ServerEntry, 0, len(c.ServerOrder))
	for _, n := range c.ServerOrder {
		s := c.Servers[n]
		if s.Local { // the router's own tools, not a backend to route to
			continue
		}
		out = append(out, ServerEntry{Name: n, Aliases: s.Aliases, Description: s.Description, URLs: s.URLs})
	}
	return out
}

// LoadCatalog returns DefaultCatalog, or the ROUTER_SERVERS JSON array (which replaces it wholesale).
func LoadCatalog(env func(string) string) ([]ServerEntry, error) {
	raw := env("ROUTER_SERVERS")
	if raw == "" {
		return DefaultCatalog(), nil
	}
	var parsed any
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil, err
	}
	bad := errors.New("ROUTER_SERVERS must be a JSON array of {name, description, urls[], aliases?[]}")
	arr, ok := parsed.([]any)
	if !ok {
		return nil, bad
	}
	for _, x := range arr {
		m, ok := x.(map[string]any)
		if !ok {
			return nil, bad
		}
		if _, ok := m["name"].(string); !ok {
			return nil, bad
		}
		if _, ok := m["urls"].([]any); !ok {
			return nil, bad
		}
	}
	var out []ServerEntry
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, err
	}
	return out, nil
}
