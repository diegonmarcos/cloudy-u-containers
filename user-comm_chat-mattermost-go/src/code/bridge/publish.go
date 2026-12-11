package bridge

import (
	"bytes"
	clist "container/list"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// ---- /c3/publish (#2082 C3), port of handle_publish() in ntfy-bridge.py ------------------------------------------------

const (
	publishLRUMax       = 2000
	publishMaxTextRunes = 16000
	publishMaxFileBytes = 50 * 1024 * 1024
)

// publishState is the dedupe LRU of publish_ids and the lock that serialises publishing.
type publishState struct {
	mu   sync.Mutex
	seen map[string]*clist.Element
	lru  *clist.List // front = oldest
}

type seenEntry struct {
	id   string
	resp obj
}

func (p *publishState) init() {
	if p.seen == nil {
		p.seen = map[string]*clist.Element{}
		p.lru = clist.New()
	}
}

// pyQuote is urllib.parse.quote(s) (safe="/"): everything but letters, digits and _.-~ is percent-encoded.
func pyQuote(s string) string {
	var sb strings.Builder
	for _, c := range []byte(s) {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '_', c == '.', c == '-', c == '~', c == '/':
			sb.WriteByte(c)
		default:
			sb.WriteString("%" + strings.ToUpper(hex.EncodeToString([]byte{c})))
		}
	}
	return sb.String()
}

// normThread maps a Telegram thread id as it arrives (JSON number/string/null or a query string) to the declaration's
// telegram_thread: nil for the forum General thread, -1 for a value that is no thread id at all.
func normThread(v any) *int64 {
	neg := int64(-1)
	switch t := v.(type) {
	case nil:
		return nil
	case bool:
		if !t {
			return nil
		}
		one := int64(1)
		return &one
	case json.Number:
		if n, err := t.Int64(); err == nil {
			if n == 0 {
				return nil
			}
			return &n
		}
		if f, err := t.Float64(); err == nil && !math.IsInf(f, 0) && !math.IsNaN(f) {
			n := int64(f)
			if n == 0 {
				return nil
			}
			return &n
		}
		return &neg
	case string:
		if t == "" || t == "null" || t == "0" {
			return nil
		}
		if n, err := strconv.ParseInt(strings.TrimSpace(t), 10, 64); err == nil {
			return &n
		}
		return &neg
	}
	return &neg
}

// RoutePublish is route_publish(): the (group, topic) for a Telegram (chat_id, thread_id), ok=false when the chat is
// not declared. A thread no topic maps to goes to the group's unknown_thread topic.
func (b *Bridge) RoutePublish(chatID string, thread *int64) (ChatGroup, Topic, bool) {
	for _, g := range b.Cfg.ChatGroups.Groups {
		if g.Telegram == nil || g.Telegram.ChatID != chatID {
			continue
		}
		for _, t := range g.Topics {
			if (t.TelegramThread == nil && thread == nil) || (t.TelegramThread != nil && thread != nil && *t.TelegramThread == *thread) {
				return g, t, true
			}
		}
		for _, t := range g.Topics {
			if t.Slug == g.Telegram.UnknownThread {
				return g, t, true
			}
		}
	}
	return ChatGroup{}, Topic{}, false
}

func (b *Bridge) routeDM(chat string) (DMDecl, bool) {
	for _, d := range b.Cfg.ChatGroups.DMs {
		if d.TelegramChatID == chat {
			return d, true
		}
	}
	return DMDecl{}, false
}

// dmChannelID is the direct channel between the declared bot and the owner, created when missing ("" on failure).
func (b *Bridge) dmChannelID(d DMDecl, hdr Headers) string {
	user := d.User
	if user == "$MM_ADMIN_USERNAME" {
		user = b.Cfg.AdminUser
	}
	key := d.Bot + "|" + user
	b.gmu.Lock()
	id := b.dmIDs[key]
	b.gmu.Unlock()
	if id != "" {
		return id
	}
	me, err := b.mm("GET", "/users/me", hdr, nil)
	if err != nil || !me.OK() {
		return ""
	}
	owner, err := b.mm("GET", "/users/username/"+user, hdr, nil)
	if err != nil || !owner.OK() {
		return ""
	}
	mv, _ := me.JSON()
	ov, _ := owner.JSON()
	if s(o(mv)["username"]) != d.Bot {
		return ""
	}
	r, err := b.mm("POST", "/channels/direct", hdr, []string{s(o(mv)["id"]), s(o(ov)["id"])})
	if err != nil || !r.OK() {
		return ""
	}
	v, _ := r.JSON()
	id = s(o(v)["id"])
	b.gmu.Lock()
	if b.dmIDs == nil {
		b.dmIDs = map[string]string{}
	}
	b.dmIDs[key] = id
	b.gmu.Unlock()
	return id
}

