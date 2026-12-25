package gate

// #2217 G5: Decide asks the C3 ML Routing gateway first (keyless, X-C3-Service jev-sidecar), goes direct on a
// transport failure or a declared fall-through type, takes any other gateway answer as the answer, shares one
// deadline between both calls, needs the key only for the direct call, and an empty url (or
// JEV_GATE_GATEWAY_URL="") is the switch back. The Python reference is held to the same by
// _shared/test-jev-gate.py gateway_suite; parity/scenarios_test.go gateway-* runs both through the same mocks.

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"jev-gate/pyjson"
)

type gwRec struct{ service, purpose, auth, body string }

type gwMock struct {
	mu     sync.Mutex
	calls  []gwRec
	status int
	body   string
	delay  time.Duration
	srv    *httptest.Server
}

func newMock(t *testing.T, status int, body string) *gwMock {
	m := &gwMock{status: status, body: body}
	m.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		m.mu.Lock()
		m.calls = append(m.calls, gwRec{r.Header.Get("X-C3-Service"), r.Header.Get("X-C3-Purpose"), r.Header.Get("Authorization"), string(b)})
		status, body, delay := m.status, m.body, m.delay
		m.mu.Unlock()
		time.Sleep(delay)
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	t.Cleanup(m.srv.Close)
	return m
}

func (m *gwMock) n() int { m.mu.Lock(); defer m.mu.Unlock(); return len(m.calls) }

const answered = `{"id": "gen-1", "usage": {"cost": 0.0001}, "answers": {"ok": {"noul": 0.9}}}`

func typed(kind string) string { return `{"error": {"type": "` + kind + `", "message": "m"}}` }

// gwConfig: the shared declaration with the direct endpoint and the gateway pointed at the mocks, a fresh ledger.
func gwConfig(t *testing.T, direct, gw string) Config {
	cfg, err := LoadConfig("")
	if err != nil {
		t.Fatal(err)
	}
	cfg.Set("endpoint", direct)
	cfg.Set("timeout_s", 0.6)
	pyjson.AsMap(cfg.M["gateway"]).Set("url", gw)
	t.Setenv("JEV_GATE_BUDGET", filepath.Join(t.TempDir(), "budget.json"))
	t.Setenv("JEV_GATE_LOG", filepath.Join(t.TempDir(), "log.jsonl"))
	t.Setenv("JEV_GATE_GATEWAY_URL", "")
	os.Unsetenv("JEV_GATE_GATEWAY_URL") // unset, not empty (empty is the switch back); t.Setenv restores it
	return cfg
}

func decideOnce(cfg Config) (*pyjson.OMap, *pyjson.OMap) {
	return Decide(pyjson.Obj("note", "x"), pyjson.Obj("ok", pyjson.Obj("type", "noul", "instructions", "i")), cfg, 0, false, "probe")
}

func metaStr(m *pyjson.OMap, k string) string { v, _ := m.Get(k); s, _ := v.(string); return s }

func TestGatewayDeclaredFirstAtTheMeshName(t *testing.T) {
	cfg, err := LoadConfig("")
	if err != nil {
		t.Fatal(err)
	}
	g := gatewayOf(cfg)
	if g == nil || g.url != "http://c3-ml-routing-api.mesh.diegonmarcos.com:4190/v1/decisions" || g.service != "jev-sidecar" {
		t.Fatalf("the declaration must put the gateway first: %+v", g)
	}
	want, _ := json.Marshal(GatewayFallThrough)
	got, _ := json.Marshal(g.fallThrough)
	if string(got) != string(want) {
		t.Fatalf("fall_through %s, want %s", got, want)
	}
}

