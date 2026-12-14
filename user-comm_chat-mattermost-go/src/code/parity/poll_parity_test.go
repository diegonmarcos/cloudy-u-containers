//go:build parity

package parity

// #2087: /c3/publish/poll and /c3/poll/vote, Python original vs Go port: responses, the Mattermost transcript (post props,
// attachments, patches) and what each forwards to the relay must be identical.

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"mm-bridge/bridge"
	"mm-bridge/fakemm"
)

type relayRec struct {
	srv      *httptest.Server
	mu       sync.Mutex
	reqs     []any
	redirect string // when set, answer 308 to this URL (a wrong relay address, #2103)
}

func newRelayRec() *relayRec {
	r := &relayRec{}
	r.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		b, _ := io.ReadAll(q.Body)
		var body any
		_ = json.Unmarshal(b, &body)
		r.mu.Lock()
		r.reqs = append(r.reqs, map[string]any{"path": q.URL.Path, "auth": q.Header.Get("Authorization"), "body": body})
		to := r.redirect
		r.mu.Unlock()
		if to != "" {
			http.Redirect(w, q, to, http.StatusPermanentRedirect)
			return
		}
		w.Header().Set("content-type", "application/json")
		fmt.Fprint(w, `{"ok":true}`)
	}))
	return r
}

