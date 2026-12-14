package server

// The C3 Bot FEED (#2092): the third independent delivery path of every c3-bot message (beside Telegram and Cloud Chat).
// Go port of feed.js. cloud-infra-mcp (and POST /send of this relay) publish each message here with its DM / group / topic /
// thread ids; Cloud SI reads it (through c3-public-api, feed token) without Mattermost. The feed is its own store: it never
// writes into the Telegram event ring, so the /poll, /events and /ws transcripts are unchanged. The state file
// (feed.json beside RELAY_STATE_FILE, {v:1, seq, items}) and the file directory (feed-files/<id>) have the shape the Node
// relay writes, so a restart can hand the feed from one implementation to the other.
//
// Item: {seq, id, ts, rev, kind: text|poll|file|owner, surface: dm|group, chat_id, thread_id, topic, topic_label, from, text,
//        poll?: {poll_id, telegram_poll_id, question, options[], multiple, chosen[]}, file?: {name, size, mime, caption}}.
// Ids are idempotent (`id` = the publisher's publish_id): a retry of the same message is a no-op. A changed item (a poll vote,
// a reaction) takes a new seq, so a reader holding a cursor sees it again and replaces the old one by id.
// #2103 P6: an edit keeps every earlier text in `versions` [{rev, ts, text}] and stamps edited_at; a delete is a TOMBSTONE
// (deleted, deleted_at, deleted_by; the last text moves into versions, nothing is hard-deleted, the file bytes stay for the
// sessions' audit trail). Only the author edits or deletes: the owner (feed token) its own items (from "me"), the relay token
// the c3-bot's items; polls are never edited. Reactions are multi-reactor: `reactors` [{emoji, by: [reactor...]}] in
// first-reaction order, and `reactions` stays the list of emoji names with at least one reactor (what older readers show).

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"c3bot-relay/relay"
)

// MaxFile is the attachment cap (5 MiB), the same for the publisher and the owner upload.
const MaxFile = 5 * 1024 * 1024

// #2103 P6 caps: earlier texts kept per item, distinct emoji per item (the old cap of the names list), reactors per emoji.
const (
	MaxVersions = 50
	MaxEmojis   = 24
	MaxReactors = 64
)

// Reactor is one emoji and who reacted with it (#2103 P6), in first-reaction order.
type Reactor struct {
	Emoji string   `json:"emoji"`
	By    []string `json:"by"`
}

// Version is one earlier text of an edited or deleted item (#2103 P6).
type Version struct {
	Rev  int    `json:"rev"`
	TS   any    `json:"ts"`
	Text string `json:"text"`
}

// Topic is one C3 forum topic: thread id -> key and label. Thread nil = Summary (general).
type Topic struct {
	Key    string   `json:"key"`
	Label  string   `json:"label"`
	Thread *float64 `json:"thread"`
}

func th(n float64) *float64 { return &n }

// Topics are the six C3 forum topics in the owner order (rules/relay-inbox.md, owner order 2026-12-11).
var Topics = []Topic{
	{"summary", "Summary", nil},
	{"questions", "Questions", th(5)},
	{"approvals", "Approvals", th(27)},
	{"running", "Running", th(6)},
	{"waiting", "Waiting", th(2)},
	{"done", "Done", th(7)},
}

// topicOf maps a thread id to its topic; nil or 1 = Summary, an unknown thread is topic-<n>.
func topicOf(thread *float64) Topic {
	if thread == nil || *thread == 1 {
		return Topics[0]
	}
	for _, t := range Topics {
		if t.Thread != nil && *t.Thread == *thread {
			return t
		}
	}
	n := fmtNum(*thread)
	return Topic{"topic-" + n, "Topic " + n, thread}
}

// FeedPoll is the poll part of a poll item.
type FeedPoll struct {
	PollID         string   `json:"poll_id"`
	TelegramPollID any      `json:"telegram_poll_id"`
	Question       string   `json:"question"`
	Options        []string `json:"options"`
	Multiple       bool     `json:"multiple"`
	Chosen         []int    `json:"chosen"`
}

