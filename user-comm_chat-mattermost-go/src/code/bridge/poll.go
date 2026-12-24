package bridge

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// ---- polls (#2087): c3_poll props grammar v1, port of the poll helpers in ntfy-bridge.py -----------------------------

const (
	pollMaxQuestion = 300
	pollMaxOption   = 100
)

var pollLock sync.Mutex

var intRE = regexp.MustCompile(`^-?[0-9]+$`)

// pollSig authenticates a button press: only a post this bridge made carries a valid signature.
func (b *Bridge) pollSig(pollID string, option int) string {
	m := hmac.New(sha256.New, []byte(b.Cfg.PublishToken))
	m.Write([]byte(fmt.Sprintf("%s:%d", pollID, option)))
	return hex.EncodeToString(m.Sum(nil))[:32]
}

func strs(v any) []string {
	var out []string
	for _, x := range list(v) {
		out = append(out, s(x))
	}
	return out
}

// pollText is the post message: the plain-text rendering clients without poll support show.
func pollText(poll obj) string {
	lines := []string{"Poll: " + s(poll["question"])}
	votes := o(poll["votes"])
	for i, opt := range list(poll["options"]) {
		who := strs(votes[strconv.Itoa(i)])
		l := fmt.Sprintf("%d. %s", i+1, s(opt))
		if len(who) > 0 {
			l += fmt.Sprintf(" — %d (%s)", len(who), strings.Join(who, ", "))
		}
		lines = append(lines, l)
	}
	if c, _ := poll["closed"].(bool); c {
		lines = append(lines, "(closed)")
	}
	return strings.Join(lines, "\n")
}

// pollAttachments is one interactive button per option; stock Mattermost clients vote with these.
func pollAttachments(b *Bridge, poll obj) []any {
	if c, _ := poll["closed"].(bool); c {
		return []any{}
	}
	hint := "Pick one"
	if m, _ := poll["multiple"].(bool); m {
		hint = "Pick several"
	}
	id := s(poll["poll_id"])
	acts := []any{}
	for i, opt := range list(poll["options"]) {
		acts = append(acts, obj{"id": fmt.Sprintf("opt%d", i), "name": s(opt), "type": "button", "integration": obj{"url": b.Cfg.PollURL,
			"context": obj{"poll_id": id, "option": i, "sig": b.pollSig(id, i)}}})
	}
	return []any{obj{"fallback": s(poll["question"]), "text": hint, "actions": acts}}
}

func pollProps(b *Bridge, poll obj) obj {
	return obj{"c3_poll": poll, "attachments": pollAttachments(b, poll)}
}

// parsePoll is parse_poll(): the c3_poll object for a /c3/publish/poll body, nil when it is not a valid poll.
func parsePoll(p map[string]any, publishID string) obj {
	q, ok := p["question"].(string)
	if !ok || strings.TrimSpace(q) == "" || utf8.RuneCountInString(q) > pollMaxQuestion {
		return nil
	}
	opts, ok := p["options"].([]any)
	if !ok || len(opts) < 2 || len(opts) > 10 {
		return nil
	}
	for _, x := range opts {
		os, ok := x.(string)
		if !ok || strings.TrimSpace(os) == "" || utf8.RuneCountInString(os) > pollMaxOption {
			return nil
		}
	}
	multiple := false
	if v, has := p["multiple"]; has {
		if multiple, ok = v.(bool); !ok {
			return nil
		}
	}
	pollID := publishID
	if v, has := p["poll_id"]; has {
		if pollID, ok = v.(string); !ok {
			return nil
		}
	}
	var tg any
	if v := p["telegram_poll_id"]; v != nil {
		if _, ok = v.(string); !ok {
			return nil
		}
		tg = v
	}
	if n := utf8.RuneCountInString(pollID); n == 0 || n > 128 {
		return nil
	}
	var chat any
	switch c := p["chat_id"].(type) {
	case nil:
	case string:
		chat = c
	case json.Number:
		chat = c.String()
	default:
		chat = fmt.Sprint(c)
	}
	var thread any
	if n, isNum := p["thread_id"].(json.Number); isNum && intRE.MatchString(n.String()) {
		if v, err := n.Int64(); err == nil {
			thread = v
		}
	}
	return obj{"v": 1, "poll_id": pollID, "telegram_poll_id": tg, "question": q, "options": opts, "multiple": multiple,
		"closed": false, "votes": obj{}, "chat_id": chat, "thread_id": thread}
}

// applyVote: single choice moves the vote to option (a second press on it retracts); multiple toggles option.
func applyVote(poll obj, user string, option int) obj {
	votes := map[string][]string{}
	for k, v := range o(poll["votes"]) {
		votes[k] = strs(v)
	}
	key := strconv.Itoa(option)
	had := false
	for _, u := range votes[key] {
		had = had || u == user
	}
	without := func(l []string) []string {
		var out []string
		for _, u := range l {
			if u != user {
				out = append(out, u)
			}
		}
		return out
	}
	if m, _ := poll["multiple"].(bool); !m {
		for k := range votes {
			votes[k] = without(votes[k])
		}
	}
	if had {
		votes[key] = without(votes[key])
	} else {
		votes[key] = append(votes[key], user)
	}
	nv := obj{}
	for k, v := range votes {
		if len(v) > 0 {
			l := []any{}
			for _, u := range v {
				l = append(l, u)
			}
			nv[k] = l
		}
	}
	out := obj{}
	for k, v := range poll {
		out[k] = v
	}
	out["votes"] = nv
	return out
}

