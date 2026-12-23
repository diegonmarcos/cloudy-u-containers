//go:build parity

// Package parity runs the ORIGINAL Python ntfy-bridge.py (via ref.py, unmodified) and the Go port against identical
// servers and requires identical behaviour: the full bootstrap request transcript against a stateful fake Mattermost
// (fresh and established scenarios), the /c3 slash handler and button callbacks over HTTP, the ntfy stream bridge,
// and the pure helpers.
//
// Run: PARITY_REQUIRE=1 go test -count=1 -tags parity -v -run TestParity ./parity/
// Needs python3 with: pip install requests websocket-client Pillow
package parity

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"mm-bridge/bridge"
	"mm-bridge/fakemm"
)

func requirePython(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("python3"); err != nil {
		if os.Getenv("PARITY_REQUIRE") == "1" {
			t.Fatal("python3 is required for the parity harness")
		}
		t.Skip("python3 not available")
	}
}

func py(t *testing.T, cmd string, req any) []byte {
	t.Helper()
	requirePython(t)
	in, _ := json.Marshal(req)
	c := exec.Command("python3", "ref.py", cmd, string(in))
	var out, errb bytes.Buffer
	c.Stdout, c.Stderr = &out, &errb
	if err := c.Run(); err != nil {
		t.Fatalf("ref.py %s: %v\n%s", cmd, err, errb.String())
	}
	return out.Bytes()
}

