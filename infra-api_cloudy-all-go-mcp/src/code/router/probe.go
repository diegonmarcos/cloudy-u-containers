package router

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// The deployed health probe of the fleet MCP layer (#2110): the Go port of mcp/probe.ts. GET /probe runs, for EVERY
// declared backend, MCP initialize + tools/list on each of its urls (mesh first, then the public c3-pvt path with
// the caller's bearer), and checks the router's own surface. Verdict is the pass/fail rule of the CI probe.

// SurfaceReport is the router's own surface in a probe report.
type SurfaceReport struct {
	Names  []string `json:"names"`
	Bytes  int      `json:"bytes"`
	Budget int      `json:"budget"`
}

// UrlResult is one probed url.
type UrlResult struct {
	URL   string   `json:"url"`
	OK    bool     `json:"ok"`
	Init  int      `json:"init,omitempty"`
	Tools *int     `json:"tools,omitempty"`
	Names []string `json:"names,omitempty"`
	Error string   `json:"error,omitempty"`
	Ms    int64    `json:"ms"`
}

// ServerProbe is one server's urls.
type ServerProbe struct {
	URLs []UrlResult `json:"urls"`
}

// ProbeReport is the /probe report.
type ProbeReport struct {
	At              string                 `json:"at"`
	RouterBearerOK  *bool                  `json:"router_bearer_ok"`
	Surface         SurfaceReport          `json:"surface"`
	Servers         map[string]ServerProbe `json:"servers"`
	SnapshotMissing map[string][]string    `json:"snapshot_missing"`
}

func probeRPC(ctx context.Context, hc *http.Client, url string, body any, headers map[string]string, sid string) (int, string, map[string]any, error) {
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return 0, "", nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if sid != "" {
		req.Header.Set("mcp-session-id", sid)
	}
	resp, err := hc.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	payload := string(b)
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 1<<20), 1<<26)
	for sc.Scan() {
		if d, ok := strings.CutPrefix(sc.Text(), "data: "); ok {
			payload = d
			break
		}
	}
	var msg map[string]any
	_ = json.Unmarshal([]byte(payload), &msg)
	if s := resp.Header.Get("mcp-session-id"); s != "" {
		sid = s
	}
	return resp.StatusCode, sid, msg, nil
}

// ProbeURL runs initialize + tools/list on one url.
func ProbeURL(ctx context.Context, hc *http.Client, url, bearer string) UrlResult {
	t0 := time.Now()
	since := func() int64 { return time.Since(t0).Milliseconds() }
	pub := strings.HasPrefix(url, "https://")
	if pub && bearer == "" {
		return UrlResult{URL: url, Error: "no bearer for the public route"}
	}
	h := map[string]string{}
	if pub {
		h["Authorization"] = "Bearer " + bearer
	}
	c, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	st, sid, msg, err := probeRPC(c, hc, url, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{}, "clientInfo": map[string]any{"name": "cloudy-all-mcp-probe", "version": "1"}}}, h, "")
	if err != nil {
		return UrlResult{URL: url, Error: trunc(err.Error(), 200), Ms: since()}
	}
	if _, ok := msg["result"].(map[string]any); st != 200 || !ok {
		return UrlResult{URL: url, Init: st, Error: fmt.Sprintf("initialize HTTP %d", st), Ms: since()}
	}
	_, _, _, _ = probeRPC(c, hc, url, map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, h, sid)
	st, _, msg, err = probeRPC(c, hc, url, map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, h, sid)
	if err != nil {
		return UrlResult{URL: url, Error: trunc(err.Error(), 200), Ms: since()}
	}
	res, _ := msg["result"].(map[string]any)
	tools, ok := res["tools"].([]any)
	if st != 200 || !ok {
		return UrlResult{URL: url, Init: 200, Error: fmt.Sprintf("tools/list HTTP %d", st), Ms: since()}
	}
	names := []string{}
	for _, t := range tools {
		if m, ok := t.(map[string]any); ok {
			names = append(names, fmt.Sprint(m["name"]))
		}
	}
	n := len(tools)
	return UrlResult{URL: url, OK: true, Init: 200, Tools: &n, Names: names, Ms: since()}
}

