// Package liveparity is the live side-by-side parity tester of ticket #1873 (the build.json deploy.cutover_probe and the
// continuous sampler). It sends one fixed set of requests that are safe on the LIVE Node relay (no credential is
// presented, so each one is refused or answered before any state is touched: health, the bearer gate on every route,
// a wrong webhook secret, unknown routes and methods) to the Node relay (the reference) and to the Go relay (the
// candidate) and compares status, content type and body. /health is compared by shape (its values - counters, lease,
// bot configured, ingest transitions - legitimately differ between a live relay and a shadow); every other body byte for byte.
// Authenticated behaviour is covered by the CI parity harness (parity/, 243 transcript lines) on the shipped commit.
//
// Two uses:
//   - Sampler: every interval all cases run against both, one JSON line per case is appended to a log and the tally
//     with the clean clock (clean_since, clean_days, cutover_ready at 7 days) is served on /summary. A difference is
//     re-sampled at once: confirmed DIFF restarts the clock, TRANSIENT does not.
//   - Probe (-once, the cutover gate): the same cases against ONE base URL, compared with the expectations in the case
//     table (what the Node relay answers, proved equal to the Go answers by the sampler and the CI harness): exit 0 only
//     when every case holds. After a port swap the Node container is parked, so the gate cannot compare side by side.
package liveparity

import (
	"bytes"
	"context"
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

// Verdicts.
const (
	Match     = "MATCH"
	Diff      = "DIFF"      // confirmed by the immediate re-sample: restarts the clean clock
	Transient = "TRANSIENT" // differed once, equal on the re-sample
	BothDown  = "BOTH-UNREACHABLE"
)

// Case is one request and what a relay must answer.
type Case struct {
	Name    string
	Method  string
	Path    string // appended to <base>; the BASE_PATH prefix is part of the path where the case wants it
	Header  map[string]string
	Body    string
	Shape   bool   // compare the JSON shape (keys and value types) instead of the values
	Status  int    // expectation (probe mode, and a sanity check in sampler mode)
	ExpBody string // expected canonical JSON body, "" = not asserted (shape cases)
}

const unauthorized = `{"error":"unauthorized","ok":false}`

// Cases is the fixed read-only set. Nothing here presents a credential.
func Cases(base string) []Case {
	bad := map[string]string{"Authorization": "Bearer parity-probe-not-a-token"}
	bad2 := map[string]string{"X-Relay-Authorization": "Bearer parity-probe-not-a-token"}
	cs := []Case{
		{Name: "health", Method: "GET", Path: "/health", Shape: true, Status: 200},
		{Name: "health-with-base-path", Method: "GET", Path: base + "/health", Shape: true, Status: 200},
		{Name: "webhook-wrong-secret", Method: "POST", Path: "/telegram/webhook", Header: map[string]string{"X-Telegram-Bot-Api-Secret-Token": "parity-probe-wrong", "Content-Type": "application/json"}, Body: `{}`, Status: 401, ExpBody: unauthorized},
		{Name: "webhook-alias-wrong-secret", Method: "POST", Path: "/webhook", Header: map[string]string{"X-Telegram-Bot-Api-Secret-Token": "parity-probe-wrong", "Content-Type": "application/json"}, Body: `{}`, Status: 401, ExpBody: unauthorized},
		{Name: "webhook-no-secret-header", Method: "POST", Path: "/telegram/webhook", Header: map[string]string{"Content-Type": "application/json"}, Body: `{}`, Status: 401, ExpBody: unauthorized},
		{Name: "bearer-gate-bad-bearer-poll", Method: "GET", Path: "/poll?after=0&wait=0", Header: bad, Status: 401, ExpBody: unauthorized},
		{Name: "bearer-gate-bad-relay-bearer-poll", Method: "GET", Path: "/poll?after=0&wait=0", Header: bad2, Status: 401, ExpBody: unauthorized},
		{Name: "bearer-gate-query-token-poll", Method: "GET", Path: "/poll?after=0&wait=0&token=parity-probe-not-a-token", Status: 401, ExpBody: unauthorized},
		{Name: "unknown-route-get", Method: "GET", Path: "/parity-probe-no-such-route", Status: 401, ExpBody: unauthorized},
		{Name: "unknown-route-post", Method: "POST", Path: "/parity-probe-no-such-route", Header: map[string]string{"Content-Type": "application/json"}, Body: `{}`, Status: 401, ExpBody: unauthorized},
		{Name: "put-health", Method: "PUT", Path: "/health", Status: 401, ExpBody: unauthorized},
		{Name: "delete-poll", Method: "DELETE", Path: "/poll", Status: 401, ExpBody: unauthorized},
		{Name: "unauthenticated-ws-path", Method: "GET", Path: "/ws", Status: 401, ExpBody: unauthorized},
	}
	for _, p := range []string{"/poll", "/events", "/feed", "/feed/status", "/feed/search?q=x", "/feed/read", "/feed/file/x", "/claim"} {
		cs = append(cs, Case{Name: "unauthenticated-get " + p, Method: "GET", Path: p, Status: 401, ExpBody: unauthorized})
	}
	for _, p := range []string{"/send", "/publish", "/claim", "/release", "/polls/register", "/cloudchat/poll_answer", "/feed/send", "/feed/send/file", "/feed/publish", "/feed/publish/file", "/feed/react", "/feed/edit", "/feed/delete", "/feed/answer", "/feed/read"} {
		cs = append(cs, Case{Name: "unauthenticated-post " + p, Method: "POST", Path: p, Header: map[string]string{"Content-Type": "application/json"}, Body: `{}`, Status: 401, ExpBody: unauthorized})
	}
	return cs
}

// Answer is what one relay said.
type Answer struct {
	Status int
	CT     string
	Body   string // normalised
	Err    string
}

// shape keeps the object keys (recursively) and nothing else: arrays and scalars become a marker, because a live relay's
// values, nulls and list lengths (transitions, errors, counters) legitimately differ from a shadow's.
func shape(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := map[string]any{}
		for k, x := range t {
			out[k] = shape(x)
		}
		return out
	case []any:
		return "array"
	}
	return "scalar"
}

