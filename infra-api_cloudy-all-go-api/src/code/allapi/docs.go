package allapi

import (
	"encoding/base64"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"cloudyallapi/internal/ojson"
	"cloudyallapi/swaggerui"
)

// This file is @fastify/swagger-ui 5.2.5 registered at /docs plus the @fastify/static 9.1.1 file server it mounts at
// /docs/static (served by @fastify/send 4.1.0, mime 3.0.0).

const docsPrefix = "/docs"

// ---- generated documents ----

func (s *Server) buildDocs() {
	s.specOnce.Do(func() {
		spec := BuildSpec(s.routes)
		s.specJSON = ojson.Marshal(spec)
		s.specYAML = MarshalYAML(spec)
	})
}

func (s *Server) docsRoutes() []*Route {
	docs := func(method, path string, h func(*Ctx)) *Route {
		return &Route{Method: method, Path: path, Hide: true, Scope: scopeDocs, Handler: h}
	}
	index := func(c *Ctx) {
		prefix := docsPrefix + "/static"
		if strings.HasSuffix(c.URL, "/") {
			prefix = "./static"
		}
		c.send(200, "text/html; charset=utf-8", []byte(strings.ReplaceAll(indexHTMLTemplate, "@PREFIX@", prefix)))
	}
	logo, _ := swaggerui.Static("logo.svg")
	initializer := strings.ReplaceAll(initializerTemplate, "@LOGO@", "data:image/svg+xml;base64,"+base64.StdEncoding.EncodeToString(logo))
	return []*Route{
		docs("GET", "/docs", index),
		docs("GET", "/docs/", index),
		docs("GET", "/docs/static/index.html", func(c *Ctx) {
			loc := regexp.MustCompile(`/static/index\.html$`).ReplaceAllString(c.URL, "/")
			c.hdr().Set("Location", loc)
			c.sendEmpty(302)
		}),
		docs("GET", "/docs/static/swagger-initializer.js", func(c *Ctx) {
			c.send(200, "application/javascript; charset=utf-8", []byte(initializer))
		}),
		docs("GET", "/docs/json", func(c *Ctx) {
			s.buildDocs()
			c.send(200, jsonType, s.specJSON)
		}),
		docs("GET", "/docs/yaml", func(c *Ctx) {
			s.buildDocs()
			c.send(200, "application/x-yaml", []byte(s.specYAML))
		}),
		docs("GET", "/docs/static/*", s.serveStatic),
	}
}

// sendEmpty is reply.send() with no payload: content-length 0 (not for HEAD, 204 and 304).
func (c *Ctx) sendEmpty(status int) {
	h := c.hdr()
	if status >= 200 && status != 204 && status != 304 && c.R.Method != http.MethodHead {
		h.Set("Content-Length", "0")
	}
	c.W.WriteHeader(status)
}

// ---- @fastify/static + @fastify/send ----

var (
	jsDateFmt = "Mon, 02 Jan 2006 15:04:05 GMT"
	modTime   = time.UnixMilli(swaggerui.ModTimeMS).UTC()
)

// mimeType is mime 3.0.0 getType for the extensions the static folder holds (and the common ones), `application/octet-stream` otherwise.
func mimeType(name string) string {
	ext := strings.ToLower(name[strings.LastIndex(name, ".")+1:])
	if !strings.Contains(name, ".") {
		return "application/octet-stream"
	}
	switch ext {
	case "js", "mjs":
		return "application/javascript"
	case "json", "map":
		return "application/json"
	case "css":
		return "text/css"
	case "html", "htm":
		return "text/html"
	case "svg":
		return "image/svg+xml"
	case "png":
		return "image/png"
	case "txt":
		return "text/plain"
	}
	if t := mime.TypeByExtension("." + ext); t != "" {
		return strings.SplitN(t, ";", 2)[0]
	}
	return "application/octet-stream"
}

// isUTF8Mime is send's isUtf8MimeType.
func isUTF8Mime(v string) bool {
	return (len(v) > 21 && strings.HasPrefix(v, "application/javascript")) ||
		(len(v) > 14 && strings.HasPrefix(v, "application/json")) ||
		(len(v) > 5 && strings.HasPrefix(v, "text/"))
}

type sendError struct {
	status  int
	headers map[string]string
}

var errTitles = map[int]string{400: "Bad Request", 403: "Forbidden", 404: "Not Found", 412: "Precondition Failed", 416: "Range Not Satisfiable", 500: "Internal Server Error"}

