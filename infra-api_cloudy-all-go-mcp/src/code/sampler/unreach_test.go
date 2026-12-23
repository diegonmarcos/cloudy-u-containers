package sampler

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// SAMPLER_MUTATE swaps in a wrong rule; the tests below must go red for each one (build.json sampler-mutation).
func TestMain(m *testing.M) {
	switch os.Getenv("SAMPLER_MUTATE") {
	case "": // the real rules
	case "any-error-equal": // classes ignored: any two failures count as both unreachable
		sameUnreachable = func(ref, cand side) (string, bool) { return "mutant", ref.isError && cand.isError }
	case "unknown-is-a-class": // an unrecognised error matches another unrecognised one
		real := classify
		classify = func(s string) string {
			if c := real(s); c != "" {
				return c
			}
			return "unknown"
		}
	case "one-class": // every failure has the same class
		classify = func(string) string { return classRefused }
	case "no-rule": // the decision not applied
		sameUnreachable = func(side, side) (string, bool) { return "", false }
	case "old-timeout": // the sampler gives up before the reference router does
		clientTimeout = 45 * time.Second
	default:
		fmt.Fprintln(os.Stderr, "unknown SAMPLER_MUTATE")
		os.Exit(2)
	}
	os.Exit(m.Run())
}

const meshB = "http://b.mesh:1/mcp"
const publicB = "https://pub.example/b/mcp"

// The wordings the two routers really produce (sampler log of 2026-12-22/23), after errclass.ts tags the TS ones.
func tsFail(tag string) string {
	return "b: list_tools failed: " + meshB + ": " + tag + "fetch failed | " + publicB + ": [HTTP 502] Streamable HTTP error: Error POSTing to endpoint: <html>"
}

func goFail(msg string) string {
	return "b: list_tools failed: " + meshB + `: calling "initialize": sending "initialize": ` + msg + " | " + publicB + ": " + noBearer
}

var goErr = map[string]string{
	classRefused: `rejected by transport: Post "http://b.mesh:1/mcp": dial tcp 10.0.0.6:1: connect: connection refused`,
	classTimeout: `rejected by transport: Post "http://b.mesh:1/mcp": context deadline exceeded`,
	class5xx:     `Bad Gateway`,
	classReset:   `rejected by transport: Post "http://b.mesh:1/mcp": EOF`,
	classDNS:     `rejected by transport: Post "http://b.mesh:1/mcp": dial tcp: lookup b.mesh on 1.1.1.1:53: no such host`,
}

var tsTags = map[string]string{classRefused: "[ECONNREFUSED] ", classTimeout: "[TIMEOUT] ", class5xx: "[HTTP 503] ", classReset: "[UND_ERR_SOCKET] ", classDNS: "[ENOTFOUND] "}

// router answers like fake, except that list_tools of server b is the given error result.
func failing(errText string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req struct {
			Params map[string]any `json:"params"`
		}
		_ = json.Unmarshal(raw, &req)
		args, _ := req.Params["arguments"].(map[string]any)
		res := map[string]any{"content": []any{map[string]any{"type": "text", "text": `{"servers":[{"name":"b"}]}`}}}
		if req.Params["name"] == "list_tools" && args["server"] == "b" {
			res = map[string]any{"content": []any{map[string]any{"type": "text", "text": errText}}}
			if strings.Contains(errText, "failed") {
				res["isError"] = true
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": res})
	}))
}

// outcome runs one round a day after the clock start and returns the list_tools record and the tally.
func outcome(t *testing.T, refText, candText string) (Record, State) {
	a, b := failing(refText), failing(candText)
	t.Cleanup(a.Close)
	t.Cleanup(b.Close)
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	s := newS(t, a.URL, b.URL, &now)
	now = now.Add(24 * time.Hour)
	for _, r := range s.Round(context.Background()) {
		if r.Step == "list_tools" {
			return r, s.Summary()
		}
	}
	t.Fatal("no list_tools step")
	return Record{}, State{}
}

func TestSameErrorClassIsBothUnreachableAndKeepsTheClock(t *testing.T) {
	for class, msg := range goErr {
		r, sm := outcome(t, tsFail(tsTags[class]), goFail(msg))
		if r.Verdict != BothDown || !strings.Contains(r.Detail, class) {
			t.Fatalf("%s: %+v", class, r)
		}
		// the other 9 fixed steps match; the list_tools step is neither counted nor a diff
		if sm.Compared != 9 || sm.Verdicts[Diff] != 0 || sm.Verdicts[Match] != 9 || sm.CleanSince != "2026-12-14T12:00:00Z" {
			t.Fatalf("%s: %+v", class, sm)
		}
	}
}

