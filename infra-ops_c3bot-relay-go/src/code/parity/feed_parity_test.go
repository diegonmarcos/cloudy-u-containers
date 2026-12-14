//go:build parity

package parity

// Parity of the read scope (#2065) and the C3 Bot feed (#2092), including the owner attachments (POST /feed/send/file,
// #2092 follow-up): the same request sequence against the Node relay and the Go port, identical transcripts required.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var (
	readBearer = map[string]string{"Authorization": "Bearer " + readTk}
	readPublic = map[string]string{"Authorization": "Bearer fleet-edge-bearer", "X-Relay-Authorization": "Bearer " + readTk}
	feedBearer = map[string]string{"Authorization": "Bearer " + feedTk}
	feedPublic = map[string]string{"Authorization": "Bearer fleet-edge-bearer", "X-Relay-Authorization": "Bearer " + feedTk}
	fullXHdr   = map[string]string{"Authorization": "Bearer fleet-edge-bearer", "X-Relay-Authorization": "Bearer " + token}
)

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

// readScope: the read token reads and holds the lease, nothing else; both header shapes; never in the URL.
func (im *impl) readScope() {
	im.http("rs-poll-read", "GET", prefix+"/poll?after=0&wait=0", readBearer, "")
	im.http("rs-poll-public", "GET", prefix+"/poll?after=0&wait=0", readPublic, "")
	im.http("rs-poll-query", "GET", prefix+"/poll?after=0&wait=0&token="+readTk, nil, "")
	im.http("rs-send", "POST", prefix+"/send", readBearer, `{"text":"never"}`)
	im.http("rs-send-public", "POST", prefix+"/send", readPublic, `{"text":"never"}`)
	im.http("rs-claim", "POST", prefix+"/claim", readPublic, `{"session":"c3:READ01","ttl":60}`)
	im.http("rs-claim-get", "GET", prefix+"/claim", readBearer, "")
	im.http("rs-release", "POST", prefix+"/release", readBearer, `{"session":"c3:READ01"}`)
	im.http("rs-polls-register", "POST", prefix+"/polls/register", readBearer, `{"poll_id":"X"}`)
	im.http("rs-feed", "GET", prefix+"/feed", readBearer, "")
	im.http("rs-wrong-xheader", "GET", prefix+"/poll?wait=0", map[string]string{"X-Relay-Authorization": "Bearer nope"}, "")
	im.http("rs-fleet-bearer-alone", "GET", prefix+"/poll?wait=0", map[string]string{"Authorization": "Bearer fleet-edge-bearer"}, "")
	im.http("rs-full-xheader", "GET", prefix+"/claim", fullXHdr, "")
	im.http("rs-publish-read", "POST", prefix+"/publish", readBearer, `{"nonce":"n1"}`)
	im.http("rs-publish-badnonce", "POST", prefix+"/publish", bearer, `{"nonce":"bad nonce/x"}`)
	im.http("rs-publish-nononce", "POST", prefix+"/publish", bearer, `{}`)
	im.http("rs-publish", "POST", prefix+"/publish", bearer, `{"nonce":"probe-1"}`)
	im.http("rs-publish-event", "GET", prefix+"/poll?after=0&wait=0&token="+token, nil, "")
}

