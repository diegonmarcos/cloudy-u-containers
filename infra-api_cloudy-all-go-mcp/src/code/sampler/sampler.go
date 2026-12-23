// Package sampler is the continuous live parity sampler of ticket #1874: every interval it replays initialize,
// tools/list, list_servers, the search surface (search_tools overview and fixed queries, describe_tool, call_tool errors)
// and the hidden legacy list_tools (once per listed server) against the live TypeScript router (the reference)
// and the Go router (the candidate), normalises what the two MCP SDKs legitimately add on their own, and appends one
// JSON line per comparison to a log. No log, no switch: the cutover gate reads clean_days from /summary.
//
// A difference is re-sampled once straight away. Two samples that disagree are a confirmed DIFF (resets the clean
// clock); a first difference that the re-sample resolves is counted as TRANSIENT (a child answering differently
// between the two calls) and is logged in full but does not reset it. The shadow container deliberately has no
// ROUTER_BEARER, so a server that only the TypeScript router can reach through the public fallback is classed
// SHADOW-NO-BEARER (logged and counted, not a logic difference); at the cutover the Go container takes the same secret.
package sampler

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Verdicts written to the log.
const (
	Match          = "MATCH"
	Diff           = "DIFF"             // confirmed by the immediate re-sample: resets the clean clock
	Transient      = "TRANSIENT"        // differed once, equal on the re-sample: logged, does not reset the clock
	ShadowNoBearer = "SHADOW-NO-BEARER" // reference reached the child over the public fallback, the bearer-less shadow cannot
	BothDown       = "BOTH-UNREACHABLE" // neither router answered, or both failed on the backend with one error class (unreach.go): no evidence either way, not counted
)

// Config of one sampler.
type Config struct {
	RefURL, CandURL string        // base URLs, e.g. http://10.0.0.6:3112 and http://10.0.0.6:3140
	Interval        time.Duration // pause between rounds
	LogPath         string        // JSONL log, appended; empty = stdout only
	StatePath       string        // JSON file holding the clock; empty = in memory only
	Logf            func(string, ...any)
	Client          *http.Client
	Now             func() time.Time
}

// State is the persistent clock and tally.
type State struct {
	StartedAt     string         `json:"started_at"`  // clock start (first sample ever), RFC3339 UTC
	CleanSince    string         `json:"clean_since"` // start, or the time of the last confirmed DIFF
	LastDiffAt    string         `json:"last_diff_at,omitempty"`
	LastSampleAt  string         `json:"last_sample_at,omitempty"`
	Rounds        int            `json:"rounds"`
	Compared      int            `json:"compared"` // MATCH + DIFF + TRANSIENT + SHADOW-NO-BEARER
	Verdicts      map[string]int `json:"verdicts"`
	CleanDays     float64        `json:"clean_days"`
	CutoverReady  bool           `json:"cutover_ready"` // clean_days >= 7: the 7-day gate of the decision, nothing more
	GateDays      int            `json:"gate_days"`
	LastRoundDiff []string       `json:"last_round_diffs,omitempty"`
}

// Sampler runs rounds and keeps the tally.
type Sampler struct {
	Cfg Config
	mu  sync.Mutex
	St  State
}

// clientTimeout is how long the sampler waits for one router answer. The TypeScript router can take 60 s on a hung
// backend (30 s mesh + 30 s public), so it must be above that: giving up first leaves no error to class on that side.
var clientTimeout = 75 * time.Second

// New loads (or starts) the clock.
func New(cfg Config) *Sampler {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Client == nil {
		cfg.Client = &http.Client{Timeout: clientTimeout}
	}
	s := &Sampler{Cfg: cfg}
	s.St = State{Verdicts: map[string]int{}, GateDays: 7}
	if cfg.StatePath != "" {
		if raw, err := os.ReadFile(cfg.StatePath); err == nil {
			_ = json.Unmarshal(raw, &s.St)
			if s.St.Verdicts == nil {
				s.St.Verdicts = map[string]int{}
			}
			s.St.GateDays = 7
		}
	}
	if s.St.StartedAt == "" {
		t := cfg.Now().UTC().Format(time.RFC3339)
		s.St.StartedAt, s.St.CleanSince = t, t
	}
	return s
}

func (s *Sampler) logf(f string, a ...any) {
	if s.Cfg.Logf != nil {
		s.Cfg.Logf(f, a...)
	}
}

// ---------------------------------------------------------------- transport

