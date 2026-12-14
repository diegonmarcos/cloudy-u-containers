package allapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"cloudyallapi/internal/ojson"
)

// HTTPResult is shared/http.ts HttpResult: what rawHttpRequest hands every route.
type HTTPResult struct {
	OK     bool
	Status int
	Data   any // the parsed JSON, or the raw (trimmed) body string when it is not JSON; nil when the request failed
	Raw    string
	Error  string // "" = undefined
}

// maxBuffer is spawnSync's maxBuffer for the curl child: more output than this and the TS sees a failed child.
const maxBuffer = 10 * 1024 * 1024

// Upstream performs the calls the TS makes by spawning curl (`curl -s -S -X <method> -H "Content-Type: application/json" ...`).
// It speaks HTTP itself (the distroless image has no curl) and reproduces what curl does that the routes can observe:
// no redirect following, no Accept-Encoding and no decompression, the Content-Type header always sent (a second one when the
// caller names its own), a body only for POST/PUT/PATCH, the status 0 and curl's error text for a failed transfer, and the
// 10 MiB output cap.
type Upstream struct {
	Client *http.Client
}

// NewUpstream builds the client: dialer without a global timeout (the overall deadline is the per-call timeout, like spawnSync's).
func NewUpstream() *Upstream {
	tr := &http.Transport{
		Proxy:               nil, // curl uses the environment's proxy variables; the fleet has none and a gateway must not reroute mesh calls
		DisableCompression:  true,
		DisableKeepAlives:   true,
		DialContext:         (&net.Dialer{}).DialContext,
		TLSHandshakeTimeout: 0,
	}
	return &Upstream{Client: &http.Client{
		Transport:     tr,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

var jsWhitespace = " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

// jsTrim is String.prototype.trim.
func jsTrim(s string) string { return strings.Trim(s, jsWhitespace) }

// Header is one extra request header, in the order the TS object holds them.
type Header struct{ Key, Value string }

// Request is rawHttpRequest(method, url, body?, timeout?, extraHeaders?). Body "" means undefined.
func (u *Upstream) Request(method, rawURL, body string, timeout time.Duration, extra []Header) HTTPResult {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	var rd io.Reader
	sendBody := body != "" && (method == "POST" || method == "PUT" || method == "PATCH")
	if sendBody {
		rd = strings.NewReader(body)
	}
	cu, msg := parseCurlURL(rawURL)
	if msg != "" {
		return curlFailure(msg)
	}
	// The request line carries the target exactly as curl writes it (dot segments removed, nothing re-encoded); an Opaque URL is
	// written verbatim by net/http.
	req, err := http.NewRequestWithContext(ctx, method, cu.scheme+"://"+cu.hostport+"/", rd)
	if err != nil {
		return curlFailure("curl failed")
	}
	req.URL.Opaque = cu.target
	req.Header["Accept"] = []string{"*/*"}
	// -H "Content-Type: application/json" is given first; a caller's own Content-Type is a second -H line, and curl sends both.
	req.Header["Content-Type"] = []string{"application/json"}
	for _, h := range extra {
		key := http.CanonicalHeaderKey(h.Key)
		req.Header[key] = append(req.Header[key], h.Value)
	}
	if sendBody {
		req.ContentLength = int64(len(body))
	}
	req.Header.Set("User-Agent", "cloudy-all-go-api")

	resp, err := u.Client.Do(req)
	if err != nil {
		return failedTransfer(ctx, err, rawURL)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBuffer+1))
	if len(data) > maxBuffer {
		return HTTPResult{Status: 0, Error: "curl failed"}
	}
	if err != nil {
		return failedTransfer(ctx, err, rawURL)
	}
	raw := jsTrim(ojson.ReplaceInvalidUTF8(data))
	var parsed any = raw
	if v, perr := ojson.Parse([]byte(raw)); perr == nil {
		parsed = v
	}
	res := HTTPResult{OK: resp.StatusCode >= 200 && resp.StatusCode < 400, Status: resp.StatusCode, Data: parsed, Raw: raw}
	if resp.StatusCode >= 400 {
		res.Error = "HTTP " + strconv.Itoa(resp.StatusCode)
	}
	return res
}

func curlFailure(msg string) HTTPResult { return HTTPResult{Status: 0, Error: msg} }

// failedTransfer maps a Go transport error to the stderr text curl -s -S prints ("curl: (N) ..."), or "curl failed" when the
// child is killed by the call's own deadline (the TS then has no stderr at all).
func failedTransfer(ctx context.Context, err error, rawURL string) HTTPResult {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return curlFailure("curl failed")
	}
	u, _ := url.Parse(rawURL)
	host, port := "", ""
	if u != nil {
		host, port = u.Hostname(), u.Port()
		if port == "" {
			if u.Scheme == "https" {
				port = "443"
			} else {
				port = "80"
			}
		}
	}
	var dns *net.DNSError
	switch {
	case errors.As(err, &dns):
		return curlFailure(fmt.Sprintf("curl: (6) Could not resolve host: %s\n", host))
	case errors.Is(err, syscall.ECONNREFUSED):
		return curlFailure(fmt.Sprintf("curl: (7) Failed to connect to %s port %s after 0 ms: Couldn't connect to server\n", host, port))
	case errors.Is(err, syscall.ENETUNREACH), errors.Is(err, syscall.EHOSTUNREACH):
		return curlFailure(fmt.Sprintf("curl: (7) Failed to connect to %s port %s after 0 ms: Couldn't connect to server\n", host, port))
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return curlFailure("curl: (52) Empty reply from server\n")
	case errors.Is(err, syscall.ECONNRESET):
		return curlFailure("curl: (56) Recv failure: Connection reset by peer\n")
	}
	msg := err.Error()
	if strings.Contains(msg, "malformed HTTP") || strings.Contains(msg, "unsupported protocol scheme") {
		if strings.Contains(msg, "unsupported protocol scheme") {
			return curlFailure(curlURLError(rawURL))
		}
		return curlFailure("curl: (1) Received HTTP/0.9 when not allowed\n")
	}
	return curlFailure("curl: (56) Failure when receiving data from the peer\n")
}

var schemeRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*://`)

// curlURLError is what curl prints for a URL it cannot use.
func curlURLError(raw string) string {
	m := schemeRe.FindString(raw)
	if m == "" {
		return "curl: (3) URL rejected: Bad hostname\n"
	}
	scheme := strings.TrimSuffix(m, "://")
	if scheme != "http" && scheme != "https" {
		return fmt.Sprintf("curl: (1) Protocol \"%s\" not supported\n", scheme)
	}
	return "curl: (3) URL rejected: Bad hostname\n"
}

// curlURL is a URL as curl's URL parser accepts it.
type curlURL struct {
	scheme, hostport, target string
}

// parseCurlURL reproduces the checks and the normalisation curl applies before it connects: no whitespace or control character,
// an http(s) scheme, a host, a port that is a decimal number up to 65535, the fragment dropped, an empty path becoming "/", and
// the dot segments of the path removed (RFC 3986 5.2.4). The returned message is curl's stderr for a refused URL.
func parseCurlURL(raw string) (curlURL, string) {
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f {
			return curlURL{}, "curl: (3) URL rejected: Malformed input to a URL function\n"
		}
	}
	m := schemeRe.FindString(raw)
	if m == "" {
		return curlURL{}, "curl: (3) URL rejected: Bad hostname\n"
	}
	scheme := strings.ToLower(strings.TrimSuffix(m, "://"))
	if scheme != "http" && scheme != "https" {
		return curlURL{}, fmt.Sprintf("curl: (1) Protocol \"%s\" not supported\n", scheme)
	}
	rest := raw[len(m):]
	if i := strings.IndexByte(rest, '#'); i >= 0 {
		rest = rest[:i]
	}
	authority, tail := rest, ""
	if i := strings.IndexAny(rest, "/?"); i >= 0 {
		authority, tail = rest[:i], rest[i:]
	}
	if at := strings.LastIndexByte(authority, '@'); at >= 0 {
		authority = authority[at+1:]
	}
	host, port := authority, ""
	if strings.HasPrefix(authority, "[") {
		if end := strings.IndexByte(authority, ']'); end >= 0 {
			host = authority[:end+1]
			if rest := authority[end+1:]; strings.HasPrefix(rest, ":") {
				port = rest[1:]
			} else if rest != "" {
				return curlURL{}, "curl: (3) URL rejected: Bad port number\n"
			}
		}
	} else if i := strings.LastIndexByte(authority, ':'); i >= 0 {
		host, port = authority[:i], authority[i+1:]
	}
	if host == "" {
		return curlURL{}, "curl: (3) URL rejected: No host part in the URL\n"
	}
	if port != "" {
		n := 0
		for _, c := range port {
			if c < '0' || c > '9' {
				return curlURL{}, "curl: (3) URL rejected: Port number was not a decimal number between 0 and 65535\n"
			}
			n = n*10 + int(c-'0')
			if n > 65535 {
				return curlURL{}, "curl: (3) URL rejected: Port number was not a decimal number between 0 and 65535\n"
			}
		}
	}
	path, query := tail, ""
	if i := strings.IndexByte(tail, '?'); i >= 0 {
		path, query = tail[:i], tail[i:]
	}
	if path == "" {
		path = "/"
	}
	hostport := host
	if port != "" {
		hostport += ":" + port
	}
	return curlURL{scheme: scheme, hostport: hostport, target: removeDotSegments(path) + query}, ""
}

// removeDotSegments is RFC 3986 section 5.2.4.
func removeDotSegments(path string) string {
	in := path
	var out []string
	for in != "" {
		switch {
		case strings.HasPrefix(in, "../"):
			in = in[3:]
		case strings.HasPrefix(in, "./"):
			in = in[2:]
		case strings.HasPrefix(in, "/./"):
			in = in[2:]
		case in == "/.":
			in = "/"
		case strings.HasPrefix(in, "/../"):
			in = in[3:]
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
		case in == "/..":
			in = "/"
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
		case in == "." || in == "..":
			in = ""
		default:
			start := 0
			if in[0] == '/' {
				start = 1
			}
			end := strings.IndexByte(in[start:], '/')
			if end < 0 {
				end = len(in)
			} else {
				end += start
			}
			out = append(out, in[:end])
			in = in[end:]
		}
	}
	return strings.Join(out, "")
}