func mustDiffer(t *testing.T, name, refText, candText string) {
	t.Helper()
	r, sm := outcome(t, refText, candText)
	if r.Verdict != Diff || sm.CleanSince == "2026-12-14T12:00:00Z" {
		t.Fatalf("%s: a mismatch restarts the clock: %+v %+v", name, r, sm)
	}
}

func TestDifferentErrorClassesAreAMismatch(t *testing.T) {
	for tsClass, tag := range tsTags {
		for goClass, msg := range goErr {
			if tsClass != goClass {
				mustDiffer(t, tsClass+" vs "+goClass, tsFail(tag), goFail(msg))
			}
		}
	}
}

func TestUnknownErrorsAndOneSidedFailuresAreAMismatch(t *testing.T) {
	mustDiffer(t, "unrecognised on both", tsFail(""), goFail("Bad Request"))
	mustDiffer(t, "untagged TS error", tsFail(""), goFail(goErr[classRefused]))
	// without a no-bearer leg: with one, the older SHADOW-NO-BEARER rule of sampler.go takes the sample first
	mustDiffer(t, "only the candidate fails", `{"server":"b","tools":[]}`, "b: list_tools failed: "+meshB+": "+goErr[classRefused])
	mustDiffer(t, "only the reference fails", tsFail(tsTags[classRefused]), `{"server":"b","tools":[]}`)
	mustDiffer(t, "another backend url", tsFail(tsTags[classRefused]), strings.ReplaceAll(goFail(goErr[classRefused]), meshB, "http://other.mesh:1/mcp"))
	mustDiffer(t, "candidate dialled nothing", tsFail(tsTags[classRefused]), "b: list_tools failed: "+meshB+": "+noBearer+" | "+publicB+": "+noBearer)
}

// slow answers list_tools of server b only after the given time (per router host), without waiting for it: a client
// whose deadline is shorter gets the deadline error it would have got.
type slow map[string]time.Duration

func (s slow) RoundTrip(r *http.Request) (*http.Response, error) {
	body, _ := io.ReadAll(r.Body)
	r.Body = io.NopCloser(strings.NewReader(string(body)))
	if strings.Contains(string(body), `"server":"b"`) {
		if dl, ok := r.Context().Deadline(); ok && time.Until(dl) < s[r.URL.Host] {
			return nil, context.DeadlineExceeded
		}
	}
	return http.DefaultTransport.RoundTrip(r)
}

func TestSixtySecondHangIsBothUnreachableNotAMismatch(t *testing.T) {
	for name, candHang := range map[string]time.Duration{
		"both routers answer after 60 s":            60 * time.Second,
		"reference after 60 s, candidate after 30 s": 30 * time.Second, // the bearer-less shadow dials the mesh leg only
	} {
		a, b := failing(tsFail(tsTags[classTimeout])), failing(goFail(goErr[classTimeout]))
		now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
		s := newS(t, a.URL, b.URL, &now) // the default client: its timeout is what is under test
		if s.Cfg.Client.Timeout == 0 {
			t.Fatal("the sampler client must have a timeout")
		}
		s.Cfg.Client.Transport = slow{strings.TrimPrefix(a.URL, "http://"): 60 * time.Second, strings.TrimPrefix(b.URL, "http://"): candHang}
		now = now.Add(24 * time.Hour)
		for _, r := range s.Round(context.Background()) {
			if r.Step == "list_tools" && (r.Verdict != BothDown || !strings.Contains(r.Detail, "same error class") || !strings.Contains(r.Detail, classTimeout)) {
				t.Fatalf("%s: %+v", name, r)
			}
		}
		if sm := s.Summary(); sm.Verdicts[BothDown] != 1 || sm.Verdicts[Diff] != 0 || sm.CleanSince != "2026-12-14T12:00:00Z" {
			t.Fatalf("%s: %+v", name, sm)
		}
		a.Close()
		b.Close()
	}
}

// A redeploy starts both containers; the sampler samples at once, so it must start after the candidate is healthy.
func TestSamplerStartsAfterTheCandidateIsHealthy(t *testing.T) {
	raw, err := os.ReadFile("../../compose.nix")
	if err != nil {
		t.Fatal(err)
	}
	_, sampler, ok := strings.Cut(string(raw), "cloudy-all-parity-sampler = {")
	if !ok || !strings.Contains(sampler, `depends_on.cloudy-all-go-mcp.condition = "service_healthy";`) {
		t.Fatal("the sampler must wait for the candidate to be healthy: a restart must not restart the clock")
	}
}