// Post sends one JSON-RPC request to base/mcp and returns the decoded response message (SSE or JSON body).
func (s *Sampler) post(ctx context.Context, base, body string) (any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/mcp", strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	resp, err := s.Cfg.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	payload := string(raw)
	if strings.Contains(resp.Header.Get("Content-Type"), "text/event-stream") {
		var datas []string
		sc := bufio.NewScanner(bytes.NewReader(raw))
		sc.Buffer(make([]byte, 1<<20), 1<<24)
		for sc.Scan() {
			if d, ok := strings.CutPrefix(sc.Text(), "data:"); ok {
				datas = append(datas, strings.TrimSpace(d))
			}
		}
		payload = strings.Join(datas, "\n")
	}
	var v any
	if err := json.Unmarshal([]byte(payload), &v); err != nil {
		return nil, fmt.Errorf("HTTP %d not JSON: %.120q", resp.StatusCode, payload)
	}
	return v, nil
}

func rpc(id int, method string, params any) string {
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	return string(b)
}

// ---------------------------------------------------------------- normalisation

// Neutral removes what the two MCP SDKs add on their own and no client depends on (same rules as the CI parity
// harness, parity/parity_test.go sdkNeutral): initialize result drops capabilities.logging and capabilities.tools.listChanged and nothing else is
// compared loosely; tools/list is sorted by name without execution/cacheScope/ttlMs; a tool result drops _meta and
// resultType and renders embedded JSON canonically (map key order is not part of the contract).
func Neutral(v any) any {
	m, ok := v.(map[string]any)
	if !ok {
		return v
	}
	delete(m, "jsonrpc")
	delete(m, "id")
	r, ok := m["result"].(map[string]any)
	if !ok {
		return m
	}
	for _, k := range []string{"cacheScope", "ttlMs", "_meta", "resultType"} {
		delete(r, k)
	}
	if caps, ok := r["capabilities"].(map[string]any); ok {
		delete(caps, "logging")
		// #1874: the Go SDK advertises tools.listChanged on every server that registers tools; the 2.0.0 TypeScript router
		// (low-level Server, capabilities {tools:{}}) does not, and a stateless router never sends the notification.
		if tc, ok := caps["tools"].(map[string]any); ok {
			delete(tc, "listChanged")
		}
	}
	if tools, ok := r["tools"].([]any); ok {
		for _, t := range tools {
			if tm, ok := t.(map[string]any); ok {
				delete(tm, "execution")
			}
		}
		sort.Slice(tools, func(i, j int) bool {
			a, _ := tools[i].(map[string]any)
			b, _ := tools[j].(map[string]any)
			return fmt.Sprint(a["name"]) < fmt.Sprint(b["name"])
		})
	}
	if cs, ok := r["content"].([]any); ok {
		for _, c := range cs {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			if txt, ok := cm["text"].(string); ok {
				var inner any
				if json.Unmarshal([]byte(txt), &inner) == nil {
					cm["text"] = canon(inner)
				}
			}
		}
	}
	return m
}

func canon(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func sum(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])[:12]
}

// ---------------------------------------------------------------- one comparison

// Step is one thing compared.
type Step struct {
	Name   string // initialize | tools/list | list_servers | list_tools
	Server string // list_tools only
	Body   string
}

type side struct {
	norm    string
	err     string
	text    string // first text content, for the bearer and error-class classification
	isError bool   // the tool result is an error result
}

func (s *Sampler) one(ctx context.Context, base string, st Step) side {
	v, err := s.post(ctx, base, st.Body)
	if err != nil {
		return side{err: err.Error()}
	}
	n := Neutral(v)
	out := side{norm: canon(n)}
	if m, ok := n.(map[string]any); ok {
		if r, ok := m["result"].(map[string]any); ok {
			out.isError, _ = r["isError"].(bool)
			if cs, ok := r["content"].([]any); ok && len(cs) > 0 {
				if cm, ok := cs[0].(map[string]any); ok {
					out.text, _ = cm["text"].(string)
				}
			}
		}
	}
	return out
}

// Record is one JSONL line.
type Record struct {
	TS      string `json:"ts"`
	Step    string `json:"step"`
	Server  string `json:"server,omitempty"`
	Verdict string `json:"verdict"`
	RefSum  string `json:"ref_sum,omitempty"`
	CandSum string `json:"cand_sum,omitempty"`
	Ref     string `json:"ref,omitempty"`  // only on a difference (bounded)
	Cand    string `json:"cand,omitempty"` // only on a difference (bounded)
	Detail  string `json:"detail,omitempty"`
}

