package gitproxy

// #2201 Cloud C3 Stores reads GitHub only through this service: the commits to a declared depth, every release with every asset,
// and GET /git/ci/queues. The Node service (ci-queues.mjs, index.mjs) is the reference; every line here mirrors it and the parity
// harness drives both with one fake upstream.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var depthRe = regexp.MustCompile(`^[0-9]{1,5}$`)

// ParseDepth: absent -> (0, true, false); an integer 1..max -> (n, true, true); anything else -> ok=false.
func ParseDepth(raw string, max int) (n int, ok bool, present bool) {
	if raw == "" {
		return 0, true, false
	}
	if !depthRe.MatchString(raw) {
		return 0, false, true
	}
	v, _ := strconv.Atoi(raw)
	if v < 1 || v > max {
		return 0, false, true
	}
	return v, true, true
}

func CommitsPageURL(apiBase, owner, repo string, page int) string {
	return apiBase + "/repos/" + seg(owner, repo) + "/commits?per_page=100&page=" + strconv.Itoa(page)
}
func ReleasesPageURL(apiBase, owner, repo string, page int) string {
	return apiBase + "/repos/" + seg(owner, repo) + "/releases?per_page=100&page=" + strconv.Itoa(page)
}
func ReleaseAssetsPageURL(apiBase, owner, repo, id string, page int) string {
	return apiBase + "/repos/" + seg(owner, repo) + "/releases/" + id + "/assets?per_page=100&page=" + strconv.Itoa(page)
}

type assetOut struct {
	ID                 raw `json:"id,omitempty"`
	Name               raw `json:"name,omitempty"`
	Size               raw `json:"size,omitempty"`
	ContentType        raw `json:"content_type,omitempty"`
	State              raw `json:"state,omitempty"`
	DownloadCount      raw `json:"download_count,omitempty"`
	CreatedAt          raw `json:"created_at,omitempty"`
	UpdatedAt          raw `json:"updated_at,omitempty"`
	BrowserDownloadURL raw `json:"browser_download_url,omitempty"`
	Digest             raw `json:"digest,omitempty"`
}

func ProjectAsset(a raw) assetOut {
	return assetOut{ID: pick(a, "id"), Name: pick(a, "name"), Size: pick(a, "size"), ContentType: pick(a, "content_type"), State: pick(a, "state"),
		DownloadCount: pick(a, "download_count"), CreatedAt: pick(a, "created_at"), UpdatedAt: pick(a, "updated_at"), BrowserDownloadURL: pick(a, "browser_download_url"), Digest: pick(a, "digest")}
}

type releaseOut struct {
	ID              raw        `json:"id,omitempty"`
	TagName         raw        `json:"tag_name,omitempty"`
	Name            raw        `json:"name,omitempty"`
	Draft           bool       `json:"draft"`
	Prerelease      bool       `json:"prerelease"`
	TargetCommitish raw        `json:"target_commitish,omitempty"`
	CreatedAt       raw        `json:"created_at,omitempty"`
	PublishedAt     raw        `json:"published_at,omitempty"`
	HTMLURL         raw        `json:"html_url,omitempty"`
	Body            raw        `json:"body,omitempty"`
	Assets          []assetOut `json:"assets"`
}

func ProjectRelease(r raw, assets []raw) releaseOut {
	out := releaseOut{ID: pick(r, "id"), TagName: pick(r, "tag_name"), Name: pick(r, "name"), Draft: truthy(pick(r, "draft")), Prerelease: truthy(pick(r, "prerelease")),
		TargetCommitish: pick(r, "target_commitish"), CreatedAt: pick(r, "created_at"), PublishedAt: pick(r, "published_at"), HTMLURL: pick(r, "html_url"), Body: pick(r, "body"), Assets: []assetOut{}}
	for _, a := range assets {
		out.Assets = append(out.Assets, ProjectAsset(a))
	}
	return out
}

// ---- commits to a declared depth ----

type commitsDepthVal struct {
	commits   []any
	truncated bool
}

