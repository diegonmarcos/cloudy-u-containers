package gitproxy

import "testing"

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
