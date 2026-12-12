package server

// Port of test/readscope.test.js (#2065): C3BOT_RELAY_READ_TOKEN reads (/poll, /events) and holds the lease (/claim,
// /release), nothing else. Real server on a loopback ephemeral port. No Telegram token is needed for the 403 checks: a 403
// on /send proves the scope check ran before the handler.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	readTok = "read-only-relay-token"
	fullTok = "secret-relay-token" // the fixture's relay token
)

var readH = map[string]string{"Authorization": "Bearer " + readTok}

// The public c3-pvt shape: the edge gate's fleet bearer in Authorization, the relay read token in X-Relay-Authorization.
var publicH = map[string]string{"Authorization": "Bearer fleet-edge-bearer", "X-Relay-Authorization": "Bearer " + readTok}

func readFixture(t *testing.T) *fixture {
	f := newFixtureWith(t, "", func(c *Config) { c.ReadToken = readTok; c.ReadRatePerMin = 20; c.ReadMaxWaiters = 2 })
	return f
}

func TestReadHealthReportsTheReadTokenAsConfiguredNeverItsValue(t *testing.T) {
	f := readFixture(t)
	_, j := f.req("GET", baseRoute+"/health", nil, nil)
	eqs(t, j["readTokenConfigured"], true, "configured")
	b, _ := json.Marshal(j)
	if strings.Contains(string(b), readTok) {
		t.Fatal("the read token is in /health")
	}
	g := newFixture(t)
	_, j = g.req("GET", baseRoute+"/health", nil, nil)
	eqs(t, j["readTokenConfigured"], false, "unconfigured")
}

func TestReadTokenLongPollOnTheMeshShapeAndThePublicShape(t *testing.T) {
	f := readFixture(t)
	f.inject(101, 42, "hello read")
	for _, h := range []map[string]string{readH, publicH} {
		c, j := f.req("GET", baseRoute+"/poll?after=0&wait=0", h, nil)
		eqs(t, c, 200, "status")
		found := false
		for _, e := range j["events"].([]any) {
			if e.(map[string]any)["text"] == "hello read" {
				found = true
			}
		}
		if !found {
			t.Fatal("event not returned")
		}
	}
}

func TestReadTokenAPublishedEventWakesAWaitingLongPollInUnderTwoSeconds(t *testing.T) {
	f := readFixture(t)
	head := f.rl.Cursor()
	t0 := time.Now()
	ch := make(chan map[string]any)
	go func() {
		_, j := f.req("GET", fmt.Sprintf("%s/poll?after=%d&wait=50", baseRoute, head), publicH, nil)
		ch <- j
	}()
	time.Sleep(100 * time.Millisecond)
	f.inject(102, 42, "instant")
	j := <-ch
	if ms := time.Since(t0); ms > 2*time.Second {
		t.Fatalf("long-poll took %v", ms)
	}
	eqs(t, j["events"].([]any)[0].(map[string]any)["text"], "instant", "text")
}

func TestReadTokenClaimLeaseSnapshotAndReleaseAreAllowed(t *testing.T) {
	f := readFixture(t)
	_, c := f.req("POST", baseRoute+"/claim", publicH, map[string]any{"session": "c3:READ01", "ttl": 60})
	eqs(t, c["granted"], true, "granted")
	cs, _ := f.req("GET", baseRoute+"/claim", readH, nil)
	eqs(t, cs, 200, "snapshot")
	_, r := f.req("POST", baseRoute+"/release", readH, map[string]any{"session": "c3:READ01"})
	eqs(t, r["released"], true, "released")
}

func TestReadTokenCannotSendInEitherHeader(t *testing.T) {
	f := readFixture(t)
	for _, h := range []map[string]string{readH, publicH} {
		c, j := f.req("POST", baseRoute+"/send", h, map[string]any{"text": "should never go out"})
		eqs(t, c, 403, "status")
		if !strings.Contains(fmt.Sprint(j["error"]), "read-only") {
			t.Fatalf("error: %v", j["error"])
		}
	}
	eqs(t, len(f.calls()), 0, "nothing reached Telegram")
}

func TestReadTokenIsNeverAcceptedInTheURL(t *testing.T) {
	f := readFixture(t)
	c, _ := f.req("GET", baseRoute+"/poll?after=0&wait=0&token="+readTok, nil, nil)
	eqs(t, c, 401, "status")
}

func TestReadTokenCannotOpenWSItCarriesSendFrames(t *testing.T) {
	f := readFixture(t)
	c, _ := f.req("GET", baseRoute+"/ws", map[string]string{"Authorization": "Bearer " + readTok, "Upgrade": "websocket", "Connection": "Upgrade",
		"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13"}, nil)
	eqs(t, c, 401, "status")
}

func TestAWrongReadTokenAndTheFleetBearerAloneAreRefused(t *testing.T) {
	f := readFixture(t)
	c, _ := f.req("GET", baseRoute+"/poll?wait=0", map[string]string{"X-Relay-Authorization": "Bearer nope"}, nil)
	eqs(t, c, 401, "wrong")
	c, _ = f.req("GET", baseRoute+"/poll?wait=0", map[string]string{"Authorization": "Bearer fleet-edge-bearer"}, nil)
	eqs(t, c, 401, "fleet bearer alone")
}

