package server

// #2092 P3: Google FCM data-message wake for Cloud SI on every new C3 Bot feed item, so the app updates without polling
// (Go port of fcm.js). FCM HTTP v1 (the legacy server key API is shut down): a Google service account JSON in the secret
// FCM_SERVICE_ACCOUNT_JSON (.secrets only, never logged) signs an RS256 JWT, which is exchanged for a short-lived OAuth token
// (scope firebase.messaging); the message goes to the topic FCM_TOPIC (default c3bot-feed) as a DATA message with ids only
// (never message text), so the phone then pulls the feed over its fleet-bearer route. Not configured = off, reported by
// /feed/status as fcm.state "unconfigured". Fire NEVER returns an error and is never awaited by a publish: a failing FCM
// never blocks a sink or the feed.

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// FCMConfig is the parsed service account.
type FCMConfig struct {
	Email, Key, Project, TokenURI, Topic string
}

// fcmConfig reads FCM_SERVICE_ACCOUNT_JSON (and FCM_TOPIC); nil when unset or not a usable service account.
func fcmConfig(getenv func(string) string) *FCMConfig {
	raw := strings.TrimSpace(getenv("FCM_SERVICE_ACCOUNT_JSON"))
	if raw == "" {
		return nil
	}
	var j struct {
		ClientEmail string `json:"client_email"`
		PrivateKey  string `json:"private_key"`
		ProjectID   string `json:"project_id"`
		TokenURI    string `json:"token_uri"`
	}
	if err := json.Unmarshal([]byte(raw), &j); err != nil || j.ClientEmail == "" || j.PrivateKey == "" || j.ProjectID == "" {
		return nil
	}
	c := &FCMConfig{Email: j.ClientEmail, Key: j.PrivateKey, Project: j.ProjectID, TokenURI: j.TokenURI, Topic: getenv("FCM_TOPIC")}
	if c.TokenURI == "" {
		c.TokenURI = "https://oauth2.googleapis.com/token"
	}
	if c.Topic == "" {
		c.Topic = "c3bot-feed"
	}
	return c
}

