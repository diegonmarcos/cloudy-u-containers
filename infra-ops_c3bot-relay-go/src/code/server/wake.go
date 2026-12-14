package server

// Push wake over the fleet's own ntfy (#2092 / #2103, UnifiedPush style), Go port of wake.js. No Firebase, no Google push
// dependency: on every new owner-visible feed item (an item the owner did not write) the relay publishes one CONTENT-FREE
// message to each device's own ntfy topic; Cloud SI holds a subscription on its topic and, on a wake, runs its ordinary feed
// fetch over the fleet-bearer route. Topics: one per device, an unguessable 64-hex value minted in CI (sops-create) and kept in
// the vault; the relay reads every C3BOT_WAKE_TOPIC_<DEVICE>, and the same value reaches that device only through its sealed
// delivery bundle (appcred ntfy.wake_topic). The topic is the capability: never logged, never in /feed/status, never in a reply.
// The body is the feed head only (a number, no text, no id), never forwarded to Firebase (Firebase: no). Fire never blocks a
// publish; wakes coalesce per topic: while one publish is in flight, later items mark the topic dirty and one more wake follows.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	wakeTopicRe = regexp.MustCompile(`^[A-Za-z0-9_-]{32,64}$`)
	wakeKeyRe   = regexp.MustCompile(`^C3BOT_WAKE_TOPIC_[A-Z0-9_]{1,40}$`)
	wakeURLRe   = regexp.MustCompile(`^https?://[^/?#\s]+$`)
)

// WakeTopic is one device and its topic.
type WakeTopic struct{ Device, Topic string }

// WakeConfig is the ntfy base and the device topics read from the environment.
type WakeConfig struct {
	URL        string
	Topics     []WakeTopic
	Configured bool
}

func wakeConfig(environ func() []string) WakeConfig {
	env := map[string]string{}
	for _, kv := range environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			env[k] = v
		}
	}
	c := WakeConfig{URL: strings.TrimRight(strings.TrimSpace(env["C3BOT_NTFY_URL"]), "/")}
	var keys []string
	for k := range env {
		if wakeKeyRe.MatchString(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		t := strings.TrimSpace(env[k])
		if wakeTopicRe.MatchString(t) {
			c.Topics = append(c.Topics, WakeTopic{strings.ToLower(k[len("C3BOT_WAKE_TOPIC_"):]), t})
		}
	}
	c.Configured = wakeURLRe.MatchString(c.URL) && len(c.Topics) > 0
	return c
}

type wakeBusy struct {
	dirty bool
	head  int64
}

// Wake publishes the content-free wakes.
type Wake struct {
	Environ func() []string
	Client  *http.Client
	Timeout time.Duration
	Log     func(map[string]any)

	mu                               sync.Mutex
	busy                             map[string]*wakeBusy
	sent, failed, skipped, coalesced int
	lastError                        *string
	lastAt                           int64
}

// NewWake builds the publisher; environ nil = the process environment.
func NewWake(environ func() []string) *Wake {
	if environ == nil {
		environ = os.Environ
	}
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &Wake{Environ: environ, Client: noRedirect, Timeout: 8 * time.Second, busy: map[string]*wakeBusy{},
		Log: func(o map[string]any) { b, _ := json.Marshal(o); fmt.Fprintln(os.Stdout, string(b)) }}
}

func (w *Wake) fail(device, reason string, extra map[string]any) {
	w.mu.Lock()
	w.failed++
	w.lastError = &reason
	w.mu.Unlock()
	o := map[string]any{"log": "wake", "status": "failed", "device": device}
	for k, v := range extra {
		o[k] = v
	}
	if w.Log != nil {
		func() { defer func() { _ = recover() }(); w.Log(o) }()
	}
}

// post sends one wake; a failure is reported as a class, never the topic or the URL.
func (w *Wake) post(c WakeConfig, t WakeTopic, head int64) {
	req, err := http.NewRequest("POST", c.URL+"/"+t.Topic, strings.NewReader(strconv.FormatInt(head, 10)))
	if err != nil {
		w.fail(t.Device, "unreachable", map[string]any{"reason": "unreachable"})
		return
	}
	req.Header.Set("content-type", "text/plain")
	req.Header.Set("x-priority", "5")
	req.Header.Set("x-tags", "c3wake")
	req.Header.Set("firebase", "no")
	cl := *w.Client
	cl.Timeout = w.Timeout
	resp, err := cl.Do(req)
	if err != nil {
		reason := "unreachable"
		if strings.Contains(err.Error(), "Client.Timeout") || strings.Contains(err.Error(), "deadline exceeded") {
			reason = "timeout"
		}
		w.fail(t.Device, reason, map[string]any{"reason": reason})
		return
	}
	resp.Body.Close()
	if resp.StatusCode >= 300 { // a redirect is a failure (redirect: error in the Node relay)
		w.fail(t.Device, "http "+strconv.Itoa(resp.StatusCode), map[string]any{"http": resp.StatusCode})
		return
	}
	w.mu.Lock()
	w.sent++
	w.lastError = nil
	w.lastAt = time.Now().UnixMilli()
	w.mu.Unlock()
}

func (w *Wake) one(c WakeConfig, t WakeTopic, head int64) {
	w.mu.Lock()
	if b := w.busy[t.Topic]; b != nil {
		b.dirty = true
		if head > b.head {
			b.head = head
		}
		w.coalesced++
		w.mu.Unlock()
		return
	}
	st := &wakeBusy{head: head}
	w.busy[t.Topic] = st
	w.mu.Unlock()
	w.post(c, t, head)
	for {
		w.mu.Lock()
		if !st.dirty {
			delete(w.busy, t.Topic)
			w.mu.Unlock()
			return
		}
		st.dirty = false
		h := st.head
		w.mu.Unlock()
		w.post(c, t, h)
	}
}

// Fire wakes every device topic with the feed head of this item. It never panics out and returns "ok", "failed" or "skipped".
func (w *Wake) Fire(it Item) (status, reason string) {
	defer func() {
		if r := recover(); r != nil {
			status, reason = "failed", "internal"
		}
	}()
	c := wakeConfig(w.Environ)
	if !c.Configured {
		w.mu.Lock()
		w.skipped++
		w.mu.Unlock()
		return "skipped", "not configured"
	}
	var wg sync.WaitGroup
	for _, t := range c.Topics {
		wg.Add(1)
		go func(t WakeTopic) { defer wg.Done(); w.one(c, t, it.Seq) }(t)
	}
	wg.Wait()
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.lastError != nil {
		return "failed", *w.lastError
	}
	return "ok", ""
}

// Status is the wake part of /feed/status: how many devices, never a topic.
func (w *Wake) Status() map[string]any {
	c := wakeConfig(w.Environ)
	w.mu.Lock()
	defer w.mu.Unlock()
	state := "unconfigured"
	if c.Configured {
		state = "ready"
		if w.lastError != nil {
			state = "error"
		}
	}
	var last any
	if w.lastError != nil {
		last = *w.lastError
	}
	return map[string]any{"state": state, "devices": len(c.Topics), "urlConfigured": c.URL != "", "sent": w.sent, "failed": w.failed,
		"coalesced": w.coalesced, "lastError": last}
}

// Stats are the counters (tests).
func (w *Wake) Stats() (sent, failed, coalesced int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.sent, w.failed, w.coalesced
}
