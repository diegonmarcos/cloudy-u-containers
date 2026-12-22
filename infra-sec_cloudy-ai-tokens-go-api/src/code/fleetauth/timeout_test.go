package fleetauth

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// urllib's timeout is per socket operation and excludes name resolution (#1872).
func TestUpstreamTimeoutIsPerOperation(t *testing.T) {
	const to = 300 * time.Millisecond
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pause := to / 2
		if r.URL.Path == "/stall" {
			pause = 2 * to
		}
		for i := 0; i < 4; i++ {
			time.Sleep(pause)
			_, _ = w.Write([]byte("x"))
			w.(http.Flusher).Flush()
		}
	}))
	defer slow.Close()
	get := func(c *http.Client, path string) (string, error) {
		resp, err := c.Get(slow.URL + path)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		return string(b), err
	}
	if body, err := get(NewUpstreamClient(to), "/trickle"); err != nil || body != "xxxx" {
		t.Fatalf("an answer slower in total than the timeout, but never idle that long, must arrive: %q %v", body, err)
	}
	_, err := get(NewUpstreamClient(to), "/stall")
	var ne net.Error
	if err == nil || !errors.As(err, &ne) || !ne.Timeout() {
		t.Fatalf("an upstream silent for longer than the timeout must time out, got %v", err)
	}
	c := NewUpstreamClient(to)
	c.Transport.(*http.Transport).DialContext = perOpDialer(to, func(ctx context.Context, h string) ([]net.IPAddr, error) {
		time.Sleep(2 * to)
		return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, ctx.Err()
	})
	if body, err := get(c, "/trickle"); err != nil || body != "xxxx" {
		t.Fatalf("a slow name lookup is outside the timeout: %q %v", body, err)
	}
}