func clip(s string) string {
	if len(s) > 2400 {
		return s[:2400] + "...(clipped)"
	}
	return s
}

// Compare runs one step against both routers, concurrently, with the immediate re-sample on a difference.
func (s *Sampler) Compare(ctx context.Context, st Step) Record {
	rec := Record{TS: s.Cfg.Now().UTC().Format(time.RFC3339), Step: st.Name, Server: st.Server}
	run := func() (side, side) {
		var a, b side
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); a = s.one(ctx, s.Cfg.RefURL, st) }()
		go func() { defer wg.Done(); b = s.one(ctx, s.Cfg.CandURL, st) }()
		wg.Wait()
		return a, b
	}
	ref, cand := run()
	rec.RefSum, rec.CandSum = sum(ref.norm+ref.err), sum(cand.norm+cand.err)
	if ref.err != "" && cand.err != "" {
		rec.Verdict, rec.Detail = BothDown, "ref: "+ref.err+" | cand: "+cand.err
		return rec
	}
	if ref.err == "" && cand.err == "" && ref.norm == cand.norm {
		rec.Verdict = Match
		return rec
	}
	if st.Name == "list_tools" && ref.err == "" && cand.err == "" && strings.Contains(cand.text, "no ROUTER_BEARER") && !strings.Contains(ref.text, "failed") {
		rec.Verdict, rec.Detail = ShadowNoBearer, "reference reached the child through the public fallback; the shadow has no ROUTER_BEARER by design"
		return rec
	}
	if st.Name == "list_tools" {
		if detail, ok := sameUnreachable(ref, cand); ok {
			rec.Verdict, rec.Detail = BothDown, detail
			return rec
		}
	}
	// Re-sample once straight away.
	ref2, cand2 := run()
	if st.Name == "list_tools" {
		if detail, ok := sameUnreachable(ref2, cand2); ok {
			rec.Verdict, rec.Detail = BothDown, detail
			return rec
		}
	}
	if ref2.err == "" && cand2.err == "" && ref2.norm == cand2.norm {
		rec.Verdict, rec.Detail = Transient, "equal on the immediate re-sample"
		rec.Ref, rec.Cand = clip(ref.norm+ref.err), clip(cand.norm+cand.err)
		return rec
	}
	rec.Verdict = Diff
	rec.RefSum, rec.CandSum = sum(ref2.norm+ref2.err), sum(cand2.norm+cand2.err)
	rec.Ref, rec.Cand = clip(ref2.norm+ref2.err), clip(cand2.norm+cand2.err)
	return rec
}

// ---------------------------------------------------------------- rounds

// fixedSteps returns the fixed steps; list_tools steps are added per server by Round.
func fixedSteps() []Step {
	return []Step{
		{Name: "initialize", Body: rpc(1, "initialize", map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{}, "clientInfo": map[string]any{"name": "parity-sampler", "version": "1"}})},
		{Name: "tools/list", Body: rpc(2, "tools/list", map[string]any{})},
		{Name: "list_servers", Body: rpc(3, "tools/call", map[string]any{"name": "list_servers", "arguments": map[string]any{}})},
		// #2110 2.0.0 contract: the search surface, answered from the catalogue alone (no backend involved).
		{Name: "search_tools-overview", Body: rpc(4, "tools/call", map[string]any{"name": "search_tools", "arguments": map[string]any{"query": "all"}})},
		{Name: "search_tools-gcp-iam", Body: rpc(5, "tools/call", map[string]any{"name": "search_tools", "arguments": map[string]any{"query": "grant a GCP IAM role"}})},
		{Name: "search_tools-phone-apps", Body: rpc(6, "tools/call", map[string]any{"name": "search_tools", "arguments": map[string]any{"query": "list phone apps", "limit": 10}})},
		{Name: "describe_tool-gcp-iam", Body: rpc(7, "tools/call", map[string]any{"name": "describe_tool", "arguments": map[string]any{"name": "gcp.iam.grant_role"}})},
		{Name: "describe_tool-unknown", Body: rpc(8, "tools/call", map[string]any{"name": "describe_tool", "arguments": map[string]any{"name": "no.such.tool"}})},
		{Name: "call_tool-unknown", Body: rpc(9, "tools/call", map[string]any{"name": "call_tool", "arguments": map[string]any{"name": "no.such.tool"}})},
	}
}