func (s *Server) serveStatic(c *Ctx) {
	// getPathnameForSend: the path under the prefix, query removed, decodeURI'd
	pathname := c.URL
	if q := strings.Index(pathname, "?"); q >= 0 {
		pathname = pathname[:q]
	}
	pathname = strings.TrimPrefix(pathname, docsPrefix+"/static")
	if pathname == "" {
		pathname = "/"
	} else if !strings.HasPrefix(pathname, "/") {
		pathname = "/" + pathname
	}
	dec, ok := decodeURI(pathname)
	if !ok {
		c.notFound()
		return
	}
	// send(): decode again (the plugin passes encodeURI(pathname)), refuse a NUL byte or a parent-directory component
	enc := encodeURI(dec)
	p, ok := decodeURI(enc)
	if !ok || strings.ContainsRune(p, 0) {
		c.defaultFail(400, "", "Bad Request", nil)
		return
	}
	norm := cleanDots("." + "/" + p)
	if upPath.MatchString(norm) {
		c.defaultFail(403, "", "Forbidden", nil)
		return
	}
	hasSlash := strings.HasSuffix(enc, "/")
	var name string
	if hasSlash {
		name = strings.TrimPrefix(norm, "./")
		name = strings.TrimSuffix(name, "/")
		if name != "" {
			// a directory below the static root: none exists
			c.notFound()
			return
		}
		name = "index.html"
	} else {
		name = strings.TrimPrefix(norm, "./")
	}
	if strings.Contains(name, "/") {
		c.notFound()
		return
	}
	data, found := swaggerui.Static(name)
	if !found {
		c.notFound()
		return
	}
	s.sendFile(c, name, data)
}

var upPath = regexp.MustCompile(`(?:^|[\\/])\.\.(?:[\\/]|$)`)

// cleanDots is path.normalize on a posix path.
func cleanDots(p string) string {
	parts := strings.Split(p, "/")
	var out []string
	for _, x := range parts {
		switch x {
		case "", ".":
			continue
		case "..":
			if len(out) > 0 && out[len(out)-1] != ".." {
				out = out[:len(out)-1]
			} else {
				out = append(out, "..")
			}
		default:
			out = append(out, x)
		}
	}
	res := strings.Join(out, "/")
	if strings.HasSuffix(p, "/") && res != "" {
		res += "/"
	}
	if !strings.HasPrefix(res, "..") {
		res = "./" + res
	}
	return res
}

// decodeURI is JavaScript's decodeURI: it leaves the escapes of reserved characters (;/?:@&=+$,#) untouched and fails (URIError)
// on a malformed escape or invalid UTF-8.
func decodeURI(s string) (string, bool) {
	if !strings.Contains(s, "%") {
		return s, true
	}
	hexByte := func(i int) (byte, bool) {
		if i+3 > len(s) || s[i] != '%' {
			return 0, false
		}
		n, err := strconv.ParseUint(s[i+1:i+3], 16, 8)
		if err != nil {
			return 0, false
		}
		return byte(n), true
	}
	var b strings.Builder
	for i := 0; i < len(s); {
		if s[i] != '%' {
			b.WriteByte(s[i])
			i++
			continue
		}
		first, ok := hexByte(i)
		if !ok {
			return "", false
		}
		if first < 0x80 {
			if strings.IndexByte(";/?:@&=+$,#", first) >= 0 {
				b.WriteString(s[i : i+3])
			} else {
				b.WriteByte(first)
			}
			i += 3
			continue
		}
		var n int
		switch {
		case first >= 0xC2 && first <= 0xDF:
			n = 2
		case first >= 0xE0 && first <= 0xEF:
			n = 3
		case first >= 0xF0 && first <= 0xF4:
			n = 4
		default:
			return "", false
		}
		buf := []byte{first}
		j := i + 3
		for k := 1; k < n; k++ {
			cb, ok := hexByte(j)
			if !ok || cb&0xC0 != 0x80 {
				return "", false
			}
			buf = append(buf, cb)
			j += 3
		}
		if !utf8.Valid(buf) {
			return "", false
		}
		b.Write(buf)
		i = j
	}
	return b.String(), true
}

