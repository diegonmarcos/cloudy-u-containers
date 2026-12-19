package gitproxy

// P6 (#2140): runs filters, jobs, job logs, tree and contents. A line-for-line port of the Node service's additions
// (upstream.mjs / index.mjs): same validation order (names, allow-list, then parameters), same projections, same
// cache contract, same bounds. The parity harness drives both with one request list.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

// Upper bounds on the generic cache: entry count, and bytes per entry (a bigger answer is served, not kept).
const (
	JSONCacheMax      = 64
	JSONCacheEntryMax = 1024 * 1024
)

// RunStatuses are GitHub's run status / conclusion words accepted by the `status` filter.
var RunStatuses = []string{
	"completed", "action_required", "cancelled", "failure", "neutral", "skipped", "stale", "success",
	"timed_out", "in_progress", "queued", "requested", "waiting", "pending",
}

func ValidStatus(s string) bool {
	for _, v := range RunStatuses {
		if v == s {
			return true
		}
	}
	return false
}

var (
	numericIDRe = regexp.MustCompile(`^[0-9]{1,15}$`)
	yamlRe      = regexp.MustCompile(`\.ya?ml$`)
	pageRe      = regexp.MustCompile(`^[0-9]{1,4}$`)
)

// ValidWorkflow: a workflow file name (ship.yml) or its numeric id.
func ValidWorkflow(s string) bool {
	return numericIDRe.MatchString(s) || (ValidName(s) && yamlRe.MatchString(s))
}

// ValidNumericID: digits only, short enough to stay an exact JS number.
func ValidNumericID(s string) bool { return numericIDRe.MatchString(s) }

// ParsePage: absent -> 1; anything but an integer 1..1000 is refused (ok=false).
func ParsePage(raw string) (int, bool) {
	if raw == "" {
		return 1, true
	}
	if !pageRe.MatchString(raw) {
		return 0, false
	}
	n, _ := strconv.Atoi(raw)
	if n >= 1 && n <= 1000 {
		return n, true
	}
	return 0, false
}

