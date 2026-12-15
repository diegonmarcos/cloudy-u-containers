package router

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// Ranked keyword search over the catalogue: the Go port of mcp/search.ts (#2110 contract, 2.0.0).
// Every query word scores against the tool name segments (strongest), its search keywords, its group, its one-line
// summary and finally its full description. Results are capped (default 5, max 10). A broad query returns a
// per-domain overview with counts, never the tools.

const (
	LimitDefault = 5
	LimitMax     = 10
)

var broad = setOf("", "*", "all", "tools", "list", "everything", "help", "?")
var stop = setOf("a", "an", "the", "to", "of", "for", "on", "in", "by", "with", "and", "or", "my", "me", "all", "some", "how", "do", "i", "is", "what", "which", "tool", "tools")

// syn: the words agents use -> the words the catalogue uses.
var syn = map[string][]string{
	"android": {"phone"}, "device": {"phone"}, "mobile": {"phone"}, "package": {"apps"}, "packages": {"apps"}, "app": {"apps"},
	"google": {"gcp", "workspace"}, "gcloud": {"gcp"}, "oracle": {"oci"}, "cf": {"cloudflare"}, "gh": {"github"}, "ci": {"actions", "github"},
	"container": {"docker"}, "containers": {"docker"}, "machine": {"vm"}, "server": {"vm"}, "email": {"mail"}, "gmail": {"mail", "gmail"},
	"add": {"grant"}, "give": {"grant"}, "remove": {"revoke"}, "permission": {"iam", "role"}, "permissions": {"iam", "role"},
	"restart": {"restart"}, "logs": {"logs", "logcat"}, "log": {"logs", "logcat"}, "shell": {"shell", "exec"}, "run": {"run", "exec"},
}

func setOf(w ...string) map[string]bool {
	m := make(map[string]bool, len(w))
	for _, x := range w {
		m[x] = true
	}
	return m
}

// words splits on every run of characters outside [a-z0-9] after lower-casing (the JS /[^a-z0-9]+/ split).
func words(s string) []string {
	return strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9') })
}

func stem(w string) string {
	if len(w) > 4 && strings.HasSuffix(w, "s") && !strings.HasSuffix(w, "ss") {
		return w[:len(w)-1]
	}
	return w
}

func stemSet(s string) map[string]bool {
	m := map[string]bool{}
	for _, w := range words(s) {
		m[stem(w)] = true
	}
	return m
}

type doc struct {
	t                              *CatTool
	name, kw, group, summary, full map[string]bool
}

// SearchIndex is the search index over a catalogue.
type SearchIndex struct {
	docs   []doc
	ByName map[string]*CatTool
	Cat    *Catalogue
}

// NewSearchIndex indexes every catalogue tool.
func NewSearchIndex(c *Catalogue) *SearchIndex {
	ix := &SearchIndex{Cat: c, ByName: map[string]*CatTool{}}
	for i := range c.Tools {
		t := &c.Tools[i]
		ix.docs = append(ix.docs, doc{t: t, name: stemSet(strings.ReplaceAll(t.Name, "_", " ")), kw: stemSet(t.Keywords), group: stemSet(t.Group), summary: stemSet(t.Summary), full: stemSet(t.Description)})
		ix.ByName[strings.ToLower(t.Name)] = t
	}
	return ix
}

// IsBroad: a non-string or a listing word asks for the overview.
func IsBroad(query any) bool {
	q, ok := query.(string)
	return !ok || broad[strings.ToLower(strings.TrimSpace(q))]
}

type domainInfo struct {
	Tools  int            `json:"tools"`
	Groups map[string]int `json:"groups"`
}

// Overview is the broad-query answer.
type Overview struct {
	Overview   bool                  `json:"overview"`
	TotalTools int                   `json:"total_tools"`
	Domains    map[string]domainInfo `json:"domains"`
	Hint       string                `json:"hint"`
}