func (s *Server) commitsDepth(w http.ResponseWriter, owner, repo string, depth int) {
	val, cachedAt, err := s.cachedJSON(strings.ToLower(owner+"/"+repo)+":commits:depth="+strconv.Itoa(depth), func() (any, error) {
		var items []any
		more := false
		for page := 1; len(items) < depth; page++ {
			var batch []raw
			if err := s.getJSON(CommitsPageURL(s.cfg.APIBase, owner, repo, page), "commits", &batch); err != nil {
				return nil, nonList(err, "commits")
			}
			if batch == nil {
				return nil, fmt.Errorf("GitHub returned a non-list for commits")
			}
			for _, c := range batch {
				items = append(items, ProjectCommit(c))
			}
			more = len(batch) == 100
			if !more {
				break
			}
		}
		trunc := more || len(items) > depth
		if len(items) > depth {
			items = items[:depth]
		}
		if items == nil {
			items = []any{}
		}
		return commitsDepthVal{items, trunc}, nil
	})
	if err != nil {
		s.failUpstream(w, err)
		return
	}
	v := val.(commitsDepthVal)
	s.sendJSON(w, 200, struct {
		Repo      string `json:"repo"`
		Commits   []any  `json:"commits"`
		Depth     int    `json:"depth"`
		Count     int    `json:"count"`
		Truncated bool   `json:"truncated"`
		CachedAt  string `json:"cached_at"`
	}{owner + "/" + repo, v.commits, depth, len(v.commits), v.truncated, cachedAt})
}

// ---- releases with every asset ----

type releasesVal struct {
	releases  []releaseOut
	truncated bool
}

func (s *Server) releasesHandler(w http.ResponseWriter, _ *http.Request, c *reqCtx) {
	owner, repo := c.params["owner"], c.params["repo"]
	if !s.repoGate(w, owner, repo) {
		return
	}
	pagesMax := int(s.rt.Feeds.ReleasePagesMax)
	val, cachedAt, err := s.cachedJSON(strings.ToLower(owner+"/"+repo)+":releases", func() (any, error) {
		out := []releaseOut{}
		truncated := false
		for page := 1; page <= pagesMax; page++ {
			var batch []raw
			if err := s.getJSON(ReleasesPageURL(s.cfg.APIBase, owner, repo, page), "releases", &batch); err != nil {
				return nil, nonList(err, "releases")
			}
			if batch == nil {
				return nil, fmt.Errorf("GitHub returned a non-list for releases")
			}
			for _, rel := range batch {
				var assets []raw
				if a := pick(rel, "assets"); len(a) > 0 {
					_ = json.Unmarshal(a, &assets)
				}
				if len(assets) >= 100 {
					assets = nil
					id := rawScalar(pick(rel, "id"))
					for ap := 1; ap <= 10; ap++ {
						var ab []raw
						if err := s.getJSON(ReleaseAssetsPageURL(s.cfg.APIBase, owner, repo, id, ap), "release assets", &ab); err != nil {
							return nil, nonList(err, "release assets")
						}
						if ab == nil {
							return nil, fmt.Errorf("GitHub returned a non-list for release assets")
						}
						assets = append(assets, ab...)
						if len(ab) < 100 {
							break
						}
					}
				}
				out = append(out, ProjectRelease(rel, assets))
			}
			if len(batch) < 100 {
				break
			}
			if page == pagesMax {
				truncated = true
			}
		}
		return releasesVal{out, truncated}, nil
	})
	if err != nil {
		s.failUpstream(w, err)
		return
	}
	v := val.(releasesVal)
	assetCount := 0
	for _, r := range v.releases {
		assetCount += len(r.Assets)
	}
	s.sendJSON(w, 200, struct {
		Repo        string       `json:"repo"`
		Releases    []releaseOut `json:"releases"`
		Count       int          `json:"count"`
		AssetsCount int          `json:"assets_count"`
		Truncated   bool         `json:"truncated"`
		CachedAt    string       `json:"cached_at"`
	}{owner + "/" + repo, v.releases, len(v.releases), assetCount, v.truncated, cachedAt})
}