// Item is one feed entry.
type Item struct {
	Seq               int64     `json:"seq"`
	ID                string    `json:"id"`
	TS                any       `json:"ts"`
	Rev               int       `json:"rev"`
	Kind              any       `json:"kind,omitempty"`
	Surface           string    `json:"surface"`
	ChatID            string    `json:"chat_id"`
	ThreadID          any       `json:"thread_id"`
	Topic             *string   `json:"topic"`
	TopicLabel        *string   `json:"topic_label"`
	From              any       `json:"from"`
	Text              string    `json:"text"`
	Poll              *FeedPoll `json:"poll,omitempty"`
	File              any       `json:"file,omitempty"`
	ReplyTo           string    `json:"reply_to,omitempty"`
	Reactions         *[]any    `json:"reactions,omitempty"`
	TelegramMessageID any       `json:"telegram_message_id,omitempty"`
	// #2103 P6
	Reactors  *[]Reactor `json:"reactors,omitempty"`
	Versions  *[]Version `json:"versions,omitempty"`
	EditedAt  any        `json:"edited_at,omitempty"`
	Deleted   bool       `json:"deleted,omitempty"`
	DeletedAt any        `json:"deleted_at,omitempty"`
	DeletedBy string     `json:"deleted_by,omitempty"`
}

func (it *Item) clone() Item {
	c := *it
	if it.Poll != nil {
		p := *it.Poll
		p.Options = append([]string{}, it.Poll.Options...)
		p.Chosen = append([]int{}, it.Poll.Chosen...)
		c.Poll = &p
	}
	if m, ok := it.File.(map[string]any); ok {
		n := make(map[string]any, len(m))
		for k, v := range m {
			n[k] = v
		}
		c.File = n
	}
	if it.Reactions != nil {
		r := append([]any{}, *it.Reactions...)
		c.Reactions = &r
	}
	if it.Reactors != nil {
		r := make([]Reactor, len(*it.Reactors))
		for i, x := range *it.Reactors {
			r[i] = Reactor{x.Emoji, append([]string{}, x.By...)}
		}
		c.Reactors = &r
	}
	if it.Versions != nil {
		v := append([]Version{}, *it.Versions...)
		c.Versions = &v
	}
	return c
}

// ThreadNum is the thread id as a number (nil when the item has none).
func (it Item) ThreadNum() (float64, bool) {
	switch t := it.ThreadID.(type) {
	case float64:
		return t, true
	case int64:
		return float64(t), true
	}
	return 0, false
}

// FileMap is the attachment metadata of a file item (nil otherwise).
func (it Item) FileMap() map[string]any {
	m, _ := it.File.(map[string]any)
	return m
}

type feedSub struct {
	id int
	fn func(Item)
}

// FeedOptions configure a Feed. Zero values take the Node defaults (2000 items, 100 files, 200 ms save delay).
type FeedOptions struct {
	StatePath string
	Max       int
	MaxFiles  int
	// GroupChat is given by C3BOT_FEED_GROUP_CHAT; else it is learned from the first group item. No chat id is spelled in
	// the code (guard chat-id-literal). DMChat is the one chat the relay already knows (C3BOT_ALLOWED_FROM, first entry).
	GroupChat, DMChat string
	SaveDelay         time.Duration
}

// Feed is the C3 Bot feed store.
type Feed struct {
	mu        sync.Mutex
	max       int
	maxFiles  int
	groupChat string
	dmChat    string
	items     []*Item
	seq       int64
	byID      map[string]*Item
	files     []string
	notify    chan struct{}
	subs      []feedSub
	nextSub   int
	memFiles  map[string][]byte
	reads     map[string]int64 // #2103 P4: the owner's read mark per chat (ChatKey -> seq), monotonic

	statePath string
	saveDelay time.Duration
	saveTimer *time.Timer
	persist   relay.Persist
}

// NewFeed builds the store and loads the state file when there is one.
func NewFeed(o FeedOptions) *Feed {
	f := &Feed{max: o.Max, maxFiles: o.MaxFiles, groupChat: o.GroupChat, dmChat: o.DMChat, byID: map[string]*Item{}, reads: map[string]int64{},
		notify: make(chan struct{}), statePath: o.StatePath, saveDelay: o.SaveDelay}
	if f.max <= 0 {
		f.max = 2000
	}
	if f.maxFiles <= 0 {
		f.maxFiles = 100
	}
	if f.saveDelay <= 0 {
		f.saveDelay = 200 * time.Millisecond
	}
	f.persist.Enabled = o.StatePath != ""
	if o.StatePath != "" {
		f.load()
	}
	return f
}