func norm(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

// declaredChatID is the c3-bot group's Telegram forum chat id, read from the one declaration (build.json#chat_groups).
func declaredChatID() string {
	var cg ChatGroupsDecl
	if err := json.Unmarshal([]byte(chatGroupsJSON()), &cg); err != nil || len(cg.Groups) == 0 || cg.Groups[0].Telegram.ChatID == "" {
		panic("chat_groups has no telegram chat id")
	}
	return cg.Groups[0].Telegram.ChatID
}

// ChatGroupsDecl is the slice of the declaration declaredChatID needs.
type ChatGroupsDecl struct {
	Groups []struct {
		Telegram struct {
			ChatID string `json:"chat_id"`
		} `json:"telegram"`
	} `json:"groups"`
}

// publishToken is a throwaway test value (the Bearer header is built from it so no token-shaped literal sits in the source).
const publishToken = "publish-token-not-secret"

// chatGroupsJSON is the real declaration (build.json#chat_groups), so the parity run covers what ships.
func chatGroupsJSON() string {
	raw, err := os.ReadFile("../../../../user-comm_chat-mattermost/build.json")
	if err != nil {
		panic(err)
	}
	var bj struct {
		ChatGroups json.RawMessage `json:"chat_groups"`
	}
	if err := json.Unmarshal(raw, &bj); err != nil || len(bj.ChatGroups) == 0 {
		panic("build.json has no chat_groups")
	}
	return string(bj.ChatGroups)
}

func envFor(mm string) map[string]string {
	return map[string]string{
		"MM_CHAT_GROUPS": chatGroupsJSON(), "C3_PUBLISH_TOKEN": publishToken,
		"NTFY_URL": "http://ntfy.invalid", "TOPICS": "health_mesh,dev_commits,Sec Audit!,new_topic", "MM_URL": mm,
		"MM_ADMIN_EMAIL": "admin@example.org", "MM_ADMIN_USERNAME": "admin", "MM_ADMIN_PASSWORD": "pw-not-secret",
		"C3_API_URL": "http://c3.invalid", "C3_PORT": "8887", "C3_ACTION_URL": "http://bots:8887/c3/action", "C3_SLASH_URL": "http://bots:8887/c3",
		"MM_SIDEBAR_CATEGORIES":  `{"ntfy": "NTFY", "agents": "AGENTS", "default_channels": "Projects"}`,
		"MM_CLAUDE_PASSWORD":     "claude-pw-not-secret",
		"MM_AGENTS_LLM_BACKENDS": `[{"name": "claude-superset", "url": "http://x"}]`,
	}
}

func goConfig(mm string) *bridge.Config {
	for k, v := range envFor(mm) {
		os.Setenv(k, v)
	}
	cfg, err := bridge.ConfigFromEnv()
	if err != nil {
		panic(err)
	}
	return cfg
}

func TestParityBootstrapTranscript(t *testing.T) {
	requirePython(t)
	for _, scenario := range []string{"fresh", "established"} {
		t.Run(scenario, func(t *testing.T) {
			fake := fakemm.New(scenario)
			defer fake.Close()

			py(t, "bootstrap", map[string]any{"env": envFor(fake.URL)})
			want := norm(t, fake.Transcript).([]any)

			fake.Reset()
			b := bridge.New(goConfig(fake.URL))
			b.Sleep = func(_ time.Duration) {}
			if _, err := b.Bootstrap(nil); err != nil {
				t.Fatal(err)
			}
			got := norm(t, fake.Transcript).([]any)

			if len(want) != len(got) {
				t.Errorf("transcript length: python %d, go %d", len(want), len(got))
			}
			for i := 0; i < len(want) && i < len(got); i++ {
				if !reflect.DeepEqual(want[i], got[i]) {
					t.Fatalf("request %d differs\n python: %s\n go:     %s", i, js(want[i]), js(got[i]))
				}
			}
			if len(want) < 25 {
				t.Fatalf("transcript too short to prove anything: %d requests", len(want))
			}
			t.Logf("%s: %d requests identical", scenario, len(want))
		})
	}
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

func TestParityPureHelpers(t *testing.T) {
	topics := []string{"health_mesh", "Sec Audit!", "  ÄÖ weird  ", "---", "", strings.Repeat("a", 80), "a--b__c", "dev/commits"}
	msgs := []map[string]any{
		{}, {"title": "T", "message": "M", "priority": 4, "tags": []any{"a", "b"}}, {"message": "only body", "priority": 3},
		{"title": "x", "tags": []any{}}, {"priority": 5}, {"title": "", "message": "", "tags": []any{"t"}},
	}
	want := map[string][]any{}
	_ = json.Unmarshal(py(t, "funcs", map[string]any{"env": envFor("http://mm.invalid"), "topics": topics, "messages": msgs}), &want)
	var gotSan, gotFmt []any
	for _, tp := range topics {
		gotSan = append(gotSan, bridge.SanitizeChannel(tp))
	}
	for _, m := range msgs {
		nm := norm(t, m).(map[string]any)
		gotFmt = append(gotFmt, bridge.FormatMessage(nm))
	}
	if !reflect.DeepEqual(want["sanitize"], norm(t, gotSan)) {
		t.Fatalf("sanitize\n python %v\n go     %v", want["sanitize"], gotSan)
	}
	if !reflect.DeepEqual(want["format"], norm(t, gotFmt)) {
		t.Fatalf("format\n python %v\n go     %v", want["format"], gotFmt)
	}
}

// fakeC3 is a deterministic C3 API for both implementations.
func fakeC3() *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/health/tier1":
			fmt.Fprint(w, `[{"alias":"oci-apps","reachable":true},{"vm":"gcp-proxy","reachable":false},{"alias":"oci-mail","reachable":true}]`)
		case r.URL.Path == "/health/tier3":
			fmt.Fprint(w, `{"results":[{"alias":"oci-apps","reachable":true,"resources":{"memoryUsed":3.5,"memoryTotal":24,"diskPercent":"41%"},"containers":[1,2,3]},{"vm":"gcp-proxy","reachable":false,"resources":"n/a","containers":null},{"alias":"x","resources":{"memoryUsed":"?"}}]}`)
		case r.URL.Path == "/health/deployed/oci-apps":
			fmt.Fprint(w, `[{"vm":"oci-apps","alias":"a","containers":[{"name":"ntfy","status":"Up 3 days"},{"name":"caddy","state":"running"},{"status":"?"}]}]`)
		case r.URL.Path == "/health/deployed/flat":
			fmt.Fprint(w, `[{"name":"c1","status":"up"},{"name":"c2","state":"exited"}]`)
		case r.URL.Path == "/health/deployed/empty":
			fmt.Fprint(w, `[]`)
		case r.URL.Path == "/health/deployed/boom":
			http.Error(w, "boom", 500)
		case strings.HasSuffix(r.URL.Path, "/start"), strings.HasSuffix(r.URL.Path, "/stop"), strings.HasSuffix(r.URL.Path, "/reset"), strings.HasSuffix(r.URL.Path, "/restart"):
			if strings.Contains(r.URL.Path, "bad") {
				http.Error(w, "nope", 404)
				return
			}
			fmt.Fprint(w, `{"ok":true}`)
		default:
			http.Error(w, "missing", 404)
		}
	}))
}

