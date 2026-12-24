package bridge

// ---- check lists (#2243): c3_checklist props grammar v1, port of the check list helpers in ntfy-bridge.py ----------

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	checkMaxTitle = 255
	checkMaxTasks = 30
	checkMaxTask  = 100
)

func (b *Bridge) checkURL(what string) string { return b.Cfg.SlashURL + "/checklist/" + what }

// checkSig authenticates a button press or a dialog: only this bridge can make one.
func (b *Bridge) checkSig(parts ...string) string {
	m := hmac.New(sha256.New, []byte(b.Cfg.PublishToken))
	m.Write([]byte(strings.Join(append([]string{"checklist"}, parts...), ":")))
	return hex.EncodeToString(m.Sum(nil))[:32]
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case float64:
		return int(n), n == float64(int(n))
	case json.Number:
		i, err := n.Int64()
		return int(i), err == nil
	}
	return 0, false
}

func truthyStr(v any) bool { x, _ := v.(string); return x != "" }

// checkText is the post message: the plain-text copy for clients without check list support.
func checkText(cl obj) string {
	lines := []string{"Check list: " + s(cl["title"])}
	for _, x := range list(cl["tasks"]) {
		t := o(x)
		if truthyStr(t["done_by"]) {
			lines = append(lines, "\u2611 "+s(t["text"])+" \u2014 "+s(t["done_by"]))
		} else {
			lines = append(lines, "\u2610 "+s(t["text"]))
		}
	}
	return strings.Join(lines, "\n")
}

func (b *Bridge) checkAttachments(cl obj) []any {
	cid := s(cl["cid"])
	action := func(id, name, what string, ctx obj) obj {
		ctx["cid"], ctx["sig"] = cid, b.checkSig(cid, what)
		return obj{"id": id, "name": name, "type": "button", "integration": obj{"url": b.checkURL("tick"), "context": ctx}}
	}
	acts, done := []any{}, 0
	for _, x := range list(cl["tasks"]) {
		t := o(x)
		id, _ := toInt(t["id"])
		mark := "\u2610 "
		if truthyStr(t["done_by"]) {
			mark, done = "\u2611 ", done+1
		}
		acts = append(acts, action(fmt.Sprintf("task%d", id), mark+s(t["text"]), strconv.Itoa(id), obj{"task": id}))
	}
	total := len(acts)
	if total < checkMaxTasks {
		acts = append(acts, action("addtask", "+ Add a task", "add", obj{}))
	}
	return []any{obj{"fallback": s(cl["title"]), "text": fmt.Sprintf("%d of %d completed", done, total), "actions": acts}}
}

func (b *Bridge) checkProps(cl obj) obj {
	return obj{"c3_checklist": cl, "attachments": b.checkAttachments(cl)}
}

func checkTasks(v any) []string {
	text, _ := v.(string)
	out := []string{}
	for _, l := range strings.Split(text, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			out = append(out, l)
		}
	}
	return out
}

func checkFlag(v any) bool { return v == true || v == "true" }

func newTasks(after int, texts []string) []any {
	out := []any{}
	for i, t := range texts {
		out = append(out, obj{"id": after + i + 1, "text": t, "done_by": nil, "done_at": nil})
	}
	return out
}

func (b *Bridge) admin() Headers {
	b.gmu.Lock()
	defer b.gmu.Unlock()
	return b.adminHeaders
}

// SetAdmin hands the check list handlers the admin session (Python's _admin_headers, set at the end of bootstrap).
func (b *Bridge) SetAdmin(h Headers) {
	b.gmu.Lock()
	defer b.gmu.Unlock()
	b.adminHeaders = h
}

func (b *Bridge) openDialog(triggerID any, callbackID, title, submit, state string, elements []any) bool {
	r, err := b.mm("POST", "/actions/dialogs/open", b.admin(), obj{"trigger_id": triggerID, "url": b.checkURL("submit"),
		"dialog": obj{"callback_id": callbackID, "title": title, "submit_label": submit, "state": state, "elements": elements}})
	if err != nil || !r.OK() {
		b.logf("check list dialog failed: %s", statusOf(r, err))
		return false
	}
	return true
}

