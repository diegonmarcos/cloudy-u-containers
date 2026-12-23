//go:build parity

package parity

// #2243: the check list dialog, post, task buttons and "Add a task", Python original vs Go port: responses and the
// Mattermost transcript (dialog bodies, post props, patches). done_at is wall clock time, so it is blanked first.

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"mm-bridge/bridge"
	"mm-bridge/fakemm"
)

var doneAtRE = regexp.MustCompile(`"done_at":\s*[0-9.e+]+`)

func blankTimes(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(norm(t, v))
	if err != nil {
		t.Fatal(err)
	}
	return doneAtRE.ReplaceAllString(string(b), `"done_at":1`)
}

func TestParityCheckList(t *testing.T) {
	requirePython(t)
	pyFake, goFake := fakemm.New("established"), fakemm.New("established")
	defer pyFake.Close()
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

	gb := bridge.New(goConfig(goFake.URL))
	if err := gb.EnsureGroups(map[string]string{"Authorization": "Bearer tok-admin"}, "admin-id", "team-1"); err != nil {
		t.Fatal(err)
	}
	gb.SetAdmin(map[string]string{"Authorization": "Bearer tok-admin"})
	goSrv := httptest.NewServer(gb.SlashHandler())
	defer goSrv.Close()

	sig := func(parts ...string) string {
		m := hmac.New(sha256.New, []byte(publishToken))
		m.Write([]byte(strings.Join(append([]string{"checklist"}, parts...), ":")))
		return hex.EncodeToString(m.Sum(nil))[:32]
	}
	sum := sha1.Sum([]byte("trig-1"))
	cid := hex.EncodeToString(sum[:])[:16]
	jb := func(m map[string]any) string { b, _ := json.Marshal(m); return string(b) }
	step := func(name, path, body string) map[string]any {
		t.Helper()
		var got [2]string
		var status [2]int
		var goBody map[string]any
		for i, base := range []string{pyBase, goSrv.URL} {
			resp, err := http.Post(base+path, "application/x-www-form-urlencoded", strings.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			var v map[string]any
			_ = json.Unmarshal(raw, &v)
			status[i], got[i] = resp.StatusCode, blankTimes(t, v)
			goBody = v
		}
		if status[0] != status[1] || got[0] != got[1] {
			t.Errorf("%s differs\n python: %d %s\n go:     %d %s", name, status[0], got[0], status[1], got[1])
		}
		return goBody
	}
	pyMark, goMark := len(pyFake.Transcript), len(goFake.Transcript)
	step("command", "/c3", url.Values{"text": {"checklist Release"}, "channel_id": {"ch1"}, "user_id": {"u-ann"}, "trigger_id": {"trig-1"}}.Encode())
	submit := func(title, tasks, user, signature string) string {
		return jb(map[string]any{"callback_id": "c3_checklist_new", "user_id": user, "state": "ch1:" + cid + ":" + signature,
			"submission": map[string]any{"title": title, "tasks": tasks, "others_mark": true, "others_add": false}})
	}
	good := sig("new", "ch1", cid, "u-ann")
	step("no title", "/c3/checklist/submit", submit(" ", "a", "u-ann", good))
	step("no task", "/c3/checklist/submit", submit("Release", " ", "u-ann", good))
	step("too many", "/c3/checklist/submit", submit("Release", strings.Repeat("a\n", 31), "u-ann", good))
	step("forged", "/c3/checklist/submit", submit("Release", "a", "u-bob", good))
	step("create", "/c3/checklist/submit", submit("Release", "build\n\n ship ", "u-ann", good))
	id := goFake.LastPostID()
	if id == "" || pyFake.LastPostID() != id {
		t.Fatalf("no check list post was made: go %q python %q", id, pyFake.LastPostID())
	}
	press := func(user string, ctx map[string]any) string {
		return jb(map[string]any{"post_id": id, "user_name": user, "user_id": "u-" + user, "trigger_id": "trig-2", "context": ctx})
	}
	task := func(n int) map[string]any {
		return map[string]any{"cid": cid, "task": n, "sig": sig(cid, fmt.Sprint(n))}
	}
	add := map[string]any{"cid": cid, "sig": sig(cid, "add")}
	ticked := step("tick", "/c3/checklist/tick", press("bob", task(2)))
	if !strings.Contains(blankTimes(t, ticked), "\"done_by\":\"bob\"") {
		t.Fatalf("the tick is not stored: %v", ticked)
	}
	step("untick", "/c3/checklist/tick", press("ann", task(2)))
	step("add refused", "/c3/checklist/tick", press("bob", add))
	step("add dialog", "/c3/checklist/tick", press("ann", add))
	step("add", "/c3/checklist/submit", jb(map[string]any{"callback_id": "c3_checklist_add", "user_id": "u-ann",
		"state": id + ":" + cid + ":" + sig("add", id, cid, "u-ann"), "submission": map[string]any{"tasks": "announce"}}))
	step("unknown task", "/c3/checklist/tick", press("bob", task(9)))
	step("bad signature", "/c3/checklist/tick", press("bob", map[string]any{"cid": cid, "task": 1, "sig": strings.Repeat("0", 32)}))
	if py, g := blankTimes(t, pyFake.Transcript[pyMark:]), blankTimes(t, goFake.Transcript[goMark:]); !reflect.DeepEqual(py, g) {
		t.Fatalf("Mattermost transcripts differ\n python: %s\n go:     %s", py, g)
	}
}