func TestParityC3Slash(t *testing.T) {
	requirePython(t)
	c3 := fakeC3()
	defer c3.Close()
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	cfg, _ := json.Marshal(map[string]any{"env": envFor("http://mm.invalid"), "port": port, "c3": c3.URL, "token": ""})
	cmd := exec.Command("python3", "ref.py", "c3-serve", string(cfg))
	stdout, _ := cmd.StdoutPipe()
	var errb bytes.Buffer
	cmd.Stderr = &errb
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || strings.TrimSpace(line) != "ready" {
		t.Fatalf("python handler did not start: %q %v %s", line, err, errb.String())
	}
	pyBase := fmt.Sprintf("http://127.0.0.1:%d", port)

	os.Setenv("C3_API_URL", c3.URL)
	gcfg := goConfig("http://mm.invalid")
	gcfg.C3APIURL = c3.URL
	gb := bridge.New(gcfg)
	goSrv := httptest.NewServer(gb.SlashHandler())
	defer goSrv.Close()

	form := func(text string) (string, string) { return "/c3", "text=" + url.QueryEscape(text) + "&channel_id=ch1" }
	act := func(cmd string) (string, string) {
		b, _ := json.Marshal(map[string]any{"context": map[string]any{"command": cmd}})
		return "/c3/action", string(b)
	}
	type call struct{ path, body string }
	var calls []call
	for _, text := range []string{"status", "vms", "help", "", "wake oci-apps", "sleep oci-apps", "reset oci-apps", "wake bad", "ps oci-apps", "ps flat", "ps empty", "ps boom", "ps",
		"start oci-apps ntfy", "stop oci-apps ntfy", "restart oci-apps ntfy", "restart oci-apps bad", "start oci-apps", "WAKE oci-apps", "gpu", "models", "nonsense words"} {
		p, b := form(text)
		calls = append(calls, call{p, b})
		p, b = act(text)
		calls = append(calls, call{p, b})
	}
	calls = append(calls, call{"/c3", "text="}, call{"/c3", ""}, call{"/c3/action", "not json"}, call{"/c3/action", `{"context":{}}`}, call{"/other", "text=status"})
	post := func(base string, c call) (int, string, string) {
		resp, err := http.Post(base+c.path, "application/x-www-form-urlencoded", strings.NewReader(c.body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, resp.Header.Get("Content-Type"), string(b)
	}
	for _, c := range calls {
		wc, wt, wb := post(pyBase, c)
		gc, gt, gbody := post(goSrv.URL, c)
		if wc != gc || wt != gt || wb != gbody {
			t.Errorf("POST %s %q differs\n python: %d %q %s\n go:     %d %q %s", c.path, c.body, wc, wt, wb, gc, gt, gbody)
		}
	}
	t.Logf("%d slash/action calls identical", len(calls))
}

func TestParityNtfyStream(t *testing.T) {
	requirePython(t)
	var mu sync.Mutex
	var posts []any
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var v any
		_ = json.Unmarshal(b, &v)
		mu.Lock()
		posts = append(posts, v)
		mu.Unlock()
		w.WriteHeader(200)
	}))
	defer hook.Close()
	stream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"event":"open","topic":"x"}`+"\n")
		fmt.Fprint(w, `{"event":"message","topic":"health_mesh","title":"Down","message":"mesh is down","priority":5,"tags":["warning","mesh"]}`+"\n")
		fmt.Fprint(w, "\n")
		fmt.Fprint(w, "this is not json\n")
		fmt.Fprint(w, `{"event":"keepalive"}`+"\n")
		fmt.Fprint(w, `{"event":"message","topic":"Sec Audit!","message":"login from new host"}`+"\n")
		fmt.Fprint(w, `{"event":"message","message":"no topic"}`+"\n")
		fmt.Fprint(w, `{"event":"message","topic":"dev_commits","title":"push","message":"abc123","tags":[]}`)
	}))
	defer stream.Close()

	topics := "health_mesh,Sec Audit!,dev_commits"
	py(t, "bridge", map[string]any{"env": envFor("http://mm.invalid"), "ntfy": stream.URL, "topics": topics, "webhook": hook.URL + "/hooks/abc"})
	want := append([]any{}, posts...)
	posts = nil

	cfg := goConfig("http://mm.invalid")
	cfg.NtfyURL, cfg.Topics = stream.URL, topics
	if err := bridge.New(cfg).SubscribeAndBridge(hook.URL + "/hooks/abc"); err != nil {
		t.Fatal(err)
	}
	if len(want) < 4 {
		t.Fatalf("python posted only %d messages", len(want))
	}
	if !reflect.DeepEqual(want, norm(t, posts)) {
		t.Fatalf("webhook posts differ\n python: %s\n go:     %s", js(want), js(posts))
	}
}

func TestParityMutationIsDetected(t *testing.T) {
	a := []any{map[string]any{"method": "POST", "path": "/api/v4/channels", "body": map[string]any{"name": "x"}}}
	b := []any{map[string]any{"method": "POST", "path": "/api/v4/channels", "body": map[string]any{"name": "y"}}}
	if reflect.DeepEqual(a, b) {
		t.Fatal("a changed request body must not compare equal")
	}
	if !reflect.DeepEqual(a, norm(t, a)) {
		t.Fatal("round trip must be stable")
	}
}

func TestParityEnsureGroups(t *testing.T) {
	requirePython(t)
	fake := fakemm.New("established")
	defer fake.Close()
	req := map[string]any{"env": envFor(fake.URL), "user_id": "admin-id", "team_id": "team-1", "runs": 1}

	py(t, "groups", req)
	pyRun1 := norm(t, fake.Transcript).([]any)
	pyChan := map[string]any{}
	for _, n := range []string{"c3-bot-3-summary", "c3-bot-4-running", "c3-bot-1-approvals", "c3-bot--summary", "town-square", "off-topic"} {
		pyChan[n] = fake.Channel(n)
	}
	n1 := len(fake.Transcript)
	py(t, "groups", req)
	pyRun2 := norm(t, fake.Transcript[n1:]).([]any)

	fake.Reset()
	b := bridge.New(goConfig(fake.URL))
	if err := b.EnsureGroups(map[string]string{"Authorization": "Bearer tok-admin"}, "admin-id", "team-1"); err != nil {
		t.Fatal(err)
	}
	goRun1 := norm(t, fake.Transcript).([]any)
	goChan := map[string]any{}
	for _, n := range []string{"c3-bot-3-summary", "c3-bot-4-running", "c3-bot-1-approvals", "c3-bot--summary", "town-square", "off-topic"} {
		goChan[n] = fake.Channel(n)
	}
	m1 := len(fake.Transcript)
	if err := b.EnsureGroups(map[string]string{"Authorization": "Bearer tok-admin"}, "admin-id", "team-1"); err != nil {
		t.Fatal(err)
	}
	goRun2 := norm(t, fake.Transcript[m1:]).([]any)

	if !reflect.DeepEqual(pyRun1, goRun1) {
		t.Fatalf("first run differs\n python: %s\n go:     %s", js(pyRun1), js(goRun1))
	}
	if !reflect.DeepEqual(pyRun2, goRun2) {
		t.Fatalf("second run differs\n python: %s\n go:     %s", js(pyRun2), js(goRun2))
	}
	if !reflect.DeepEqual(norm(t, pyChan), norm(t, goChan)) {
		t.Fatalf("channel state differs\n python: %s\n go:     %s", js(pyChan), js(goChan))
	}
	writes := func(run []any) (n int) {
		for _, e := range run {
			if e.(map[string]any)["method"] != "GET" {
				n++
			}
		}
		return
	}
	if writes(goRun1) < 10 {
		t.Fatalf("first run must create/mark/add/sync, made %d writes", writes(goRun1))
	}
	if w := writes(goRun2); w != 0 {
		t.Fatalf("second run must make zero writes, made %d: %s", w, js(goRun2))
	}
	// #2163 the General group is gone from chat_groups (town-square and off-topic are hidden by mm-provision.py): the bridge marks neither of them; the hand written marker of a topic is replaced
	want := map[string]string{
		"c3-bot-3-summary":   "hand written\ncloud-chat-group:" + `{"v":1,"g":"c3-bot","gn":"C3-BOT","t":"summary","l":"Summary","o":3,"i":"#","pin":false,"gen":true,"ca":false}`,
		"c3-bot-1-approvals": "Safeguard approvals the owner must give\ncloud-chat-group:" + `{"v":1,"g":"c3-bot","gn":"C3-BOT","t":"approvals","l":"Approvals","o":1,"i":"🛡","pin":false,"gen":false,"ca":false}`,
	}
	for n, p := range want {
		if got := goChan[n].(map[string]any)["purpose"]; got != p {
			t.Errorf("%s purpose = %q, want %q", n, got, p)
		}
	}
	// #2215 the former c3-bot--summary is renamed IN PLACE: same channel id, the declared display name, the old name gone
	if sum := goChan["c3-bot-3-summary"].(map[string]any); sum["id"] != "ch-sum" || sum["display_name"] != "C3-Bot: 3-Summary" {
		t.Errorf("c3-bot--summary was not renamed in place: %s", js(sum))
	}
	if goChan["c3-bot--summary"] != nil && len(goChan["c3-bot--summary"].(map[string]any)) > 0 {
		t.Errorf("the former name c3-bot--summary still exists: %s", js(goChan["c3-bot--summary"]))
	}
	if appr := goChan["c3-bot-1-approvals"].(map[string]any); appr["display_name"] != "C3-Bot: 1-Approvals" {
		t.Errorf("a new topic channel carries its declared display name: %s", js(appr))
	}
	for _, e := range goRun1 {
		m := e.(map[string]any)
		if p, _ := m["path"].(string); strings.Contains(p, "/channels/ch-town/members") || strings.Contains(p, "/channels/ch-off/members") {
			t.Errorf("a catch_all channel membership was touched: %s", js(e))
		}
	}
}

func TestParityGroupMarkerAndPurpose(t *testing.T) {
	requirePython(t)
	purposes := []string{"", "plain", "a\nb", "old\ncloud-chat-group:{\"v\":0}", "cloud-chat-group:{\"v\":0}", "  padded  "}
	var raw []any
	_ = json.Unmarshal(py(t, "marker", map[string]any{"env": envFor("http://mm.invalid"), "purposes": purposes}), &raw)
	var got []any
	cfg := goConfig("http://mm.invalid")
	for _, g := range cfg.ChatGroups.Groups {
		for _, tp := range g.Topics {
			got = append(got, []any{bridge.TopicName(g, tp), bridge.GroupMarker(g, tp)})
		}
	}
	var gp []any
	for _, p := range purposes {
		for _, d := range []string{"", "declared one-liner"} {
			gp = append(gp, bridge.PurposeWithMarker(p, "cloud-chat-group:{}", d))
		}
	}
	got = append(got, []any{"purpose", gp})
	if !reflect.DeepEqual(raw, norm(t, got)) {
		t.Fatalf("marker/purpose differ\n python: %s\n go:     %s", js(raw), js(got))
	}
}

func TestParityPublish(t *testing.T) {
	requirePython(t)
	pyFake := fakemm.New("established")
	defer pyFake.Close()
	goFake := fakemm.New("established")
	defer goFake.Close()
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	cfg, _ := json.Marshal(map[string]any{"env": envFor(pyFake.URL), "port": port, "user_id": "admin-id", "team_id": "team-1"})
	cmd := exec.Command("python3", "ref.py", "publish-serve", string(cfg))
	stdout, _ := cmd.StdoutPipe()
	var errb bytes.Buffer
	cmd.Stderr = &errb
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	rd := bufio.NewReader(stdout)
	for { // the bridge logs to stdout before the ready line
		line, err := rd.ReadString('\n')
		if err != nil {
			t.Fatalf("python publish server did not start: %q %v %s", line, err, errb.String())
		}
		if strings.TrimSpace(line) == "ready" {
			break
		}
	}
	go io.Copy(io.Discard, rd) // keep the pipe drained
	pyBase := fmt.Sprintf("http://127.0.0.1:%d", port)

	gb := bridge.New(goConfig(goFake.URL))
	if err := gb.EnsureGroups(map[string]string{"Authorization": "Bearer tok-admin"}, "admin-id", "team-1"); err != nil {
		t.Fatal(err)
	}
	gb.ForgetGroupChannels()
	gb.SetPublisher("tok-bot", "team-1")
	goSrv := httptest.NewServer(gb.SlashHandler())
	defer goSrv.Close()

	chat := declaredChatID()
	tok := "Bearer " + publishToken
	jsonBody := func(m map[string]any) string { b, _ := json.Marshal(m); return string(b) }
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	type call struct {
		path, body, auth, caption string
	}
	calls := []call{
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p1", "chat_id": chat, "thread_id": 6, "text": "running now"}), "", ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p1", "chat_id": chat, "thread_id": 6, "text": "running now"}), "Bearer wrong", ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p1", "chat_id": chat, "thread_id": 6, "text": "running now"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p1", "chat_id": chat, "thread_id": 6, "text": "running now"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p2", "chat_id": json.Number(chat), "thread_id": nil, "text": "summary ⚡ ünï"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p3", "chat_id": chat, "thread_id": 99, "text": "unknown thread"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p4", "chat_id": chat, "thread_id": "5", "text": "questions"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p5", "chat_id": chat, "thread_id": 2, "text": "waiting"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p6", "chat_id": "-100999", "thread_id": 2, "text": "not declared"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p7", "chat_id": chat, "thread_id": 7, "text": strings.Repeat("x", 16500)}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "d1", "chat_id": "6431508617", "text": "owner dm"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "d1", "chat_id": 6431508617, "text": "owner dm"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "d2", "chat_id": 6431508617, "thread_id": 6, "text": "owner dm again"}), tok, ""},
		{"/c3/publish/file?publish_id=df1&chat_id=6431508617&filename=r.txt", "dm file", tok, b64("dm caption")},
		{"/c3/publish", "not json", tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p8", "chat_id": chat}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "p8", "chat_id": chat, "text": "   "}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": "", "chat_id": chat, "text": "x"}), tok, ""},
		{"/c3/publish", jsonBody(map[string]any{"publish_id": 7, "chat_id": chat, "text": "x"}), tok, ""},
		{"/c3/publish/file?publish_id=f1&chat_id=" + chat + "&thread_id=7&filename=" + url.QueryEscape("my report (1).txt"), "file bytes \x00\x01", tok, b64("the caption ✓")},
		{"/c3/publish/file?publish_id=f1&chat_id=" + chat + "&thread_id=7&filename=x.txt", "file bytes", tok, b64("dup")},
		{"/c3/publish/file?publish_id=f2&chat_id=" + chat + "&filename=" + url.QueryEscape("../../etc/passwd"), "data", tok, ""},
		{"/c3/publish/file?publish_id=f3&chat_id=" + chat + "&thread_id=6&filename=a.txt", "data", tok, "!!!not base64"},
		{"/c3/publish/file?publish_id=f4&chat_id=" + chat + "&thread_id=6&filename=a.txt", "", tok, b64("empty")},
		{"/c3/publish/file?publish_id=f5&chat_id=-100999&thread_id=6&filename=a.txt", "data", tok, b64("nope")},
	}
	type res struct {
		Status int
		Body   any
	}
	do := func(base string, c call) res {
		req, _ := http.NewRequest("POST", base+c.path, strings.NewReader(c.body))
		if c.auth != "" {
			req.Header.Set("Authorization", c.auth)
		}
		if strings.HasPrefix(c.path, "/c3/publish/file") {
			req.Header.Set("X-C3-Caption-B64", c.caption)
			req.Header.Set("Content-Type", "application/x-weird")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		var v any
		_ = json.Unmarshal(raw, &v)
		return res{resp.StatusCode, v}
	}
	pyMark, goMark := len(pyFake.Transcript), len(goFake.Transcript)
	mirrored, dup := 0, 0
	for i, c := range calls {
		pr, gr := do(pyBase, c), do(goSrv.URL, c)
		if !reflect.DeepEqual(pr, gr) {
			t.Errorf("call %d %s differs\n python: %d %s\n go:     %d %s", i, c.path, pr.Status, js(pr.Body), gr.Status, js(gr.Body))
		}
		if m, ok := gr.Body.(map[string]any); ok {
			if m["mirrored"] == true {
				mirrored++
			}
			if m["duplicate"] == true {
				dup++
			}
		}
	}
	pyT, goT := norm(t, pyFake.Transcript[pyMark:]), norm(t, goFake.Transcript[goMark:])
	if !reflect.DeepEqual(pyT, goT) {
		t.Fatalf("Mattermost transcripts differ\n python: %s\n go:     %s", js(pyT), js(goT))
	}
	if mirrored < 12 || dup != 3 {
		t.Fatalf("expected at least 12 mirrored and exactly 3 duplicates, got %d and %d", mirrored, dup)
	}
	// the routed channels, the post author header and the dedupe props
	tr := goT.([]any)
	var posts []map[string]any
	for _, e := range tr {
		if m := e.(map[string]any); m["method"] == "POST" && m["path"] == "/api/v4/posts" {
			if m["auth"] != "Bearer tok-bot" {
				t.Errorf("post not made as c3-bot: %s", js(m))
			}
			posts = append(posts, m["body"].(map[string]any))
		}
	}
	if len(posts) != mirrored-dup {
		t.Fatalf("%d posts for %d distinct mirrored publishes", len(posts), mirrored-dup)
	}
	directs, dmPosts := 0, 0
	for _, e := range tr {
		if m := e.(map[string]any); m["method"] == "POST" && m["path"] == "/api/v4/channels/direct" {
			directs++
			if js(m["body"]) != `["bot-c3","admin-id"]` {
				t.Errorf("direct channel members: %s", js(m["body"]))
			}
		}
	}
	for _, p := range posts {
		if p["channel_id"] == "dm-bot-c3-admin-id" {
			dmPosts++
		}
	}
	if directs != 1 || dmPosts != 3 {
		t.Errorf("the owner DM channel is created once (%d) and gets the 3 DM posts (%d)", directs, dmPosts)
	}
	for _, p := range posts {
		if props, _ := p["props"].(map[string]any); props == nil || props["c3_publish_id"] == "" {
			t.Errorf("post without props.c3_publish_id: %s", js(p))
		}
		if pp, _ := p["pending_post_id"].(string); len(pp) != 26 {
			t.Errorf("pending_post_id must be 26 chars: %q", pp)
		}
	}
}

func TestPublishLRUBound(t *testing.T) {
	fake := fakemm.New("established")
	defer fake.Close()
	b := bridge.New(goConfig(fake.URL))
	if err := b.EnsureGroups(map[string]string{"Authorization": "Bearer tok-admin"}, "admin-id", "team-1"); err != nil {
		t.Fatal(err)
	}
	b.SetPublisher("tok-bot", "team-1")
	h := http.Header{"Authorization": []string{"Bearer " + publishToken}}
	pub := func(id string) map[string]any {
		body, _ := json.Marshal(map[string]any{"publish_id": id, "chat_id": declaredChatID(), "thread_id": 6, "text": "x"})
		st, out := b.HandlePublish("/c3/publish", h, body)
		if st != 200 {
			t.Fatalf("publish %s: %d %v", id, st, out)
		}
		return out
	}
	for i := 0; i < 2001; i++ {
		pub(fmt.Sprintf("id-%d", i))
	}
	if pub("id-1999")["duplicate"] != true {
		t.Fatal("a recent id must still dedupe")
	}
	if pub("id-0")["duplicate"] == true {
		t.Fatal("the oldest id must have been evicted from the 2000 entry LRU")
	}
}