// serverNames reads the server names out of the reference's list_servers answer.
func (s *Sampler) serverNames(ctx context.Context) []string {
	v, err := s.post(ctx, s.Cfg.RefURL, fixedSteps()[2].Body)
	if err != nil {
		return nil
	}
	m, _ := v.(map[string]any)
	r, _ := m["result"].(map[string]any)
	cs, _ := r["content"].([]any)
	if len(cs) == 0 {
		return nil
	}
	cm, _ := cs[0].(map[string]any)
	txt, _ := cm["text"].(string)
	// 2.0.0: {servers:[{name,...}], ...}; 1.0.0: [{name,...}]
	var wrapped struct {
		Servers []struct {
			Name string `json:"name"`
		} `json:"servers"`
	}
	if json.Unmarshal([]byte(txt), &wrapped) != nil {
		return nil
	}
	var out []string
	for _, x := range wrapped.Servers {
		out = append(out, x.Name)
	}
	sort.Strings(out)
	return out
}

// Round samples every step once and updates the tally; it returns the records.
func (s *Sampler) Round(ctx context.Context) []Record {
	steps := fixedSteps()
	for i, n := range s.serverNames(ctx) {
		steps = append(steps, Step{Name: "list_tools", Server: n, Body: rpc(20+i, "tools/call", map[string]any{"name": "list_tools", "arguments": map[string]any{"server": n}})})
	}
	var recs []Record
	for _, st := range steps {
		recs = append(recs, s.Compare(ctx, st))
	}
	s.apply(recs)
	return recs
}

func (s *Sampler) apply(recs []Record) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.Cfg.Now().UTC()
	s.St.Rounds++
	s.St.LastSampleAt = now.Format(time.RFC3339)
	s.St.LastRoundDiff = nil
	for _, r := range recs {
		s.St.Verdicts[r.Verdict]++
		if r.Verdict != BothDown {
			s.St.Compared++
		}
		if r.Verdict == Diff {
			s.St.LastDiffAt = r.TS
			s.St.CleanSince = r.TS
			s.St.LastRoundDiff = append(s.St.LastRoundDiff, r.Step+" "+r.Server)
		}
	}
	if t, err := time.Parse(time.RFC3339, s.St.CleanSince); err == nil {
		s.St.CleanDays = now.Sub(t).Hours() / 24
	}
	s.St.CutoverReady = s.St.CleanDays >= float64(s.St.GateDays) && s.St.Compared > 0
	if s.Cfg.StatePath != "" {
		if raw, err := json.MarshalIndent(s.St, "", "  "); err == nil {
			_ = os.MkdirAll(filepath.Dir(s.Cfg.StatePath), 0o755)
			tmp := s.Cfg.StatePath + ".tmp"
			if os.WriteFile(tmp, raw, 0o644) == nil {
				_ = os.Rename(tmp, s.Cfg.StatePath)
			}
		}
	}
}

// Summary returns a copy of the tally.
func (s *Sampler) Summary() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.St
	c.Verdicts = map[string]int{}
	for k, v := range s.St.Verdicts {
		c.Verdicts[k] = v
	}
	return c
}

// Write appends the records to the log and the logger.
func (s *Sampler) Write(recs []Record) {
	var f *os.File
	if s.Cfg.LogPath != "" {
		_ = os.MkdirAll(filepath.Dir(s.Cfg.LogPath), 0o755)
		f, _ = os.OpenFile(s.Cfg.LogPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if f != nil {
			defer f.Close()
		}
	}
	for _, r := range recs {
		b, _ := json.Marshal(r)
		if f != nil {
			_, _ = f.Write(append(b, '\n'))
		}
		if r.Verdict != Match {
			s.logf("%s", b) // everything but a plain match goes to the container log in full
		}
	}
	sm := s.Summary()
	s.logf("[parity] round %d: %d records, clean_days=%.2f compared=%d verdicts=%v", sm.Rounds, len(recs), sm.CleanDays, sm.Compared, sm.Verdicts)
}

// Run samples until ctx ends.
func (s *Sampler) Run(ctx context.Context) {
	for {
		s.Write(s.Round(ctx))
		select {
		case <-ctx.Done():
			return
		case <-time.After(s.Cfg.Interval):
		}
	}
}

// Handler serves /health and /summary.
func (s *Sampler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/summary", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		b, _ := json.MarshalIndent(s.Summary(), "", "  ")
		_, _ = w.Write(b)
	})
	return mux
}
