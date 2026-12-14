package server

// The HTTP face of the C3 Bot feed (#2092), Go port of the /feed routes of server.js. Roles: the relay token publishes and
// reads; the feed token reads the feed and its files, votes on a feed poll and writes as the owner, nothing else; the read
// token has no feed.

import (
	"encoding/base64"
	"fmt"
	"io"
	"math"
	"math/rand"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"c3bot-relay/relay"
)

var topicThreadRe = regexp.MustCompile(`^topic-(\d{1,12})$`)

func base36(n int64) string { return strconv.FormatInt(n, 36) }

func randBase36(n int) string {
	const a = "0123456789abcdefghijklmnopqrstuvwxyz"
	b := make([]byte, n)
	for i := range b {
		b[i] = a[rand.Intn(len(a))]
	}
	return string(b)
}

func newSendID() string  { return "send-" + base36(time.Now().UnixMilli()) + "-" + randBase36(6) }
func newOwnerID() string { return "owner-" + base36(time.Now().UnixMilli()) + "-" + randBase36(6) }

// numJSON is a JS number as a JSON value (NaN and Infinity are null, whole numbers are integers).
func numJSON(f float64) any {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	if f == math.Trunc(f) && math.Abs(f) < 1<<53 {
		return int64(f)
	}
	return f
}

// b64Lenient decodes like Node's Buffer.from(s, 'base64'): both alphabets, stray characters skipped, stops at padding.
func b64Lenient(s string) string {
	var buf []byte
loop:
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/':
			buf = append(buf, c)
		case c == '-':
			buf = append(buf, '+')
		case c == '_':
			buf = append(buf, '/')
		case c == '=':
			break loop
		}
	}
	if len(buf)%4 == 1 {
		buf = buf[:len(buf)-1]
	}
	out, _ := base64.RawStdEncoding.DecodeString(string(buf))
	return string(out)
}

// readRaw reads a raw upload up to max bytes; more is 413.
func readRaw(r *http.Request, max int) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r.Body, int64(max)+1))
	if err != nil {
		return nil, &httpErr{500, err.Error()}
	}
	if len(b) > max {
		return nil, &httpErr{413, fmt.Sprintf("body over %d bytes", max)}
	}
	return b, nil
}

type ownerTarget struct {
	target *Item
	chat   any
	thread any
}

// ownerTarget resolves where an owner message from Cloud SI goes. `topic` (a feed topic key, or topic-<thread>) addresses
// the C3 group's topic without the client knowing the chat id.
func (s *Server) ownerTarget(b map[string]any) (ownerTarget, error) {
	if s.Cfg.DefaultChat == "" {
		return ownerTarget{}, &httpErr{503, "no owner configured (C3BOT_ALLOWED_FROM)"}
	}
	var target *Item
	if jsTruthy(b["reply_to"]) {
		if it, ok := s.Feed.Get(jsString(b["reply_to"])); ok {
			target = &it
		}
	}
	var tk *Topic
	if name, ok := b["topic"].(string); ok {
		for i := range Topics {
			if Topics[i].Key == name {
				tk = &Topics[i]
				break
			}
		}
		if tk == nil {
			if m := topicThreadRe.FindStringSubmatch(name); m != nil {
				n, _ := strconv.ParseFloat(m[1], 64)
				tk = &Topic{Thread: &n}
			}
		}
	}
	group := s.Feed.GroupChat()
	if tk != nil && group == "" {
		return ownerTarget{}, &httpErr{409, "the group chat is not known yet (no group message in the feed)"}
	}
	var o ownerTarget
	switch {
	case tk != nil:
		o.chat = group
		if tk.Thread != nil {
			o.thread = *tk.Thread
		}
	default:
		switch {
		case b["chat_id"] != nil:
			o.chat = b["chat_id"]
		case target != nil:
			o.chat = target.ChatID
		default:
			o.chat = s.Cfg.DefaultChat
		}
		switch {
		case b["thread_id"] != nil:
			o.thread = b["thread_id"]
		case target != nil:
			o.thread = target.ThreadID
		}
	}
	o.target = target
	return o, nil
}

