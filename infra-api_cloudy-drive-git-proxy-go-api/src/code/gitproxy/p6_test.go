package gitproxy

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"
)

// P6 (#2140): the Go twin of the Node tester's section H and its live P6 block.

func TestP6Unit(t *testing.T) {
	run, _ := json.Marshal(ProjectRun(raw(`{"id":9,"run_number":3,"run_attempt":2,"workflow_id":5,"name":"ship","head_sha":"abc","head_branch":"main","event":"push","status":"completed","conclusion":"success","created_at":"c","run_started_at":"s","updated_at":"u","html_url":"h","path":"p","smuggled":1}`)))
	want := `{"name":"ship","status":"completed","conclusion":"success","created_at":"c","html_url":"h","path":"p","id":9,"run_number":3,"run_attempt":2,"workflow_id":5,"head_sha":"abc","head_branch":"main","event":"push","started_at":"s","updated_at":"u","completed_at":"u"}`
	if string(run) != want {
		t.Errorf("ProjectRun keeps every earlier field and adds the new ones:\n got %s\nwant %s", run, want)
	}
	if r, _ := json.Marshal(ProjectRun(raw(`{"status":"in_progress","updated_at":"u"}`))); strings.Contains(string(r), "completed_at") {
		t.Errorf("no completed_at while a run is not completed: %s", r)
	}
	for _, s := range []string{"completed", "success", "failure", "in_progress", "queued"} {
		if !ValidStatus(s) {
			t.Errorf("status %s must be accepted", s)
		}
	}
	for _, s := range []string{"", "x", "success;rm", "COMPLETED"} {
		if ValidStatus(s) {
			t.Errorf("status %q must be refused", s)
		}
	}
	for _, w := range []string{"ship.yml", "build-x.yaml", "123"} {
		if !ValidWorkflow(w) {
			t.Errorf("workflow %s must be accepted", w)
		}
	}
	for _, w := range []string{"../ship.yml", "ship", "a/b.yml", "-x.yml", "1234567890123456", ""} {
		if ValidWorkflow(w) {
			t.Errorf("workflow %q must be refused", w)
		}
	}
	for raw, want := range map[string]int{"": 1, "3": 3} {
		if p, ok := ParsePage(raw); !ok || p != want {
			t.Errorf("ParsePage(%q) = %d,%v", raw, p, ok)
		}
	}
	for _, raw := range []string{"0", "x", "1001", "-1"} {
		if _, ok := ParsePage(raw); ok {
			t.Errorf("ParsePage(%q) must be refused", raw)
		}
	}
	if !ValidNumericID("4242") || ValidNumericID("") || ValidNumericID("12a") || ValidNumericID("1234567890123456") {
		t.Error("ValidNumericID")
	}
	for _, g := range []string{"", "src", "src/a.kt", "a/b/", "docs/x y.md"} {
		if !ValidPath(g) {
			t.Errorf("path %q must be accepted", g)
		}
	}
	for _, b := range []string{"/x", "../x", "a/../b", "a//b", "./a", "a/./b", `a\b`, "a?b", "a#b", "a\x00b", strings.Repeat("x", 1025)} {
		if ValidPath(b) {
			t.Errorf("path %q must be refused", b)
		}
	}
	if RunsFilteredURL("https://x", "o", "r", RunsFilter{PerPage: 10, Page: 2}) != "https://x/repos/o/r/actions/runs?per_page=10&page=2" ||
		RunsFilteredURL("https://x", "o", "r", RunsFilter{Workflow: "ship.yml", Branch: "main", Status: "failure", PerPage: 5, Page: 1}) !=
			"https://x/repos/o/r/actions/workflows/ship.yml/runs?per_page=5&page=1&branch=main&status=failure" {
		t.Error("filtered runs URLs")
	}
	if JobsURL("https://x", "o", "r", "42") != "https://x/repos/o/r/actions/runs/42/jobs?per_page=100" ||
		JobLogsURL("https://x", "o", "r", "7") != "https://x/repos/o/r/actions/jobs/7/logs" ||
		TreeURL("https://x", "o", "r", "main", true) != "https://x/repos/o/r/git/trees/main?recursive=1" ||
		TreeURL("https://x", "o", "r", "HEAD", false) != "https://x/repos/o/r/git/trees/HEAD" ||
		ContentsURL("https://x", "o", "r", "a b/c.md", "main") != "https://x/repos/o/r/contents/a%20b/c.md?ref=main" ||
		ContentsURL("https://x", "o", "r", "", "") != "https://x/repos/o/r/contents" {
		t.Error("jobs / log / tree / contents URLs")
	}
	j, _ := json.Marshal(ProjectJob(raw(`{"id":1,"run_id":2,"name":"build","status":"completed","conclusion":"failure","started_at":"s","completed_at":"e","steps":[{"name":"x","number":1,"conclusion":"success","smuggled":1}],"smuggled":1}`)))
	if string(j) != `{"id":1,"run_id":2,"name":"build","status":"completed","conclusion":"failure","started_at":"s","completed_at":"e","steps":[{"name":"x","conclusion":"success","number":1}]}` {
		t.Errorf("ProjectJob: %s", j)
	}
	if j, _ := json.Marshal(ProjectJob(raw(`{"id":1,"steps":[]}`))); !strings.Contains(string(j), `"steps":[]`) {
		t.Errorf("an empty steps array stays []: %s", j)
	}
	if j, _ := json.Marshal(ProjectJob(raw(`{"id":1}`))); strings.Contains(string(j), "steps") {
		t.Errorf("no steps array upstream means no steps field: %s", j)
	}
	if c, _ := json.Marshal(ProjectContent(raw(`{"type":"file","download_url":"https://raw/x?token=T","content":"QQ==","encoding":"base64"}`))); strings.Contains(string(c), "download_url") || !strings.Contains(string(c), `"content":"QQ=="`) {
		t.Errorf("ProjectContent drops download_url: %s", c)
	}
	if string(TailBytes([]byte("abcdef"), 3)) != "def" || string(TailBytes([]byte(strings.Repeat("é", 4)), 3)) != "é" || string(TailBytes([]byte("ab"), 9)) != "ab" {
		t.Error("TailBytes keeps the last bytes, on a character boundary")
	}
	if got := RedactSecrets("a "+fake+" b "+fake, []string{fake}); got != "a [redacted] b [redacted]" {
		t.Errorf("redaction of logs: %s", got)
	}
}

