package router

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
)

// catalogueJSON is the TypeScript router's generated catalogue, byte for byte (#2110): the search index, the
// backend servers and their urls. Emitted by infra-api_cloudy-all-mcp/src/catalogue/gen-catalogue.mjs (which
// writes this copy too); the guard test-mcp-catalogue.mjs fails when the two differ.
//
//go:embed catalogue.json
var catalogueJSON []byte

// Backend of one catalogued tool: where and how call_tool forwards it.
type ToolBackend struct {
	Server     string            `json:"server"`
	Tool       string            `json:"tool"`
	Method     string            `json:"method,omitempty"`
	ParamsMode string            `json:"params_mode"`
	Template   map[string]string `json:"template,omitempty"`
}

// CatTool is one catalogue entry.
type CatTool struct {
	Name          string         `json:"name"`
	Group         string         `json:"group"`
	Domain        string         `json:"domain"`
	Access        string         `json:"access"`
	ReadonlyGroup bool           `json:"readonly_group"`
	Summary       string         `json:"summary"`
	Description   string         `json:"description"`
	InputSchema   map[string]any `json:"input_schema"`
	Keywords      string         `json:"keywords"`
	Backend       ToolBackend    `json:"backend"`
	Legacy        []string       `json:"legacy"`
}

// CatServer is one backend server of the catalogue.
type CatServer struct {
	Aliases     []string `json:"aliases"`
	Description string   `json:"description"`
	Identity    string   `json:"identity"`
	URLs        []string `json:"urls"`
	ParamsMode  string   `json:"params_mode"`
	Local       bool     `json:"local,omitempty"` // the Node router's own tools: no url
}

// CatGroup is one group's counts.
type CatGroup struct {
	Count    int            `json:"count"`
	Readonly bool           `json:"readonly"`
	Access   map[string]int `json:"access"`
}

// Catalogue is the parsed catalogue.json. ServerOrder and GroupOrder keep the file's key order (JSON maps lose it).
type Catalogue struct {
	Servers       map[string]CatServer `json:"servers"`
	Groups        map[string]CatGroup  `json:"groups"`
	Tools         []CatTool            `json:"tools"`
	SnapshotTools map[string][]string  `json:"snapshot_tools"`
	ServerOrder   []string             `json:"-"`
	GroupOrder    []string             `json:"-"`
}

// keyOrder returns the keys of the JSON object at top-level key `field` in file order.
func keyOrder(raw []byte, field string) ([]string, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(top[field]))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, fmt.Errorf("catalogue: %s is not an object", field)
	}
	var keys []string
	for dec.More() {
		k, err := dec.Token()
		if err != nil {
			return nil, err
		}
		keys = append(keys, k.(string))
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return nil, err
		}
	}
	return keys, nil
}

// ParseCatalogue parses a catalogue.json document.
func ParseCatalogue(raw []byte) (*Catalogue, error) {
	c := &Catalogue{}
	if err := json.Unmarshal(raw, c); err != nil {
		return nil, err
	}
	var err error
	if c.ServerOrder, err = keyOrder(raw, "servers"); err != nil {
		return nil, err
	}
	if c.GroupOrder, err = keyOrder(raw, "groups"); err != nil {
		return nil, err
	}
	return c, nil
}

// LoadCatalogue parses the embedded catalogue.
func LoadCatalogue() (*Catalogue, error) { return ParseCatalogue(catalogueJSON) }