// ownerEvent hands the sessions an owner item as one telegram.message (source cloud-si); a reply carries the replied-to
// item as reply_to_message, so it routes by its [c3:tag].
func (s *Server) ownerEvent(item Item, text string, target *Item) relay.Event {
	mid := int64(9_000_000_000) + item.Seq
	date := math.Floor(jsNumber(item.TS) / 1000)
	owner := numJSON(jsNumber(s.Cfg.DefaultChat))
	chat := numJSON(jsNumber(item.ChatID))
	message := map[string]any{"message_id": mid, "date": numJSON(date), "chat": map[string]any{"id": chat}, "from": map[string]any{"id": owner}, "text": text}
	if item.ThreadID != nil {
		message["message_thread_id"] = item.ThreadID
	}
	if target != nil {
		var rid any = int64(8_000_000_000) + target.Seq
		if target.TelegramMessageID != nil {
			rid = target.TelegramMessageID
		}
		message["reply_to_message"] = map[string]any{"message_id": rid, "text": target.Text}
	}
	return s.Relay.Publish("telegram.message", map[string]any{
		"source": "cloud-si", "update": map[string]any{"update_id": mid, "message": message}, "update_id": mid, "chat_id": chat, "thread_id": item.ThreadID,
		"from": map[string]any{"id": owner, "username": "cloud-si", "name": "Cloud SI"}, "message_id": mid, "text": text, "date": numJSON(date),
	})
}

// feedAnswer is a vote made in Cloud SI. The feed poll takes it, and the sessions get the same event a Cloud Chat vote
// produces (cloudchat.poll_answer, source cloud-si), so the asking session sees the choice.
func (s *Server) feedAnswer(b map[string]any) (map[string]any, error) {
	it, ok := s.Feed.Get(jsKeyStringOrEmpty(b, "poll_id"))
	if !ok || it.Poll == nil {
		return nil, &httpErr{404, "no such feed poll"}
	}
	if it.Deleted {
		return nil, &httpErr{409, "the item is deleted"}
	}
	upd, err := s.Feed.ApplyAnswer(it.Poll.PollID, nil, b["option_ids"])
	if err != nil {
		return nil, err
	}
	if upd == nil {
		return nil, &httpErr{500, "Cannot read properties of null (reading 'seq')"}
	}
	chosen := make([]any, len(upd.Poll.Chosen))
	opts := make([]any, len(it.Poll.Options))
	for i, c := range upd.Poll.Chosen {
		chosen[i] = int64(c)
	}
	for i, o := range it.Poll.Options {
		opts[i] = o
	}
	var owner any
	if s.Cfg.DefaultChat != "" {
		owner = s.Cfg.DefaultChat
	}
	in := map[string]any{"poll_id": it.Poll.PollID, "telegram_poll_id": it.Poll.TelegramPollID, "chat_id": it.ChatID, "thread_id": it.ThreadID,
		"message_id": it.TelegramMessageID, "question": it.Poll.Question, "options": opts, "option_ids": chosen,
		"from": map[string]any{"id": owner, "username": "cloud-si", "name": "Cloud SI"}}
	var evSeq any
	if ev := s.Relay.IngestCloudChatAnswerFrom(in, "cloud-si"); ev != nil {
		evSeq = ev.Seq()
	}
	return map[string]any{"seq": upd.Seq, "chosen": chosen, "event": evSeq}, nil
}

// jsKeyStringOrEmpty is String(b.key ?? empty).
func jsKeyStringOrEmpty(b map[string]any, k string) string {
	if b[k] == nil {
		return ""
	}
	return jsString(b[k])
}

// feedSend: the owner writes in Cloud SI (DM or a group topic). The feed keeps it as an owner item and the sessions get it as
// an owner message.
func (s *Server) feedSend(b map[string]any) (map[string]any, error) {
	text := ""
	if t, ok := b["text"].(string); ok {
		text = strings.TrimSpace(t)
	}
	if text == "" {
		return nil, &httpErr{400, "text required"}
	}
	o, err := s.ownerTarget(b)
	if err != nil {
		return nil, err
	}
	id := newOwnerID()
	if jsTruthy(b["id"]) {
		id = jsString(b["id"])
	}
	p := map[string]any{"id": id, "kind": "owner", "from": "me", "text": text, "chat_id": o.chat, "thread_id": o.thread}
	if o.target != nil {
		p["reply_to"] = o.target.ID
	}
	it, dup, err := s.Feed.Add(p)
	if err != nil {
		return nil, err
	}
	if dup {
		return map[string]any{"seq": it.Seq, "id": id, "duplicate": true}, nil
	}
	return map[string]any{"seq": it.Seq, "id": id, "event": s.ownerEvent(it, text, o.target).Seq()}, nil
}

func qOrNil(q url.Values, k string) any {
	if !q.Has(k) {
		return nil
	}
	return q.Get(k)
}