// feedScenario drives every feed route; ids the relay makes for itself are normalised by the harness.
func (im *impl) feedScenario() {
	pub := prefix + "/feed/publish"
	im.http("fd-pub-nobearer", "POST", pub, nil, `{"id":"n1","kind":"text","text":"x"}`)
	im.http("fd-pub-feedtoken", "POST", pub, feedBearer, `{"id":"n1","kind":"text","text":"x"}`)
	im.http("fd-pub-readtoken", "POST", pub, readBearer, `{"id":"n1","kind":"text","text":"x"}`)
	im.http("fd-pub-group", "POST", pub, bearer, `{"id":"n1","kind":"text","chat_id":"-100777","thread_id":7,"text":"[c3:abc123] shipped"}`)
	im.http("fd-pub-dup", "POST", pub, bearer, `{"id":"n1","kind":"text","text":"again"}`)
	im.http("fd-pub-badid", "POST", pub, bearer, `{"id":"a b","kind":"text"}`)
	im.http("fd-pub-noid", "POST", pub, bearer, `{}`)
	im.http("fd-pub-nullbody", "POST", pub, bearer, `null`)
	im.http("fd-pub-badjson", "POST", pub, bearer, `{bad`)
	im.http("fd-pub-publishid", "POST", pub, bearer, `{"publish_id":"n3","kind":"text","text":"by publish_id"}`)
	im.http("fd-pub-dm-thread", "POST", pub, bearer, `{"id":"n4","kind":"text","chat_id":"42","thread_id":6,"text":"dm"}`)
	im.http("fd-pub-dm-number-chat", "POST", pub, bearer, `{"id":"n4b","kind":"text","chat_id":42,"text":"dm by number"}`)
	im.http("fd-pub-general", "POST", pub, bearer, `{"id":"n5","kind":"text","chat_id":"-100777","text":"general"}`)
	im.http("fd-pub-thread-one", "POST", pub, bearer, `{"id":"n5b","kind":"text","chat_id":"-100777","thread_id":1,"text":"thread one is general"}`)
	im.http("fd-pub-thread-nan", "POST", pub, bearer, `{"id":"n6","kind":"text","chat_id":"-100777","thread_id":"abc","text":"odd thread"}`)
	im.http("fd-pub-thread-str", "POST", pub, bearer, `{"id":"n7","kind":"text","chat_id":"-100777","thread_id":"27","text":"thread as a string"}`)
	im.http("fd-pub-unknown-thread", "POST", pub, bearer, `{"id":"n8","kind":"text","chat_id":"-100777","thread_id":99,"text":"unknown topic"}`)
	im.http("fd-pub-number-text", "POST", pub, bearer, `{"id":"n9","kind":"text","text":12.50}`)
	im.http("fd-pub-from-ts", "POST", pub, bearer, `{"id":"n10","kind":"text","text":"x","from":"cloud","ts":1700000000000}`)
	im.http("fd-pub-reply-to", "POST", pub, bearer, `{"id":"n11","kind":"text","text":"x","reply_to":"n1"}`)
	im.http("fd-pub-poll", "POST", pub, bearer, `{"id":"poll1","kind":"poll","chat_id":"-100777","thread_id":27,"question":"[c3:abc123] Deploy api?","options":["Approve","Deny","Later"],"telegram_poll_id":"TG1"}`)
	im.http("fd-pub-poll-multiple", "POST", pub, bearer, `{"id":"poll2","kind":"poll","text":"which?","options":[1,2],"multiple":true}`)
	im.http("fd-pub-poll-badoptions", "POST", pub, bearer, `{"id":"poll-bad","kind":"poll","options":"x"}`)
	// reading
	im.http("fd-feed", "GET", prefix+"/feed?after=0", feedBearer, "")
	im.http("fd-feed-public", "GET", prefix+"/feed?after=0&limit=3", feedPublic, "")
	im.http("fd-feed-relay-token", "GET", prefix+"/feed?after=5&limit=2", bearer, "")
	im.http("fd-feed-query-token", "GET", prefix+"/feed?token="+feedTk, nil, "")
	im.http("fd-feed-limit-nan", "GET", prefix+"/feed?after=0&limit=abc", feedBearer, "")
	im.http("fd-feed-limit-zero", "GET", prefix+"/feed?after=0&limit=0", feedBearer, "")
	im.http("fd-feed-after-nan", "GET", prefix+"/feed?after=abc&wait=0", feedBearer, "")
	im.http("fd-feed-timeout", "GET", prefix+"/feed?after=99999&wait=0.3", feedBearer, "")
	// the routes the feed token must never reach
	for _, r := range []struct{ m, p, b string }{{"POST", "/send", `{"text":"x"}`}, {"POST", "/publish", `{"nonce":"n"}`}, {"POST", "/polls/register", `{"poll_id":"p"}`},
		{"POST", "/claim", `{}`}, {"GET", "/poll?wait=0", ""}, {"GET", "/feed/status", ""}, {"POST", "/feed/publish/file?id=x", "abc"}, {"POST", "/cloudchat/poll_answer", `{"poll_id":"x"}`}} {
		im.http("fd-shut"+strings.ReplaceAll(strings.SplitN(r.p, "?", 2)[0], "/", "-"), r.m, prefix+r.p, feedBearer, r.b)
	}
	// polls: Cloud SI answers; the item shows the choice; a Telegram vote on the linked poll updates the item
	im.http("fd-answer", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"poll1","option_ids":[0]}`)
	im.http("fd-answer-twice-range", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"poll1","option_ids":[2,2,9,-1,"1","x",true]}`)
	im.http("fd-answer-none", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"poll1"}`)
	im.http("fd-answer-unknown", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"nope","option_ids":[0]}`)
	im.http("fd-answer-nopoll-item", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"n1","option_ids":[0]}`)
	im.http("fd-answer-badtype", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"poll1","option_ids":"x"}`)
	im.http("fd-answer-nullbody", "POST", prefix+"/feed/answer", feedBearer, `null`)
	im.http("fd-answer-badjson", "POST", prefix+"/feed/answer", feedBearer, `{bad`)
	im.http("fd-answer-relay-token", "POST", prefix+"/feed/answer", bearer, `{"poll_id":"poll2","option_ids":[1]}`)
	im.http("fd-tgpoll-register", "POST", prefix+"/polls/register", bearer, `{"poll_id":"TG1","chat_id":-100777,"thread_id":27,"message_id":70,"question":"q","options":["Approve","Deny","Later"]}`)
	im.http("fd-tgvote", "POST", prefix+"/telegram/webhook", whHdr, `{"update_id":800,"poll_answer":{"poll_id":"TG1","option_ids":[1],"user":{"id":42,"username":"ann"}}}`)
	im.http("fd-ccvote", "POST", prefix+"/cloudchat/poll_answer", bearer, `{"poll_id":"C9","telegram_poll_id":"TG1","option_ids":[2],"from":{"username":"diego"}}`)
	// the owner writes in Cloud SI
	im.http("fd-send", "POST", prefix+"/feed/send", feedBearer, `{"text":"the new one","reply_to":"n1"}`)
	im.http("fd-send-blank", "POST", prefix+"/feed/send", feedBearer, `{"text":"  "}`)
	im.http("fd-send-notext", "POST", prefix+"/feed/send", feedBearer, `{"text":5}`)
	im.http("fd-send-nullbody", "POST", prefix+"/feed/send", feedBearer, `null`)
	im.http("fd-send-topic", "POST", prefix+"/feed/send", feedBearer, `{"text":"status?","topic":"running"}`)
	im.http("fd-send-topic-summary", "POST", prefix+"/feed/send", feedBearer, `{"text":"summary please","topic":"summary"}`)
	im.http("fd-send-topic-n", "POST", prefix+"/feed/send", feedBearer, `{"text":"x","topic":"topic-99"}`)
	im.http("fd-send-topic-bad", "POST", prefix+"/feed/send", feedBearer, `{"text":"x","topic":"nope"}`)
	im.http("fd-send-dm", "POST", prefix+"/feed/send", feedBearer, `{"text":"dm"}`)
	im.http("fd-send-chat-thread", "POST", prefix+"/feed/send", feedBearer, `{"text":"explicit","chat_id":"-100777","thread_id":5}`)
	im.http("fd-send-id", "POST", prefix+"/feed/send", feedBearer, `{"text":"with id","id":"own1"}`)
	im.http("fd-send-id-dup", "POST", prefix+"/feed/send", feedBearer, `{"text":"with id","id":"own1"}`)
	im.http("fd-send-id-bad", "POST", prefix+"/feed/send", feedBearer, `{"text":"x","id":"a b"}`)
	im.http("fd-send-reply-unknown", "POST", prefix+"/feed/send", feedBearer, `{"text":"x","reply_to":"zzz"}`)
	im.http("fd-send-reply-poll", "POST", prefix+"/feed/send", feedBearer, `{"text":"re: poll","reply_to":"poll1"}`)
	// reactions
	im.http("fd-react", "POST", prefix+"/feed/react", feedBearer, `{"id":"n1","emoji":"thumbsup"}`)
	im.http("fd-react-two", "POST", prefix+"/feed/react", feedBearer, `{"id":"n1","emoji":"tada"}`)
	im.http("fd-react-off", "POST", prefix+"/feed/react", feedBearer, `{"id":"n1","emoji":"thumbsup","on":false}`)
	im.http("fd-react-off-all", "POST", prefix+"/feed/react", feedBearer, `{"id":"n1","emoji":"tada","on":false}`)
	im.http("fd-react-bad-emoji", "POST", prefix+"/feed/react", feedBearer, `{"id":"n1","emoji":"No Way!"}`)
	im.http("fd-react-unknown", "POST", prefix+"/feed/react", feedBearer, `{"id":"nope","emoji":"tada"}`)
	im.http("fd-react-noemoji", "POST", prefix+"/feed/react", feedBearer, `{"id":"n1"}`)
	im.http("fd-react-nullbody", "POST", prefix+"/feed/react", feedBearer, `null`)
	// files: the publisher's attachment and the owner's (#2092 owner attachments)
	q := "id=file1&chat_id=-100777&thread_id=5&filename=details.md&mime=text%2Fmarkdown&caption=" + b64("details")
	im.http("fd-file-nobearer", "POST", prefix+"/feed/publish/file?"+q, nil, "# plan")
	im.http("fd-file-feedtoken", "POST", prefix+"/feed/publish/file?"+q, feedBearer, "# plan")
	im.http("fd-file-publish", "POST", prefix+"/feed/publish/file?"+q, bearer, "# plan")
	im.http("fd-file-publish-dup", "POST", prefix+"/feed/publish/file?"+q, bearer, "# other")
	im.http("fd-file-publish-noid", "POST", prefix+"/feed/publish/file?filename=x", bearer, "abc")
	im.http("fd-file-publish-publishid", "POST", prefix+"/feed/publish/file?publish_id=file2", bearer, "no name no mime")
	im.http("fd-file-download", "GET", prefix+"/feed/file/file1", feedBearer, "", "Content-Disposition", "X-Content-Type-Options", "Content-Length")
	im.http("fd-file-download-public", "GET", prefix+"/feed/file/file1", feedPublic, "", "Content-Type")
	im.http("fd-file-download-relay", "GET", prefix+"/feed/file/file2", bearer, "", "Content-Disposition", "Content-Type")
	im.http("fd-file-download-unknown", "GET", prefix+"/feed/file/nope", feedBearer, "")
	im.http("fd-file-download-nobearer", "GET", prefix+"/feed/file/file1", nil, "")
	im.http("fd-file-download-read", "GET", prefix+"/feed/file/file1", readBearer, "")
	im.http("fd-file-download-textitem", "GET", prefix+"/feed/file/n1", feedBearer, "")
	oq := "id=of1&topic=questions&filename=..%2Fplan.txt&mime=text%2Fplain&caption=" + b64("see this")
	im.http("fd-ofile", "POST", prefix+"/feed/send/file?"+oq, feedBearer, "owner bytes")
	im.http("fd-ofile-download", "GET", prefix+"/feed/file/of1", feedBearer, "", "Content-Type")
	im.http("fd-ofile-dup", "POST", prefix+"/feed/send/file?"+oq, feedBearer, "owner bytes")
	im.http("fd-ofile-empty", "POST", prefix+"/feed/send/file?id=of2", feedBearer, "")
	im.http("fd-ofile-nobearer", "POST", prefix+"/feed/send/file?"+oq, nil, "x")
	im.http("fd-ofile-read", "POST", prefix+"/feed/send/file?"+oq, readBearer, "x")
	im.http("fd-ofile-relay-token", "POST", prefix+"/feed/send/file?id=of5&filename=a.bin&mime=application%2Foctet-stream", bearer, "relay as owner")
	im.http("fd-ofile-dm", "POST", prefix+"/feed/send/file?id=of6&filename=d%C3%A9tail%20n%C2%B01.pdf&caption="+b64("café ☕"), feedBearer, "dm bytes")
	im.http("fd-ofile-reply", "POST", prefix+"/feed/send/file?id=of7&reply_to=n1", feedBearer, "reply bytes")
	im.http("fd-ofile-thread", "POST", prefix+"/feed/send/file?id=of8&chat_id=-100777&thread_id=6&filename=x.txt", feedBearer, "thread bytes")
	im.http("fd-ofile-thread-empty", "POST", prefix+"/feed/send/file?id=of9&thread_id=", feedBearer, "empty thread param")
	im.http("fd-ofile-topic-bad", "POST", prefix+"/feed/send/file?id=of10&topic=nope", feedBearer, "x")
	im.http("fd-ofile-caption-urlsafe", "POST", prefix+"/feed/send/file?id=of11&caption=c2VlIHRoaXM_Pz8-", feedBearer, "x")
	im.http("fd-ofile-badid", "POST", prefix+"/feed/send/file?id=a%20b", feedBearer, "x")
	im.overCap()
	im.http("fd-ofile-overcap-not-stored", "GET", prefix+"/feed/file/of3", feedBearer, "")
	// #2103 P3 older history, P8 search, P4 read marks (feed token; read token refused)
	im.http("fd-before", "GET", prefix+"/feed?before=6&limit=3", feedBearer, "")
	im.http("fd-before-oldest", "GET", prefix+"/feed?before=2", feedBearer, "")
	im.http("fd-before-nan", "GET", prefix+"/feed?before=abc", feedBearer, "")
	im.http("fd-before-read", "GET", prefix+"/feed?before=5", readBearer, "")
	im.http("fd-search", "GET", prefix+"/feed/search?q=SHIPPED", feedBearer, "")
	im.http("fd-search-limit", "GET", prefix+"/feed/search?q=x&limit=2", feedBearer, "")
	im.http("fd-search-blank", "GET", prefix+"/feed/search?q=%20", feedBearer, "")
	im.http("fd-search-read", "GET", prefix+"/feed/search?q=x", readBearer, "")
	im.http("fd-read-dm", "POST", prefix+"/feed/read", feedBearer, `{"seq":3}`)
	im.http("fd-read-back", "POST", prefix+"/feed/read", feedBearer, `{"chat_id":"","seq":1}`)
	im.http("fd-read-topic", "POST", prefix+"/feed/read", feedBearer, `{"chat_id":"-100777","thread_id":"27","seq":4}`)
	im.http("fd-read-general", "POST", prefix+"/feed/read", feedBearer, `{"chat_id":"-100777","thread_id":1,"seq":2}`)
	im.http("fd-read-null-seq", "POST", prefix+"/feed/read", feedBearer, `{"chat_id":"-100777","thread_id":5,"seq":null}`)
	im.http("fd-read-noseq", "POST", prefix+"/feed/read", feedBearer, `{"chat_id":"-100777"}`)
	im.http("fd-read-past-head", "POST", prefix+"/feed/read", feedBearer, `{"seq":999999}`)
	im.http("fd-read-nullbody", "POST", prefix+"/feed/read", feedBearer, `null`)
	im.http("fd-read-list", "GET", prefix+"/feed/read", feedBearer, "")
	im.http("fd-read-readtoken", "GET", prefix+"/feed/read", readBearer, "")
	// #2103 P6 edit (versions kept), delete (tombstone, file bytes kept for the relay token), multi-reactor reactions
	im.http("fd-edit-own", "POST", prefix+"/feed/edit", feedBearer, `{"id":"own1","text":"with id, edited"}`)
	im.http("fd-edit-own-again", "POST", prefix+"/feed/edit", feedBearer, `{"id":"own1","text":"edited twice"}`)
	im.http("fd-edit-same", "POST", prefix+"/feed/edit", feedBearer, `{"id":"own1","text":"  edited twice "}`)
	im.http("fd-edit-blank", "POST", prefix+"/feed/edit", feedBearer, `{"id":"own1","text":"  "}`)
	im.http("fd-edit-notext", "POST", prefix+"/feed/edit", feedBearer, `{"id":"own1","text":5}`)
	im.http("fd-edit-bot-by-owner", "POST", prefix+"/feed/edit", feedBearer, `{"id":"n1","text":"hijack"}`)
	im.http("fd-edit-owner-by-relay", "POST", prefix+"/feed/edit", bearer, `{"id":"own1","text":"hijack"}`)
	im.http("fd-edit-bot-by-relay", "POST", prefix+"/feed/edit", bearer, `{"id":"n3","text":"bot corrected"}`)
	im.http("fd-edit-poll", "POST", prefix+"/feed/edit", bearer, `{"id":"poll2","text":"x"}`)
	im.http("fd-edit-unknown", "POST", prefix+"/feed/edit", feedBearer, `{"id":"nope","text":"x"}`)
	im.http("fd-edit-noid", "POST", prefix+"/feed/edit", feedBearer, `{"text":"x"}`)
	im.http("fd-edit-numid", "POST", prefix+"/feed/edit", feedBearer, `{"id":5,"text":"x"}`)
	im.http("fd-edit-nullbody", "POST", prefix+"/feed/edit", feedBearer, `null`)
	im.http("fd-edit-badjson", "POST", prefix+"/feed/edit", feedBearer, `{bad`)
	im.http("fd-edit-read", "POST", prefix+"/feed/edit", readBearer, `{"id":"own1","text":"x"}`)
	im.http("fd-edit-file-caption", "POST", prefix+"/feed/edit", feedBearer, `{"id":"of1","text":"new caption"}`)
	im.http("fd-edit-file-blank", "POST", prefix+"/feed/edit", feedBearer, `{"id":"of1","text":""}`)
	im.http("fd-react-multi-me", "POST", prefix+"/feed/react", feedBearer, `{"id":"n3","emoji":"eyes"}`)
	im.http("fd-react-multi-session", "POST", prefix+"/feed/react", bearer, `{"id":"n3","emoji":"eyes","by":"c3:abc123"}`)
	im.http("fd-react-multi-default", "POST", prefix+"/feed/react", bearer, `{"id":"n3","emoji":"rocket"}`)
	im.http("fd-react-multi-nullby", "POST", prefix+"/feed/react", bearer, `{"id":"n3","emoji":"rocket","by":null}`)
	im.http("fd-react-multi-feed-by-ignored", "POST", prefix+"/feed/react", feedBearer, `{"id":"n3","emoji":"eyes","on":false,"by":"c3:abc123"}`)
	im.http("fd-react-multi-badby", "POST", prefix+"/feed/react", bearer, `{"id":"n3","emoji":"eyes","by":"bad by!"}`)
	im.http("fd-react-multi-numby", "POST", prefix+"/feed/react", bearer, `{"id":"n3","emoji":"eyes","by":7}`)
	im.http("fd-react-multi-numemoji", "POST", prefix+"/feed/react", feedBearer, `{"id":"n3","emoji":7}`)
	im.http("fd-react-multi-off-session", "POST", prefix+"/feed/react", bearer, `{"id":"n3","emoji":"eyes","on":false,"by":"c3:abc123"}`)
	im.http("fd-delete-own", "POST", prefix+"/feed/delete", feedBearer, `{"id":"own1"}`)
	im.http("fd-delete-own-again", "POST", prefix+"/feed/delete", feedBearer, `{"id":"own1"}`)
	im.http("fd-edit-deleted", "POST", prefix+"/feed/edit", feedBearer, `{"id":"own1","text":"back"}`)
	im.http("fd-react-deleted", "POST", prefix+"/feed/react", feedBearer, `{"id":"own1","emoji":"tada"}`)
	im.http("fd-delete-bot-by-owner", "POST", prefix+"/feed/delete", feedBearer, `{"id":"n1"}`)
	im.http("fd-delete-owner-by-relay", "POST", prefix+"/feed/delete", bearer, `{"id":"of6"}`)
	im.http("fd-delete-poll-by-relay", "POST", prefix+"/feed/delete", bearer, `{"id":"poll2"}`)
	im.http("fd-answer-deleted-poll", "POST", prefix+"/feed/answer", bearer, `{"poll_id":"poll2","option_ids":[0]}`)
	im.http("fd-delete-unknown", "POST", prefix+"/feed/delete", feedBearer, `{"id":"nope"}`)
	im.http("fd-delete-nullbody", "POST", prefix+"/feed/delete", feedBearer, `null`)
	im.http("fd-delete-file-owner", "POST", prefix+"/feed/delete", feedBearer, `{"id":"of1"}`)
	im.http("fd-delete-file-download-feed", "GET", prefix+"/feed/file/of1", feedBearer, "")
	im.http("fd-delete-file-download-relay", "GET", prefix+"/feed/file/of1", bearer, "", "Content-Type")
	im.http("fd-search-deleted", "GET", prefix+"/feed/search?q=edited", feedBearer, "")
	im.http("fd-delete-events", "GET", prefix+"/poll?after=0&wait=0", bearer, "")
	// state and the final view of everything
	im.http("fd-status-feedtoken", "GET", prefix+"/feed/status", feedBearer, "")
	im.http("fd-status", "GET", prefix+"/feed/status", bearer, "")
	im.http("fd-health", "GET", prefix+"/health", nil, "")
	im.http("fd-feed-all", "GET", prefix+"/feed?after=0&limit=500", feedBearer, "")
	im.http("fd-events", "GET", prefix+"/poll?after=0&wait=0", bearer, "")
}