func canon(v any) string {
	b, _ := json.Marshal(v) // map keys are sorted by encoding/json
	return string(b)
}

// Ask sends one case to base and returns the normalised answer.
func Ask(ctx context.Context, cl *http.Client, base string, c Case) Answer {
	req, err := http.NewRequestWithContext(ctx, c.Method, strings.TrimRight(base, "/")+c.Path, strings.NewReader(c.Body))
	if err != nil {
		return Answer{Err: err.Error()}
	}
	for k, v := range c.Header {
		req.Header.Set(k, v)
	}
	resp, err := cl.Do(req)
	if err != nil {
		return Answer{Err: err.Error()}
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return Answer{Err: err.Error()}
	}
	ct := strings.TrimSpace(strings.SplitN(resp.Header.Get("Content-Type"), ";", 2)[0])
	body := string(bytes.TrimSpace(raw))
	var v any
	if json.Unmarshal(raw, &v) == nil {
		if c.Shape {
			body = canon(shape(v))
		} else {
			body = canon(v)
		}
	}
	return Answer{Status: resp.StatusCode, CT: ct, Body: body}
}

func (a Answer) String() string { return fmt.Sprintf("%d|%s|%s|%s", a.Status, a.CT, a.Body, a.Err) }

// Check is the probe: does one relay at base satisfy the case table? Returns the failed case names.
func Check(ctx context.Context, cl *http.Client, base, basePath string) (int, []string) {
	var bad []string
	cs := Cases(basePath)
	for _, c := range cs {
		a := Ask(ctx, cl, base, c)
		if a.Err != "" || a.Status != c.Status || (c.ExpBody != "" && a.Body != c.ExpBody) || (a.Status != 0 && a.CT != "application/json") {
			bad = append(bad, fmt.Sprintf("%s (got %s)", c.Name, a))
			continue
		}
		if c.Name == "health" || c.Name == "health-with-base-path" {
			if !strings.Contains(a.Body, `"ok":"scalar"`) {
				bad = append(bad, c.Name+" has no ok field: "+a.Body)
			}
		}
	}
	return len(cs), bad
}

// Config of the sampler.
type Config struct {
	RefURL, CandURL string
	BasePath        string
	Interval        time.Duration
	LogPath         string
	StatePath       string
	Logf            func(string, ...any)
	Client          *http.Client
	Now             func() time.Time
}

