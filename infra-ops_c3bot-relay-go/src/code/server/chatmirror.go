package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// ChatMirrorTimeout is the budget of one mirror call (#2082 C6, same as chatmirror.js).
const ChatMirrorTimeout = 5 * time.Second

func newPublishID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// mirrorSend publishes one relayed message to the Cloud Chat bridge (POST {url}/c3/publish, bearer C3_PUBLISH_TOKEN).
// Fire-and-forget: the caller runs it in a goroutine and never waits; it never panics and logs only an error class.
// Off (returns "skipped") unless both the URL and the token are configured.
func (s *Server) mirrorSend(chat, thread any, text string) string {
	url, tok := strings.TrimRight(strings.TrimSpace(s.Cfg.ChatPublishURL), "/"), strings.TrimSpace(s.Cfg.ChatPublishToken)
	if url == "" || tok == "" {
		return "skipped"
	}
	defer func() { _ = recover() }()
	body, _ := json.Marshal(map[string]any{"publish_id": newPublishID(), "chat_id": fmt.Sprint(chat), "thread_id": thread, "text": text})
	ctx, cancel := context.WithTimeout(context.Background(), ChatMirrorTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", url+"/c3/publish", bytes.NewReader(body))
	if err != nil {
		return "failed"
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "failed"
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return "failed"
	}
	return "ok"
}