func TestGatewayAnswersKeylessAndAttributed(t *testing.T) {
	direct, gw := newMock(t, 500, "direct must not be asked"), newMock(t, 200, answered)
	t.Setenv("OPENROUTER_API_KEY", "sk-or-v1-unit-test-not-a-key")
	a, meta := decideOnce(gwConfig(t, direct.srv.URL, gw.srv.URL))
	if a == nil || metaStr(meta, "via") != "gateway" || direct.n() != 0 || gw.n() != 1 {
		t.Fatalf("the gateway's answer is the answer: %v %s direct=%d", a, pyjson.DumpsDefault(meta), direct.n())
	}
	c := gw.calls[0]
	if c.service != "jev-sidecar" || c.purpose != "jev-gate:probe" || c.auth != "" {
		t.Fatalf("keyless and attributed: %+v", c)
	}
}

func TestGatewayFallsThroughOnlyOnDeclaredTypes(t *testing.T) {
	t.Setenv("OPENROUTER_API_KEY", "sk-or-v1-unit-test-not-a-key")
	for _, kind := range GatewayFallThrough {
		direct, gw := newMock(t, 200, answered), newMock(t, 402, typed(kind))
		a, meta := decideOnce(gwConfig(t, direct.srv.URL, gw.srv.URL))
		if a == nil || metaStr(meta, "via") != "direct" || metaStr(meta, "gateway_fall_through") != kind || direct.n() != 1 {
			t.Fatalf("%s must fall through: %s", kind, pyjson.DumpsDefault(meta))
		}
	}
	for _, body := range []string{typed("blocked_pii"), typed("upstream_error"), "not json", `{"error": {"type": 7}}`, `{"error": "over_budget"}`} {
		direct, gw := newMock(t, 200, answered), newMock(t, 422, body)
		a, meta := decideOnce(gwConfig(t, direct.srv.URL, gw.srv.URL))
		if a != nil || metaStr(meta, "error") != "HTTPError:422" || direct.n() != 0 {
			t.Fatalf("%s is the answer, never retried direct: %s", body, pyjson.DumpsDefault(meta))
		}
	}
}

func TestGatewayDownGoesDirectAndSlowSharesTheDeadline(t *testing.T) {
	t.Setenv("OPENROUTER_API_KEY", "sk-or-v1-unit-test-not-a-key")
	direct := newMock(t, 200, answered)
	a, meta := decideOnce(gwConfig(t, direct.srv.URL, "http://127.0.0.1:1/v1/decisions"))
	if a == nil || metaStr(meta, "gateway_fall_through") != "network" || direct.n() != 1 {
		t.Fatalf("an unreachable gateway goes direct: %s", pyjson.DumpsDefault(meta))
	}
	direct, gw := newMock(t, 200, answered), newMock(t, 200, answered)
	gw.delay = 900 * time.Millisecond
	t0 := time.Now()
	a, meta = decideOnce(gwConfig(t, direct.srv.URL, gw.srv.URL))
	if took := time.Since(t0); a != nil || metaStr(meta, "error") != "TimeoutError" || direct.n() != 0 || took > 850*time.Millisecond {
		t.Fatalf("one deadline for both calls: %s direct=%d took=%v", pyjson.DumpsDefault(meta), direct.n(), took)
	}
}