func TestP6RuntimeRefusals(t *testing.T) {
	var doc map[string]any
	_ = json.Unmarshal(runtimeJSON, &doc)
	for _, bad := range []any{nil, float64(10), 1.5, float64(99999999999)} {
		var d map[string]any
		b, _ := json.Marshal(doc)
		_ = json.Unmarshal(b, &d)
		feeds := d["feeds"].(map[string]any)
		if bad == nil {
			delete(feeds, "max_log_bytes")
		} else {
			feeds["max_log_bytes"] = bad
		}
		out, _ := json.Marshal(d)
		if _, err := LoadRuntime(out); err == nil {
			t.Errorf("LoadRuntime must refuse max_log_bytes %v", bad)
		}
	}
	for _, p := range []string{"/git/repos/:owner/:repo/runs/:run_id/jobs", "/git/repos/:owner/:repo/jobs/:job_id/logs", "/git/repos/:owner/:repo/tree", "/git/repos/:owner/:repo/contents"} {
		rt, _ := RuntimeBlock()
		found := false
		for _, e := range rt.Endpoints {
			if e.Path == p && e.Method == "GET" && e.Auth == "mesh" {
				found = true
			}
		}
		if !found {
			t.Errorf("%s must be declared GET, mesh (read-only)", p)
		}
	}
}

