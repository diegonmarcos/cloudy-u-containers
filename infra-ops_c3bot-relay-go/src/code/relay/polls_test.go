package relay

// #2087 polls, port of infra-ops_c3bot-relay test/polls.test.js.

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"
)

func pollAnswer(id int, pollID string, opts []any, uid int) map[string]any {
	return map[string]any{"update_id": num(id), "poll_answer": map[string]any{"poll_id": pollID, "option_ids": opts,
		"user": map[string]any{"id": num(uid), "username": "ann", "first_name": "Ann", "last_name": "Lee"}}}
}

func ids(v ...int) []any {
	out := []any{}
	for _, i := range v {
		out = append(out, num(i))
	}
	return out
}

func pollReg(id string) map[string]any {
	return map[string]any{"poll_id": id, "chat_id": num(-100), "thread_id": num(27), "message_id": num(555),
		"question": "[c3:abc123] Deploy?", "options": []any{"Approve", "Deny", "Later"}}
}

func TestAllowedUpdatesKeepMessageTypesAndAddPolls(t *testing.T) {
	want := []string{"message", "edited_message", "poll_answer", "poll"}
	if !reflect.DeepEqual(AllowedUpdates, want) {
		t.Fatal(AllowedUpdates)
	}
}

func TestPollAnswerCarriesTextsChatThreadQuestion(t *testing.T) {
	r := New(Options{AllowedFrom: []string{"42"}})
	r.RegisterPoll(pollReg("P1"))
	ev := r.IngestUpdate(pollAnswer(1, "P1", ids(0, 2), 42), "A")
	if ev == nil || ev["type"] != "telegram.poll_answer" {
		t.Fatalf("%v", ev)
	}
	if !reflect.DeepEqual(ev["options"], []any{"Approve", "Later"}) || ev["question"] != "[c3:abc123] Deploy?" ||
		ev["chat_id"] != num(-100) || ev["thread_id"] != num(27) || ev["poll_message_id"] != num(555) {
		t.Fatalf("%v", ev)
	}
	if f := ev["from"].(map[string]any); f["username"] != "ann" || f["name"] != "Ann Lee" {
		t.Fatalf("%v", f)
	}
}

func TestPollUpdateTeachesQuestionButNotChat(t *testing.T) {
	r := New(Options{AllowedFrom: []string{"42"}})
	pu := map[string]any{"update_id": num(1), "poll": map[string]any{"id": "P2", "question": "q?", "options": []any{map[string]any{"text": "a"}, map[string]any{"text": "b"}}}}
	if r.IngestUpdate(pu, "A") != nil {
		t.Fatal("a poll update is not an event")
	}
	ev := r.IngestUpdate(pollAnswer(2, "P2", ids(1), 42), "A")
	if !reflect.DeepEqual(ev["options"], []any{"b"}) || ev["question"] != "q?" || ev["chat_id"] != nil || ev["thread_id"] != nil || ev["poll_message_id"] != nil {
		t.Fatalf("%v", ev)
	}
	r.RegisterPoll(pollReg("P2"))
	r.IngestUpdate(pu, "A") // never overwrites the registered chat
	if r.IngestUpdate(pollAnswer(3, "P2", ids(0), 42), "A")["chat_id"] != num(-100) {
		t.Fatal("poll update overwrote the chat")
	}
}

func TestPollAnswerAllowlistDedupeRetractionUnknown(t *testing.T) {
	r := New(Options{AllowedFrom: []string{"42"}})
	r.RegisterPoll(pollReg("P1"))
	if r.IngestUpdate(pollAnswer(1, "P1", ids(0), 99), "A") != nil {
		t.Fatal("foreign voter surfaced")
	}
	if r.IngestUpdate(pollAnswer(2, "P1", ids(0), 42), "A") == nil || r.IngestUpdate(pollAnswer(2, "P1", ids(0), 42), "A") != nil {
		t.Fatal("dedupe")
	}
	if ev := r.IngestUpdate(pollAnswer(3, "P1", ids(), 42), "A"); !reflect.DeepEqual(ev["options"], []any{}) {
		t.Fatalf("%v", ev)
	}
	if ev := r.IngestUpdate(pollAnswer(4, "NOPE", ids(3), 42), "A"); !reflect.DeepEqual(ev["options"], []any{nil}) || ev["question"] != nil {
		t.Fatalf("%v", ev)
	}
}

func TestPollMapSurvivesRestartAndStaysBounded(t *testing.T) {
	f := filepath.Join(t.TempDir(), "s.json")
	a := New(Options{AllowedFrom: []string{"42"}, StatePath: f})
	a.pollMax = 2
	for _, id := range []string{"P1", "P2", "P3"} {
		a.RegisterPoll(pollReg(id))
	}
	a.Flush()
	b := New(Options{AllowedFrom: []string{"42"}, StatePath: f})
	b.pollMax = 2
	if !reflect.DeepEqual(b.pollOrder, []string{"P2", "P3"}) {
		t.Fatal(b.pollOrder)
	}
	if b.IngestUpdate(pollAnswer(1, "P3", ids(1), 42), "A")["options"].([]any)[0] != "Deny" {
		t.Fatal("restart lost the options")
	}
}

func TestCloudChatAnswerFilledFromLinkedTelegramPoll(t *testing.T) {
	r := New(Options{AllowedFrom: []string{"42"}})
	r.RegisterPoll(pollReg("P1"))
	body := map[string]any{"poll_id": "C1", "telegram_poll_id": "P1", "option_ids": ids(1), "from": map[string]any{"username": "diego"}}
	ev := r.IngestCloudChatAnswer(body)
	if ev["type"] != "cloudchat.poll_answer" || ev["source"] != "cloud-chat" || !reflect.DeepEqual(ev["options"], []any{"Deny"}) ||
		ev["thread_id"] != num(27) || ev["question"] != "[c3:abc123] Deploy?" || ev["telegram_poll_id"] != "P1" {
		t.Fatalf("%v", ev)
	}
	if r.IngestCloudChatAnswer(map[string]any{"option_ids": ids(0)}) != nil {
		t.Fatal("no poll_id must be refused")
	}
	_ = json.Number("")
}