// feedSendFile: the owner sends an attachment from Cloud SI. The feed keeps it as an owner file item (bytes under feed-files,
// downloadable by the same GET /feed/file/<id>); the sessions get one owner message that names the file.
func (s *Server) feedSendFile(q url.Values, bytes []byte) (map[string]any, error) {
	if len(bytes) == 0 {
		return nil, &httpErr{400, "empty file"}
	}
	caption := ""
	if c := q.Get("caption"); c != "" {
		caption = b64Lenient(c)
	}
	in := map[string]any{}
	if v := q.Get("topic"); v != "" {
		in["topic"] = v
	}
	if v := q.Get("chat_id"); v != "" {
		in["chat_id"] = v
	}
	if q.Has("thread_id") {
		in["thread_id"] = q.Get("thread_id")
	}
	if v := q.Get("reply_to"); v != "" {
		in["reply_to"] = v
	}
	o, err := s.ownerTarget(in)
	if err != nil {
		return nil, err
	}
	id := newOwnerID()
	if v := q.Get("id"); v != "" {
		id = v
	}
	fp := FileParams{ID: id, Bytes: bytes, Name: qOrNil(q, "filename"), Mime: qOrNil(q, "mime"), Caption: caption, Chat: o.chat, Thread: o.thread, Kind: "owner", From: "me"}
	if o.target != nil {
		fp.ReplyTo = o.target.ID
	}
	it, dup, err := s.Feed.AddFile(fp)
	if err != nil {
		return nil, err
	}
	if dup {
		return map[string]any{"seq": it.Seq, "id": id, "duplicate": true}, nil
	}
	f := it.FileMap()
	text := fmt.Sprintf("[attachment %v, %v, %v bytes, feed file %s]", f["name"], f["mime"], f["size"], id)
	if caption != "" {
		text += " " + caption
	}
	return map[string]any{"seq": it.Seq, "id": id, "event": s.ownerEvent(it, text, o.target).Seq()}, nil
}

func topicsJSON() []Topic { return Topics }

// actorOf is #2103 P6: the feed token acts as the owner, the relay token as the c3-bot.
func actorOf(scope string) string {
	if scope == "feed" {
		return "owner"
	}
	return "relay"
}

// feedEdit is #2103 P6. An owner change also reaches the sessions as one event (feed.edit, source cloud-si) with the item id;
// a change by the c3-bot wakes the devices like a new item.
func (s *Server) feedEdit(b map[string]any, scope string) (map[string]any, error) {
	actor := actorOf(scope)
	id := jsKeyStringOrEmpty(b, "id")
	prev := ""
	if old, ok := s.Feed.Get(id); ok {
		prev = old.Text
	}
	it, changed, err := s.Feed.Edit(id, b["text"], actor)
	if err != nil {
		return nil, err
	}
	var event any
	if changed && actor == "owner" {
		event = s.Relay.Publish("feed.edit", map[string]any{"source": "cloud-si", "id": it.ID, "feed_seq": it.Seq, "chat_id": it.ChatID, "thread_id": it.ThreadID, "text": it.Text, "previous": prev}).Seq()
	}
	if changed && actor == "relay" {
		go s.Wake.Fire(it)
	}
	versions := 0
	if it.Versions != nil {
		versions = len(*it.Versions)
	}
	return map[string]any{"seq": it.Seq, "id": it.ID, "rev": it.Rev, "changed": changed, "edited_at": it.EditedAt, "versions": versions, "event": event}, nil
}

// feedDelete is #2103 P6: a tombstone; an owner delete reaches the sessions as feed.delete (source cloud-si).
func (s *Server) feedDelete(b map[string]any, scope string) (map[string]any, error) {
	actor := actorOf(scope)
	it, changed, err := s.Feed.Remove(jsKeyStringOrEmpty(b, "id"), actor)
	if err != nil {
		return nil, err
	}
	var event any
	if changed && actor == "owner" {
		event = s.Relay.Publish("feed.delete", map[string]any{"source": "cloud-si", "id": it.ID, "feed_seq": it.Seq, "chat_id": it.ChatID, "thread_id": it.ThreadID}).Seq()
	}
	if changed && actor == "relay" {
		go s.Wake.Fire(it)
	}
	return map[string]any{"seq": it.Seq, "id": it.ID, "rev": it.Rev, "changed": changed, "deleted": true, "deleted_at": it.DeletedAt, "event": event}, nil
}