// encodeURI is JavaScript's encodeURI.
func encodeURI(s string) string {
	var b strings.Builder
	for _, by := range []byte(s) {
		switch {
		case by >= 'a' && by <= 'z', by >= 'A' && by <= 'Z', by >= '0' && by <= '9':
			b.WriteByte(by)
		case strings.IndexByte("-_.!~*'();/?:@&=+$,#", by) >= 0:
			b.WriteByte(by)
		default:
			b.WriteString("%" + strings.ToUpper(strconv.FormatUint(uint64(by)|0x100, 16)[1:]))
		}
	}
	return b.String()
}

func parseTokenList(s string, cb func(string) bool) bool {
	end, start := 0, 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case ' ':
			if start == end {
				start, end = i+1, i+1
			}
		case ',':
			if start != end {
				if cb(s[start:end]) {
					return true
				}
			}
			start, end = i+1, i+1
		default:
			end = i + 1
		}
	}
	if start != end {
		return cb(s[start:end])
	}
	return false
}

func parseHTTPDate(s string) (float64, bool) {
	for _, layout := range []string{time.RFC1123, time.RFC1123Z, time.RFC850, time.ANSIC, "Mon, 2 Jan 2006 15:04:05 GMT", "2006-01-02T15:04:05Z", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return float64(t.UnixMilli()), true
		}
	}
	return 0, false
}

func (s *Server) sendFile(c *Ctx, name string, data []byte) {
	r := c.R
	etag := `W/"` + strconv.FormatInt(int64(len(data)), 16) + "-" + strconv.FormatInt(swaggerui.ModTimeMS, 16) + `"`
	lastModified := modTime.Format(jsDateFmt)
	typ := mimeType(name)
	if isUTF8Mime(typ) {
		typ += "; charset=utf-8"
	}
	h := map[string]string{
		"Accept-Ranges": "bytes",
		"Cache-Control": "public, max-age=0",
		"Last-Modified": lastModified,
		"ETag":          etag,
		"Content-Type":  typ,
	}
	set := func(status int, length int, body []byte, extra map[string]string) {
		for k, v := range h {
			c.hdr().Set(k, v)
		}
		for k, v := range extra {
			c.hdr().Set(k, v)
		}
		c.hdr().Set("Content-Length", strconv.Itoa(length))
		c.W.WriteHeader(status)
		if r.Method != http.MethodHead && body != nil {
			_, _ = c.W.Write(body)
		}
	}
	// conditional GET
	if r.Header.Get("If-Match") != "" || r.Header.Get("If-Unmodified-Since") != "" || r.Header.Get("If-None-Match") != "" || r.Header.Get("If-Modified-Since") != "" {
		if ifMatch := r.Header.Get("If-Match"); ifMatch != "" {
			if ifMatch != "*" {
				matched := parseTokenList(ifMatch, func(m string) bool { return m == etag || "W/"+m == etag })
				if !matched {
					c.defaultFail(412, "", "Precondition Failed", nil)
					return
				}
			}
		}
		if ius := r.Header["If-Unmodified-Since"]; len(ius) > 0 {
			if ts, ok := parseHTTPDate(ius[0]); ok {
				lm, _ := parseHTTPDate(lastModified)
				if lm > ts {
					c.defaultFail(412, "", "Precondition Failed", nil)
					return
				}
			}
		}
		if notModified(r, etag, lastModified) {
			for k, v := range h {
				if k != "Content-Type" {
					c.hdr().Set(k, v)
				}
			}
			c.W.WriteHeader(304)
			return
		}
	}
	// ranges
	status, body := 200, data
	extra := map[string]string{}
	if rng := r.Header.Get("Range"); rng != "" && regexp.MustCompile(`^ *bytes=`).MatchString(rng) {
		if rangeFresh(r, etag, lastModified) {
			ranges := parseBytesRange(len(data), rng)
			if len(ranges) == 0 {
				c.defaultFail(416, "", "Range Not Satisfiable", map[string]string{"Content-Range": "bytes */" + strconv.Itoa(len(data))})
				return
			} else if len(ranges) == 1 {
				status = 206
				extra["Content-Range"] = "bytes " + strconv.Itoa(ranges[0][0]) + "-" + strconv.Itoa(ranges[0][1]) + "/" + strconv.Itoa(len(data))
				body = data[ranges[0][0] : ranges[0][1]+1]
			}
		}
	}
	set(status, len(body), body, extra)
}

