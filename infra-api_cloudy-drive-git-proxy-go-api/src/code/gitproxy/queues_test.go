package gitproxy

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestParseDepth(t *testing.T) {
	for in, want := range map[string]struct {
		n       int
		ok, pre bool
	}{"": {0, true, false}, "5": {5, true, true}, "1000": {1000, true, true}, "1001": {0, false, true}, "0": {0, false, true}, "abc": {0, false, true}, "1e3": {0, false, true}, "-1": {0, false, true}} {
		n, ok, pre := ParseDepth(in, 1000)
		if n != want.n || ok != want.ok || pre != want.pre {
			t.Errorf("ParseDepth(%q) = %d %v %v, want %v", in, n, ok, pre, want)
		}
	}
}

func TestLaneOf(t *testing.T) {
	run := map[string]string{"name": "W", "head_branch": "main"}
	for yaml, want := range map[string]string{
		"on: push\nconcurrency:\n  group: a-${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true\n": "a-W-refs/heads/main",
		"concurrency: lane-x\n":                                  "lane-x",
		"concurrency: { group: g1, cancel-in-progress: true }\n": "g1",
		"concurrency:\n  group: ${{ matrix.vm }}\n":              "${{ matrix.vm }}",
	} {
		if got, ok := LaneOf(yaml, run); !ok || got != want {
			t.Errorf("LaneOf(%q) = %q %v, want %q", yaml, got, ok, want)
		}
	}
	if _, ok := LaneOf("on: push\n", run); ok {
		t.Error("a workflow without concurrency has no lane")
	}
}

func TestRuntimeRefusesMissingQueueBlock(t *testing.T) {
	rt, err := RuntimeBlock()
	if err != nil || rt.CiQueues == nil || rt.CiQueues.CacheTTLS < 30 || rt.CiQueues.CacheTTLS > 60 {
		t.Fatalf("declared ci_queues block must load with a 30..60 s cache: %v", err)
	}
}

// #2201 stale-while-revalidate (the Node twin is test-ci-queues.mjs S1/S2): past the TTL, a settled good answer is returned AT ONCE and
// exactly ONE background refresh replaces it; the very first read of a key waits.
func TestCachedJSONServesStaleAndRefreshesOnce(t *testing.T) {
	rt, err := RuntimeBlock()
	if err != nil {
		t.Fatal(err)
	}
	rt.Feeds.CacheTTLS = 0.2
	s := &Server{rt: rt, jsonCache: map[string]*jsonEntry{}}
	var calls atomic.Int32
	gate := make(chan struct{})
	produce := func() (any, error) {
		n := calls.Add(1)
		if n > 1 {
			<-gate // the refreshes are slow: the callers must not wait for them
		}
		return map[string]int{"n": int(n)}, nil
	}
	v, _, err := s.cachedJSON("k", produce)
	if err != nil || v.(map[string]int)["n"] != 1 {
		t.Fatalf("first read waits and answers 1: %v %v", v, err)
	}
	time.Sleep(300 * time.Millisecond) // past the TTL
	start := time.Now()
	for i := 0; i < 3; i++ {
		v, _, err = s.cachedJSON("k", produce)
		if err != nil || v.(map[string]int)["n"] != 1 {
			t.Fatalf("stale copy served: %v %v", v, err)
		}
	}
	if time.Since(start) > 100*time.Millisecond {
		t.Fatalf("the stale copy must come back at once, took %v", time.Since(start))
	}
	close(gate)
	deadline := time.Now().Add(2 * time.Second)
	for {
		v, _, _ = s.cachedJSON("k", produce)
		if v.(map[string]int)["n"] == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the refresh never replaced the entry: %v", v)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("one refresh for three stale reads, produce ran %d times", got)
	}
}