// overCap sends 5 MiB + 1 to the owner upload: the relay refuses (413, or the socket is cut) and stores nothing. The Node
// relay destroys the request after answering, so a client may see either; both count as "refused".
func (im *impl) overCap() {
	rq, _ := http.NewRequest("POST", "http://"+im.base+prefix+"/feed/send/file?id=of3", bytes.NewReader(bytes.Repeat([]byte{'a'}, 5*1024*1024+1)))
	rq.Header.Set("Authorization", "Bearer "+feedTk)
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(rq)
	if err != nil {
		im.logf("fd-ofile-overcap: refused")
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode == 413 {
		im.logf("fd-ofile-overcap: refused")
		return
	}
	im.logf("fd-ofile-overcap: %d", resp.StatusCode)
}

// TestParityE2ELongpoll runs the live end-to-end probe e2e-longpoll.mjs (#2065) against both relays: the same JSON line
// (apart from the timings) and exit code, with and without the read token; an impossible bound must fail it on both.
func TestParityE2ELongpoll(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("PARITY_REQUIRE") == "1" {
			t.Fatal("node not on PATH")
		}
		t.Skip("node not on PATH; the parity harness runs in CI")
	}
	script, _ := filepath.Abs("../../../../infra-ops_c3bot-relay/src/code/e2e-longpoll.mjs")
	n, g := startNode(t), startGo(t)
	run := func(im *impl, extra ...string) (int, map[string]any) {
		cmd := exec.Command(node, script)
		cmd.Env = append([]string{"PATH=" + os.Getenv("PATH"), "E2E_URL=http://" + im.base + prefix, "C3BOT_RELAY_TOKEN=" + token}, extra...)
		var out bytes.Buffer
		cmd.Stdout = &out
		code := 0
		if err := cmd.Run(); err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
			} else {
				t.Fatal(err)
			}
		}
		if strings.Contains(out.String(), token) || strings.Contains(out.String(), readTk) {
			t.Fatalf("%s: the probe printed a token: %s", im.name, out.String())
		}
		lines := strings.Split(strings.TrimSpace(out.String()), "\n")
		var j map[string]any
		_ = json.Unmarshal([]byte(lines[len(lines)-1]), &j)
		return code, j
	}
	shape := func(j map[string]any) string {
		delete(j, "ms")
		delete(j, "seq")
		return canon(j)
	}
	for _, c := range []struct {
		name  string
		extra []string
		want  int
	}{{"read scope", []string{"C3BOT_RELAY_READ_TOKEN=" + readTk}, 0}, {"full scope", nil, 0}, {"impossible bound", []string{"E2E_MAX_MS=0"}, 1}} {
		nc, nj := run(n, c.extra...)
		gc, gj := run(g, c.extra...)
		if nc != c.want || gc != c.want {
			t.Fatalf("%s: exit codes node=%d go=%d want %d (node %v, go %v)", c.name, nc, gc, c.want, nj, gj)
		}
		if a, b := shape(nj), shape(gj); a != b {
			t.Fatalf("%s: probe output differs\n  node: %s\n  go:   %s", c.name, a, b)
		}
		fmt.Printf("e2e %s: parity ok (%s)\n", c.name, shape(gj))
	}
}