func trunc(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// ProbeAll probes every declared server url in parallel. snapshot = tool names per server the catalogue was built from;
// bearer = the caller's (or the router's own); own = the router's own bearer.
func ProbeAll(ctx context.Context, hc *http.Client, c *Catalogue, snapshot map[string][]string, bearer, own string) ProbeReport {
	servers := map[string]ServerProbe{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, name := range c.ServerOrder {
		// a local server is the TypeScript router's own tools: there is no backend url to probe
		if c.Servers[name].Local {
			continue
		}
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			urls := c.Servers[name].URLs
			out := make([]UrlResult, len(urls))
			var iw sync.WaitGroup
			for i, u := range urls {
				iw.Add(1)
				go func(i int, u string) { defer iw.Done(); out[i] = ProbeURL(ctx, hc, u, bearer) }(i, u)
			}
			iw.Wait()
			mu.Lock()
			servers[name] = ServerProbe{URLs: out}
			mu.Unlock()
		}(name)
	}
	wg.Wait()
	missing := map[string][]string{}
	for name, r := range servers {
		var live []string
		for _, u := range r.URLs {
			if u.OK {
				live = u.Names
				break
			}
		}
		have := map[string]bool{}
		for _, n := range snapshot[name] {
			have[n] = true
		}
		var miss []string
		seen := map[string]bool{}
		for _, n := range live {
			if !have[n] && !seen[n] {
				seen[n] = true
				miss = append(miss, n)
			}
		}
		if len(miss) > 0 {
			missing[name] = miss
		}
	}
	first := ""
	for _, name := range c.ServerOrder {
		for _, u := range c.Servers[name].URLs {
			if first == "" && strings.HasPrefix(u, "https://") {
				first = u
			}
		}
	}
	var rbo *bool
	if own != "" && first != "" {
		var ok bool
		if own == bearer {
			for _, s := range servers {
				for _, u := range s.URLs {
					if strings.HasPrefix(u.URL, "https://") && u.OK {
						ok = true
					}
				}
			}
		} else {
			ok = ProbeURL(ctx, hc, first, own).OK
		}
		rbo = &ok
	}
	return ProbeReport{At: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), RouterBearerOK: rbo, Servers: servers, SnapshotMissing: missing}
}

// Verdict is the pass rule: every url of every server answers, the surface is exactly the fixed four and within
// budget, and no live tool is missing from the catalogue snapshot. Empty = pass.
func Verdict(r ProbeReport, surfaceNames []string) []string {
	bad := []string{}
	want := append([]string(nil), surfaceNames...)
	got := append([]string(nil), r.Surface.Names...)
	sort.Strings(want)
	sort.Strings(got)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		bad = append(bad, fmt.Sprintf("router surface is %s, want %s", strings.Join(r.Surface.Names, ","), strings.Join(want, ",")))
	}
	if r.Surface.Bytes > r.Surface.Budget {
		bad = append(bad, fmt.Sprintf("router surface %d B > budget %d B", r.Surface.Bytes, r.Surface.Budget))
	}
	names := make([]string, 0, len(r.Servers))
	for n := range r.Servers {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		s := r.Servers[n]
		for _, u := range s.URLs {
			if !u.OK {
				e := u.Error
				if e == "" {
					e = "failed"
				}
				bad = append(bad, fmt.Sprintf("%s %s: %s", n, u.URL, e))
			}
		}
		if len(s.URLs) == 0 {
			bad = append(bad, n+": no url declared")
		}
	}
	mn := make([]string, 0, len(r.SnapshotMissing))
	for n := range r.SnapshotMissing {
		mn = append(mn, n)
	}
	sort.Strings(mn)
	for _, n := range mn {
		bad = append(bad, fmt.Sprintf("%s: live tools not in the catalogue snapshot: %s (run src/catalogue/fetch-backends.mjs + gen-catalogue.mjs)", n, strings.Join(r.SnapshotMissing[n], ", ")))
	}
	return bad
}