func TestGatewayKeyOnlyForTheDirectCallAndTheSwitchBack(t *testing.T) {
	t.Setenv("OPENROUTER_API_KEY", "")
	direct, gw := newMock(t, 200, answered), newMock(t, 200, answered)
	if a, meta := decideOnce(gwConfig(t, direct.srv.URL, gw.srv.URL)); a == nil || metaStr(meta, "via") != "gateway" {
		t.Fatalf("no key: the keyless gateway still answers: %s", pyjson.DumpsDefault(meta))
	}
	gw2 := newMock(t, 402, typed("over_budget"))
	if a, meta := decideOnce(gwConfig(t, direct.srv.URL, gw2.srv.URL)); a != nil || metaStr(meta, "error") != "no_key" || direct.n() != 0 {
		t.Fatalf("no key: a fall-through is no_key: %s", pyjson.DumpsDefault(meta))
	}
	if _, meta := decideOnce(gwConfig(t, direct.srv.URL, "")); pyjson.DumpsDefault(meta) != `{"error": "no_key"}` {
		t.Fatalf("no key, switched back: no_key before any call: %s", pyjson.DumpsDefault(meta))
	}
	t.Setenv("OPENROUTER_API_KEY", "sk-or-v1-unit-test-not-a-key")
	gw3 := newMock(t, 200, answered)
	a, meta := decideOnce(gwConfig(t, direct.srv.URL, ""))
	if _, via := meta.Get("via"); a == nil || via || gw3.n() != 0 || direct.n() != 1 {
		t.Fatalf("an empty url is the switch back: %s", pyjson.DumpsDefault(meta))
	}
	cfg := gwConfig(t, direct.srv.URL, gw3.srv.URL)
	t.Setenv("JEV_GATE_GATEWAY_URL", "")
	if _, meta := decideOnce(cfg); gw3.n() != 0 {
		t.Fatalf("JEV_GATE_GATEWAY_URL empty switches one host back: %s", pyjson.DumpsDefault(meta))
	}
	declaredOff := gwConfig(t, direct.srv.URL, "")
	t.Setenv("JEV_GATE_GATEWAY_URL", gw3.srv.URL)
	if _, meta := decideOnce(declaredOff); metaStr(meta, "via") != "gateway" || gw3.n() != 1 {
		t.Fatalf("JEV_GATE_GATEWAY_URL overrides the declared url: %s", pyjson.DumpsDefault(meta))
	}
}

// #2344 the fleet sidecar: gateway only. No direct call with or without a key, and every failure carries the gateway's
// reason, never no_key. The same setup without the flag does go direct, so the assertion discriminates.
func TestGatewayOnlySidecarNeverGoesDirect(t *testing.T) {
	t.Setenv("OPENROUTER_API_KEY", "sk-or-v1-unit-test-not-a-key")
	for want, gwURL := range map[string]func() string{
		"over_budget":         func() string { return newMock(t, 402, typed("over_budget")).srv.URL },
		"no_key":              func() string { return newMock(t, 424, typed("no_key")).srv.URL }, // the GATEWAY's provider key
		"gateway_unreachable": func() string { return "http://127.0.0.1:1/v1/decisions" },
	} {
		direct := newMock(t, 200, answered)
		cfg := gwConfig(t, direct.srv.URL, gwURL())
		t.Setenv("JEV_GATE_GATEWAY_ONLY", "1")
		a, meta := decideOnce(cfg)
		if a != nil || metaStr(meta, "error") != want || metaStr(meta, "via") != "gateway" || direct.n() != 0 {
			t.Fatalf("%s: %s direct=%d", want, pyjson.DumpsDefault(meta), direct.n())
		}
		t.Setenv("JEV_GATE_GATEWAY_ONLY", "")
		if _, meta = decideOnce(cfg); direct.n() != 1 {
			t.Fatalf("%s mutant (flag off) must reach the direct host: %s", want, pyjson.DumpsDefault(meta))
		}
	}
	direct, gw := newMock(t, 200, answered), newMock(t, 200, answered)
	cfg := gwConfig(t, direct.srv.URL, gw.srv.URL)
	t.Setenv("JEV_GATE_GATEWAY_ONLY", "1")
	t.Setenv("OPENROUTER_API_KEY", "")
	if a, meta := decideOnce(cfg); a == nil || direct.n() != 0 {
		t.Fatalf("keyless opinion through the gateway: %s", pyjson.DumpsDefault(meta))
	}
}

// The deployed declaration: gateway only, and no provider key or provider host for this service.
func TestSidecarDeclarationIsGatewayOnly(t *testing.T) {
	for _, f := range []string{"../../compose.nix", "../../../build.json"} {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if strings.HasSuffix(f, "compose.nix") && !strings.Contains(string(b), `JEV_GATE_GATEWAY_ONLY = "1";`) {
			t.Fatal("compose.nix must declare JEV_GATE_GATEWAY_ONLY")
		}
		for _, banned := range []string{"OPENROUTER_API_KEY =", "openrouter.ai", "env_file"} {
			if strings.HasSuffix(f, "compose.nix") && strings.Contains(string(b), banned) {
				t.Fatalf("%s declares %q", f, banned)
			}
		}
	}
}