func (b *Bridge) publishChannelID(g ChatGroup, t Topic) string {
	name := g.topicName(t)
	b.gmu.Lock()
	id, team, hdr := b.groupIDs[name], b.teamID, b.botHeaders
	b.gmu.Unlock()
	if id != "" {
		return id
	}
	if team != "" {
		if r, err := b.mm("GET", "/teams/"+team+"/channels/name/"+name, hdr, nil); err == nil && r.OK() {
			if v, err := r.JSON(); err == nil {
				id = s(o(v)["id"])
				b.setGroupChannel(name, id)
				return id
			}
		}
	}
	return ""
}

func (b *Bridge) publishPost(hdr Headers, channelID, publishID, message string, fileIDs []string, extra obj) (Resp, error) {
	sum := sha1.Sum([]byte(publishID))
	props := obj{"c3_publish_id": publishID}
	for k, v := range extra {
		props[k] = v
	}
	body := obj{
		"channel_id": channelID, "message": message,
		"props":           props,
		"pending_post_id": hex.EncodeToString(sum[:])[:26],
	}
	if len(fileIDs) > 0 {
		body["file_ids"] = fileIDs
	}
	return b.mm("POST", "/posts", hdr, body)
}

// HandlePublish is handle_publish(): the status and the response object for one publish request.
func (b *Bridge) HandlePublish(path string, header http.Header, body []byte) (int, obj) {
	if b.Cfg.PublishToken == "" {
		return 503, obj{"error": "publish disabled"}
	}
	want := []byte("Bearer " + b.Cfg.PublishToken)
	if subtle.ConstantTimeCompare([]byte(header.Get("Authorization")), want) != 1 {
		return 401, obj{"error": "unauthorized"}
	}
	u, _ := url.Parse(path)
	isFile := strings.HasPrefix(path, "/c3/publish/file")
	isPoll := strings.HasPrefix(path, "/c3/publish/poll")
	var pollPayload map[string]any
	var publishID, caption, filename string
	var chatRaw, threadRaw any
	if isFile {
		q := u.Query()
		publishID = q.Get("publish_id")
		chatRaw = q.Get("chat_id")
		if q.Has("thread_id") {
			threadRaw = q.Get("thread_id")
		}
		fn := strings.ReplaceAll(q.Get("filename"), "\\", "/")
		filename = fn[strings.LastIndex(fn, "/")+1:]
		if filename == "" {
			filename = "file"
		}
		raw, err := base64.StdEncoding.DecodeString(header.Get("X-C3-Caption-B64"))
		if err != nil || !utf8.Valid(raw) {
			return 400, obj{"error": "bad caption"}
		}
		caption = string(raw)
		if len(body) == 0 {
			return 400, obj{"error": "empty file"}
		}
	} else {
		var payload map[string]any
		dec := json.NewDecoder(bytes.NewReader(body))
		dec.UseNumber()
		if err := dec.Decode(&payload); err != nil || payload == nil {
			return 400, obj{"error": "bad request"}
		}
		pid, ok1 := payload["publish_id"]
		cid, ok2 := payload["chat_id"]
		txt, ok3 := payload["text"]
		if !ok1 || !ok2 || (!ok3 && !isPoll) {
			return 400, obj{"error": "bad request"}
		}
		threadRaw = payload["thread_id"]
		chatRaw = cid
		if !isPoll {
			ts, isStr := txt.(string)
			if !isStr || strings.TrimSpace(ts) == "" {
				return 400, obj{"error": "text required"}
			}
			caption = ts
		}
		pollPayload = payload
		ps, isStr := pid.(string)
		if !isStr {
			return 400, obj{"error": "publish_id and chat_id required"}
		}
		publishID = ps
	}
	chat := ""
	switch c := chatRaw.(type) {
	case string:
		chat = c
	case json.Number:
		chat = c.String()
	case nil:
	default:
		chat = "\x00" // python str(<other>) never equals a declared chat id
	}
	if n := len(publishID); n == 0 || n > 128 || chatRaw == nil || chat == "" {
		return 400, obj{"error": "publish_id and chat_id required"}
	}
	var poll obj
	if isPoll {
		if poll = parsePoll(pollPayload, publishID); poll == nil {
			return 400, obj{"error": "bad poll"}
		}
		caption = pollText(poll)
	}
	dm, isDM := b.routeDM(chat)
	var g ChatGroup
	var t Topic
	if !isDM {
		var ok bool
		g, t, ok = b.RoutePublish(chat, normThread(threadRaw))
		if !ok {
			return 200, obj{"mirrored": false, "reason": "chat not declared"}
		}
	}
	if r := []rune(caption); len(r) > publishMaxTextRunes {
		caption = string(r[:publishMaxTextRunes-1]) + "…"
	}
	b.pub.mu.Lock()
	defer b.pub.mu.Unlock()
	b.pub.init()
	if el, ok := b.pub.seen[publishID]; ok {
		b.pub.lru.MoveToBack(el)
		out := obj{"duplicate": true}
		for k, v := range el.Value.(*seenEntry).resp {
			out[k] = v
		}
		return 200, out
	}
	b.gmu.Lock()
	hdr := b.botHeaders
	b.gmu.Unlock()
	if hdr == nil {
		return 503, obj{"error": "bridge not ready"}
	}
	var channelID string
	if isDM {
		if channelID = b.dmChannelID(dm, hdr); channelID == "" {
			return 502, obj{"error": "dm channel missing"}
		}
	} else if channelID = b.publishChannelID(g, t); channelID == "" {
		return 502, obj{"error": "topic channel missing"}
	}
	var fileIDs []string
	if isFile {
		h := Headers{"Content-Type": "application/octet-stream"}
		for k, v := range hdr {
			h[k] = v
		}
		r, err := b.doRaw("POST", b.Cfg.MMURL+"/api/v4/files?channel_id="+channelID+"&filename="+pyQuote(filename), h, body, 60*time.Second)
		if err != nil {
			return 502, obj{"error": "upload failed: " + err.Error()}
		}
		if !r.OK() {
			return 502, obj{"error": "upload failed: " + strconv.Itoa(r.Status)}
		}
		v, _ := r.JSON()
		for _, f := range list(o(v)["file_infos"]) {
			fileIDs = append(fileIDs, s(o(f)["id"]))
		}
		if len(fileIDs) == 0 {
			return 502, obj{"error": "upload returned no file"}
		}
	}
	var extra obj
	if poll != nil {
		extra = pollProps(b, poll)
	}
	r, err := b.publishPost(hdr, channelID, publishID, caption, fileIDs, extra)
	if err != nil || !r.OK() {
		code := 0
		if err == nil {
			code = r.Status
		}
		return 502, obj{"error": "post failed: " + strconv.Itoa(code)}
	}
	pv, _ := r.JSON()
	topic := t.Slug
	if topic == "" {
		topic = t.Channel
	}
	resp := obj{"mirrored": true, "post_id": s(o(pv)["id"]), "group": g.Slug, "topic": topic}
	if isDM {
		resp = obj{"mirrored": true, "post_id": s(o(pv)["id"]), "dm": dm.Bot}
	}
	if poll != nil {
		resp["poll_id"] = poll["poll_id"]
	}
	b.pub.seen[publishID] = b.pub.lru.PushBack(&seenEntry{publishID, resp})
	for b.pub.lru.Len() > publishLRUMax {
		old := b.pub.lru.Front()
		b.pub.lru.Remove(old)
		delete(b.pub.seen, old.Value.(*seenEntry).id)
	}
	return 200, resp
}

func (b *Bridge) servePublish(w http.ResponseWriter, r *http.Request) {
	var status int
	var resp obj
	if r.ContentLength > publishMaxFileBytes {
		status, resp = 413, obj{"error": "too large"}
	} else {
		body, _ := io.ReadAll(io.LimitReader(r.Body, publishMaxFileBytes+1))
		status, resp = b.HandlePublish(r.URL.RequestURI(), r.Header, body)
	}
	out, _ := json.Marshal(resp)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(out)
}