func TestTheRelayTokenStillHasFullScopeInEitherHeader(t *testing.T) {
	f := newFixtureWith(t, "", func(c *Config) { c.ReadToken = readTok })
	c, _ := f.req("POST", baseRoute+"/send", map[string]string{"X-Relay-Authorization": "Bearer " + fullTok}, map[string]any{"text": "x"})
	eqs(t, c, 503, "past the scope check; no bot token here")
}

func TestReadScopeIsRateLimitedPerMinute(t *testing.T) {
	f := readFixture(t)
	var codes []int
	for i := 0; i < 22; i++ {
		c, _ := f.req("GET", baseRoute+"/claim", readH, nil)
		codes = append(codes, c)
	}
	n := 0
	for _, c := range codes {
		if c == 200 {
			n++
		}
	}
	eqs(t, n, 20, "allowed")
	eqs(t, codes[len(codes)-1], 429, "then limited")
}

func TestReadScopeCapsConcurrentLongPollWaiters(t *testing.T) {
	f := readFixture(t)
	head := f.rl.Cursor()
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i], _ = f.req("GET", fmt.Sprintf("%s/poll?after=%d&wait=5", baseRoute, head), readH, nil)
		}()
	}
	time.Sleep(150 * time.Millisecond)
	c, _ := f.req("GET", fmt.Sprintf("%s/poll?after=%d&wait=5", baseRoute, head), readH, nil)
	eqs(t, c, 429, "third waiter")
	f.inject(103, 42, "release waiters")
	wg.Wait()
	eqs(t, codes, []int{200, 200}, "the two waiters")
}

func TestPublishProbeRelayTokenOnlyTheEventWakesAReadScopeLongPollAndIsNotAnOwnerMessage(t *testing.T) {
	f := readFixture(t)
	c, _ := f.req("POST", baseRoute+"/publish", readH, map[string]any{"nonce": "n1"})
	eqs(t, c, 403, "read token refused")
	c, _ = f.req("POST", baseRoute+"/publish", auth, map[string]any{"nonce": "bad nonce/x"})
	eqs(t, c, 400, "bad nonce")
	head := f.rl.Cursor()
	t0 := time.Now()
	ch := make(chan map[string]any)
	go func() {
		_, j := f.req("GET", fmt.Sprintf("%s/poll?after=%d&wait=50", baseRoute, head), publicH, nil)
		ch <- j
	}()
	time.Sleep(100 * time.Millisecond)
	f.req("POST", baseRoute+"/publish", auth, map[string]any{"nonce": "probe-1"})
	j := <-ch
	if time.Since(t0) > 2*time.Second {
		t.Fatal("the probe took over 2 s")
	}
	ev := j["events"].([]any)[0].(map[string]any)
	eqs(t, []any{ev["type"], ev["nonce"]}, []any{"relay.test", "probe-1"}, "event")
}

func TestReadScopeCallsAreLoggedWithoutTheTokenOrTheQueryString(t *testing.T) {
	f := readFixture(t)
	f.req("GET", baseRoute+"/poll?after=0&wait=0", publicH, nil)
	f.req("POST", baseRoute+"/send", readH, map[string]any{"text": "x"})
	f.req("GET", baseRoute+"/poll?wait=0", map[string]string{"Authorization": "Bearer nope"}, nil)
	logs := f.logged()
	var ok200, s403, s401 bool
	for _, l := range logs {
		if strings.Contains(l, `"scope":"read"`) && strings.Contains(l, `"p":"/poll"`) && strings.Contains(l, `"st":200`) {
			ok200 = true
		}
		if strings.Contains(l, `"st":403`) {
			s403 = true
		}
		if strings.Contains(l, `"st":401`) {
			s401 = true
		}
		if strings.Contains(l, readTok) || strings.Contains(l, fullTok) || strings.Contains(l, "after=") {
			t.Fatalf("a secret or a query string reached the log: %s", l)
		}
	}
	if !ok200 || !s403 || !s401 {
		t.Fatalf("access lines missing (200 %v, 403 %v, 401 %v): %v", ok200, s403, s401, logs)
	}
}

func TestReadScopeSSEStreamsAndIsLoggedWhenItCloses(t *testing.T) {
	f := readFixture(t)
	f.inject(1, 42, "first")
	rq, _ := http.NewRequest("GET", "http://"+f.host+baseRoute+"/events", nil)
	rq.Header.Set("X-Relay-Authorization", "Bearer "+readTok)
	rq.Header.Set("Authorization", "Bearer fleet-edge-bearer")
	resp, err := http.DefaultClient.Do(rq)
	if err != nil {
		t.Fatal(err)
	}
	sc := bufio.NewScanner(resp.Body)
	got := false
	for sc.Scan() {
		if strings.Contains(sc.Text(), `"text":"first"`) {
			got = true
			break
		}
	}
	resp.Body.Close()
	if !got {
		t.Fatal("the SSE stream did not replay the event under the read scope")
	}
	waitFor(t, func() bool {
		for _, l := range f.logged() {
			if strings.Contains(l, `"p":"/events"`) && strings.Contains(l, `"st":200`) {
				return true
			}
		}
		return false
	})
}