// nonList: a body that is not a JSON array is the Node "non-list" error; an upstream refusal stays itself.
func nonList(err error, what string) error {
	if _, ok := err.(*upstreamError); ok {
		return err
	}
	if _, ok := err.(*json.UnmarshalTypeError); ok {
		return fmt.Errorf("GitHub returned a non-list for %s", what)
	}
	return err
}

// rawScalar renders a JSON scalar as text (a numeric id as digits, a string without quotes).
func rawScalar(v raw) string {
	var s string
	if json.Unmarshal(v, &s) == nil {
		return s
	}
	return strings.TrimSpace(string(v))
}

// ---- the CI queues ----

type qJob struct {
	Name       string   `json:"name"`
	Status     string   `json:"status"`
	RunnerName string   `json:"runner_name"`
	Labels     []string `json:"labels"`
}

type qRun struct {
	ID        raw      `json:"id"`
	Number    raw      `json:"number"`
	Name      string   `json:"name"`
	Title     string   `json:"title"`
	Status    string   `json:"status"`
	CreatedAt *int64   `json:"created_at"`
	StartedAt *int64   `json:"started_at"`
	WaitS     int64    `json:"wait_s"`
	Lane      string   `json:"lane"`
	Labels    []string `json:"labels"`
	Jobs      []qJob   `json:"jobs"`
	URL       string   `json:"url"`
}

type qRunner struct {
	Name   string   `json:"name"`
	Status string   `json:"status"`
	Busy   bool     `json:"busy"`
	Labels []string `json:"labels"`
}

type qLane struct {
	Group   string `json:"group"`
	Running int    `json:"running"`
	Queued  int    `json:"queued"`
}

type qQueue struct {
	ID          string   `json:"id"`
	Kind        string   `json:"kind"`
	Label       string   `json:"label"`
	Repo        string   `json:"repo"`
	Runner      *qRunner `json:"runner"`
	Running     int      `json:"running"`
	Queued      int      `json:"queued"`
	OldestWaitS int64    `json:"oldest_wait_s"`
	Lanes       []qLane  `json:"lanes"`
	Runs        []qRun   `json:"runs"`
}

type queuesOut struct {
	GeneratedAt int64    `json:"generated_at"`
	ReadError   *string  `json:"read_error"`
	Queues      []qQueue `json:"queues"`
}

func unixOf(v string) *int64 {
	if v == "" {
		return nil
	}
	t, err := time.Parse(time.RFC3339Nano, v)
	if err != nil {
		return nil
	}
	n := t.Unix()
	if t.UnixNano() < 0 && t.UnixNano()%1e9 != 0 {
		n = int64(math.Floor(float64(t.UnixNano()) / 1e9))
	}
	return &n
}

func strOf(v raw) (string, bool) {
	var s string
	if len(v) > 0 && json.Unmarshal(v, &s) == nil {
		return s, true
	}
	return "", false
}

var (
	laneBlockRe  = regexp.MustCompile(`(?m)^concurrency:[ \t]*\r?\n((?:[ \t]+[^\r\n]*(?:\r?\n|$))+)`)
	laneGroupRe  = regexp.MustCompile(`(?m)^[ \t]+group:[ \t]*([^\r\n]+?)[ \t]*$`)
	laneInlineRe = regexp.MustCompile(`(?m)^concurrency:[ \t]*(\S[^\r\n]*?)[ \t]*$`)
	laneFlowRe   = regexp.MustCompile(`group:[ \t]*([^,}]+)`)
	laneExprRe   = regexp.MustCompile(`\$\{\{\s*([^}]*?)\s*\}\}`)
)