// feedRoute serves the /feed routes and reports whether it handled the request. Scope was checked by the caller.
func (s *Server) feedRoute(w http.ResponseWriter, r *http.Request, path, scope string) (bool, error) {
	m := r.Method
	switch {
	case m == "GET" && path == "/feed" && r.URL.Query().Has("before"):
		// #2103 P3: history older than `before` (no wait); cursor = the oldest seq returned, so the next page asks before it.
		q := r.URL.Query()
		before := qnum(q.Get("before"), 0)
		if math.IsNaN(before) || before < 0 {
			before = 0 // NaN -> 0 (empty page), as the Node relay
		}
		limit := jsInt(math.Min(math.Max(qnum(q.Get("limit"), 100), 1), 500))
		items, more := s.Feed.Before(before, limit)
		var cursor any = before
		if len(items) > 0 {
			cursor = items[0].Seq
		}
		writeJSON(w, 200, map[string]any{"ok": true, "head": s.Feed.Cursor(), "cursor": cursor, "more": more, "items": items, "topics": topicsJSON()})
	case m == "GET" && path == "/feed/search":
		q := r.URL.Query().Get("q")
		if len(q) > 200 {
			q = q[:200]
		}
		if strings.TrimSpace(q) == "" {
			writeJSON(w, 400, map[string]any{"ok": false, "error": "q required"})
			return true, nil
		}
		limit := jsInt(math.Min(math.Max(qnum(r.URL.Query().Get("limit"), 50), 1), 200))
		writeJSON(w, 200, map[string]any{"ok": true, "head": s.Feed.Cursor(), "q": q, "items": s.Feed.Search(q, limit)})
	case m == "GET" && path == "/feed/read":
		writeJSON(w, 200, map[string]any{"ok": true, "head": s.Feed.Cursor(), "marks": s.Feed.Reads()})
	case m == "POST" && path == "/feed/read":
		b, err := bodyObj(r, "chat_id")
		if err != nil {
			return true, err
		}
		var sv any = jsUndef{}
		if v, has := b["seq"]; has {
			sv = v
		}
		key, seq, changed, err := s.Feed.MarkRead(b["chat_id"], b["thread_id"], sv)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, map[string]any{"ok": true, "key": key, "seq": seq, "changed": changed})
	case m == "GET" && path == "/feed":
		q := r.URL.Query()
		after := qnum(q.Get("after"), 0)
		waitS := math.Min(qnum(q.Get("wait"), 0), s.Cfg.PollMaxWaitS)
		d := time.Millisecond // NaN waits fire at once, like setTimeout(NaN)
		if !math.IsNaN(waitS) {
			d = time.Duration(waitS * float64(time.Second))
		}
		limit := jsInt(math.Min(math.Max(qnum(q.Get("limit"), 100), 1), 500))
		if math.IsNaN(qnum(q.Get("limit"), 100)) {
			limit = 0
		}
		items, alive := s.Feed.WaitFor(after, d, limit, r.Context().Done())
		if !alive {
			return true, nil
		}
		var cursor any
		switch {
		case len(items) > 0:
			cursor = items[len(items)-1].Seq
		case math.IsNaN(after) || math.IsInf(after, 0):
			cursor = nil
		default:
			cursor = math.Max(after, 0)
		}
		writeJSON(w, 200, map[string]any{"ok": true, "head": s.Feed.Cursor(), "cursor": cursor, "items": items, "topics": topicsJSON()})
	case m == "GET" && path == "/feed/status":
		// Feed, FCM (dormant) and ntfy wake state (relay token only; the wake topics are never shown). Kept off /health so that shape stays identical to the Node relay's (parity).
		sent, failed, last := s.FCM.Stats()
		writeJSON(w, 200, map[string]any{"ok": true, "feedTokenConfigured": s.Cfg.FeedToken != "",
			"feed": map[string]any{"cursor": s.Feed.Cursor(), "items": s.Feed.Len(), "persist": s.Feed.Persist()},
			"fcm":  map[string]any{"state": s.FCM.State(), "sent": sent, "failed": failed, "lastError": last}, "wake": s.Wake.Status()})
	case m == "GET" && strings.HasPrefix(path, "/feed/file/"):
		id, err := url.PathUnescape(path[len("/feed/file/"):])
		if err != nil {
			return true, &httpErr{500, "URI malformed"}
		}
		it, ok := s.Feed.Get(id)
		var bytes []byte
		if ok && jsTruthy(it.File) {
			bytes = s.Feed.ReadFile(id)
		}
		if bytes == nil {
			writeJSON(w, 404, map[string]any{"ok": false, "error": "no such file"})
			return true, nil
		}
		if it.Deleted && scope == "feed" { // #2103 P6: the bytes stay for the sessions only
			writeJSON(w, 410, map[string]any{"ok": false, "error": "deleted"})
			return true, nil
		}
		f := it.FileMap()
		mime := "application/octet-stream"
		if v := f["mime"]; jsTruthy(v) {
			mime = jsString(v)
		}
		h := w.Header()
		h.Set("content-type", mime)
		h.Set("content-length", strconv.Itoa(len(bytes)))
		h.Set("content-disposition", fmt.Sprintf(`attachment; filename="%v"`, f["name"]))
		h.Set("x-content-type-options", "nosniff")
		w.WriteHeader(200)
		_, _ = w.Write(bytes)
	case m == "POST" && path == "/feed/answer":
		b, err := bodyObj(r, "poll_id")
		if err != nil {
			return true, err
		}
		res, err := s.feedAnswer(b)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, ok(res))
	case m == "POST" && path == "/feed/react":
		b, err := bodyObj(r, "id")
		if err != nil {
			return true, err
		}
		on := true
		if v, has := b["on"]; has && v == false {
			on = false
		}
		var emoji any = jsUndef{}
		if v, has := b["emoji"]; has {
			emoji = v
		}
		// #2103 P6: multi-reactor. The feed token is always the owner ("me"); the relay token names its reactor in `by`.
		var by any = "me"
		if scope != "feed" {
			by = "c3-bot"
			if v := b["by"]; v != nil {
				by = v
			}
		}
		it, err := s.Feed.React(jsKeyString(b, "id"), emoji, on, by)
		if err != nil {
			return true, err
		}
		if it == nil {
			writeJSON(w, 404, map[string]any{"ok": false, "error": "no such item, bad emoji name or bad reactor"})
			return true, nil
		}
		reactions := []any{}
		if it.Reactions != nil {
			reactions = *it.Reactions
		}
		reactors := []Reactor{}
		if it.Reactors != nil {
			reactors = *it.Reactors
		}
		writeJSON(w, 200, map[string]any{"ok": true, "seq": it.Seq, "reactions": reactions, "reactors": reactors})
	case m == "POST" && path == "/feed/edit":
		b, err := bodyObj(r, "id")
		if err != nil {
			return true, err
		}
		res, err := s.feedEdit(b, scope)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, ok(res))
	case m == "POST" && path == "/feed/delete":
		b, err := bodyObj(r, "id")
		if err != nil {
			return true, err
		}
		res, err := s.feedDelete(b, scope)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, ok(res))
	case m == "POST" && path == "/feed/send/file":
		bytes, err := readRaw(r, MaxFile)
		if err != nil {
			return true, err
		}
		res, err := s.feedSendFile(r.URL.Query(), bytes)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, ok(res))
	case m == "POST" && path == "/feed/send":
		b, err := bodyObj(r, "text")
		if err != nil {
			return true, err
		}
		res, err := s.feedSend(b)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, ok(res))
	case m == "POST" && path == "/feed/publish":
		b, err := bodyObj(r, "id")
		if err != nil {
			return true, err
		}
		p := make(map[string]any, len(b)+1)
		for k, v := range b {
			p[k] = v
		}
		if b["id"] != nil {
			p["id"] = b["id"]
		} else {
			p["id"] = b["publish_id"]
		}
		it, dup, err := s.Feed.Add(p)
		if err != nil {
			return true, err
		}
		var topic any
		if it.Topic != nil {
			topic = *it.Topic
		}
		writeJSON(w, 200, map[string]any{"ok": true, "seq": it.Seq, "id": it.ID, "duplicate": dup, "topic": topic, "surface": it.Surface})
	case m == "POST" && path == "/feed/publish/file":
		q := r.URL.Query()
		bytes, err := readRaw(r, MaxFile)
		if err != nil {
			return true, err
		}
		var id any = qOrNil(q, "id")
		if !jsTruthy(id) {
			id = qOrNil(q, "publish_id")
		}
		caption := ""
		if c := q.Get("caption"); c != "" {
			caption = b64Lenient(c)
		}
		it, dup, err := s.Feed.AddFile(FileParams{ID: id, Bytes: bytes, Name: qOrNil(q, "filename"), Mime: qOrNil(q, "mime"), Chat: qOrNil(q, "chat_id"), Thread: qOrNil(q, "thread_id"), Caption: caption})
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, map[string]any{"ok": true, "seq": it.Seq, "id": it.ID, "duplicate": dup})
	default:
		return false, nil
	}
	return true, nil
}