// HandleChecklistCommand is `/c3 checklist [title]`: it opens the New check list dialog in the channel it was typed in.
func (b *Bridge) HandleChecklistCommand(vals url.Values) obj {
	channelID, userID, triggerID := vals.Get("channel_id"), vals.Get("user_id"), vals.Get("trigger_id")
	target := channelID
	if root := vals.Get("root_id"); root != "" { // typed in a thread: posted in that thread
		target += "." + root
	}
	title := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(vals.Get("text")), "checklist"))
	if r := []rune(title); len(r) > checkMaxTitle {
		title = string(r[:checkMaxTitle])
	}
	if b.Cfg.PublishToken == "" || b.admin() == nil || channelID == "" || userID == "" || triggerID == "" {
		return obj{"response_type": "ephemeral", "text": "Check lists are not available right now."}
	}
	sum := sha1.Sum([]byte(triggerID))
	cid := hex.EncodeToString(sum[:])[:16]
	elements := []any{
		obj{"display_name": "Title", "name": "title", "type": "text", "max_length": checkMaxTitle, "default": title},
		obj{"display_name": "Tasks", "name": "tasks", "type": "textarea", "max_length": 3000,
			"help_text": fmt.Sprintf("One task per line, up to %d.", checkMaxTasks)},
		obj{"display_name": "Others can mark tasks as done", "name": "others_mark", "type": "bool", "default": "true", "optional": true},
		obj{"display_name": "Others can add tasks", "name": "others_add", "type": "bool", "default": "true", "optional": true},
	}
	state := target + ":" + cid + ":" + b.checkSig("new", target, cid, userID)
	if !b.openDialog(triggerID, "c3_checklist_new", "New check list", "Create", state, elements) {
		return obj{"response_type": "ephemeral", "text": "Could not open the check list form."}
	}
	return obj{}
}

func decodeObj(raw []byte) (map[string]any, bool) {
	var payload map[string]any
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	err := d.Decode(&payload)
	return payload, err == nil && payload != nil
}

func fieldError(field, msg string) (int, obj) { return 200, obj{"errors": obj{field: msg}} }

// HandleChecklistSubmit is the dialog callback: it creates a check list, or adds tasks to one.
func (b *Bridge) HandleChecklistSubmit(raw []byte) (int, obj) {
	payload, ok := decodeObj(raw)
	if !ok {
		return 400, obj{"error": "bad request"}
	}
	stateStr, _ := payload["state"].(string)
	state := strings.Split(stateStr, ":")
	userID, okUser := payload["user_id"].(string)
	hdr := b.admin()
	if len(state) != 3 || !okUser || b.Cfg.PublishToken == "" || hdr == nil {
		return 400, obj{"error": "bad request"}
	}
	target, cid, sig := state[0], state[1], state[2]
	kind := "add"
	if payload["callback_id"] == "c3_checklist_new" {
		kind = "new"
	}
	if !hmac.Equal([]byte(sig), []byte(b.checkSig(kind, target, cid, userID))) {
		return 401, obj{"error": "bad signature"}
	}
	r, err := b.mm("GET", "/users/"+userID, hdr, nil)
	if err != nil || !r.OK() {
		return 502, obj{"error": "user read failed: " + statusOf(r, err)}
	}
	uv, _ := r.JSON()
	user := s(o(uv)["username"])
	sub := o(payload["submission"])
	tasks := checkTasks(sub["tasks"])
	if len(tasks) == 0 {
		return fieldError("tasks", "Write at least one task.")
	}
	for _, t := range tasks {
		if utf8.RuneCountInString(t) > checkMaxTask {
			return fieldError("tasks", fmt.Sprintf("A task has at most %d characters.", checkMaxTask))
		}
	}
	tooMany := fmt.Sprintf("A check list has at most %d tasks.", checkMaxTasks)
	pollLock.Lock()
	defer pollLock.Unlock()
	if kind == "new" {
		title, _ := sub["title"].(string)
		title = strings.TrimSpace(title)
		if title == "" || utf8.RuneCountInString(title) > checkMaxTitle {
			return fieldError("title", "A title is required.")
		}
		if len(tasks) > checkMaxTasks {
			return fieldError("tasks", tooMany)
		}
		cl := obj{"v": 1, "cid": cid, "title": title, "created_by": user,
			"others_mark": checkFlag(sub["others_mark"]), "others_add": checkFlag(sub["others_add"]), "tasks": newTasks(0, tasks)}
		channelID, rootID, _ := strings.Cut(target, ".")
		r, err = b.mm("POST", "/posts", hdr, obj{"channel_id": channelID, "root_id": rootID, "message": checkText(cl), "props": b.checkProps(cl), "pending_post_id": cid})
		if err != nil || !r.OK() {
			return 502, obj{"error": "post failed: " + statusOf(r, err)}
		}
		return 200, obj{}
	}
	r, err = b.mm("GET", "/posts/"+target, hdr, nil)
	if err != nil || !r.OK() {
		return 502, obj{"error": "post read failed: " + statusOf(r, err)}
	}
	pv, _ := r.JSON()
	props := o(o(pv)["props"])
	cl := o(props["c3_checklist"])
	if cl == nil || s(cl["cid"]) != cid {
		return 404, obj{"error": "check list not found"}
	}
	if add, _ := cl["others_add"].(bool); user != s(cl["created_by"]) && !add {
		return 200, obj{"error": "Only the author can add tasks to this check list."}
	}
	have := list(cl["tasks"])
	if len(have)+len(tasks) > checkMaxTasks {
		return fieldError("tasks", tooMany)
	}
	last := 0
	for _, x := range have {
		if id, ok := toInt(o(x)["id"]); ok && id > last {
			last = id
		}
	}
	cl["tasks"] = append(have, newTasks(last, tasks)...)
	for k, v := range b.checkProps(cl) {
		props[k] = v
	}
	r, err = b.mm("PUT", "/posts/"+target+"/patch", hdr, obj{"message": checkText(cl), "props": props})
	if err != nil || !r.OK() {
		return 502, obj{"error": "post update failed: " + statusOf(r, err)}
	}
	return 200, obj{}
}