// LaneOf is the concurrency group of a workflow file (workflow-level `concurrency:`), common expressions resolved. ok=false: none.
func LaneOf(yaml string, run map[string]string) (string, bool) {
	var rawG string
	found := false
	if m := laneBlockRe.FindStringSubmatch(yaml); m != nil {
		if g := laneGroupRe.FindStringSubmatch(m[1]); g != nil {
			rawG, found = g[1], true
		}
	} else if m := laneInlineRe.FindStringSubmatch(yaml); m != nil {
		if !strings.HasPrefix(m[1], "{") {
			rawG, found = m[1], true
		} else if g := laneFlowRe.FindStringSubmatch(m[1]); g != nil {
			rawG, found = strings.TrimSpace(g[1]), true
		}
	}
	if !found {
		return "", false
	}
	if len(rawG) >= 1 && (rawG[0] == '"' || rawG[0] == '\'') {
		rawG = rawG[1:]
	}
	if len(rawG) >= 1 && (rawG[len(rawG)-1] == '"' || rawG[len(rawG)-1] == '\'') {
		rawG = rawG[:len(rawG)-1]
	}
	ref := ""
	if run["head_branch"] != "" {
		ref = "refs/heads/" + run["head_branch"]
	}
	ctx := map[string]string{"github.workflow": run["name"], "github.ref": ref, "github.ref_name": run["head_branch"], "github.repository": run["repository"], "github.event_name": run["event"]}
	return laneExprRe.ReplaceAllStringFunc(rawG, func(m string) string {
		expr := laneExprRe.FindStringSubmatch(m)[1]
		if v, ok := ctx[expr]; ok {
			return v
		}
		return "${{ " + expr + " }}"
	}), true
}

type ghRun struct {
	raw     raw
	id      int64
	status  string
	repo    string
	name    string
	headRef string
	event   string
	path    string
}

type fullRun struct {
	run  qRun
	jobs []qJob
}

// StaleMax is how long an answer older than its TTL may still be served at once while one background refresh replaces it (#2201
// stale-while-revalidate; index.mjs STALE_MAX_MS is the same 15 minutes). Only the first read of a key waits for GitHub.
const StaleMax = 15 * time.Minute

func (s *Server) queuesHandler(w http.ResponseWriter, _ *http.Request, _ *reqCtx) {
	c := s.rt.CiQueues
	ttl := time.Duration(c.CacheTTLS * float64(time.Second))
	s.queueMu.Lock()
	if cur := s.queueEntry; cur != nil {
		age := time.Since(cur.at)
		if age < ttl {
			s.queueMu.Unlock()
			<-cur.ready
			s.sendJSON(w, 200, cur.out)
			return
		}
		select {
		case <-cur.ready:
			if age < StaleMax {
				if !cur.refreshing {
					cur.refreshing = true
					go func() {
						e := &queueEntry{at: time.Now(), ready: make(chan struct{})}
						e.out = s.collectQueues(time.Now())
						close(e.ready)
						s.queueMu.Lock()
						if s.queueEntry == cur {
							s.queueEntry = e
						}
						s.queueMu.Unlock()
					}()
				}
				s.queueMu.Unlock()
				s.sendJSON(w, 200, cur.out)
				return
			}
		default:
		}
	}
	e := &queueEntry{at: time.Now(), ready: make(chan struct{})}
	s.queueEntry = e
	s.queueMu.Unlock()
	e.out = s.collectQueues(time.Now())
	close(e.ready)
	s.sendJSON(w, 200, e.out)
}

type queueEntry struct {
	at         time.Time
	ready      chan struct{}
	out        queuesOut
	refreshing bool
}

func (s *Server) ghJSON(u string, into any) error {
	return s.getJSON(u, "ci queues", into)
}

func (s *Server) daguJSON(u string, into any) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(s.rt.CiQueues.Dagu.TimeoutMS)*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	res, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("Dagu returned %d", res.StatusCode)
	}
	b, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, into)
}

func labelsOfJob(j raw) []string {
	out := []string{}
	var l []any
	if v := pick(j, "labels"); len(v) > 0 && json.Unmarshal(v, &l) == nil {
		for _, x := range l {
			out = append(out, fmt.Sprint(x))
		}
	}
	return out
}

func hasLabel(l []string, v string) bool {
	for _, x := range l {
		if x == v {
			return true
		}
	}
	return false
}

func isSelfHosted(l []string) bool { return hasLabel(l, "self-hosted") }