// Overview counts the catalogue per domain and group.
func (ix *SearchIndex) Overview() Overview {
	d := map[string]domainInfo{}
	for _, g := range ix.Cat.GroupOrder {
		v := ix.Cat.Groups[g]
		dom, _, _ := strings.Cut(g, ".")
		e, ok := d[dom]
		if !ok {
			e = domainInfo{Groups: map[string]int{}}
		}
		e.Tools += v.Count
		e.Groups[g] = v.Count
		d[dom] = e
	}
	return Overview{Overview: true, TotalTools: len(ix.Cat.Tools), Domains: d,
		Hint: `Search a specific need, e.g. search_tools {query:"grant gcp iam role"} or {query:"list phone apps"}; then describe_tool and call_tool.`}
}

// Hit is one search result.
type Hit struct {
	Name        string         `json:"name"`
	Access      string         `json:"access"`
	Summary     string         `json:"summary"`
	InputSchema map[string]any `json:"input_schema"`
}

// SearchResult is the search_tools answer.
type SearchResult struct {
	Query        string `json:"query"`
	TotalMatches int    `json:"total_matches"`
	Results      []Hit  `json:"results"`
	More         string `json:"more,omitempty"`
	Next         string `json:"next"`
}

// collate orders tool names like ICU root collation does for the catalogue's alphabet ([a-z0-9._-]): punctuation
// ('_' < '-' < '.') before digits before letters, compared character by character (JS localeCompare).
func collate(a, b string) int {
	rank := func(r byte) int {
		switch {
		case r == '_':
			return 1
		case r == '-':
			return 2
		case r == '.':
			return 3
		case r >= '0' && r <= '9':
			return 10 + int(r-'0')
		case r >= 'a' && r <= 'z':
			return 30 + int(r-'a')
		}
		return 100 + int(r)
	}
	for i := 0; i < len(a) && i < len(b); i++ {
		if ra, rb := rank(a[i]), rank(b[i]); ra != rb {
			if ra < rb {
				return -1
			}
			return 1
		}
	}
	switch {
	case len(a) < len(b):
		return -1
	case len(a) > len(b):
		return 1
	}
	return 0
}

// Search ranks the catalogue for a query (limit is clamped to 1..LimitMax).
func (ix *SearchIndex) Search(query string, limit float64) SearchResult {
	if math.IsNaN(limit) || math.IsInf(limit, 0) {
		limit = LimitDefault
	}
	n := int(math.Max(1, math.Min(LimitMax, math.Floor(limit))))
	var q []string
	for _, w := range words(query) {
		if w != "" && !stop[w] {
			q = append(q, w)
		}
	}
	exact := ix.ByName[strings.ToLower(strings.TrimSpace(query))]
	type scored struct {
		d *doc
		s float64
	}
	var sc []scored
	for i := range ix.docs {
		d := &ix.docs[i]
		s, hit := 0.0, 0
		for _, w0 := range q {
			best := 0.0
			for _, w := range append([]string{w0}, syn[w0]...) {
				w = stem(w)
				v := 0.0
				switch {
				case d.name[w]:
					v = 6
				case d.kw[w]:
					v = 4
				case d.group[w]:
					v = 3
				case d.summary[w]:
					v = 2
				case d.full[w]:
					v = 1
				}
				if w != stem(w0) {
					v *= 0.8
				}
				best = math.Max(best, v)
			}
			if best != 0 {
				hit++
			}
			s += best
		}
		if hit == 0 {
			continue
		}
		if hit == len(q) {
			s += 5 // every word matched
		}
		if d.t == exact {
			s += 100
		}
		sc = append(sc, scored{d, s})
	}
	sort.SliceStable(sc, func(i, j int) bool {
		a, b := sc[i], sc[j]
		if a.s != b.s {
			return a.s > b.s
		}
		if len(a.d.t.Name) != len(b.d.t.Name) {
			return len(a.d.t.Name) < len(b.d.t.Name)
		}
		return collate(a.d.t.Name, b.d.t.Name) < 0
	})
	res := SearchResult{Query: query, TotalMatches: len(sc), Results: []Hit{},
		Next: "describe_tool {name} for the full description, identity and params; then call_tool {name, args}."}
	for i := 0; i < len(sc) && i < n; i++ {
		t := sc[i].d.t
		res.Results = append(res.Results, Hit{Name: t.Name, Access: t.Access, Summary: t.Summary, InputSchema: t.InputSchema})
	}
	if len(sc) > n {
		res.More = fmt.Sprintf("%d more; refine the query or raise limit (max %d)", len(sc)-n, LimitMax)
	}
	return res
}