// HandleChecklistTick is a press on a task button (toggle) or on "Add a task" (it opens the dialog).
func (b *Bridge) HandleChecklistTick(raw []byte) (int, obj) {
	payload, ok := decodeObj(raw)
	if !ok {
		return 400, obj{"error": "bad request"}
	}
	ctx := o(payload["context"])
	cid, okCid := ctx["cid"].(string)
	sig, okSig := ctx["sig"].(string)
	add := ctx["task"] == nil
	task, okTask := toInt(ctx["task"])
	if !okCid || !okSig || !(add || okTask) || b.Cfg.PublishToken == "" {
		return 400, obj{"error": "bad press"}
	}
	what := "add"
	if !add {
		what = strconv.Itoa(task)
	}
	if !hmac.Equal([]byte(sig), []byte(b.checkSig(cid, what))) {
		return 401, obj{"error": "bad signature"}
	}
	postID, _ := payload["post_id"].(string)
	user, _ := payload["user_name"].(string)
	userID, okUser := payload["user_id"].(string)
	if postID == "" || user == "" || !okUser {
		return 400, obj{"error": "bad press"}
	}
	pollLock.Lock()
	defer pollLock.Unlock()
	hdr := b.admin()
	if hdr == nil {
		return 503, obj{"error": "bridge not ready"}
	}
	r, err := b.mm("GET", "/posts/"+postID, hdr, nil)
	if err != nil || !r.OK() {
		return 502, obj{"error": "post read failed: " + statusOf(r, err)}
	}
	pv, _ := r.JSON()
	props := o(o(pv)["props"])
	cl := o(props["c3_checklist"])
	found := add
	for _, x := range list(cl["tasks"]) {
		if id, ok := toInt(o(x)["id"]); ok && id == task && !add {
			found = true
		}
	}
	if cl == nil || s(cl["cid"]) != cid || !found {
		return 404, obj{"error": "check list not found"}
	}
	author := user == s(cl["created_by"])
	if add {
		if others, _ := cl["others_add"].(bool); !author && !others {
			return 200, obj{"ephemeral_text": "Only the author can add tasks to this check list."}
		}
		elements := []any{obj{"display_name": "Tasks", "name": "tasks", "type": "textarea", "max_length": 3000, "help_text": "One task per line."}}
		state := postID + ":" + cid + ":" + b.checkSig("add", postID, cid, userID)
		if !b.openDialog(payload["trigger_id"], "c3_checklist_add", "Add a task", "Add", state, elements) {
			return 200, obj{"ephemeral_text": "Could not open the form."}
		}
		return 200, obj{}
	}
	if others, _ := cl["others_mark"].(bool); !author && !others {
		return 200, obj{"ephemeral_text": "Only the author can mark tasks on this check list."}
	}
	for _, x := range list(cl["tasks"]) {
		t := o(x)
		if id, ok := toInt(t["id"]); ok && id == task {
			if truthyStr(t["done_by"]) {
				t["done_by"], t["done_at"] = nil, nil
			} else {
				t["done_by"], t["done_at"] = user, time.Now().UnixMilli()
			}
		}
	}
	for k, v := range b.checkProps(cl) {
		props[k] = v
	}
	text := checkText(cl)
	r, err = b.mm("PUT", "/posts/"+postID+"/patch", hdr, obj{"message": text, "props": props})
	if err != nil || !r.OK() {
		return 502, obj{"error": "post update failed: " + statusOf(r, err)}
	}
	return 200, obj{"update": obj{"message": text, "props": props}}
}

func serveJSON(w http.ResponseWriter, r *http.Request, handle func([]byte) (int, obj)) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	status, resp := handle(body)
	out, _ := json.Marshal(resp)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(out)
}