func summarise(id, kind, label, repo string, runner *qRunner, runs []qRun) qQueue {
	running := 0
	for _, r := range runs {
		if r.Status == "in_progress" {
			running++
		}
	}
	lanes := map[string]*qLane{}
	order := []string{}
	var oldest int64
	for _, r := range runs {
		l, ok := lanes[r.Lane]
		if !ok {
			l = &qLane{Group: r.Lane}
			lanes[r.Lane] = l
			order = append(order, r.Lane)
		}
		if r.Status == "in_progress" {
			l.Running++
		} else {
			l.Queued++
			if r.WaitS > oldest {
				oldest = r.WaitS
			}
		}
	}
	ls := []qLane{}
	for _, k := range order {
		ls = append(ls, *lanes[k])
	}
	sort.SliceStable(ls, func(i, j int) bool { return ls[i].Group < ls[j].Group })
	rs := append([]qRun{}, runs...)
	created := func(r qRun) int64 {
		if r.CreatedAt == nil {
			return 0
		}
		return *r.CreatedAt
	}
	sort.SliceStable(rs, func(i, j int) bool { return created(rs[i]) > created(rs[j]) })
	return qQueue{ID: id, Kind: kind, Label: label, Repo: repo, Runner: runner, Running: running, Queued: len(runs) - running, OldestWaitS: oldest, Lanes: ls, Runs: rs}
}

