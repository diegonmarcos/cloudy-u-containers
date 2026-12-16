package sampler

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fake is a router stand-in: servers a, b; per-server tool text comes from toolText; sdk "ts" answers SSE with
// result first, "go" adds capabilities.logging and reorders keys (both must normalise equal).
func fake(sdk string, toolText func(server string, n int64) string) *httptest.Server {
	var calls int64
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.Unmarshal(raw, &req)
		var result any
		switch req.Method {
		case "initialize":
			// the 2.0.0 TS router declares tools:{}; the Go SDK adds tools.listChanged and logging (both neutralised)
			caps := map[string]any{"tools": map[string]any{}}
			if sdk == "go" {
				caps["logging"] = map[string]any{}
				caps["tools"] = map[string]any{"listChanged": true}
			}
			result = map[string]any{"protocolVersion": "2025-03-26", "capabilities": caps, "serverInfo": map[string]any{"name": "cloudy-all-mcp", "version": "1.0.0"}}
		case "tools/list":
			tools := []any{map[string]any{"name": "list_servers"}, map[string]any{"name": "call"}, map[string]any{"name": "list_tools"}}
			if sdk == "ts" {
				for _, t := range tools {
					t.(map[string]any)["execution"] = map[string]any{"taskSupport": "forbidden"}
				}
			} else {
				tools[0], tools[1] = tools[1], tools[0]
			}
			result = map[string]any{"tools": tools}
		case "tools/call":
			name, _ := req.Params["name"].(string)
			args, _ := req.Params["arguments"].(map[string]any)
			txt := `{"servers":[{"name":"a"},{"name":"b"}]}`
			if name == "list_tools" {
				n := atomic.AddInt64(&calls, 1)
				txt = toolText(fmt.Sprint(args["server"]), n)
			}
			result = map[string]any{"content": []any{map[string]any{"type": "text", "text": txt}}}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		fmt.Fprintf(w, "event: message\ndata: %s\n\n", b)
	}))
}

func same(string, int64) string { return `{"server":"x","tools":[{"name":"t"}]}` }

func newS(t *testing.T, ref, cand string, now *time.Time) *Sampler {
	return New(Config{RefURL: ref, CandURL: cand, StatePath: filepath.Join(t.TempDir(), "state.json"), Now: func() time.Time { return *now }})
}

func verdicts(recs []Record) map[string]int {
	m := map[string]int{}
	for _, r := range recs {
		m[r.Verdict]++
	}
	return m
}

func TestSdkNoiseIsNotADifference(t *testing.T) {
	a, b := fake("ts", same), fake("go", same)
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	recs := s.Round(context.Background())
	if v := verdicts(recs); v[Match] != 11 || len(recs) != 11 { // initialize, tools/list, list_servers, 6 search-surface steps, 2 x list_tools
		t.Fatalf("%v %+v", v, recs)
	}
}

func TestConfirmedDiffResetsCleanClockAndIsLogged(t *testing.T) {
	a := fake("ts", same)
	b := fake("go", func(server string, _ int64) string {
		if server == "b" {
			return `{"server":"x","tools":[{"name":"MUTATED"}]}`
		}
		return same("", 0)
	})
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	s.Round(context.Background())
	now = now.Add(8 * 24 * time.Hour)
	recs := s.Round(context.Background())
	sm := s.Summary()
	if verdicts(recs)[Diff] != 1 || sm.Verdicts[Diff] != 2 {
		t.Fatalf("%v %+v", verdicts(recs), sm)
	}
	if sm.CleanDays != 0 || sm.CutoverReady || sm.LastDiffAt == "" {
		t.Fatalf("a confirmed diff restarts the clean clock: %+v", sm)
	}
	for _, r := range recs {
		if r.Verdict == Diff && (r.Server != "b" || !strings.Contains(r.Cand, "MUTATED") || r.Ref == "") {
			t.Fatalf("a diff is logged with both sides: %+v", r)
		}
	}
}

func TestTransientDoesNotResetTheClock(t *testing.T) {
	a := fake("ts", same)
	// the candidate answers differently on its first list_tools call only
	b := fake("go", func(server string, n int64) string {
		if n == 1 {
			return `{"server":"x","tools":[]}`
		}
		return same("", 0)
	})
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	recs := s.Round(context.Background())
	if v := verdicts(recs); v[Transient] != 1 || v[Diff] != 0 {
		t.Fatalf("%v", v)
	}
	now = now.Add(7*24*time.Hour + time.Hour)
	s.Round(context.Background())
	if sm := s.Summary(); !sm.CutoverReady || sm.CleanDays < 7 {
		t.Fatalf("seven days without a confirmed diff opens the gate: %+v", sm)
	}
}

func TestShadowWithoutBearerIsClassedNotCounted(t *testing.T) {
	a := fake("ts", same)
	b := fake("go", func(server string, _ int64) string {
		if server == "a" {
			return "a: list_tools failed: no ROUTER_BEARER configured for the public fallback"
		}
		return same("", 0)
	})
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	if v := verdicts(s.Round(context.Background())); v[ShadowNoBearer] != 1 || v[Diff] != 0 {
		t.Fatalf("%v", v)
	}
}

func TestBothDownIsNoEvidence(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, "http://127.0.0.1:1", "http://127.0.0.1:1", &now)
	recs := s.Round(context.Background())
	sm := s.Summary()
	if verdicts(recs)[BothDown] != 9 || sm.Compared != 0 || sm.CutoverReady {
		t.Fatalf("%v %+v", verdicts(recs), sm)
	}
}

func TestClockPersistsAcrossRestarts(t *testing.T) {
	a, b := fake("ts", same), fake("go", same)
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	sp := filepath.Join(t.TempDir(), "state.json")
	s := New(Config{RefURL: a.URL, CandURL: b.URL, StatePath: sp, Now: func() time.Time { return now }})
	s.Round(context.Background())
	now = now.Add(3 * 24 * time.Hour)
	s2 := New(Config{RefURL: a.URL, CandURL: b.URL, StatePath: sp, Now: func() time.Time { return now }})
	s2.Round(context.Background())
	sm := s2.Summary()
	if sm.StartedAt != "2026-12-14T12:00:00Z" || sm.Rounds != 2 || sm.CleanDays < 2.99 {
		t.Fatalf("%+v", sm)
	}
	if _, err := os.Stat(sp); err != nil {
		t.Fatal(err)
	}
}

func TestSummaryEndpointAndLogLines(t *testing.T) {
	a, b := fake("ts", same), fake("go", same)
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	s := New(Config{RefURL: a.URL, CandURL: b.URL, LogPath: filepath.Join(dir, "parity.jsonl"), Now: func() time.Time { return now }})
	s.Write(s.Round(context.Background()))
	raw, _ := os.ReadFile(filepath.Join(dir, "parity.jsonl"))
	if n := strings.Count(string(raw), "\n"); n != 11 || !strings.Contains(string(raw), `"verdict":"MATCH"`) {
		t.Fatalf("%d lines: %s", n, raw)
	}
	h := httptest.NewServer(s.Handler())
	defer h.Close()
	resp, err := http.Get(h.URL + "/summary")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), `"started_at"`) || !strings.Contains(string(body), `"gate_days": 7`) {
		t.Fatalf("%s", body)
	}
}
