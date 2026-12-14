package liveparity

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// relay is a stand-in for one relay: health values differ per instance, every other route is refused 401 with the
// given body; hook lets a test bend one route.
func relay(health string, unauth string, hook func(r *http.Request) (int, string, bool)) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hook != nil {
			if code, body, ok := hook(r); ok {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(code)
				fmt.Fprint(w, body)
				return
			}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		if r.Method == "GET" && (r.URL.Path == "/health" || r.URL.Path == "/c3bot-relay/health") {
			fmt.Fprint(w, health)
			return
		}
		w.WriteHeader(401)
		fmt.Fprint(w, unauth)
	}))
}

const (
	nodeHealth = `{"ok":true,"telegram":"standby","telegramError":"409 Conflict","cursor":22,"lease":{"held":false,"expiresAt":null},"ingest":{"transitions":[{"at":1,"from":"a","to":"b","reason":null}],"mode":"webhook"}}`
	goHealth   = `{"cursor":1,"ingest":{"mode":"degraded","transitions":[]},"lease":{"expiresAt":null,"held":false},"ok":true,"telegram":"unconfigured","telegramError":null}`
	nodeUnauth = `{"ok":false,"error":"unauthorized"}`
	goUnauth   = `{"error":"unauthorized","ok":false}`
)

func verdicts(recs []Record) map[string]int {
	m := map[string]int{}
	for _, r := range recs {
		m[r.Verdict]++
	}
	return m
}

func newS(t *testing.T, ref, cand string, now *time.Time) *Sampler {
	return New(Config{RefURL: ref, CandURL: cand, StatePath: filepath.Join(t.TempDir(), "state.json"), Now: func() time.Time { return *now }})
}

func TestKeyOrderAndLiveVersusShadowHealthValuesAreNotDifferences(t *testing.T) {
	a, b := relay(nodeHealth, nodeUnauth, nil), relay(goHealth, goUnauth, nil)
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	recs := s.Round(context.Background())
	if v := verdicts(recs); v[Match] != len(recs) || len(recs) != len(Cases("/c3bot-relay")) {
		t.Fatalf("%v %+v", v, recs)
	}
}

func TestADifferentRefusalIsAConfirmedDiffAndRestartsTheClock(t *testing.T) {
	a := relay(nodeHealth, nodeUnauth, nil)
	b := relay(goHealth, goUnauth, func(r *http.Request) (int, string, bool) {
		if r.URL.Path == "/feed/status" {
			return 403, `{"ok":false,"error":"x"}`, true
		}
		return 0, "", false
	})
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	s.Round(context.Background())
	now = now.Add(8 * 24 * time.Hour)
	recs := s.Round(context.Background())
	sm := s.Summary()
	if verdicts(recs)[Diff] != 1 || sm.CutoverReady || sm.CleanDays != 0 || sm.LastDiffAt == "" {
		t.Fatalf("%v %+v", verdicts(recs), sm)
	}
	for _, r := range recs {
		if r.Verdict == Diff && (!strings.Contains(r.Case, "/feed/status") || !strings.Contains(r.Cand, "403") || !strings.Contains(r.Ref, "401")) {
			t.Fatalf("%+v", r)
		}
	}
}

func TestMissingHealthKeyIsADiff(t *testing.T) {
	a := relay(nodeHealth, nodeUnauth, nil)
	b := relay(`{"ok":true,"cursor":1}`, goUnauth, nil)
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	if v := verdicts(newS(t, a.URL, b.URL, &now).Round(context.Background())); v[Diff] != 2 { // /health and the BASE_PATH one
		t.Fatalf("%v", v)
	}
}

func TestTransientDoesNotRestartTheClockAndSevenCleanDaysOpenTheGate(t *testing.T) {
	a := relay(nodeHealth, nodeUnauth, nil)
	var n int64
	b := relay(goHealth, goUnauth, func(r *http.Request) (int, string, bool) {
		if r.URL.Path == "/poll" && atomic.AddInt64(&n, 1) == 1 {
			return 502, `bad gateway`, true
		}
		return 0, "", false
	})
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	if v := verdicts(s.Round(context.Background())); v[Transient] != 1 || v[Diff] != 0 {
		t.Fatalf("%v", v)
	}
	now = now.Add(7*24*time.Hour + time.Hour)
	s.Round(context.Background())
	if sm := s.Summary(); !sm.CutoverReady || sm.CleanDays < 7 {
		t.Fatalf("%+v", sm)
	}
}

func TestBothDownIsNoEvidence(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, "http://127.0.0.1:1", "http://127.0.0.1:1", &now)
	recs := s.Round(context.Background())
	if sm := s.Summary(); verdicts(recs)[BothDown] != len(recs) || sm.Compared != 0 || sm.CutoverReady {
		t.Fatalf("%+v", sm)
	}
}

func TestClockPersistsAcrossRestarts(t *testing.T) {
	a, b := relay(nodeHealth, nodeUnauth, nil), relay(goHealth, goUnauth, nil)
	defer a.Close()
	defer b.Close()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	sp := filepath.Join(t.TempDir(), "state.json")
	s := New(Config{RefURL: a.URL, CandURL: b.URL, StatePath: sp, Now: func() time.Time { return now }})
	s.Round(context.Background())
	now = now.Add(3 * 24 * time.Hour)
	s2 := New(Config{RefURL: a.URL, CandURL: b.URL, StatePath: sp, Now: func() time.Time { return now }})
	s2.Round(context.Background())
	if sm := s2.Summary(); sm.StartedAt != "2026-12-14T12:00:00Z" || sm.Rounds != 2 || sm.CleanDays < 2.99 {
		t.Fatalf("%+v", sm)
	}
}

// The cutover probe: one relay against the case table.
func TestProbeAcceptsTheNodeAndGoAnswersAndRejectsADeviation(t *testing.T) {
	for _, srv := range []*httptest.Server{relay(nodeHealth, nodeUnauth, nil), relay(goHealth, goUnauth, nil)} {
		n, bad := Check(context.Background(), srv.Client(), srv.URL, "/c3bot-relay")
		srv.Close()
		if len(bad) != 0 || n != len(Cases("/c3bot-relay")) {
			t.Fatalf("%d cases, bad %v", n, bad)
		}
	}
	for name, hook := range map[string]func(r *http.Request) (int, string, bool){
		"open send route": func(r *http.Request) (int, string, bool) {
			if r.URL.Path == "/send" {
				return 200, `{"ok":true}`, true
			}
			return 0, "", false
		},
		"webhook accepts the wrong secret": func(r *http.Request) (int, string, bool) {
			if r.URL.Path == "/telegram/webhook" {
				return 200, `{"ok":true}`, true
			}
			return 0, "", false
		},
		"wrong refusal body": func(r *http.Request) (int, string, bool) {
			if r.URL.Path == "/poll" {
				return 401, `{"ok":false,"error":"nope"}`, true
			}
			return 0, "", false
		},
		"health without ok": func(r *http.Request) (int, string, bool) {
			if r.URL.Path == "/health" {
				return 200, `{"cursor":1}`, true
			}
			return 0, "", false
		},
	} {
		srv := relay(goHealth, goUnauth, hook)
		_, bad := Check(context.Background(), srv.Client(), srv.URL, "/c3bot-relay")
		srv.Close()
		if len(bad) == 0 {
			t.Fatalf("the probe accepted: %s", name)
		}
	}
	if _, bad := Check(context.Background(), &http.Client{Timeout: time.Second}, "http://127.0.0.1:1", "/c3bot-relay"); len(bad) == 0 {
		t.Fatal("an unreachable relay must fail the probe")
	}
}