func notModified(r *http.Request, etag, lastModified string) bool {
	if cc := r.Header.Get("Cache-Control"); strings.Contains(cc, "no-cache") {
		return false
	}
	if inm, ok := r.Header["If-None-Match"]; ok {
		v := inm[0]
		if v == "*" {
			return true
		}
		return parseTokenList(v, func(m string) bool {
			return (len(etag) == len(m) && m == etag) || (len(etag) > len(m) && "W/"+m == etag)
		})
	}
	if ims, ok := r.Header["If-Modified-Since"]; ok {
		lm, lok := parseHTTPDate(lastModified)
		is, iok := parseHTTPDate(ims[0])
		if !lok || (iok && lm <= is) {
			return true
		}
	}
	return false
}

func rangeFresh(r *http.Request, etag, lastModified string) bool {
	ir, ok := r.Header["If-Range"]
	if !ok {
		return true
	}
	v := ir[0]
	if strings.Contains(v, `"`) {
		return etag != "" && strings.Contains(v, etag)
	}
	ts, ok := parseHTTPDate(v)
	if !ok {
		return false
	}
	lm, _ := parseHTTPDate(lastModified)
	return lm <= ts
}

// jsSlice is String.prototype.slice for ASCII: a negative index counts from the end.
func jsSlice(s string, a, b int) string {
	n := len(s)
	if a < 0 {
		a = maxInt(n+a, 0)
	}
	if b < 0 {
		b = maxInt(n+b, 0)
	}
	a, b = minInt(a, n), minInt(b, n)
	if a >= b {
		return ""
	}
	return s[a:b]
}

// parseBytesRange is send's range parser (the range-parser algorithm): satisfiable ranges as [start, end], combined and ordered.
func parseBytesRange(size int, str string) [][2]int {
	values := str[strings.Index(str, "=")+1:]
	type rg struct{ start, end, index int }
	var ranges []rg
	n := len(values)
	commaIdx := strings.Index(values, ",")
	dashIdx := strings.Index(values, "-")
	prevIdx := -1
	j := 0
	for {
		if commaIdx == -1 {
			commaIdx = n
		}
		start, sOK := jsParseInt(jsSlice(values, prevIdx+1, dashIdx))
		end, eOK := jsParseInt(jsSlice(values, dashIdx+1, commaIdx))
		switch {
		case !sOK: // -nnn: the last nnn bytes
			if eOK {
				start, sOK = size-end, true
				end = size - 1
			}
		case !eOK: // nnn-
			end, eOK = size-1, true
		case end > size-1:
			end = size - 1
		}
		if sOK && eOK && start > -1 && start <= end {
			ranges = append(ranges, rg{start, end, j})
			j++
		}
		if commaIdx == n {
			break
		}
		prevIdx = commaIdx
		commaIdx++
		dashIdx = indexFrom(values, "-", commaIdx)
		commaIdx = indexFrom(values, ",", commaIdx)
	}
	if j < 2 {
		out := make([][2]int, len(ranges))
		for i, r := range ranges {
			out[i] = [2]int{r.start, r.end}
		}
		return out
	}
	for a := 1; a < len(ranges); a++ {
		for b := a; b > 0 && ranges[b-1].start > ranges[b].start; b-- {
			ranges[b-1], ranges[b] = ranges[b], ranges[b-1]
		}
	}
	jj := 0
	for i := 1; i < len(ranges); i++ {
		r := ranges[i]
		cur := &ranges[jj]
		if r.start > cur.end+1 {
			jj++
			ranges[jj] = r
		} else if r.end > cur.end {
			cur.end = r.end
			if cur.index > r.index {
				cur.index = r.index
			}
		}
	}
	ranges = ranges[:jj+1]
	for a := 1; a < len(ranges); a++ {
		for b := a; b > 0 && ranges[b-1].index > ranges[b].index; b-- {
			ranges[b-1], ranges[b] = ranges[b], ranges[b-1]
		}
	}
	out := make([][2]int, len(ranges))
	for i, r := range ranges {
		out[i] = [2]int{r.start, r.end}
	}
	return out
}

func indexFrom(s, sub string, from int) int {
	if from > len(s) {
		return -1
	}
	i := strings.Index(s[from:], sub)
	if i < 0 {
		return -1
	}
	return i + from
}

var intPrefix = regexp.MustCompile(`^[ \t\n\r\v\f]*([-+]?[0-9]+)`)

// jsParseInt is parseInt(s, 10): the leading integer, ok=false for NaN.
func jsParseInt(s string) (int, bool) {
	m := intPrefix.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	n, err := strconv.Atoi(strings.TrimPrefix(m[1], "+"))
	if err != nil {
		return 0, false
	}
	return n, true
}
