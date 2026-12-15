package server

import "testing"

// The 2.0.0 surface is exactly four tools and fits the byte budget (the TypeScript guard test-mcp-catalogue.mjs
// holds the same two rules; this is the Go shadow's copy).
func TestSurfaceIsFixedAndUnderBudget(t *testing.T) {
	got := []string{}
	for _, tl := range surface() {
		got = append(got, tl.Name)
	}
	if len(got) != len(SurfaceNames) {
		t.Fatalf("%v", got)
	}
	for i := range got {
		if got[i] != SurfaceNames[i] {
			t.Fatalf("surface %v, want %v", got, SurfaceNames)
		}
	}
	if b := SurfaceBytes(); b >= SurfaceBudgetBytes {
		t.Fatalf("surface is %d B, budget %d B", b, SurfaceBudgetBytes)
	}
}