// State is the persistent clock and tally.
type State struct {
	StartedAt    string         `json:"started_at"`
	CleanSince   string         `json:"clean_since"`
	LastDiffAt   string         `json:"last_diff_at,omitempty"`
	LastSampleAt string         `json:"last_sample_at,omitempty"`
	Rounds       int            `json:"rounds"`
	Compared     int            `json:"compared"`
	Cases        int            `json:"cases"`
	Verdicts     map[string]int `json:"verdicts"`
	CleanDays    float64        `json:"clean_days"`
	GateDays     int            `json:"gate_days"`
	CutoverReady bool           `json:"cutover_ready"`
}

// Record is one JSONL line.
type Record struct {
	TS      string `json:"ts"`
	Case    string `json:"case"`
	Verdict string `json:"verdict"`
	Ref     string `json:"ref,omitempty"`
	Cand    string `json:"cand,omitempty"`
}

// Sampler runs rounds and keeps the tally.
type Sampler struct {
	Cfg Config
	mu  sync.Mutex
	St  State
}

// New loads (or starts) the clock.
func New(cfg Config) *Sampler {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Client == nil {
		cfg.Client = &http.Client{Timeout: 15 * time.Second}
	}
	if cfg.BasePath == "" {
		cfg.BasePath = "/c3bot-relay"
	}
	s := &Sampler{Cfg: cfg, St: State{Verdicts: map[string]int{}, GateDays: 7}}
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

func (s *Sampler) both(ctx context.Context, c Case) (Answer, Answer) {
	var a, b Answer
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); a = Ask(ctx, s.Cfg.Client, s.Cfg.RefURL, c) }()
	go func() { defer wg.Done(); b = Ask(ctx, s.Cfg.Client, s.Cfg.CandURL, c) }()
	wg.Wait()
	return a, b
}

// Compare runs one case on both relays with the immediate re-sample on a difference.
func (s *Sampler) Compare(ctx context.Context, c Case) Record {
	rec := Record{TS: s.Cfg.Now().UTC().Format(time.RFC3339), Case: c.Name}
	ref, cand := s.both(ctx, c)
	if ref.Err != "" && cand.Err != "" {
		rec.Verdict, rec.Ref, rec.Cand = BothDown, ref.String(), cand.String()
		return rec
	}
	if ref.Err == "" && cand.Err == "" && ref.String() == cand.String() {
		rec.Verdict = Match
		return rec
	}
	ref2, cand2 := s.both(ctx, c)
	if ref2.Err == "" && cand2.Err == "" && ref2.String() == cand2.String() {
		rec.Verdict, rec.Ref, rec.Cand = Transient, ref.String(), cand.String()
		return rec
	}
	rec.Verdict, rec.Ref, rec.Cand = Diff, ref2.String(), cand2.String()
	return rec
}

// Round runs every case once and updates the tally.
func (s *Sampler) Round(ctx context.Context) []Record {
	var recs []Record
	for _, c := range Cases(s.Cfg.BasePath) {
		recs = append(recs, s.Compare(ctx, c))
	}
	s.apply(recs)
	return recs
}

func (s *Sampler) apply(recs []Record) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.Cfg.Now().UTC()
	s.St.Rounds++
	s.St.Cases = len(recs)
	s.St.LastSampleAt = now.Format(time.RFC3339)
	for _, r := range recs {
		s.St.Verdicts[r.Verdict]++
		if r.Verdict != BothDown {
			s.St.Compared++
		}
		if r.Verdict == Diff {
			s.St.LastDiffAt, s.St.CleanSince = r.TS, r.TS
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

// Write appends the records to the log; everything but a match goes to the logger in full.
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
			s.logf("%s", b)
		}
	}
	sm := s.Summary()
	keys := make([]string, 0, len(sm.Verdicts))
	for k := range sm.Verdicts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var vs []string
	for _, k := range keys {
		vs = append(vs, fmt.Sprintf("%s=%d", k, sm.Verdicts[k]))
	}
	s.logf("[parity] round %d: %d cases, clean_days=%.2f compared=%d %s", sm.Rounds, len(recs), sm.CleanDays, sm.Compared, strings.Join(vs, " "))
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