func userSelection(poll obj, user string) []any {
	sel := []int{}
	votes := o(poll["votes"])
	for i := range list(poll["options"]) {
		for _, u := range strs(votes[strconv.Itoa(i)]) {
			if u == user {
				sel = append(sel, i)
			}
		}
	}
	sort.Ints(sel)
	out := []any{}
	for _, i := range sel {
		out = append(out, i)
	}
	return out
}

// forwardPollAnswer posts the vote to the relay as cloudchat.poll_answer; never fails the vote.
func (b *Bridge) forwardPollAnswer(poll obj, userID any, user string, optionIDs []any) string {
	if b.Cfg.RelayURL == "" || b.Cfg.PublishToken == "" {
		return "relay not configured"
	}
	body := obj{"poll_id": poll["poll_id"], "telegram_poll_id": poll["telegram_poll_id"], "option_ids": optionIDs,
		"question": poll["question"], "options": poll["options"], "chat_id": poll["chat_id"], "thread_id": poll["thread_id"],
		"from": obj{"id": userID, "username": user}}
	// #2103: never follow a redirect: a redirect means a wrong relay address, and the bearer must not travel on.
	r, err := b.doRedirects("POST", b.Cfg.RelayURL+"/cloudchat/poll_answer", Headers{"Authorization": "Bearer " + b.Cfg.PublishToken}, body, 5*time.Second, false)
	if err != nil {
		return "relay unreachable"
	}
	return fmt.Sprintf("relay %d", r.Status)
}

// HandlePollVote is handle_poll_vote(): the interactive-message callback for a poll button.
func (b *Bridge) HandlePollVote(raw []byte) (int, obj) {
	var payload map[string]any
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if err := d.Decode(&payload); err != nil || payload == nil {
		return 400, obj{"error": "bad request"}
	}
	ctx := o(payload["context"])
	pollID, okID := ctx["poll_id"].(string)
	optN, okOpt := ctx["option"].(json.Number)
	sig, okSig := ctx["sig"].(string)
	if !okID || !okOpt || !okSig || b.Cfg.PublishToken == "" || !intRE.MatchString(optN.String()) {
		return 400, obj{"error": "bad vote"}
	}
	option64, err := optN.Int64()
	if err != nil {
		return 400, obj{"error": "bad vote"}
	}
	option := int(option64)
	if !hmac.Equal([]byte(sig), []byte(b.pollSig(pollID, option))) {
		return 401, obj{"error": "bad signature"}
	}
	postID, _ := payload["post_id"].(string)
	user, _ := payload["user_name"].(string)
	if postID == "" || user == "" {
		return 400, obj{"error": "bad vote"}
	}
	var userID any = payload["user_id"]
	pollLock.Lock()
	defer pollLock.Unlock()
	b.gmu.Lock()
	hdr := b.botHeaders
	b.gmu.Unlock()
	if hdr == nil {
		return 503, obj{"error": "bridge not ready"}
	}
	r, err := b.mm("GET", "/posts/"+postID, hdr, nil)
	if err != nil || !r.OK() {
		return 502, obj{"error": "post read failed: " + statusOf(r, err)}
	}
	pv, _ := r.JSON()
	props := o(o(pv)["props"])
	poll := o(props["c3_poll"])
	if poll == nil || s(poll["poll_id"]) != pollID || option < 0 || option >= len(list(poll["options"])) {
		return 404, obj{"error": "poll not found"}
	}
	if c, _ := poll["closed"].(bool); c {
		return 200, obj{"ephemeral_text": "This poll is closed."}
	}
	poll = applyVote(poll, user, option)
	newProps := obj{}
	for k, v := range props {
		newProps[k] = v
	}
	for k, v := range pollProps(b, poll) {
		newProps[k] = v
	}
	text := pollText(poll)
	r, err = b.mm("PUT", "/posts/"+postID+"/patch", hdr, obj{"message": text, "props": newProps})
	if err != nil || !r.OK() {
		return 502, obj{"error": "post update failed: " + statusOf(r, err)}
	}
	fwd := b.forwardPollAnswer(poll, userID, user, userSelection(poll, user))
	b.logf("poll vote %s option %d by %s: %s", pollID, option, user, fwd)
	return 200, obj{"update": obj{"message": text, "props": newProps}}
}

func statusOf(r Resp, err error) string {
	if err != nil {
		return "0"
	}
	return strconv.Itoa(r.Status)
}

func (b *Bridge) servePollVote(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	status, resp := b.HandlePollVote(body)
	out, _ := json.Marshal(resp)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(out)
}