func (s *Server) collectQueues(now time.Time) queuesOut {
	cfg := s.rt.CiQueues
	var errs []string
	note := func(what string, err error) { errs = append(errs, what+": "+err.Error()) }
	nowS := now.Unix()
	queues := []qQueue{}
	wfCache := map[string]*string{}
	cap := int(cfg.MaxRunsWithJobs)

	for _, repo := range s.rt.Feeds.Repos {
		o, r := splitRepo(repo)
		// 1. queued + in_progress runs, every page
		seen := map[int64]ghRun{}
		for _, status := range []string{"queued", "in_progress"} {
			for page := 1; page <= int(cfg.RunsPagesMax); page++ {
				var body struct {
					Runs []raw `json:"workflow_runs"`
				}
				if err := s.ghJSON(RunsQueueURL(s.cfg.APIBase, repo, status, page), &body); err != nil {
					note(repo+" "+status+" runs", err)
					break
				}
				for _, rr := range body.Runs {
					idv := pick(rr, "id")
					id, _ := strconv.ParseInt(rawScalar(idv), 10, 64)
					if _, dup := seen[id]; !dup {
						nm, _ := strOf(pick(rr, "name"))
						hb, _ := strOf(pick(rr, "head_branch"))
						ev, _ := strOf(pick(rr, "event"))
						pt, _ := strOf(pick(rr, "path"))
						seen[id] = ghRun{raw: rr, id: id, status: status, repo: repo, name: nm, headRef: hb, event: ev, path: pt}
					}
				}
				if len(body.Runs) < 100 {
					break
				}
			}
		}
		ids := make([]int64, 0, len(seen))
		for id := range seen {
			ids = append(ids, id)
		}
		sort.Slice(ids, func(i, j int) bool { return ids[i] > ids[j] })
		// 2. jobs of each run (bounded) and the lane of each workflow file
		full := []fullRun{}
		withJobs := 0
		for _, id := range ids {
			gr := seen[id]
			jobs := []qJob{}
			if withJobs < cap {
				withJobs++
				var jb struct {
					Jobs []raw `json:"jobs"`
				}
				if err := s.ghJSON(QueueJobsURL(s.cfg.APIBase, repo, strconv.FormatInt(id, 10)), &jb); err != nil {
					note(fmt.Sprintf("%s run %d jobs", repo, id), err)
				} else {
					for _, j := range jb.Jobs {
						nm, _ := strOf(pick(j, "name"))
						st, _ := strOf(pick(j, "status"))
						rn, _ := strOf(pick(j, "runner_name"))
						jobs = append(jobs, qJob{Name: nm, Status: st, RunnerName: rn, Labels: labelsOfJob(j)})
					}
				}
			}
			lane := ""
			if gr.path != "" {
				wf := strings.SplitN(gr.path, "@", 2)[0]
				key := repo + ":" + wf
				if _, ok := wfCache[key]; !ok {
					var c struct {
						Encoding string `json:"encoding"`
						Content  string `json:"content"`
					}
					if err := s.ghJSON(WorkflowFileURL(s.cfg.APIBase, repo, wf), &c); err != nil {
						note(fmt.Sprintf("%s workflow %s", repo, wf), err)
						wfCache[key] = nil
					} else if c.Encoding == "base64" {
						b, derr := base64.StdEncoding.DecodeString(strings.NewReplacer("\n", "", "\r", "", " ", "").Replace(c.Content))
						if derr == nil {
							t := string(b)
							wfCache[key] = &t
						} else {
							wfCache[key] = nil
						}
					} else {
						wfCache[key] = nil
					}
				}
				if t := wfCache[key]; t != nil {
					if l, ok := LaneOf(*t, map[string]string{"name": gr.name, "head_branch": gr.headRef, "repository": repo, "event": gr.event}); ok {
						lane = l
					}
				}
			}
			full = append(full, fullRun{run: s.projectQueueRun(gr, jobs, lane, nowS), jobs: jobs})
		}
		// 3. runners registered for this repo
		var runners []qRunner
		var rb struct {
			Runners []raw `json:"runners"`
		}
		if err := s.ghJSON(RunnersURL(s.cfg.APIBase, repo), &rb); err != nil {
			note(repo+" runners", err)
		} else {
			for _, x := range rb.Runners {
				nm, _ := strOf(pick(x, "name"))
				stv, _ := strOf(pick(x, "status"))
				st := "offline"
				if stv == "online" {
					st = "online"
				}
				labels := []string{}
				var ls []raw
				if lv := pick(x, "labels"); len(lv) > 0 && json.Unmarshal(lv, &ls) == nil {
					for _, l := range ls {
						if str, ok := strOf(l); ok {
							if str != "" {
								labels = append(labels, str)
							}
						} else if n, ok := strOf(pick(l, "name")); ok && n != "" {
							labels = append(labels, n)
						}
					}
				}
				runners = append(runners, qRunner{Name: nm, Status: st, Busy: truthy(pick(x, "busy")), Labels: labels})
			}
		}
		_ = o
		_ = r
		hosted := []qRun{}
		for _, f := range full {
			any := len(f.jobs) == 0
			for _, j := range f.jobs {
				if !isSelfHosted(j.Labels) {
					any = true
				}
			}
			if any {
				hosted = append(hosted, f.run)
			}
		}
		queues = append(queues, summarise("github:"+repo, "github", repo+" (GitHub-hosted)", repo, nil, hosted))
		sort.SliceStable(runners, func(i, j int) bool { return runners[i].Name < runners[j].Name })
		for i := range runners {
			rn := runners[i]
			mine := []qRun{}
			for _, f := range full {
				match := false
				for _, j := range f.jobs {
					if (j.RunnerName != "" && j.RunnerName == rn.Name) || (j.RunnerName == "" && isSelfHosted(j.Labels) && allIn(j.Labels, rn.Labels)) {
						match = true
					}
				}
				if match {
					mine = append(mine, f.run)
				}
			}
			rcopy := rn
			queues = append(queues, summarise("runner:"+repo+":"+rn.Name, "self-hosted", rn.Name, repo, &rcopy, mine))
		}
	}

	// Dagu: running (1) and queued (5) DAG runs
	dg := cfg.Dagu
	base := s.cfg.DaguBase
	if base == "" {
		base = dg.Base
	}
	druns := []qRun{}
	for _, cs := range []struct {
		code   int
		status string
	}{{1, "in_progress"}, {5, "queued"}} {
		var body struct {
			DagRuns []raw `json:"dagRuns"`
		}
		if err := s.daguJSON(fmt.Sprintf("%s%s/dag-runs?status=%d", base, dg.APIPath, cs.code), &body); err != nil {
			note("dagu "+cs.status, err)
			continue
		}
		for _, d := range body.DagRuns {
			sched, _ := strOf(pick(d, "scheduleTime"))
			startedS, _ := strOf(pick(d, "startedAt"))
			created := unixOf(sched)
			if created == nil {
				created = unixOf(startedS)
			}
			var started *int64
			if cs.status == "in_progress" {
				started = unixOf(startedS)
			}
			var wait int64
			if created != nil {
				ref := nowS
				if cs.status == "in_progress" && started != nil {
					ref = *started
				}
				wait = ref - *created
				if wait < 0 {
					wait = 0
				}
			}
			name, _ := strOf(pick(d, "name"))
			idv := pick(d, "dagRunId")
			idS, _ := strOf(idv)
			labels := []string{}
			var tags []any
			if tv := pick(d, "tags"); len(tv) > 0 && json.Unmarshal(tv, &tags) == nil {
				for _, t := range tags {
					labels = append(labels, fmt.Sprint(t))
				}
			}
			idRaw := idv
			if len(idRaw) == 0 {
				idRaw = raw("null")
			}
			druns = append(druns, qRun{ID: idRaw, Number: raw("0"), Name: name, Title: name, Status: cs.status, CreatedAt: created, StartedAt: started, WaitS: wait,
				Lane: "dagu", Labels: labels, Jobs: []qJob{}, URL: dg.PublicURL + "/dag-runs/" + encodeURIComponent(name) + "/" + encodeURIComponent(idS)})
		}
	}
	queues = append(queues, summarise("dagu:oci-apps", "dagu", "Dagu (oci-apps)", "", nil, druns))

	out := queuesOut{GeneratedAt: nowS, Queues: queues}
	if len(errs) > 0 {
		msg := strings.Join(errs, "; ")
		if len(msg) > 600 {
			msg = msg[:600]
		}
		out.ReadError = &msg
	}
	return out
}

