package server

// Port of test/fcm.test.js (#2092 P3): FCM data-message wake. A throwaway RSA key signs the JWT; Google is a local stub.

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type fcmStub struct {
	srv       *httptest.Server
	mu        sync.Mutex
	oauthHits int
	fcmHits   []fcmHit
	oauth     int // status of the OAuth endpoint
	send      int // status of the FCM endpoint
	hang      bool
}

type fcmHit struct {
	path, auth, body string
}

func newFCMStub(t *testing.T) *fcmStub {
	s := &fcmStub{oauth: 200, send: 200}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		defer s.mu.Unlock()
		if strings.HasPrefix(r.URL.Path, "/oauth") {
			s.oauthHits++
			w.WriteHeader(s.oauth)
			if s.oauth < 300 {
				_, _ = w.Write([]byte(`{"access_token":"AT","expires_in":3600}`))
			}
			return
		}
		s.fcmHits = append(s.fcmHits, fcmHit{r.URL.Path, r.Header.Get("authorization"), string(b)})
		w.WriteHeader(s.send)
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func pemKey(t *testing.T) (string, *rsa.PublicKey) {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKCS8PrivateKey(k)
	return string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})), &k.PublicKey
}

func fcmEnv(t *testing.T, s *fcmStub, key string) (func(string) string, *FCM) {
	sa, _ := json.Marshal(map[string]string{"client_email": "fcm@proj.iam.example", "private_key": key, "project_id": "proj-1", "token_uri": s.srv.URL + "/oauth/token"})
	env := func(k string) string {
		if k == "FCM_SERVICE_ACCOUNT_JSON" {
			return string(sa)
		}
		return ""
	}
	f := NewFCM(env)
	f.APIBase = s.srv.URL
	f.Log = func(map[string]any) {}
	return env, f
}

var fcmItem = Item{Seq: 7, ID: "abc", Kind: "poll", Surface: "group", Topic: func() *string { s := "approvals"; return &s }(), Text: "SECRET TEXT never in the wake"}

func TestFCMNotConfiguredIsSkippedNoRequestABrokenSecretIsNotConfiguredEither(t *testing.T) {
	s := newFCMStub(t)
	f := NewFCM(func(string) string { return "" })
	f.APIBase = s.srv.URL
	eqs(t, f.Fire(fcmItem), FCMResult{"skipped", "not configured"}, "skipped")
	eqs(t, len(s.fcmHits)+s.oauthHits, 0, "no request")
	eqs(t, f.State(), "unconfigured", "state")
	if fcmConfig(func(k string) string {
		if k == "FCM_SERVICE_ACCOUNT_JSON" {
			return "{nope"
		}
		return ""
	}) != nil || fcmConfig(func(k string) string {
		if k == "FCM_SERVICE_ACCOUNT_JSON" {
			return `{"client_email":"a"}`
		}
		return ""
	}) != nil {
		t.Fatal("a broken service account was accepted")
	}
}

func TestFCMTheJWTIsRS256OverTheServiceAccountAndVerifiesWithItsPublicKey(t *testing.T) {
	key, pub := pemKey(t)
	cfg := &FCMConfig{Email: "fcm@proj.iam.example", Key: key, Project: "proj-1", TokenURI: "https://oauth.example/token", Topic: "c3bot-feed"}
	jwt, err := SignJWT(cfg, time.UnixMilli(1_700_000_000_000))
	if err != nil {
		t.Fatal(err)
	}
	p := strings.Split(jwt, ".")
	eqs(t, len(p), 3, "three parts")
	dec := func(s string) []byte { b, _ := base64.RawURLEncoding.DecodeString(s); return b }
	var head, claims map[string]any
	_ = json.Unmarshal(dec(p[0]), &head)
	_ = json.Unmarshal(dec(p[1]), &claims)
	eqs(t, head["alg"], "RS256", "alg")
	eqs(t, []any{claims["iss"], claims["aud"], claims["scope"]}, []any{"fcm@proj.iam.example", "https://oauth.example/token", "https://www.googleapis.com/auth/firebase.messaging"}, "claims")
	eqs(t, claims["exp"].(float64)-claims["iat"].(float64), 3600, "one hour")
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, sum[:], dec(p[2])); err != nil {
		t.Fatal("signature does not verify:", err)
	}
}

func TestFCMTheWakeIsADataMessageToTheTopicWithIDsOnlyNeverTheText(t *testing.T) {
	key, _ := pemKey(t)
	s := newFCMStub(t)
	_, f := fcmEnv(t, s, key)
	eqs(t, f.Fire(fcmItem), FCMResult{"ok", ""}, "ok")
	if len(s.fcmHits) != 1 {
		t.Fatalf("hits: %v", s.fcmHits)
	}
	h := s.fcmHits[0]
	eqs(t, h.path, "/v1/projects/proj-1/messages:send", "url")
	eqs(t, h.auth, "Bearer AT", "bearer")
	var body map[string]map[string]any
	_ = json.Unmarshal([]byte(h.body), &body)
	m := body["message"]
	eqs(t, m["data"], map[string]any{"type": "c3bot_feed", "seq": "7", "id": "abc", "kind": "poll", "surface": "group", "topic_key": "approvals"}, "data")
	eqs(t, m["topic"], "c3bot-feed", "topic")
	if _, has := m["notification"]; has {
		t.Fatal("a notification, not a data message")
	}
	if strings.Contains(h.body, "SECRET TEXT") {
		t.Fatal("the text rides the wake")
	}
	f.Fire(fcmItem)
	eqs(t, s.oauthHits, 1, "the OAuth token is cached")
	eqs(t, m["android"], map[string]any{"priority": "high"}, "priority")
}

func TestFCMDownOrRefusingNeverPanicsA401DropsTheCachedTokenTheReasonCarriesNoSecret(t *testing.T) {
	key, _ := pemKey(t)
	var logs []map[string]any
	// unreachable: the FCM endpoint is closed
	s := newFCMStub(t)
	_, f := fcmEnv(t, s, key)
	f.Log = func(o map[string]any) { logs = append(logs, o) }
	f.APIBase = "http://127.0.0.1:1"
	eqs(t, f.Fire(fcmItem), FCMResult{"failed", "unreachable"}, "unreachable")
	eqs(t, f.State(), "error", "state after a failure")
	// OAuth refused
	s2 := newFCMStub(t)
	s2.oauth = 500
	_, g := fcmEnv(t, s2, key)
	eqs(t, g.Fire(fcmItem), FCMResult{"failed", "oauth http 500"}, "oauth")
	// FCM refuses
	s3 := newFCMStub(t)
	s3.send = 403
	_, h := fcmEnv(t, s3, key)
	eqs(t, h.Fire(fcmItem), FCMResult{"failed", "http 403"}, "http")
	// a 401 drops the cached token
	s4 := newFCMStub(t)
	s4.send = 401
	_, k := fcmEnv(t, s4, key)
	k.Fire(fcmItem)
	s4.send = 200
	k.Fire(fcmItem)
	eqs(t, s4.oauthHits, 2, "token fetched again after a 401")
	sent, failed, last := k.Stats()
	eqs(t, []any{sent, failed, last}, []any{1, 1, nil}, "stats: one refusal, then one success clears lastError")
	b, _ := json.Marshal(logs)
	if strings.Contains(string(b), "BEGIN") || strings.Contains(string(b), "AT") {
		t.Fatalf("a secret reached the log: %s", b)
	}
}