// Cursor is the sequence number of the newest item.
func (f *Feed) Cursor() int64 { f.mu.Lock(); defer f.mu.Unlock(); return f.seq }

// Len is the number of items held.
func (f *Feed) Len() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.items) }

// GroupChat is the group chat id (given or learned), "" while unknown.
func (f *Feed) GroupChat() string { f.mu.Lock(); defer f.mu.Unlock(); return f.groupChat }

// Persist is the state-file status.
func (f *Feed) Persist() relay.Persist { f.mu.Lock(); defer f.mu.Unlock(); return f.persist }

// Get returns a copy of the item with this id.
func (f *Feed) Get(id string) (Item, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	it := f.byID[id]
	if it == nil {
		return Item{}, false
	}
	return it.clone(), true
}

func (f *Feed) filesDir() string {
	if f.statePath == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(f.statePath), "feed-files")
}

func (f *Feed) load() {
	b, err := os.ReadFile(f.statePath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			e := "load: " + err.Error()
			f.persist.Error = &e
		}
		return
	}
	var j struct {
		Seq   json.Number            `json:"seq"`
		Items []*Item                `json:"items"`
		Reads map[string]json.Number `json:"reads"`
	}
	if err := json.Unmarshal(b, &j); err != nil {
		e := "load: " + err.Error()
		f.persist.Error = &e
		return
	}
	items := j.Items
	if len(items) > f.max {
		items = items[len(items)-f.max:]
	}
	var top int64
	for _, it := range items {
		if it == nil {
			continue
		}
		f.items = append(f.items, it)
		f.byID[it.ID] = it
		if it.Seq > top {
			top = it.Seq
		}
		if jsTruthy(it.File) {
			f.files = append(f.files, it.ID)
		}
		if f.groupChat == "" && it.Surface == "group" {
			f.groupChat = it.ChatID
		}
	}
	if len(f.files) > f.maxFiles {
		f.files = f.files[len(f.files)-f.maxFiles:]
	}
	f.seq = top
	if n, err := j.Seq.Int64(); err == nil && n > f.seq {
		f.seq = n
	}
	for k, v := range j.Reads {
		if n, err := v.Float64(); err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
			f.reads[k] = int64(n)
		}
	}
	f.persist.Loaded = true
}

func (f *Feed) save() {
	if f.statePath == "" {
		return
	}
	fail := func(err error) { e := "save: " + err.Error(); f.persist.Error = &e }
	if err := os.MkdirAll(filepath.Dir(f.statePath), 0o755); err != nil {
		fail(err)
		return
	}
	tmp := f.statePath + ".tmp"
	b, err := json.Marshal(map[string]any{"v": 1, "seq": f.seq, "items": f.items, "reads": f.reads})
	if err == nil {
		err = os.WriteFile(tmp, b, 0o644)
	}
	if err == nil {
		err = os.Rename(tmp, f.statePath)
	}
	if err != nil {
		fail(err)
		return
	}
	now := time.Now().UnixMilli()
	f.persist.LastSaveAt = &now
	f.persist.Error = nil
}

func (f *Feed) scheduleSave() {
	if f.statePath == "" || f.saveTimer != nil {
		return
	}
	f.saveTimer = time.AfterFunc(f.saveDelay, func() {
		f.mu.Lock()
		f.saveTimer = nil
		f.save()
		f.mu.Unlock()
	})
}

// Flush writes the state file now (shutdown, tests).
func (f *Feed) Flush() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.saveTimer != nil {
		f.saveTimer.Stop()
		f.saveTimer = nil
	}
	f.save()
}

// Subscribe registers fn for every new or changed item. fn runs outside the feed lock; a panicking one never blocks the rest.
func (f *Feed) Subscribe(fn func(Item)) (unsub func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextSub++
	id := f.nextSub
	f.subs = append(f.subs, feedSub{id, fn})
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		for i, s := range f.subs {
			if s.id == id {
				f.subs = append(f.subs[:i:i], f.subs[i+1:]...)
				return
			}
		}
	}
}

// surfaceOf is dm for the owner's chat, group for every other.
func (f *Feed) surfaceOf(chat string) string {
	if chat == f.dmChat || chat == "" {
		return "dm"
	}
	return "group"
}

// SurfaceOf is the exported form of surfaceOf.
func (f *Feed) SurfaceOf(chat string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.surfaceOf(chat)
}