func TestParityPoll(t *testing.T) {
	requirePython(t)
	pyFake, goFake := fakemm.New("established"), fakemm.New("established")
	defer pyFake.Close()
	defer goFake.Close()
	pyRelay, goRelay := newRelayRec(), newRelayRec()
	defer pyRelay.srv.Close()
	defer goRelay.srv.Close()
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	env := envFor(pyFake.URL)
	env["C3BOT_RELAY_URL"] = pyRelay.srv.URL + "/"
	env["C3_POLL_URL"] = "http://bots:8887/c3/poll/vote"
	cfg, _ := json.Marshal(map[string]any{"env": env, "port": port, "user_id": "admin-id", "team_id": "team-1"})
	cmd := exec.Command("python3", "ref.py", "publish-serve", string(cfg))
	stdout, _ := cmd.StdoutPipe()
	var errb bytes.Buffer
	cmd.Stderr = &errb
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	rd := bufio.NewReader(stdout)
	for {
		line, err := rd.ReadString('\n')
		if err != nil {
			t.Fatalf("python server did not start: %q %v %s", line, err, errb.String())
		}
		if strings.TrimSpace(line) == "ready" {
			break
		}
	}
	go io.Copy(io.Discard, rd)
	pyBase := fmt.Sprintf("http://127.0.0.1:%d", port)

	os.Setenv("C3BOT_RELAY_URL", goRelay.srv.URL+"/")
	os.Setenv("C3_POLL_URL", "http://bots:8887/c3/poll/vote")
	gb := bridge.New(goConfig(goFake.URL))
	os.Unsetenv("C3BOT_RELAY_URL")
	os.Unsetenv("C3_POLL_URL")
	if err := gb.EnsureGroups(map[string]string{"Authorization": "Bearer tok-admin"}, "admin-id", "team-1"); err != nil {
		t.Fatal(err)
	}
	gb.ForgetGroupChannels()
	gb.SetPublisher("tok-bot", "team-1")
	goSrv := httptest.NewServer(gb.SlashHandler())
	defer goSrv.Close()

	chat := declaredChatID()
	tok := "Bearer " + publishToken
	jb := func(m map[string]any) string { b, _ := json.Marshal(m); return string(b) }
	sig := func(pollID string, opt int) string {
		m := hmac.New(sha256.New, []byte(publishToken))
		m.Write([]byte(fmt.Sprintf("%s:%d", pollID, opt)))
		return hex.EncodeToString(m.Sum(nil))[:32]
	}
	poll := func(id string, extra map[string]any) string {
		m := map[string]any{"publish_id": id, "chat_id": chat, "thread_id": 27, "question": "[c3:abc123] Deploy api?", "options": []string{"Approve", "Deny", "Later"}}
		for k, v := range extra {
			if v == nil {
				delete(m, k)
			} else {
				m[k] = v
			}
		}
		return jb(m)
	}
	vote := func(pid, post string, opt int, user string) string {
		return jb(map[string]any{"post_id": post, "user_name": user, "user_id": "uid-" + user, "context": map[string]any{"poll_id": pid, "option": opt, "sig": sig(pid, opt)}})
	}
	type call struct{ path, body, auth string }
	calls := []call{
		{"/c3/publish/poll", poll("q1", nil), ""},
		{"/c3/publish/poll", poll("q1", nil), "Bearer wrong"},
		{"/c3/publish/poll", poll("q1", map[string]any{"telegram_poll_id": "tg-9"}), tok},
		{"/c3/publish/poll", poll("q1", nil), tok}, // duplicate
		{"/c3/publish/poll", poll("q2", map[string]any{"multiple": true, "thread_id": nil, "poll_id": "poll-two", "chat_id": json.Number(chat)}), tok},
		{"/c3/publish/poll", poll("q3", map[string]any{"thread_id": 5.5}), tok},
		{"/c3/publish/poll", poll("q4", map[string]any{"chat_id": "6431508617", "thread_id": nil}), tok}, // owner DM
		{"/c3/publish/poll", poll("e1", map[string]any{"options": []string{"only one"}}), tok},
		{"/c3/publish/poll", poll("e2", map[string]any{"options": []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"}}), tok},
		{"/c3/publish/poll", poll("e3", map[string]any{"options": []string{"a", strings.Repeat("x", 101)}}), tok},
		{"/c3/publish/poll", poll("e4", map[string]any{"question": strings.Repeat("q", 301)}), tok},
		{"/c3/publish/poll", poll("e5", map[string]any{"question": "   "}), tok},
		{"/c3/publish/poll", poll("e6", map[string]any{"multiple": "yes"}), tok},
		{"/c3/publish/poll", poll("e7", map[string]any{"options": []any{"a", 5}}), tok},
		{"/c3/publish/poll", poll("e8", map[string]any{"telegram_poll_id": 7}), tok},
		{"/c3/publish/poll", poll("p-undeclared", map[string]any{"chat_id": "-100999"}), tok},
		{"/c3/publish/poll", "not json", tok},
		{"/c3/publish/poll", poll("", nil), tok},
		{"/c3/publish/poll", poll("e9", map[string]any{"question": strings.Repeat("é", 300), "options": []string{strings.Repeat("ö", 100), "b"}}), tok},
	}
	do := func(base, path, body, auth string) (int, any) {
		req, _ := http.NewRequest("POST", base+path, strings.NewReader(body))
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		var v any
		_ = json.Unmarshal(raw, &v)
		return resp.StatusCode, v
	}
	check := func(i int, path, body, auth string) (any, any) {
		ps, pr := do(pyBase, path, body, auth)
		gs, gr := do(goSrv.URL, path, body, auth)
		if ps != gs || !reflect.DeepEqual(pr, gr) {
			t.Errorf("call %d %s differs\n python: %d %s\n go:     %d %s", i, path, ps, js(pr), gs, js(gr))
		}
		return pr, gr
	}
	pyMark, goMark := len(pyFake.Transcript), len(goFake.Transcript)
	okPolls := 0
	var q1Post, q2Post string
	for i, c := range calls {
		_, gr := check(i, c.path, c.body, c.auth)
		if m, ok := gr.(map[string]any); ok && m["mirrored"] == true {
			okPolls++
			if m["poll_id"] == "q1" && q1Post == "" {
				q1Post = m["post_id"].(string)
			}
			if m["poll_id"] == "poll-two" {
				q2Post = m["post_id"].(string)
			}
		}
	}
	if q1Post == "" || q2Post == "" || okPolls < 5 {
		t.Fatalf("polls not mirrored: q1=%q q2=%q n=%d", q1Post, q2Post, okPolls)
	}
	votes := []call{
		{"/c3/poll/vote", vote("q1", q1Post, 0, "diego"), ""},
		{"/c3/poll/vote", vote("q1", q1Post, 2, "diego"), ""}, // single choice moves the vote
		{"/c3/poll/vote", vote("q1", q1Post, 2, "anna"), ""},  // second voter
		{"/c3/poll/vote", vote("q1", q1Post, 2, "anna"), ""},  // second press retracts
		{"/c3/poll/vote", vote("poll-two", q2Post, 0, "diego"), ""},
		{"/c3/poll/vote", vote("poll-two", q2Post, 1, "diego"), ""}, // multiple keeps both
		{"/c3/poll/vote", vote("poll-two", q2Post, 0, "diego"), ""}, // toggles 0 off
		{"/c3/poll/vote", strings.Replace(vote("q1", q1Post, 1, "diego"), sig("q1", 1), strings.Repeat("0", 32), 1), ""},
		{"/c3/poll/vote", vote("q1", q1Post, 7, "diego"), ""},
		{"/c3/poll/vote", vote("other", q1Post, 0, "diego"), ""},
		{"/c3/poll/vote", vote("q1", "no-such-post", 0, "diego"), ""},
		{"/c3/poll/vote", `{"context":{"poll_id":"q1"}}`, ""},
		{"/c3/poll/vote", "not json", ""},
		{"/c3/poll/vote", jb(map[string]any{"post_id": q1Post, "context": map[string]any{"poll_id": "q1", "option": 0, "sig": sig("q1", 0)}}), ""},
	}
	for i, c := range votes {
		check(100+i, c.path, c.body, c.auth)
	}
	// #2103: the relay answers 308 (the port-less hub name did). Neither implementation may follow it: the redirect target
	// sees no request and no bearer, and both report the 308 the same way.
	var pySink, goSink atomic.Int32
	pySinkSrv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { pySink.Add(1) }))
	goSinkSrv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { goSink.Add(1) }))
	defer pySinkSrv.Close()
	defer goSinkSrv.Close()
	pyRelay.mu.Lock()
	pyRelay.redirect = pySinkSrv.URL + "/moved"
	pyRelay.mu.Unlock()
	goRelay.mu.Lock()
	goRelay.redirect = goSinkSrv.URL + "/moved"
	goRelay.mu.Unlock()
	check(300, "/c3/poll/vote", vote("q1", q1Post, 0, "carl"), "")
	if pySink.Load() != 0 || goSink.Load() != 0 {
		t.Fatalf("a redirect was followed: python sink %d, go sink %d", pySink.Load(), goSink.Load())
	}
	pyRelay.mu.Lock()
	goRelay.mu.Lock()
	pyRelay.redirect, goRelay.redirect = "", ""
	pyRelay.mu.Unlock()
	goRelay.mu.Unlock()

	pyT, goT := norm(t, pyFake.Transcript[pyMark:]), norm(t, goFake.Transcript[goMark:])
	if !reflect.DeepEqual(pyT, goT) {
		t.Fatalf("Mattermost transcripts differ\n python: %s\n go:     %s", js(pyT), js(goT))
	}
	pyRelay.mu.Lock()
	goRelay.mu.Lock()
	if !reflect.DeepEqual(pyRelay.reqs, goRelay.reqs) {
		t.Fatalf("relay forwards differ\n python: %s\n go:     %s", js(pyRelay.reqs), js(goRelay.reqs))
	}
	if len(goRelay.reqs) != 8 {
		t.Fatalf("expected 8 forwarded votes (7 answered, 1 redirected), got %d: %s", len(goRelay.reqs), js(goRelay.reqs))
	}
	last := goRelay.reqs[2].(map[string]any)["body"].(map[string]any)
	if last["poll_id"] != "q1" || js(last["option_ids"]) != "[2]" || last["from"].(map[string]any)["username"] != "anna" {
		t.Errorf("third forwarded vote: %s", js(last))
	}
	if goRelay.reqs[0].(map[string]any)["auth"] != tok {
		t.Errorf("relay bearer: %v", goRelay.reqs[0])
	}
}
