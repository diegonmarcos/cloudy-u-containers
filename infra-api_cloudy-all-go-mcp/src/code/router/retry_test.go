package router

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// A child whose tool outlives the call timeout: a write is sent once, a read is retried on the second url.
func TestTimedOutCallIsOnlyRetriedForReads(t *testing.T) {
	var acts atomic.Int32
	keys := make(chan any, 8)
	s := mcp.NewServer(&mcp.Implementation{Name: "child", Version: "1"}, nil)
	s.AddTool(&mcp.Tool{Name: "slow", InputSchema: map[string]any{"type": "object"}},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			acts.Add(1)
			keys <- req.Params.Meta["c3/idempotencyKey"]
			time.Sleep(600 * time.Millisecond)
			return &mcp.CallToolResult{}, nil
		})
	h := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return s }, &mcp.StreamableHTTPOptions{Stateless: true})
	ts := httptest.NewServer(h)
	defer ts.Close()

	c := &ClientBackend{Timeout: 2 * time.Second, CallTimeout: 200 * time.Millisecond, Bearer: func() string { return "" }}
	e := ServerEntry{Name: "child", URLs: []string{ts.URL, ts.URL}}

	_, err := c.CallTool(WithCallOptions(context.Background(), CallOptions{Key: "k1"}), e, "slow", map[string]any{})
	if err == nil || !strings.Contains(err.Error(), "not retried") {
		t.Fatalf("a timed-out write must say it was not retried, got %v", err)
	}
	if n := acts.Load(); n != 1 {
		t.Fatalf("write sent %d times, want 1", n)
	}
	if k := <-keys; k != "k1" {
		t.Fatalf("idempotency key %v, want k1", k)
	}
	if _, err := c.CallTool(WithCallOptions(context.Background(), CallOptions{Read: true}), e, "slow", map[string]any{}); err == nil {
		t.Fatal("both read legs time out, an error is expected")
	}
	if n := acts.Load(); n != 3 {
		t.Fatalf("read: %d calls in total, want 3 (retried once)", n)
	}
}
