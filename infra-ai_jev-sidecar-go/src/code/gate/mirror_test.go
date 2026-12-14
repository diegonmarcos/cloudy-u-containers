package gate

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jev-gate/pyjson"
)

func mirrorCfg(t *testing.T) Config {
	t.Helper()
	t.Setenv("JEV_GATE_LOG", t.TempDir()+"/decisions.jsonl")
	t.Setenv("OPENROUTER_API_KEY", "")
	t.Setenv("HOME", t.TempDir()) // the decision cache and ledger live under HOME
	cfg, err := LoadConfig("")
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func probeBody(t *testing.T, called bool, answers string) *pyjson.OMap {
	t.Helper()
	b := `{"payload": {"state": {"statement": "2+2=4"}, "questions": {"correct": {"type": "noul", "instructions": "The statement in statement is arithmetically correct."}}},
	  "decide_called": ` + map[bool]string{true: "true", false: "false"}[called] + `, "answers": ` + answers + `, "meta": {}}`
	v, err := pyjson.Parse([]byte(b))
	if err != nil {
		t.Fatal(err)
	}
	return pyjson.AsMap(v)
}

// The mirrored request runs the real decision code on the supplied Jev answers: no key, no Decisions call, and the
// event carries the decision fields the Python sidecar compares.
func TestMirroredDecisionReplaysTheAnswersWithoutAKey(t *testing.T) {
	cfg := mirrorCfg(t)
	out := RunMirrored(cfg, "decide", "probe", probeBody(t, true, `{"correct": {"noul": 0.97}}`))
	res := pyjson.AsMap(out.M["result"])
	if res == nil || res.M["ok"] != true || res.M["use"] != "probe" {
		t.Fatalf("%s", pyjson.DumpsDefault(out))
	}
	ev := pyjson.AsMap(out.M["event"])
	if ev.M["verdict"] != "answered" || !strings.Contains(pyjson.DumpsDefault(ev.M["scores"]), "0.97") {
		t.Fatalf("event: %s", pyjson.DumpsDefault(ev))
	}
	for _, k := range ev.Keys {
		found := false
		for _, f := range mirrorFields {
			found = found || f == k
		}
		if !found {
			t.Fatalf("event field %q is not a compared field", k)
		}
	}
}

// Python failed to get answers (no key, budget, HTTP error): the same reason must come out of the Go decision code.
func TestMirroredDecisionWithoutAnswersIsNoOpinion(t *testing.T) {
	cfg := mirrorCfg(t)
	body := probeBody(t, true, `null`)
	body.Set("meta", pyjson.Obj("error", "no_key"))
	out := RunMirrored(cfg, "decide", "probe", body)
	res := pyjson.AsMap(out.M["result"])
	if res.M["ok"] != false || res.M["reason"] != "no_key" {
		t.Fatalf("%s", pyjson.DumpsDefault(out))
	}
}

// Python answered from its own cache and never asked Jev: nothing to replay, flagged so it is counted uncomparable.
func TestMirroredCacheHitOnPythonSideIsFlagged(t *testing.T) {
	cfg := mirrorCfg(t)
	out := RunMirrored(cfg, "decide", "probe", probeBody(t, false, `null`))
	if res := pyjson.AsMap(out.M["result"]); res.M["reason"] != "mirror_no_answers" {
		t.Fatalf("%s", pyjson.DumpsDefault(out))
	}
}

func TestMirroredOutcomeRecordsLikeTheRealOne(t *testing.T) {
	cfg := mirrorCfg(t)
	v, _ := pyjson.Parse([]byte(`{"payload": {"call": "abc123", "label": {"correct": true}}}`))
	out := RunMirrored(cfg, "outcome", "probe", pyjson.AsMap(v))
	if got := pyjson.DumpsDefault(out.M["result"]); got != `{"ok": true, "use": "probe", "call": "abc123"}` {
		t.Fatal(got)
	}
	want := pyjson.DumpsDefault(Outcome(cfg, "probe", "abc123", pyjson.Obj("correct", true)))
	if want != `{"ok": true, "use": "probe", "call": "abc123"}` {
		t.Fatal(want)
	}
}

// The mirror route is POST only, bounded, and a mirrored request never touches the shared config.
func TestMirrorRouteAndConfigIsolation(t *testing.T) {
	cfg := mirrorCfg(t)
	srv := httptest.NewServer(Handler(cfg))
	defer srv.Close()
	resp, err := http.Post(srv.URL+"/mirror/decide/probe", "application/json", strings.NewReader(`{"payload": {"state": {"statement": "x"}, "questions": {"c": {"type": "noul", "instructions": "i"}}}, "decide_called": true, "answers": {"c": {"noul": 0.99}}, "meta": {}}`))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("%v %v", resp, err)
	}
	if _, ok := cfg.M[mirrorKey]; ok {
		t.Fatal("the shared config was mutated")
	}
	r2, _ := http.Get(srv.URL + "/mirror/decide/probe")
	if r2.StatusCode != 404 {
		t.Fatalf("GET on the mirror route: %d", r2.StatusCode)
	}
	r3, _ := http.Post(srv.URL+"/mirror/decide/probe", "application/json", strings.NewReader(`not json`))
	if r3.StatusCode != 400 {
		t.Fatalf("bad body: %d", r3.StatusCode)
	}
}
