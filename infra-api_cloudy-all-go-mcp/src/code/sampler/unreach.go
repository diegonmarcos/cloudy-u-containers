// "Both unreachable" for one backend (#1874, decision of 2026-12-23). When a backend is down both routers answer
// list_tools with an error, each worded by its own SDK. The errors are compared by CLASS (connection refused,
// timeout, 5xx from upstream, ...), never by wording: the same class on the same backend url is no evidence about
// the routers, so it is neither a match nor a mismatch and does not restart the clock. Different classes, an
// unrecognised error, or one side succeeding stay a mismatch.
package sampler

import (
	"regexp"
	"sort"
	"strings"
)

const (
	classRefused = "connection-refused"
	classTimeout = "timeout"
	class5xx     = "upstream-5xx"
	classReset   = "connection-reset"
	classDNS     = "dns"
)

// noBearer is the Go router's own note for a leg it never dialled (the shadow has no ROUTER_BEARER by design).
const noBearer = "no ROUTER_BEARER for the public route"

var (
	legStart = regexp.MustCompile(`(?:list_tools failed: | \| )(https?://[^\s]+?): `)
	// The TypeScript router tags the reason fetch() hides in front of its message (mcp/errclass.ts).
	tsTag = regexp.MustCompile(`^\[([A-Z0-9_]+|HTTP \d{3})\] `)
	go5xx = regexp.MustCompile(`: (Internal Server Error|Not Implemented|Bad Gateway|Service Unavailable|Gateway Timeout)$`)
	goEOF = regexp.MustCompile(`: (unexpected )?EOF$`)

	tagClass = map[string]string{
		"ECONNREFUSED": classRefused,
		"TIMEOUT":      classTimeout, "ETIMEDOUT": classTimeout, "UND_ERR_CONNECT_TIMEOUT": classTimeout,
		"UND_ERR_HEADERS_TIMEOUT": classTimeout, "UND_ERR_BODY_TIMEOUT": classTimeout,
		"ECONNRESET": classReset, "EPIPE": classReset, "UND_ERR_SOCKET": classReset,
		"ENOTFOUND": classDNS, "EAI_AGAIN": classDNS,
	}
)

// classify names the class of one leg's error message, "" when it is not a reachability failure it knows.
var classify = func(msg string) string {
	msg = strings.TrimSpace(msg)
	if m := tsTag.FindStringSubmatch(msg); m != nil {
		if strings.HasPrefix(m[1], "HTTP 5") {
			return class5xx
		}
		return tagClass[m[1]]
	}
	switch {
	case strings.Contains(msg, "connect: connection refused"):
		return classRefused
	case strings.Contains(msg, "no such host"):
		return classDNS
	case strings.Contains(msg, "context deadline exceeded") || strings.Contains(msg, "i/o timeout") || strings.Contains(msg, "TLS handshake timeout"):
		return classTimeout
	case go5xx.MatchString(msg):
		return class5xx
	case strings.Contains(msg, "connection reset by peer") || strings.Contains(msg, "broken pipe") || goEOF.MatchString(msg):
		return classReset
	}
	return ""
}

// legs splits a router's "list_tools failed" text into url -> error message.
func legs(text string) map[string]string {
	at := legStart.FindAllStringSubmatchIndex(text, -1)
	out := map[string]string{}
	for i, m := range at {
		end := len(text)
		if i+1 < len(at) {
			end = at[i+1][0]
		}
		out[text[m[2]:m[3]]] = text[m[1]:end]
	}
	return out
}

// sameUnreachable reports whether both sides failed list_tools and every url the candidate dialled failed with the
// same class on the reference. The detail names url and class for the log.
var sameUnreachable = func(ref, cand side) (string, bool) {
	if ref.err != "" || cand.err != "" || !ref.isError || !cand.isError {
		return "", false
	}
	r, c := legs(ref.text), legs(cand.text)
	var same []string
	for url := range r {
		if _, ok := c[url]; !ok {
			return "", false
		}
	}
	for url, msg := range c {
		if strings.TrimSpace(msg) == noBearer {
			continue
		}
		refMsg, ok := r[url]
		if !ok {
			return "", false
		}
		a, b := classify(refMsg), classify(msg)
		if a == "" || a != b {
			return "", false
		}
		same = append(same, url+" "+a)
	}
	sort.Strings(same)
	return "both routers failed with the same error class: " + strings.Join(same, ", "), len(same) > 0
}