var idRe = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,80}$`)
var emojiRe = regexp.MustCompile(`^[a-z0-9_+-]{1,32}$`)

// emission collects what subscribers must see, to be delivered after the lock is released.
type emission struct {
	items []Item
	subs  []feedSub
}

func (f *Feed) notifyLocked(it *Item, e *emission) {
	f.scheduleSave()
	e.items = append(e.items, it.clone())
	e.subs = append([]feedSub(nil), f.subs...)
	close(f.notify)
	f.notify = make(chan struct{})
}

func (e *emission) fire() {
	for _, it := range e.items {
		for _, s := range e.subs {
			func() {
				defer func() { _ = recover() }() // one bad subscriber never blocks the feed
				s.fn(it)
			}()
		}
	}
}

func (f *Feed) putLocked(it *Item, e *emission) {
	f.items = append(f.items, it)
	f.byID[it.ID] = it
	for len(f.items) > f.max {
		o := f.items[0]
		f.items = f.items[1:]
		delete(f.byID, o.ID)
		f.dropFile(o)
	}
	f.notifyLocked(it, e)
}

// Add stores one item; the same id again returns the stored one with dup=true and changes nothing. p is the publisher's body.
func (f *Feed) Add(p map[string]any) (Item, bool, error) {
	var e emission
	f.mu.Lock()
	it, dup, err := f.addLocked(p, &e)
	var out Item
	if it != nil {
		out = it.clone()
	}
	f.mu.Unlock()
	e.fire()
	return out, dup, err
}

func (f *Feed) addLocked(p map[string]any, e *emission) (*Item, bool, error) {
	var id string
	if jsTruthy(p["id"]) {
		id = strings.TrimSpace(jsString(p["id"]))
	}
	if !idRe.MatchString(id) {
		return nil, false, &httpErr{400, "id (publish_id, 1-80 of [A-Za-z0-9_.:-]) required"}
	}
	if old := f.byID[id]; old != nil {
		return old, true, nil
	}
	isPoll := p["kind"] == "poll"
	chat := f.dmChat
	if c, has := p["chat_id"]; has && c != nil && c != "" {
		chat = jsString(c)
	}
	surface := f.surfaceOf(chat)
	if surface == "group" && f.groupChat == "" {
		f.groupChat = chat
	}
	var thread *float64
	var threadID any
	if surface == "group" && p["thread_id"] != nil {
		if n := jsNumber(p["thread_id"]); n != 1 {
			thread = &n
			if !math.IsNaN(n) && !math.IsInf(n, 0) {
				threadID = n
			}
		}
	}
	it := &Item{Seq: f.seq + 1, ID: id, Rev: 1, Surface: surface, ChatID: chat, ThreadID: threadID}
	f.seq++
	if jsTruthy(p["ts"]) {
		it.TS = p["ts"]
	} else {
		it.TS = time.Now().UnixMilli()
	}
	if k, has := p["kind"]; has {
		it.Kind = k
	}
	if surface == "group" {
		t := topicOf(thread)
		it.Topic, it.TopicLabel = &t.Key, &t.Label
	}
	if jsTruthy(p["from"]) {
		it.From = p["from"]
	} else {
		it.From = "c3-bot"
	}
	if p["text"] != nil {
		it.Text = jsString(p["text"])
	}
	if isPoll {
		// Node builds the item literal first (the seq is spent), then maps the options: a bad options value fails after that.
		var options []string
		if jsTruthy(p["options"]) {
			l, ok := p["options"].([]any)
			if !ok {
				return nil, false, &httpErr{500, "(p.options || []).map is not a function"}
			}
			for _, o := range l {
				options = append(options, jsString(o))
			}
		}
		q := ""
		switch {
		case p["question"] != nil:
			q = jsString(p["question"])
		case p["text"] != nil:
			q = jsString(p["text"])
		}
		if options == nil {
			options = []string{}
		}
		it.Poll = &FeedPoll{PollID: id, TelegramPollID: p["telegram_poll_id"], Question: q, Options: options, Multiple: jsTruthy(p["multiple"]), Chosen: []int{}}
		it.Text = q
	}
	if jsTruthy(p["file"]) {
		it.File = p["file"]
	}
	if jsTruthy(p["reply_to"]) {
		it.ReplyTo = jsString(p["reply_to"])
	}
	f.putLocked(it, e)
	return it, false, nil
}

// ApplyAnswer records a vote on a poll item (Telegram poll_answer or Cloud SI): chosen = option indexes, in range, unique,
// ascending; the item moves to the head under a new seq. nil when no poll matches.
func (f *Feed) ApplyAnswer(pollID string, telegramPollID any, optionIDs any) (*Item, error) {
	var e emission
	f.mu.Lock()
	var it *Item
	tp := ""
	hasTP := telegramPollID != nil
	if hasTP {
		tp = jsString(telegramPollID)
	}
	for _, c := range f.items {
		if c.Poll == nil {
			continue
		}
		stored, _ := c.Poll.TelegramPollID.(string)
		storedIsStr := false
		if _, ok := c.Poll.TelegramPollID.(string); ok {
			storedIsStr = true
		}
		if c.Poll.PollID == pollID || (hasTP && storedIsStr && stored == tp) || (storedIsStr && stored == pollID) {
			it = c
			break
		}
	}
	if it == nil {
		f.mu.Unlock()
		return nil, nil
	}
	var ids []any
	if jsTruthy(optionIDs) {
		l, ok := optionIDs.([]any)
		if !ok {
			f.mu.Unlock()
			return nil, &httpErr{500, "(option_ids || []).map is not a function"}
		}
		ids = l
	}
	n := len(it.Poll.Options)
	set := map[int]bool{}
	for _, x := range ids {
		v := jsNumber(x)
		if v == math.Trunc(v) && !math.IsInf(v, 0) && v >= 0 && v < float64(n) {
			set[int(v)] = true
		}
	}
	chosen := make([]int, 0, len(set))
	for k := range set {
		chosen = append(chosen, k)
	}
	sort.Ints(chosen)
	it.Poll.Chosen = chosen
	f.touchLocked(it, &e)
	out := it.clone()
	f.mu.Unlock()
	e.fire()
	return &out, nil
}

// jsUndef is the JS value undefined (a body key that is absent), where the Node relay tells it apart from null.
type jsUndef struct{}

func (jsUndef) MarshalJSON() ([]byte, error) { return []byte("null"), nil }

var reactorRe = regexp.MustCompile(`^[A-Za-z0-9_.:@-]{1,64}$`)

// reactorsOf is the item's reactors; an item stored before #2103 P6 holds names only, and the owner was its only reactor.
func reactorsOf(it *Item) []Reactor {
	out := []Reactor{}
	if it.Reactors != nil {
		for _, x := range *it.Reactors {
			out = append(out, Reactor{x.Emoji, append([]string{}, x.By...)})
		}
		return out
	}
	if it.Reactions != nil {
		for _, n := range *it.Reactions {
			if s, ok := n.(string); ok && emojiRe.MatchString(s) {
				out = append(out, Reactor{s, []string{"me"}})
			}
		}
	}
	return out
}

// React is #2103 P6: a reaction by one reactor (the owner is "me"; the relay token names its reactor, default c3-bot).
// emoji and by are the body values as received; anything but a valid name string is refused (nil). A tombstone is 409.
func (f *Feed) React(id string, emoji any, on bool, by any) (*Item, error) {
	var e emission
	f.mu.Lock()
	it := f.byID[id]
	em, emOK := emoji.(string)
	who, byOK := by.(string)
	if it == nil || !emOK || !emojiRe.MatchString(em) || !byOK || !reactorRe.MatchString(who) {
		f.mu.Unlock()
		return nil, nil
	}
	if it.Deleted {
		f.mu.Unlock()
		return nil, &httpErr{409, "the item is deleted"}
	}
	rs := reactorsOf(it)
	idx := -1
	for i := range rs {
		if rs[i].Emoji == em {
			idx = i
			break
		}
	}
	if on {
		if idx < 0 && len(rs) < MaxEmojis {
			rs = append(rs, Reactor{em, []string{}})
			idx = len(rs) - 1
		}
		if idx >= 0 && len(rs[idx].By) < MaxReactors {
			has := false
			for _, b := range rs[idx].By {
				if b == who {
					has = true
				}
			}
			if !has {
				rs[idx].By = append(rs[idx].By, who)
			}
		}
	} else if idx >= 0 {
		kept := []string{}
		for _, b := range rs[idx].By {
			if b != who {
				kept = append(kept, b)
			}
		}
		rs[idx].By = kept
	}
	live := []Reactor{}
	names := []any{}
	for _, r := range rs {
		if len(r.By) > 0 {
			live = append(live, r)
			names = append(names, r.Emoji)
		}
	}
	it.Reactors = &live
	it.Reactions = &names
	f.touchLocked(it, &e)
	out := it.clone()
	f.mu.Unlock()
	e.fire()
	return &out, nil
}

// authorOf is #2103 P6: the owner (actor "owner") changes only its own items, the relay (actor "relay") only the c3-bot's.
func authorOf(it *Item, actor string) error {
	mine := it.From == "me"
	if (actor == "owner") != mine {
		return &httpErr{403, "only the author may edit or delete this item"}
	}
	return nil
}

func (it *Item) pushVersion() {
	ts := it.EditedAt
	if ts == nil {
		ts = it.TS
	}
	v := []Version{}
	if it.Versions != nil {
		v = append(v, *it.Versions...)
	}
	v = append(v, Version{it.Rev, ts, it.Text})
	if len(v) > MaxVersions {
		v = v[len(v)-MaxVersions:]
	}
	it.Versions = &v
}

func (it *Item) setCaption(t string) {
	n := map[string]any{}
	if m, ok := it.File.(map[string]any); ok {
		for k, v := range m {
			n[k] = v
		}
	}
	n["caption"] = t
	it.File = n
}

// Edit is #2103 P6: the earlier text goes into versions; the same text again is no change. A file item's caption is its text.
func (f *Feed) Edit(id string, text any, actor string) (Item, bool, error) {
	var e emission
	f.mu.Lock()
	it := f.byID[id]
	fail := func(err error) (Item, bool, error) { f.mu.Unlock(); return Item{}, false, err }
	if it == nil {
		return fail(&httpErr{404, "no such item"})
	}
	if err := authorOf(it, actor); err != nil {
		return fail(err)
	}
	if it.Deleted {
		return fail(&httpErr{409, "the item is deleted"})
	}
	if it.Poll != nil {
		return fail(&httpErr{409, "a poll cannot be edited"})
	}
	t := ""
	if s, ok := text.(string); ok {
		t = strings.TrimSpace(s)
	}
	if t == "" && !jsTruthy(it.File) {
		return fail(&httpErr{400, "text required"})
	}
	if t == it.Text {
		out := it.clone()
		f.mu.Unlock()
		return out, false, nil
	}
	it.pushVersion()
	it.Text = t
	if jsTruthy(it.File) {
		it.setCaption(t)
	}
	it.EditedAt = time.Now().UnixMilli()
	f.touchLocked(it, &e)
	out := it.clone()
	f.mu.Unlock()
	e.fire()
	return out, true, nil
}

// Remove is #2103 P6: a tombstone. The item is flagged, its text moves into versions, the file bytes and the poll stay.
// A second delete is no change.
func (f *Feed) Remove(id string, actor string) (Item, bool, error) {
	var e emission
	f.mu.Lock()
	it := f.byID[id]
	if it == nil {
		f.mu.Unlock()
		return Item{}, false, &httpErr{404, "no such item"}
	}
	if err := authorOf(it, actor); err != nil {
		f.mu.Unlock()
		return Item{}, false, err
	}
	if it.Deleted {
		out := it.clone()
		f.mu.Unlock()
		return out, false, nil
	}
	it.pushVersion()
	it.Text = ""
	if jsTruthy(it.File) {
		it.setCaption("")
	}
	it.Deleted = true
	it.DeletedAt = time.Now().UnixMilli()
	if actor == "owner" {
		it.DeletedBy = "me"
	} else if jsTruthy(it.From) {
		it.DeletedBy = jsString(it.From)
	} else {
		it.DeletedBy = "c3-bot"
	}
	f.touchLocked(it, &e)
	out := it.clone()
	f.mu.Unlock()
	e.fire()
	return out, true, nil
}

func (f *Feed) touchLocked(it *Item, e *emission) {
	for i, c := range f.items {
		if c == it {
			f.items = append(f.items[:i], f.items[i+1:]...)
			break
		}
	}
	f.seq++
	it.Seq = f.seq
	it.Rev++
	f.items = append(f.items, it)
	f.notifyLocked(it, e)
}

// SetTelegramID records the Telegram message id of a published message, learned after the send (routes a reply to it).
func (f *Feed) SetTelegramID(id string, messageID any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if it := f.byID[id]; it != nil && messageID != nil {
		it.TelegramMessageID = messageID
		f.scheduleSave()
	}
}

func (f *Feed) sinceLocked(after float64, limit int) []Item {
	out := []Item{}
	if limit <= 0 {
		return out
	}
	for _, it := range f.items {
		if float64(it.Seq) > after {
			out = append(out, it.clone())
			if len(out) >= limit {
				break
			}
		}
	}
	return out
}

// Before is #2103 P3: the page just older than `before` (oldest first, at most limit); more = still older ones exist.
func (f *Feed) Before(before float64, limit int) ([]Item, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	older := []*Item{}
	for _, it := range f.items {
		if float64(it.Seq) < before {
			older = append(older, it)
		}
	}
	start := 0
	if len(older) > limit {
		start = len(older) - limit
	}
	out := make([]Item, 0, len(older)-start)
	for _, it := range older[start:] {
		out = append(out, it.clone())
	}
	return out, len(older) > limit
}

// Search is #2103 P8: case-insensitive match over text, poll question and options, file name and from; newest first.
func (f *Feed) Search(q string, limit int) []Item {
	needle := strings.ToLower(strings.TrimSpace(q))
	out := []Item{}
	if needle == "" {
		return out
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for k := len(f.items) - 1; k >= 0 && len(out) < limit; k-- {
		it := f.items[k]
		if it.Deleted {
			continue // #2103 P6: a tombstone is never a hit
		}
		parts := []string{it.Text}
		if it.Poll != nil {
			parts = append(parts, it.Poll.Question)
			parts = append(parts, it.Poll.Options...)
		}
		if n, ok := it.FileMap()["name"].(string); ok {
			parts = append(parts, n)
		}
		if s, ok := it.From.(string); ok {
			parts = append(parts, s)
		}
		if strings.Contains(strings.ToLower(strings.Join(parts, "\n")), needle) {
			out = append(out, it.clone())
		}
	}
	return out
}

// ChatKey is #2103 P4: one key per chat, the DM or the group's topic thread (General = thread 1 = no thread).
func (f *Feed) ChatKey(chatID, threadID any) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.chatKeyLocked(chatID, threadID)
}

func (f *Feed) chatKeyLocked(chatID, threadID any) string {
	chat := f.dmChat
	if s, isStr := chatID.(string); chatID != nil && !(isStr && s == "") {
		chat = jsString(chatID)
	}
	thread := ""
	if f.surfaceOf(chat) == "group" && threadID != nil {
		if n := jsNumber(threadID); n != 1 {
			thread = strconv.FormatFloat(n, 'f', -1, 64)
		}
	}
	return chat + ":" + thread
}

// MarkRead is #2103 P4: a monotonic read mark (it never moves back); seq must be 0..head.
func (f *Feed) MarkRead(chatID, threadID, seq any) (string, int64, bool, error) {
	n := math.NaN() // +undefined is NaN; +null is 0, as in the Node relay
	if _, undef := seq.(jsUndef); !undef {
		n = math.Floor(jsNumber(seq))
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n > float64(f.seq) {
		return "", 0, false, &httpErr{400, "seq must be 0..head"}
	}
	key := f.chatKeyLocked(chatID, threadID)
	changed := int64(n) > f.reads[key]
	if changed {
		f.reads[key] = int64(n)
		f.scheduleSave()
	}
	return key, f.reads[key], changed, nil
}

// Reads is a copy of every read mark.
func (f *Feed) Reads() map[string]int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make(map[string]int64, len(f.reads))
	for k, v := range f.reads {
		out[k] = v
	}
	return out
}

// Since returns the items with seq > after, at most limit (a NaN after matches nothing, as in JS).
func (f *Feed) Since(after float64, limit int) []Item {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sinceLocked(after, limit)
}

// WaitFor is the long-poll primitive: items after `after`, or an empty slice when wait elapses; alive=false when done closes.
func (f *Feed) WaitFor(after float64, wait time.Duration, limit int, done <-chan struct{}) ([]Item, bool) {
	f.mu.Lock()
	now := f.sinceLocked(after, limit)
	ch := f.notify
	f.mu.Unlock()
	if len(now) > 0 || wait <= 0 {
		return now, true
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	for {
		select {
		case <-ch:
			f.mu.Lock()
			items := f.sinceLocked(after, limit)
			ch = f.notify
			f.mu.Unlock()
			if len(items) > 0 {
				return items, true
			}
		case <-t.C:
			return f.Since(after, limit), true
		case <-done:
			return nil, false
		}
	}
}

// FilterItems filters by surface and/or topic for a reader that wants one chat.
func FilterItems(items []Item, surface, topic string) []Item {
	var out []Item
	for _, i := range items {
		if (surface == "" || i.Surface == surface) && (topic == "" || (i.Topic != nil && *i.Topic == topic)) {
			out = append(out, i)
		}
	}
	return out
}

// ---- attachments: raw bytes under <state dir>/feed-files/<id>, bounded in count and size; metadata rides the item ----

func (f *Feed) saveFile(id string, b []byte) error {
	d := f.filesDir()
	if d == "" {
		if f.memFiles == nil {
			f.memFiles = map[string][]byte{}
		}
		f.memFiles[id] = b
		return nil
	}
	if err := os.MkdirAll(d, 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(d, id), b, 0o644)
}

// ReadFile returns the bytes of a stored attachment; a path is never an id.
func (f *Feed) ReadFile(id string) []byte {
	if !idRe.MatchString(id) {
		return nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	d := f.filesDir()
	if d == "" {
		return f.memFiles[id]
	}
	b, err := os.ReadFile(filepath.Join(d, id))
	if err != nil {
		return nil
	}
	return b
}

func (f *Feed) dropFile(it *Item) {
	if !jsTruthy(it.File) {
		return
	}
	if d := f.filesDir(); d != "" {
		_ = os.Remove(filepath.Join(d, it.ID))
	} else {
		delete(f.memFiles, it.ID)
	}
}

var unsafeName = regexp.MustCompile(`[^A-Za-z0-9_.\- ]+`)

// FileParams are the arguments of AddFile; ID, Name, Mime, Chat and Thread are nil when the caller did not give them.
type FileParams struct {
	ID, Name, Mime, Chat, Thread any
	Bytes                        []byte
	Caption                      string
	Kind                         string
	From                         any
	ReplyTo                      string
}

// AddFile stores an attachment item (kind file, or owner for an upload from Cloud SI) and its bytes.
func (f *Feed) AddFile(a FileParams) (Item, bool, error) {
	if len(a.Bytes) > MaxFile {
		return Item{}, false, &httpErr{413, fmt.Sprintf("file over %d bytes", MaxFile)}
	}
	name := "file"
	if jsTruthy(a.Name) {
		name = jsString(a.Name)
	}
	name = unsafeName.ReplaceAllString(name, "_")
	if len(name) > 120 {
		name = name[:120]
	}
	mime := "application/octet-stream"
	if jsTruthy(a.Mime) {
		mime = jsString(a.Mime)
	}
	kind := a.Kind
	if kind == "" {
		kind = "file"
	}
	p := map[string]any{"id": a.ID, "kind": kind, "text": a.Caption, "chat_id": a.Chat, "thread_id": a.Thread,
		"file": map[string]any{"name": name, "size": len(a.Bytes), "mime": mime, "caption": a.Caption}}
	if a.From != nil {
		p["from"] = a.From
	}
	if a.ReplyTo != "" {
		p["reply_to"] = a.ReplyTo
	}
	var e emission
	f.mu.Lock()
	it, dup, err := f.addLocked(p, &e)
	var saveErr error
	if err == nil && !dup {
		saveErr = f.saveFile(it.ID, a.Bytes)
		f.files = append(f.files, it.ID)
		for len(f.files) > f.maxFiles {
			oid := f.files[0]
			f.files = f.files[1:]
			if o := f.byID[oid]; o != nil {
				f.dropFile(o)
				n := map[string]any{}
				if m, ok := o.File.(map[string]any); ok {
					for k, v := range m {
						n[k] = v
					}
				}
				n["expired"] = true
				o.File = n
			}
		}
	}
	var out Item
	if it != nil {
		out = it.clone()
	}
	f.mu.Unlock()
	e.fire()
	if err == nil && saveErr != nil {
		err = &httpErr{500, saveErr.Error()}
	}
	return out, dup, err
}