func b64u(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// SignJWT is the RS256 JWT of the service account (scope firebase.messaging, one hour).
func SignJWT(cfg *FCMConfig, now time.Time) (string, error) {
	blk, _ := pem.Decode([]byte(cfg.Key))
	if blk == nil {
		return "", errors.New("private key is not PEM")
	}
	var key *rsa.PrivateKey
	if k, err := x509.ParsePKCS8PrivateKey(blk.Bytes); err == nil {
		rk, ok := k.(*rsa.PrivateKey)
		if !ok {
			return "", errors.New("private key is not RSA")
		}
		key = rk
	} else if k, err := x509.ParsePKCS1PrivateKey(blk.Bytes); err == nil {
		key = k
	} else {
		return "", errors.New("private key does not parse")
	}
	iat := now.Unix()
	head := b64u([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, _ := json.Marshal(struct {
		Iss   string `json:"iss"`
		Scope string `json:"scope"`
		Aud   string `json:"aud"`
		Iat   int64  `json:"iat"`
		Exp   int64  `json:"exp"`
	}{cfg.Email, "https://www.googleapis.com/auth/firebase.messaging", cfg.TokenURI, iat, iat + 3600})
	body := head + "." + b64u(claims)
	sum := sha256.Sum256([]byte(body))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return body + "." + b64u(sig), nil
}

// WakeMessage is the wake: ids only (seq to pull from, the item's kind/surface/topic so the app can badge before it pulls).
func WakeMessage(cfg *FCMConfig, it Item) map[string]any {
	data := map[string]any{"type": "c3bot_feed", "seq": fmt.Sprint(it.Seq), "id": it.ID, "surface": it.Surface, "topic_key": ""}
	if it.Kind != nil {
		data["kind"] = jsString(it.Kind)
	}
	if it.Topic != nil {
		data["topic_key"] = *it.Topic
	}
	return map[string]any{"message": map[string]any{"topic": cfg.Topic, "data": data, "android": map[string]any{"priority": "high"}}}
}

// FCMResult is the outcome of one Fire: status ok | failed | skipped and a reason class (never a URL, a key or a token).
type FCMResult struct{ Status, Reason string }

type fcmReasonErr struct{ reason string }

func (e *fcmReasonErr) Error() string { return e.reason }

// FCM is the wake sender.
type FCM struct {
	Getenv  func(string) string
	Client  *http.Client
	Timeout time.Duration
	Now     func() time.Time
	APIBase string // https://fcm.googleapis.com
	Log     func(map[string]any)

	mu        sync.Mutex
	tok       string
	exp       time.Time
	sent      int
	failed    int
	skipped   int
	lastError *string
}

// NewFCM reads its configuration from getenv (os.Getenv when nil) at every Fire, like the Node sender.
func NewFCM(getenv func(string) string) *FCM {
	if getenv == nil {
		getenv = os.Getenv
	}
	return &FCM{Getenv: getenv, Client: http.DefaultClient, Timeout: 8 * time.Second, Now: time.Now, APIBase: "https://fcm.googleapis.com",
		Log: func(o map[string]any) {
			b, _ := json.Marshal(o)
			fmt.Fprintln(os.Stdout, string(b))
		}}
}

// State is unconfigured | ready | error.
func (f *FCM) State() string {
	if fcmConfig(f.Getenv) == nil {
		return "unconfigured"
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failed > 0 && f.lastError != nil {
		return "error"
	}
	return "ready"
}

// Stats are the counters of /feed/status.
func (f *FCM) Stats() (sent, failed int, lastError any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.lastError != nil {
		lastError = *f.lastError
	}
	return f.sent, f.failed, lastError
}

func (f *FCM) token(ctx context.Context, cfg *FCMConfig) (string, error) {
	f.mu.Lock()
	if f.tok != "" && f.Now().Before(f.exp.Add(-time.Minute)) {
		t := f.tok
		f.mu.Unlock()
		return t, nil
	}
	f.mu.Unlock()
	jwt, err := SignJWT(cfg, f.Now())
	if err != nil {
		return "", err
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {jwt}}
	req, err := http.NewRequestWithContext(ctx, "POST", cfg.TokenURI, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("content-type", "application/x-www-form-urlencoded")
	resp, err := f.Client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return "", &fcmReasonErr{fmt.Sprintf("oauth http %d", resp.StatusCode)}
	}
	var j struct {
		AccessToken string      `json:"access_token"`
		ExpiresIn   json.Number `json:"expires_in"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&j); err != nil {
		return "", err
	}
	if j.AccessToken == "" {
		return "", &fcmReasonErr{"oauth: no token"}
	}
	secs := 3600.0
	if n, err := j.ExpiresIn.Float64(); err == nil && n != 0 {
		secs = n
	}
	f.mu.Lock()
	f.tok, f.exp = j.AccessToken, f.Now().Add(time.Duration(secs*1000)*time.Millisecond)
	f.mu.Unlock()
	return j.AccessToken, nil
}

func (f *FCM) fail(reason string, extra map[string]any) FCMResult {
	f.mu.Lock()
	f.failed++
	f.lastError = &reason
	f.mu.Unlock()
	o := map[string]any{"log": "fcm", "status": "failed"}
	for k, v := range extra {
		o[k] = v
	}
	func() {
		defer func() { _ = recover() }() // logging never breaks a publish
		if f.Log != nil {
			f.Log(o)
		}
	}()
	return FCMResult{"failed", reason}
}

// Fire sends the wake for one item. It never panics and never returns an error.
func (f *FCM) Fire(it Item) (res FCMResult) {
	defer func() {
		if r := recover(); r != nil {
			res = f.fail("unreachable", map[string]any{"reason": "unreachable"})
		}
	}()
	cfg := fcmConfig(f.Getenv)
	if cfg == nil {
		f.mu.Lock()
		f.skipped++
		f.mu.Unlock()
		return FCMResult{"skipped", "not configured"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), f.Timeout)
	defer cancel()
	reasonOf := func(err error) string { // a class, never a URL, a key or a token
		var re *fcmReasonErr
		switch {
		case errors.As(err, &re):
			return re.reason
		case errors.Is(err, context.DeadlineExceeded):
			return "timeout"
		}
		return "unreachable"
	}
	t, err := f.token(ctx, cfg)
	if err != nil {
		r := reasonOf(err)
		return f.fail(r, map[string]any{"reason": r})
	}
	body, _ := json.Marshal(WakeMessage(cfg, it))
	req, err := http.NewRequestWithContext(ctx, "POST", fmt.Sprintf("%s/v1/projects/%s/messages:send", f.APIBase, url.PathEscape(cfg.Project)), strings.NewReader(string(body)))
	if err != nil {
		return f.fail("unreachable", map[string]any{"reason": "unreachable"})
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("authorization", "Bearer "+t)
	resp, err := f.Client.Do(req)
	if err != nil {
		r := reasonOf(err)
		return f.fail(r, map[string]any{"reason": r})
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode == 401 {
		f.mu.Lock()
		f.tok, f.exp = "", time.Time{}
		f.mu.Unlock()
	}
	if resp.StatusCode >= 300 {
		return f.fail(fmt.Sprintf("http %d", resp.StatusCode), map[string]any{"http": resp.StatusCode})
	}
	f.mu.Lock()
	f.sent++
	f.lastError = nil
	f.mu.Unlock()
	return FCMResult{"ok", ""}
}
