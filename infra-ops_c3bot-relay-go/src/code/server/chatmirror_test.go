package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

type bridgeCall struct {
	auth string
	body map[string]any
}

func fakeBridge(t *testing.T, mode *string) (*httptest.Server, func() []bridgeCall) {
	t.Helper()
	var mu sync.Mutex
	var calls []bridgeCall
	release := make(chan struct{})
	b := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		mu.Lock()
		calls = append(calls, bridgeCall{r.Header.Get("Authorization"), body})
		m := *mode
		mu.Unlock()
		if m == "hang" {
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		if m == "503" {
			http.Error(w, `{"error":"bridge not ready"}`, 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"mirrored":true}`))
	}))
	t.Cleanup(func() { close(release); b.Close() })
	return b, func() []bridgeCall { mu.Lock(); defer mu.Unlock(); return append([]bridgeCall{}, calls...) }
}

func waitFor(t *testing.T, f func() bool) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if f() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting")
}

func TestSendMirrorsToTheBridgeAndCarriesThreadOnTheEvent(t *testing.T) {
	mode := "ok"
	br, calls := fakeBridge(t, &mode)
	f := newFixture(t)
	f.srv.Cfg.ChatPublishURL, f.srv.Cfg.ChatPublishToken = br.URL+"/", "publish-token-not-secret"
	c, j := f.req("POST", "/send", auth, map[string]any{"chat_id": "-100123", "thread_id": 6, "text": "running now"})
	eqs(t, c, 200, "status")
	eqs(t, j["message_ids"], []any{11.0}, "ids")
	waitFor(t, func() bool { return len(calls()) == 1 })
	got := calls()[0]
	eqs(t, got.auth, "Bearer "+"publish-token-not-secret", "bearer")
	eqs(t, got.body["chat_id"], "-100123", "chat")
	eqs(t, got.body["thread_id"], 6.0, "thread")
	eqs(t, got.body["text"], "running now", "text")
	if id, _ := got.body["publish_id"].(string); len(id) != 36 {
		t.Fatalf("publish_id %q", id)
	}
	f.req("POST", "/send", auth, map[string]any{"text": "no thread"})
	var withThread, without map[string]any
	for _, e := range f.rl.Since(0, 1000) {
		if e["type"] == "telegram.sent" {
			if e["text"] == "running now" {
				withThread = e
			} else if e["text"] == "no thread" {
				without = e
			}
		}
	}
	eqs(t, withThread["thread_id"], json.Number("6"), "event thread")
	if v, ok := without["thread_id"]; !ok || v != nil {
		t.Fatalf("event without a thread must carry thread_id null, got %v present=%v", v, ok)
	}
}

func TestSendIsUnchangedWhenTheBridgeFailsOrHangs(t *testing.T) {
	for _, mode := range []string{"503", "hang"} {
		m := mode
		br, calls := fakeBridge(t, &m)
		f := newFixture(t)
		f.srv.Cfg.ChatPublishURL, f.srv.Cfg.ChatPublishToken = br.URL, "tok"
		t0 := time.Now()
		c, j := f.req("POST", "/send", auth, map[string]any{"text": "x"})
		eqs(t, c, 200, mode+" status")
		eqs(t, j["message_ids"], []any{11.0}, mode+" ids")
		if d := time.Since(t0); d > 1500*time.Millisecond {
			t.Fatalf("%s: /send took %s", mode, d)
		}
		waitFor(t, func() bool { return len(calls()) == 1 })
	}
}

func TestSendWithoutMirrorConfigMakesNoCall(t *testing.T) {
	mode := "ok"
	br, calls := fakeBridge(t, &mode)
	f := newFixture(t)
	f.srv.Cfg.ChatPublishURL = br.URL // token missing: off
	c, _ := f.req("POST", "/send", auth, map[string]any{"text": "x"})
	eqs(t, c, 200, "status")
	time.Sleep(100 * time.Millisecond)
	if n := len(calls()); n != 0 {
		t.Fatalf("%d mirror calls without a token", n)
	}
}