func TestLiveP6(t *testing.T) {
	l := newLive(t, "")
	hits := func(p string) int { return l.f.Snapshot()["hits"].(map[string]int)[p] }
	get := func(p string) (int, string) { st, b, _ := l.mkReq(p, l.good); return st, b }
	const cti = "/repos/diegonmarcos/cloudy-t-infra"

	// run fields
	st, b := get(cti + "/runs")
	for _, w := range []string{`"id":4242`, `"run_attempt":2`, `"head_sha":"` + strings.Repeat("f", 40) + `"`, `"event":"push"`, `"started_at":"2026-09-29T00:00:05Z"`, `"completed_at":"2026-09-29T00:09:00Z"`, `"conclusion":"success"`, `"path":".github/workflows/ship.yml"`} {
		if st != 200 || !strings.Contains(b, w) {
			t.Errorf("runs must carry %s: %d %s", w, st, b)
		}
	}
	// filters
	q := cti + "/runs?workflow=ship.yml&branch=main&status=failure&per_page=1&page=2"
	st, b = get(q)
	if st != 200 || strings.Count(b, `"head_sha":`) != 2 || !strings.Contains(b, `"id":5001`) || strings.Contains(b, "smuggled") || !strings.Contains(b, `"conclusion":null`) || strings.Contains(b, "completed_at") {
		t.Errorf("filtered runs: %d %s", st, b)
	}
	get(q)
	if hits(cti+"/actions/workflows/ship.yml/runs") != 1 {
		t.Error("the same filtered query must be served from CACHE")
	}
	get(cti + "/runs?workflow=ship.yml")
	if hits(cti+"/actions/workflows/ship.yml/runs") != 2 {
		t.Error("a different filter set is its own cache entry")
	}
	before := hits(cti + "/actions/runs")
	get(cti + "/runs?status=success")
	get(cti + "/runs?per_page=1")
	if hits(cti+"/actions/runs") != before+1 {
		t.Errorf("a status filter dials once; an unfiltered per_page request is still the shared entry (%d -> %d)", before, hits(cti+"/actions/runs"))
	}
	for qs, c := range map[string]string{"workflow=..%2Fx.yml": "bad_workflow", "workflow=ship": "bad_workflow", "branch=..%2Fx": "bad_branch", "status=nope": "bad_status", "page=0": "bad_page", "page=abc": "bad_page"} {
		if st, b := get(cti + "/runs?" + qs); st != 400 || code(b) != c {
			t.Errorf("runs?%s: %d %s", qs, st, b)
		}
	}
	if st, _ := get("/repos/torvalds/linux/runs?workflow=ship.yml"); st != 403 || hits("/repos/torvalds/linux/actions/workflows/ship.yml/runs") != 0 {
		t.Error("filtered runs of an undeclared repo is 403 and dials nothing")
	}

	// jobs
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if st, b := get(cti + "/runs/4242/jobs"); st != 200 || !strings.Contains(b, `"run_id":4242`) || !strings.Contains(b, `"total_count":2`) || !strings.Contains(b, `"name":"build","status":"completed","conclusion":"success","started_at":"2026-09-29T00:00:06Z","completed_at":"2026-09-29T00:05:00Z"`) || !strings.Contains(b, `"steps":[{"name":"checkout"`) || strings.Contains(b, "smuggled") {
				t.Errorf("jobs: %d %s", st, b)
			}
		}()
	}
	wg.Wait()
	if hits(cti+"/actions/runs/4242/jobs") != 1 {
		t.Errorf("three concurrent jobs requests must share ONE upstream call, got %d", hits(cti+"/actions/runs/4242/jobs"))
	}
	if st, b := get(cti + "/runs/12x/jobs"); st != 400 || code(b) != "bad_run" {
		t.Errorf("bad run id: %d %s", st, b)
	}
	if st, b := get(cti + "/runs/9999/jobs"); st != 404 || code(b) != "not_found" {
		t.Errorf("upstream 404 on jobs: %d %s", st, b)
	}
	if st, b := get("/repos/torvalds/linux/runs/1/jobs"); st != 403 || code(b) != "repo_not_declared" {
		t.Errorf("undeclared jobs: %d %s", st, b)
	}

	// logs
	st, b, h := l.mkReq(cti+"/jobs/777/logs", l.good)
	if st != 200 || !strings.HasPrefix(h.Get("Content-Type"), "text/plain") || !strings.HasPrefix(b, "first line\nsecond line leaks [redacted]\nlast line") || h.Get("X-Log-Truncated") != "" {
		t.Errorf("logs: %d %v %q", st, h, b)
	}
	for _, c := range l.f.Snapshot()["cdn"].([]string) {
		if strings.HasPrefix(c, "log777|") && c != "log777||" {
			t.Errorf("the GitHub credential followed the log redirect to the object store: %s", c)
		}
	}
	st, b, h = l.mkReq(cti+"/jobs/778/logs", l.good)
	max := 2097152
	if st != 200 || h.Get("X-Log-Truncated") != "1" || !strings.HasSuffix(b, "END") || len(b) > max || len(b) <= max-4 || strings.Contains(b, "\uFFFD") {
		t.Errorf("an over-long log is cut to its tail on a character boundary: %d %d bytes", st, len(b))
	}
	if st, b := get(cti + "/jobs/abc/logs"); st != 400 || code(b) != "bad_job" {
		t.Errorf("bad job id: %d %s", st, b)
	}
	if st, b := get(cti + "/jobs/779/logs"); st != 404 || code(b) != "not_found" {
		t.Errorf("expired logs (410) are 404: %d %s", st, b)
	}
	if st, b := get("/repos/torvalds/linux/jobs/1/logs"); st != 403 || code(b) != "repo_not_declared" {
		t.Errorf("undeclared logs: %d %s", st, b)
	}

	// tree
	st, b = get(cti + "/tree")
	if st != 200 || !strings.Contains(b, `"ref":"HEAD"`) || !strings.Contains(b, `"truncated":false`) || strings.Count(b, `"path":`) != 2 || strings.Contains(b, "smuggled") || strings.Contains(b, `"url"`) {
		t.Errorf("tree: %d %s", st, b)
	}
	get(cti + "/tree?ref=HEAD")
	if hits(cti+"/git/trees/HEAD") != 1 {
		t.Error("the default ref and an explicit HEAD share one cache entry")
	}
	if st, b := get(cti + "/tree?ref=main&recursive=1"); st != 200 || !strings.Contains(b, `"ref":"main"`) {
		t.Errorf("tree ref/recursive: %d %s", st, b)
	}
	if st, b := get(cti + "/tree?ref=..%2Fx"); st != 400 || code(b) != "bad_ref" {
		t.Errorf("tree bad ref: %d %s", st, b)
	}
	if st, b := get("/repos/torvalds/linux/tree"); st != 403 || code(b) != "repo_not_declared" {
		t.Errorf("undeclared tree: %d %s", st, b)
	}

	// contents
	st, b = get(cti + "/contents?path=README.md")
	if st != 200 || !strings.Contains(b, `"type":"file"`) || !strings.Contains(b, `"content":"aGVsbG8gd29ybGQK"`) || !strings.Contains(b, `"path":"README.md"`) || strings.Contains(b, "download_url") || strings.Contains(b, "smuggled") {
		t.Errorf("contents file: %d %s", st, b)
	}
	st, b = get(cti + "/contents")
	if st != 200 || !strings.Contains(b, `"type":"dir"`) || !strings.Contains(b, `"path":""`) || strings.Count(b, `"html_url"`) != 2 || strings.Contains(b, "download_url") {
		t.Errorf("contents dir: %d %s", st, b)
	}
	if st, b := get(cti + "/contents?path=nope%2Fx.md&ref=main"); st != 404 || code(b) != "not_found" {
		t.Errorf("contents missing: %d %s", st, b)
	}
	for _, qs := range []string{"path=..%2Fetc", "path=a%2F..%2Fb", "path=%2Fabs", "path=a%3Fb"} {
		if st, b := get(cti + "/contents?" + qs); st != 400 || code(b) != "bad_path" {
			t.Errorf("contents?%s: %d %s", qs, st, b)
		}
	}
	if st, b := get(cti + "/contents?path=README.md&ref=-x"); st != 400 || code(b) != "bad_ref" {
		t.Errorf("contents bad ref: %d %s", st, b)
	}
	if st, _ := get("/repos/torvalds/linux/contents?path=README.md"); st != 403 || hits("/repos/torvalds/linux/contents/README.md") != 0 {
		t.Error("undeclared contents is 403 and dials nothing")
	}
}