// ValidPath: a repo-relative path with no traversal, no empty segment, no control, query or fragment character.
func ValidPath(s string) bool {
	if s == "" {
		return true
	}
	if len(utf16.Encode([]rune(s))) > 1024 {
		return false
	}
	if strings.HasPrefix(s, "/") || strings.Contains(s, `\`) {
		return false
	}
	for _, r := range s {
		if r <= 0x1f || r == 0x7f || r == '?' || r == '#' {
			return false
		}
	}
	for _, sg := range strings.Split(strings.TrimSuffix(s, "/"), "/") {
		if sg == "" || sg == "." || sg == ".." {
			return false
		}
	}
	return true
}

// RunsFilter is the workflow / branch / status / page query of the runs route.
type RunsFilter struct {
	Workflow, Branch, Status string
	PerPage, Page            int
}

// RunsFilteredURL: the workflow filter moves to the per-workflow runs endpoint, as GitHub requires.
func RunsFilteredURL(apiBase, owner, repo string, f RunsFilter) string {
	base := apiBase + "/repos/" + seg(owner, repo) + "/actions/runs"
	if f.Workflow != "" {
		base = apiBase + "/repos/" + seg(owner, repo) + "/actions/workflows/" + encodeURIComponent(f.Workflow) + "/runs"
	}
	q := []string{"per_page=" + strconv.Itoa(f.PerPage), "page=" + strconv.Itoa(f.Page)}
	if f.Branch != "" {
		q = append(q, "branch="+encodeURIComponent(f.Branch))
	}
	if f.Status != "" {
		q = append(q, "status="+encodeURIComponent(f.Status))
	}
	return base + "?" + strings.Join(q, "&")
}

func JobsURL(apiBase, owner, repo, runID string) string {
	return apiBase + "/repos/" + seg(owner, repo) + "/actions/runs/" + runID + "/jobs?per_page=100"
}

func JobLogsURL(apiBase, owner, repo, jobID string) string {
	return apiBase + "/repos/" + seg(owner, repo) + "/actions/jobs/" + jobID + "/logs"
}

func TreeURL(apiBase, owner, repo, ref string, recursive bool) string {
	u := apiBase + "/repos/" + seg(owner, repo) + "/git/trees/" + encodeURIComponent(ref)
	if recursive {
		u += "?recursive=1"
	}
	return u
}

func ContentsURL(apiBase, owner, repo, path, ref string) string {
	p := strings.TrimSuffix(path, "/")
	tail := ""
	if p != "" {
		parts := strings.Split(p, "/")
		for i := range parts {
			parts[i] = encodeURIComponent(parts[i])
		}
		tail = "/" + strings.Join(parts, "/")
	}
	u := apiBase + "/repos/" + seg(owner, repo) + "/contents" + tail
	if ref != "" {
		u += "?ref=" + encodeURIComponent(ref)
	}
	return u
}

// TailBytes returns the last max bytes of b, never starting inside a UTF-8 sequence.
func TailBytes(b []byte, max int) []byte {
	if len(b) <= max {
		return b
	}
	i := len(b) - max
	for i < len(b) && b[i]&0xc0 == 0x80 {
		i++
	}
	return b[i:]
}

// ---- projections (whitelists; absent upstream fields are omitted like undefined) ----

type stepOut struct {
	Name        raw `json:"name,omitempty"`
	Status      raw `json:"status,omitempty"`
	Conclusion  raw `json:"conclusion,omitempty"`
	Number      raw `json:"number,omitempty"`
	StartedAt   raw `json:"started_at,omitempty"`
	CompletedAt raw `json:"completed_at,omitempty"`
}

type jobOut struct {
	ID          raw `json:"id,omitempty"`
	RunID       raw `json:"run_id,omitempty"`
	RunAttempt  raw `json:"run_attempt,omitempty"`
	Name        raw `json:"name,omitempty"`
	Status      raw `json:"status,omitempty"`
	Conclusion  raw `json:"conclusion,omitempty"`
	CreatedAt   raw `json:"created_at,omitempty"`
	StartedAt   raw `json:"started_at,omitempty"`
	CompletedAt raw `json:"completed_at,omitempty"`
	HTMLURL     raw `json:"html_url,omitempty"`
	HeadSHA     raw `json:"head_sha,omitempty"`
	RunnerName  raw `json:"runner_name,omitempty"`
	Steps       any `json:"steps,omitempty"` // nil = no steps array upstream; an empty array stays []
}

func ProjectJob(j raw) jobOut {
	out := jobOut{
		ID: pick(j, "id"), RunID: pick(j, "run_id"), RunAttempt: pick(j, "run_attempt"), Name: pick(j, "name"),
		Status: pick(j, "status"), Conclusion: pick(j, "conclusion"), CreatedAt: pick(j, "created_at"),
		StartedAt: pick(j, "started_at"), CompletedAt: pick(j, "completed_at"), HTMLURL: pick(j, "html_url"),
		HeadSHA: pick(j, "head_sha"), RunnerName: pick(j, "runner_name"),
	}
	var steps []raw
	if st := pick(j, "steps"); len(st) > 0 && json.Unmarshal(st, &steps) == nil && steps != nil {
		list := make([]stepOut, 0, len(steps))
		for _, s := range steps {
			list = append(list, stepOut{
				Name: pick(s, "name"), Status: pick(s, "status"), Conclusion: pick(s, "conclusion"), Number: pick(s, "number"),
				StartedAt: pick(s, "started_at"), CompletedAt: pick(s, "completed_at"),
			})
		}
		out.Steps = list
	}
	return out
}

type treeEntryOut struct {
	Path raw `json:"path,omitempty"`
	Type raw `json:"type,omitempty"`
	Mode raw `json:"mode,omitempty"`
	SHA  raw `json:"sha,omitempty"`
	Size raw `json:"size,omitempty"`
}

func ProjectTreeEntry(e raw) treeEntryOut {
	return treeEntryOut{Path: pick(e, "path"), Type: pick(e, "type"), Mode: pick(e, "mode"), SHA: pick(e, "sha"), Size: pick(e, "size")}
}

// contentOut is one directory entry or one file. download_url is dropped on purpose: for a private repo it carries a token.
type contentOut struct {
	Type            raw `json:"type,omitempty"`
	Name            raw `json:"name,omitempty"`
	Path            raw `json:"path,omitempty"`
	SHA             raw `json:"sha,omitempty"`
	Size            raw `json:"size,omitempty"`
	HTMLURL         raw `json:"html_url,omitempty"`
	Encoding        raw `json:"encoding,omitempty"`
	Content         raw `json:"content,omitempty"`
	Target          raw `json:"target,omitempty"`
	SubmoduleGitURL raw `json:"submodule_git_url,omitempty"`
}

func ProjectContent(c raw) contentOut {
	return contentOut{
		Type: pick(c, "type"), Name: pick(c, "name"), Path: pick(c, "path"), SHA: pick(c, "sha"), Size: pick(c, "size"),
		HTMLURL: pick(c, "html_url"), Encoding: pick(c, "encoding"), Content: pick(c, "content"),
		Target: pick(c, "target"), SubmoduleGitURL: pick(c, "submodule_git_url"),
	}
}

// ---- generic read cache (runs filters, jobs, tree, contents) ----
// Same contract as the feed cache: the in-flight result is shared by concurrent misses, a failure is evicted, entries live
// feeds.cache_ttl_s. Bounded besides: JSONCacheMax entries (expired first, then oldest) and JSONCacheEntryMax bytes each.

type jsonEntry struct {
	at       time.Time
	seq      uint64
	ready    chan struct{}
	val      any
	cachedAt string
	err      error
	// refreshing: a stale-while-revalidate refresh of this entry is in flight (#2201)
	refreshing bool
}

func (s *Server) cachedJSON(key string, produce func() (any, error)) (any, string, error) {
	ttl := time.Duration(s.rt.Feeds.CacheTTLS * float64(time.Second))
	s.jsonMu.Lock()
	if e, ok := s.jsonCache[key]; ok && time.Since(e.at) < ttl {
		s.jsonMu.Unlock()
		<-e.ready
		return e.val, e.cachedAt, e.err
	} else if ok && time.Since(e.at) < StaleMax {
		// #2201 stale-while-revalidate: a settled good answer older than the TTL is served at once, ONE background refresh replaces it
		select {
		case <-e.ready:
			if e.err == nil {
				if !e.refreshing {
					e.refreshing = true
					fresh := &jsonEntry{at: time.Now(), ready: make(chan struct{})}
					go func() {
						defer close(fresh.ready)
						fresh.val, fresh.err = produce()
						fresh.cachedAt = isoNow()
						s.jsonMu.Lock()
						defer s.jsonMu.Unlock()
						if fresh.err != nil {
							e.refreshing = false
							return
						}
						if b, err := json.Marshal(fresh.val); err == nil && len(b) > JSONCacheEntryMax {
							return
						}
						if s.jsonCache[key] == e {
							s.jsonSeq++
							fresh.seq = s.jsonSeq
							s.jsonCache[key] = fresh
						}
					}()
				}
				s.jsonMu.Unlock()
				return e.val, e.cachedAt, nil
			}
		default:
		}
	}
	delete(s.jsonCache, key)
	if len(s.jsonCache) >= JSONCacheMax {
		for k, v := range s.jsonCache {
			if time.Since(v.at) >= ttl {
				delete(s.jsonCache, k)
			}
		}
		for len(s.jsonCache) >= JSONCacheMax {
			oldest, first := "", true
			var min uint64
			for k, v := range s.jsonCache {
				if first || v.seq < min {
					oldest, min, first = k, v.seq, false
				}
			}
			delete(s.jsonCache, oldest)
		}
	}
	s.jsonSeq++
	e := &jsonEntry{at: time.Now(), seq: s.jsonSeq, ready: make(chan struct{})}
	s.jsonCache[key] = e
	s.jsonMu.Unlock()

	// Detached from the first caller's context: concurrent misses share this ONE upstream call.
	go func() {
		defer close(e.ready)
		e.val, e.err = produce()
		e.cachedAt = isoNow()
		drop := e.err != nil
		if !drop {
			if b, err := json.Marshal(e.val); err == nil && len(b) > JSONCacheEntryMax {
				drop = true
			}
		}
		if drop {
			s.jsonMu.Lock()
			if s.jsonCache[key] == e {
				delete(s.jsonCache, key)
			}
			s.jsonMu.Unlock()
		}
	}()
	<-e.ready
	return e.val, e.cachedAt, e.err
}

func upstreamErr(status int, what string) error {
	return &upstreamError{status: status, msg: fmt.Sprintf("GitHub returned %d for %s", status, what)}
}

// failUpstream: 404 and 410 (expired logs) are "not found"; every other upstream refusal is a 502; anything else escapes to fail().
func (s *Server) failUpstream(w http.ResponseWriter, err error) {
	var ue *upstreamError
	if !errors.As(err, &ue) || ue.status == 503 && s.cfg.GitHubToken == "" {
		s.fail(w, err)
		return
	}
	if ue.status == 404 || ue.status == 410 {
		s.sendError(w, 404, "not_found", ue.msg)
		return
	}
	s.sendError(w, 502, "upstream_error", ue.msg)
}

// repoGate: valid names, then the allow-list, before anything is dialled.
func (s *Server) repoGate(w http.ResponseWriter, owner, repo string) bool {
	if !ValidName(owner) || !ValidName(repo) {
		s.sendError(w, 400, "bad_repo", "owner and repo must be valid GitHub names")
		return false
	}
	if !RepoDeclared(s.rt.Feeds.Repos, owner, repo) {
		s.sendError(w, 403, "repo_not_declared", fmt.Sprintf("%s/%s is not in runtime.feeds.repos", owner, repo))
		return false
	}
	return true
}

// getJSON fetches u and returns the decoded body, or the upstream error.
func (s *Server) getJSON(u, what string, into any) error {
	res, cancel, err := s.ghFetch(context.Background(), u, "")
	if err != nil {
		return err
	}
	defer cancel()
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return upstreamErr(res.StatusCode, what)
	}
	body, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	return json.Unmarshal(body, into)
}

type runsFilterParsed struct {
	active  bool
	filter  RunsFilter
	key     string
	errCode string
	errMsg  string
}

func parseRunFilters(q url.Values) runsFilterParsed {
	f := RunsFilter{Workflow: q.Get("workflow"), Branch: q.Get("branch"), Status: q.Get("status")}
	page, pageOK := ParsePage(q.Get("page"))
	bad := func(code, msg string) runsFilterParsed { return runsFilterParsed{errCode: code, errMsg: msg} }
	if f.Workflow != "" && !ValidWorkflow(f.Workflow) {
		return bad("bad_workflow", "workflow must be a workflow file name (ship.yml) or id")
	}
	if f.Branch != "" && !ValidRef(f.Branch) {
		return bad("bad_branch", "branch is not a valid git ref")
	}
	if f.Status != "" && !ValidStatus(f.Status) {
		return bad("bad_status", "status is not a GitHub run status")
	}
	if !pageOK {
		return bad("bad_page", "page must be an integer 1..1000")
	}
	f.Page = page
	active := f.Workflow != "" || f.Branch != "" || f.Status != "" || page > 1
	return runsFilterParsed{active: active, filter: f, key: fmt.Sprintf("workflow=%s&branch=%s&status=%s&page=%d", f.Workflow, f.Branch, f.Status, page)}
}

type runsVal struct{ Runs []any }

// filteredRuns serves runs?workflow=&branch=&status=&page= : its own cache entry per (repo, filter, per_page).
func (s *Server) filteredRuns(w http.ResponseWriter, owner, repo string, f runsFilterParsed, n int) {
	key := strings.ToLower(owner+"/"+repo) + ":runs?" + f.key + "&per_page=" + strconv.Itoa(n)
	f.filter.PerPage = n
	v, cachedAt, err := s.cachedJSON(key, func() (any, error) {
		var doc struct {
			Runs []raw `json:"workflow_runs"`
		}
		if err := s.getJSON(RunsFilteredURL(s.cfg.APIBase, owner, repo, f.filter), "runs", &doc); err != nil {
			return nil, err
		}
		if doc.Runs == nil {
			return nil, errors.New("GitHub returned a non-list for runs")
		}
		items := make([]any, 0, len(doc.Runs))
		for _, it := range doc.Runs {
			items = append(items, ProjectRun(it))
		}
		return runsVal{items}, nil
	})
	if err != nil {
		s.failUpstream(w, err)
		return
	}
	s.sendJSON(w, 200, struct {
		Repo     string `json:"repo"`
		Runs     []any  `json:"runs"`
		CachedAt string `json:"cached_at"`
	}{owner + "/" + repo, v.(runsVal).Runs, cachedAt})
}

type jobsVal struct {
	Total raw
	Jobs  []jobOut
}

func (s *Server) jobsHandler(w http.ResponseWriter, _ *http.Request, c *reqCtx) {
	owner, repo, runID := c.params["owner"], c.params["repo"], c.params["run_id"]
	if !s.repoGate(w, owner, repo) {
		return
	}
	if !ValidNumericID(runID) {
		s.sendError(w, 400, "bad_run", "run_id must be a numeric run id")
		return
	}
	v, cachedAt, err := s.cachedJSON(strings.ToLower(owner+"/"+repo)+":jobs:"+runID, func() (any, error) {
		var doc struct {
			Total raw   `json:"total_count"`
			Jobs  []raw `json:"jobs"`
		}
		if err := s.getJSON(JobsURL(s.cfg.APIBase, owner, repo, runID), "jobs", &doc); err != nil {
			return nil, err
		}
		if doc.Jobs == nil {
			return nil, errors.New("GitHub returned a non-list for jobs")
		}
		jobs := make([]jobOut, 0, len(doc.Jobs))
		for _, j := range doc.Jobs {
			jobs = append(jobs, ProjectJob(j))
		}
		return jobsVal{doc.Total, jobs}, nil
	})
	if err != nil {
		s.failUpstream(w, err)
		return
	}
	id, _ := strconv.ParseInt(runID, 10, 64)
	jv := v.(jobsVal)
	s.sendJSON(w, 200, struct {
		Repo     string   `json:"repo"`
		RunID    int64    `json:"run_id"`
		Total    raw      `json:"total_count,omitempty"`
		Jobs     []jobOut `json:"jobs"`
		CachedAt string   `json:"cached_at"`
	}{owner + "/" + repo, id, jv.Total, jv.Jobs, cachedAt})
}

// logsHandler: the log BYTES are never cached or staged; only the last feeds.max_log_bytes are kept while reading,
// scrubbed of our secrets, and sent.
func (s *Server) logsHandler(w http.ResponseWriter, r *http.Request, c *reqCtx) {
	owner, repo, jobID := c.params["owner"], c.params["repo"], c.params["job_id"]
	if !s.repoGate(w, owner, repo) {
		return
	}
	if !ValidNumericID(jobID) {
		s.sendError(w, 400, "bad_job", "job_id must be a numeric job id")
		return
	}
	res, cancel, err := s.ghFetch(r.Context(), JobLogsURL(s.cfg.APIBase, owner, repo, jobID), "application/vnd.github+json")
	if err != nil {
		s.fail(w, err)
		return
	}
	defer cancel()
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		s.failUpstream(w, upstreamErr(res.StatusCode, "the job log"))
		return
	}
	max := int(s.rt.Feeds.MaxLogBytes)
	var held []byte
	total := 0
	chunk := make([]byte, 32*1024)
	for {
		n, rerr := res.Body.Read(chunk)
		if n > 0 {
			held = append(held, chunk[:n]...)
			total += n
			if len(held) > 2*max {
				held = append([]byte(nil), TailBytes(held, max)...)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			s.fail(w, rerr)
			return
		}
	}
	if total > max {
		held = TailBytes(held, max)
	}
	body := []byte(RedactSecrets(string(held), s.secrets))
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	h.Set("Cache-Control", "no-store")
	if total > max {
		h.Set("X-Log-Truncated", "1")
	}
	w.WriteHeader(200)
	_, _ = w.Write(body)
}

type treeVal struct {
	SHA       raw
	Truncated bool
	Tree      []treeEntryOut
}

func (s *Server) treeHandler(w http.ResponseWriter, _ *http.Request, c *reqCtx) {
	owner, repo := c.params["owner"], c.params["repo"]
	if !s.repoGate(w, owner, repo) {
		return
	}
	ref := c.query.Get("ref")
	if ref == "" {
		ref = "HEAD"
	}
	if !ValidRef(ref) {
		s.sendError(w, 400, "bad_ref", "ref is not a valid git ref")
		return
	}
	rv := c.query.Get("recursive")
	recursive := rv == "1" || rv == "true"
	rkey := "0"
	if recursive {
		rkey = "1"
	}
	v, cachedAt, err := s.cachedJSON(strings.ToLower(owner+"/"+repo)+":tree:"+ref+":"+rkey, func() (any, error) {
		var doc struct {
			SHA       raw   `json:"sha"`
			Truncated raw   `json:"truncated"`
			Tree      []raw `json:"tree"`
		}
		if err := s.getJSON(TreeURL(s.cfg.APIBase, owner, repo, ref, recursive), "the tree", &doc); err != nil {
			return nil, err
		}
		if doc.Tree == nil {
			return nil, errors.New("GitHub returned a non-list for the tree")
		}
		list := make([]treeEntryOut, 0, len(doc.Tree))
		for _, e := range doc.Tree {
			list = append(list, ProjectTreeEntry(e))
		}
		return treeVal{doc.SHA, truthy(doc.Truncated), list}, nil
	})
	if err != nil {
		s.failUpstream(w, err)
		return
	}
	tv := v.(treeVal)
	s.sendJSON(w, 200, struct {
		Repo      string         `json:"repo"`
		Ref       string         `json:"ref"`
		SHA       raw            `json:"sha,omitempty"`
		Truncated bool           `json:"truncated"`
		Tree      []treeEntryOut `json:"tree"`
		CachedAt  string         `json:"cached_at"`
	}{owner + "/" + repo, ref, tv.SHA, tv.Truncated, tv.Tree, cachedAt})
}

type contentsVal struct {
	Dir     bool
	Entries []contentOut
	File    contentOut
}

func (s *Server) contentsHandler(w http.ResponseWriter, _ *http.Request, c *reqCtx) {
	owner, repo := c.params["owner"], c.params["repo"]
	if !s.repoGate(w, owner, repo) {
		return
	}
	path := strings.TrimSuffix(c.query.Get("path"), "/")
	ref := c.query.Get("ref")
	if !ValidPath(path) {
		s.sendError(w, 400, "bad_path", "path is not a valid repository path")
		return
	}
	if !ValidRef(ref) {
		s.sendError(w, 400, "bad_ref", "ref is not a valid git ref")
		return
	}
	v, cachedAt, err := s.cachedJSON(strings.ToLower(owner+"/"+repo)+":contents:"+ref+":"+path, func() (any, error) {
		var body raw
		if err := s.getJSON(ContentsURL(s.cfg.APIBase, owner, repo, path, ref), "contents", &body); err != nil {
			return nil, err
		}
		var list []raw
		if json.Unmarshal(body, &list) == nil && list != nil {
			entries := make([]contentOut, 0, len(list))
			for _, e := range list {
				entries = append(entries, ProjectContent(e))
			}
			return contentsVal{Dir: true, Entries: entries}, nil
		}
		var obj map[string]raw
		if json.Unmarshal(body, &obj) != nil || obj == nil {
			return nil, errors.New("GitHub returned an unexpected body for contents")
		}
		return contentsVal{File: ProjectContent(body)}, nil
	})
	if err != nil {
		s.failUpstream(w, err)
		return
	}
	cv := v.(contentsVal)
	out := struct {
		Repo            string `json:"repo"`
		Ref             string `json:"ref,omitempty"`
		Path            string `json:"path"`
		Type            raw    `json:"type,omitempty"`
		Name            raw    `json:"name,omitempty"`
		SHA             raw    `json:"sha,omitempty"`
		Size            raw    `json:"size,omitempty"`
		HTMLURL         raw    `json:"html_url,omitempty"`
		Encoding        raw    `json:"encoding,omitempty"`
		Content         raw    `json:"content,omitempty"`
		Target          raw    `json:"target,omitempty"`
		SubmoduleGitURL raw    `json:"submodule_git_url,omitempty"`
		Entries         any    `json:"entries,omitempty"` // nil = a file; an empty directory stays []
		CachedAt        string `json:"cached_at"`
	}{Repo: owner + "/" + repo, Ref: ref, Path: path, CachedAt: cachedAt}
	if cv.Dir {
		out.Type = raw(`"dir"`)
		out.Entries = cv.Entries
	} else {
		f := cv.File
		out.Type, out.Name, out.SHA, out.Size, out.HTMLURL = f.Type, f.Name, f.SHA, f.Size, f.HTMLURL
		out.Encoding, out.Content, out.Target, out.SubmoduleGitURL = f.Encoding, f.Content, f.Target, f.SubmoduleGitURL
	}
	s.sendJSON(w, 200, out)
}
