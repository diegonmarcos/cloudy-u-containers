package gate

import (
	"io"
	"net/http"

	"jev-gate/pyjson"
)

// Mirrored parity (#1879). The live Python sidecar mirrors every /decide and /outcome request it has already
// answered to POST /mirror/<kind>/<use> here, together with the Decisions answers it got from Jev. This side runs the
// SAME decision code (RunUse / Outcome) on the same payload with a stub in place of the Decisions HTTP call, so both
// implementations decide on identical Jev answers, spend nothing and need no API key. The answer goes back to the
// Python sidecar, which compares and logs both; nothing here is ever returned to a real caller, and nothing on this
// path can change what the Python sidecar answered (the gate keeps failing closed: sidecar unreachable = deny).

// mirrorCtx rides inside the config clone of one mirrored request.
type mirrorCtx struct {
	stub  func(state any, questions any, cfg Config, budget float64, hasBudget bool, use string) (*pyjson.OMap, *pyjson.OMap)
	event Event // the last decision event (verdict, scores, picks, ...) the request logged
}

const mirrorKey = "__mirror"

// mirrorFields are the decision-bearing fields of a journal event that are compared; timing and hashes are not.
var mirrorFields = []string{"verdict", "reason", "call", "scores", "picks", "threshold", "use", "class"}

func mirrorCtxOf(cfg Config) *mirrorCtx {
	if cfg == nil {
		return nil
	}
	c, _ := cfg.M[mirrorKey].(*mirrorCtx)
	return c
}

// mirrorCapture records the decision event a mirrored request logs (Log calls it first).
func mirrorCapture(cfg Config, event Event) {
	c := mirrorCtxOf(cfg)
	if c == nil {
		return
	}
	if v, ok := event.Get("verdict"); !ok || v == "outcome" {
		return
	}
	out := pyjson.NewMap()
	for _, k := range mirrorFields {
		if v, ok := event.Get(k); ok {
			out.Set(k, v)
		}
	}
	c.event = out
}

// decideFor is the Decisions caller of this request: the stub of a mirrored one, else Decide.
func decideFor(cfg Config) func(state any, questions any, cfg Config, budget float64, hasBudget bool, use string) (*pyjson.OMap, *pyjson.OMap) {
	if c := mirrorCtxOf(cfg); c != nil && c.stub != nil {
		return c.stub
	}
	return Decide
}

func cloneConfig(cfg Config) Config {
	out := pyjson.NewMap()
	for _, k := range cfg.Keys {
		out.Set(k, cfg.M[k])
	}
	return out
}

const maxMirrorBody = 262144

func serveMirror(w http.ResponseWriter, r *http.Request, cfg Config, kind, use string) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxMirrorBody+1))
	if err != nil || len(raw) == 0 || len(raw) > maxMirrorBody {
		send(w, 400, pyjson.Obj("ok", false, "reason", "bad_request"))
		return
	}
	v, err := pyjson.Parse(raw)
	body := pyjson.AsMap(v)
	if err != nil || body == nil {
		send(w, 400, pyjson.Obj("ok", false, "reason", "bad_request"))
		return
	}
	send(w, 200, RunMirrored(cfg, kind, use, body))
}

// RunMirrored runs one mirrored request and returns {"result": <what a real caller would have got>, "event": <decision event>}.
// body: {"payload": <the original request body>, "decide_called": bool, "answers": <Jev answers or null>, "meta": {"error": ...}}.
func RunMirrored(cfg Config, kind, use string, body *pyjson.OMap) *pyjson.OMap {
	c2 := cloneConfig(cfg)
	ctx := &mirrorCtx{}
	called, _ := body.M["decide_called"].(bool)
	answers := pyjson.AsMap(body.M["answers"])
	meta := pyjson.AsMap(body.M["meta"])
	ctx.stub = func(any, any, Config, float64, bool, string) (*pyjson.OMap, *pyjson.OMap) {
		if !called {
			// Python answered from its decision cache and never asked Jev: there are no answers to replay, so this
			// request cannot be compared (the caller sees reason mirror_no_answers and counts it as uncomparable).
			return nil, pyjson.Obj("error", "mirror_no_answers")
		}
		if meta == nil {
			meta = pyjson.NewMap()
		}
		return answers, meta
	}
	c2.Set(mirrorKey, ctx)
	var result any
	if kind == "outcome" {
		pm := pyjson.AsMap(body.M["payload"])
		if pm == nil {
			result = pyjson.Obj("ok", false, "reason", "bad_request")
		} else {
			result = Outcome(c2, use, pm.M["call"], pm.M["label"])
		}
	} else {
		result = RunUse(use, body.M["payload"], c2)
	}
	ev := ctx.event
	if ev == nil {
		ev = pyjson.NewMap()
	}
	return pyjson.Obj("result", result, "event", ev)
}