func allIn(a, b []string) bool {
	for _, x := range a {
		if !hasLabel(b, x) {
			return false
		}
	}
	return true
}

func splitRepo(r string) (string, string) {
	i := strings.Index(r, "/")
	return r[:i], r[i+1:]
}

func (s *Server) projectQueueRun(gr ghRun, jobs []qJob, lane string, nowS int64) qRun {
	crS, _ := strOf(pick(gr.raw, "created_at"))
	stS, _ := strOf(pick(gr.raw, "run_started_at"))
	created, started := unixOf(crS), unixOf(stS)
	status := "queued"
	if gr.status == "in_progress" {
		status = "in_progress"
	}
	var wait int64
	if created != nil {
		ref := nowS
		if status == "in_progress" && started != nil {
			ref = *started
		}
		wait = ref - *created
		if wait < 0 {
			wait = 0
		}
	}
	title, ok := strOf(pick(gr.raw, "display_title"))
	if !ok {
		title = gr.name
	}
	number := pick(gr.raw, "run_number")
	if len(number) == 0 || string(number) == "null" {
		number = raw("0")
	}
	set := map[string]bool{}
	for _, j := range jobs {
		for _, l := range j.Labels {
			set[l] = true
		}
	}
	labels := []string{}
	for l := range set {
		labels = append(labels, l)
	}
	sort.Strings(labels)
	url, _ := strOf(pick(gr.raw, "html_url"))
	return qRun{ID: pick(gr.raw, "id"), Number: number, Name: gr.name, Title: title, Status: status, CreatedAt: created, StartedAt: started, WaitS: wait, Lane: lane, Labels: labels, Jobs: jobs, URL: url}
}

func RunsQueueURL(apiBase, repo, status string, page int) string {
	return apiBase + "/repos/" + repoPath(repo) + "/actions/runs?status=" + status + "&per_page=100&page=" + strconv.Itoa(page)
}
func RunnersURL(apiBase, repo string) string {
	return apiBase + "/repos/" + repoPath(repo) + "/actions/runners?per_page=100"
}
func QueueJobsURL(apiBase, repo, runID string) string {
	return apiBase + "/repos/" + repoPath(repo) + "/actions/runs/" + runID + "/jobs?per_page=100"
}
func WorkflowFileURL(apiBase, repo, path string) string {
	segs := strings.Split(path, "/")
	for i, p := range segs {
		segs[i] = encodeURIComponent(p)
	}
	return apiBase + "/repos/" + repoPath(repo) + "/contents/" + strings.Join(segs, "/")
}
func repoPath(repo string) string {
	parts := strings.Split(repo, "/")
	for i, p := range parts {
		parts[i] = encodeURIComponent(p)
	}
	return strings.Join(parts, "/")
}
