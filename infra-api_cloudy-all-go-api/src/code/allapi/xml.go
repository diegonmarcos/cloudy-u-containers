package allapi

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"cloudyallapi/internal/ojson"
)

// This file is fast-xml-parser 4.5.6 `new XMLParser({ignoreAttributes: false, attributeNamePrefix: "@_"}).parse(xml)` with every
// other option at its default (the Radicale routes use exactly that): tag values and the declaration are kept, text that
// reads as a number or true/false is converted (strnum rules), entities are replaced (the five predefined ones plus those a
// DOCTYPE declares), the ordered tree is then compressed into the plain object the library returns. Failure messages are the
// library's own. Positions are runes: every step is relative, so they behave as the UTF-16 indices of the original.

type xmlError string

func (e xmlError) Error() string { return string(e) }

func xfail(format string, a ...any) { panic(xmlError(fmt.Sprintf(format, a...))) }

// ---- JavaScript string helpers ----

func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

func jsTrimStartR(s []rune) []rune {
	i := 0
	for i < len(s) && isJSSpace(s[i]) {
		i++
	}
	return s[i:]
}

func xmlTrim(s string) string { return jsTrim(s) }

// ---- the ordered tree ----

type xnode struct {
	tagname string
	child   []xitem
	attrs   *ojson.Obj // ":@"; nil = none
}

// xitem is one entry of a child list: {[key]: val, ":@": attrs}. val is a text value (string, ojson.Num, bool) for the text key,
// or []xitem for a tag.
type xitem struct {
	key   string
	text  any
	tag   *xnode // the child list is read when the tree is compressed: children are appended after the item exists
	isTag bool
	attrs *ojson.Obj
}

func (n *xnode) add(key string, val any) {
	if key == "__proto__" {
		key = "#__proto__"
	}
	n.child = append(n.child, xitem{key: key, text: val})
}

func (n *xnode) addChild(c *xnode) {
	if c.tagname == "__proto__" {
		c.tagname = "#__proto__"
	}
	it := xitem{key: c.tagname, tag: c, isTag: true}
	if c.attrs != nil && len(c.attrs.Keys) > 0 {
		it.attrs = c.attrs
	}
	n.child = append(n.child, it)
}

// ---- strnum ----

var (
	hexRe        = regexp.MustCompile(`^[-+]?0x[a-fA-F0-9]+$`)
	numRe        = regexp.MustCompile(`^([\-\+])?(0*)([0-9]*(\.[0-9]*)?)$`)
	eNotationRe  = regexp.MustCompile(`^([-\+])?(0*)([0-9]*(\.[0-9]*)?[eE][-\+]?[0-9]+)$`)
	trailZerosRe = regexp.MustCompile(`0+$`)
)

func trimZeros(s string) string {
	if s != "" && strings.Contains(s, ".") {
		s = trailZerosRe.ReplaceAllString(s, "")
		switch {
		case s == ".":
			s = "0"
		case s != "" && s[0] == '.':
			s = "0" + s
		case s != "" && s[len(s)-1] == '.':
			s = s[:len(s)-1]
		}
	}
	return s
}

// strnumToNumber is toNumber(str, {hex: true, leadingZeros: true, eNotation: true}): a number, or the string itself.
func strnumToNumber(str string) any {
	if str == "" {
		return str
	}
	trimmed := xmlTrim(str)
	if str == "0" {
		return ojson.Num(0)
	}
	if hexRe.MatchString(trimmed) {
		neg := strings.HasPrefix(trimmed, "-")
		t := strings.TrimLeft(trimmed, "+-")
		n, err := strconv.ParseUint(t[2:], 16, 64)
		f := float64(n)
		if err != nil {
			f, _ = strconv.ParseFloat("0x"+t[2:]+"p0", 64)
		}
		if neg {
			f = -f
		}
		return ojson.Num(f)
	}
	if strings.ContainsAny(trimmed, "eE") {
		m := eNotationRe.FindStringSubmatch(trimmed)
		if m == nil {
			return str
		}
		return ojson.Num(JSToNumber(m[1] + m[3]))
	}
	m := numRe.FindStringSubmatch(trimmed)
	if m == nil {
		return str
	}
	sign, leadingZeros := m[1], m[2]
	numTrimmedByZeros := trimZeros(m[3])
	if leadingZeros == str {
		return ojson.Num(0)
	}
	num := JSToNumber(trimmed)
	numStr := ojson.FormatNumber(num)
	if math.IsNaN(num) {
		numStr = "NaN"
	}
	if strings.ContainsAny(numStr, "eE") {
		return ojson.Num(num)
	} else if strings.Contains(trimmed, ".") {
		if numStr == "0" && numTrimmedByZeros == "" {
			return ojson.Num(num)
		} else if numStr == numTrimmedByZeros {
			return ojson.Num(num)
		} else if sign != "" && numStr == "-"+numTrimmedByZeros {
			return ojson.Num(num)
		}
		return str
	}
	if leadingZeros != "" {
		if numTrimmedByZeros == numStr || sign+numTrimmedByZeros == numStr {
			return ojson.Num(num)
		}
		return str
	}
	if trimmed == numStr || (sign != "" && trimmed == sign+numStr) {
		return ojson.Num(num)
	}
	return str
}

// parseXMLValue is parseValue(val, true, numberParseOptions).
func parseXMLValue(val string) any {
	nv := xmlTrim(val)
	if nv == "true" {
		return true
	}
	if nv == "false" {
		return false
	}
	return strnumToNumber(val)
}

// ---- the parser ----

type xmlParser struct {
	stack           []*xnode
	docTypeEntities []docEntity
	expansionCount  int
	expandedLength  int
}

type docEntity struct {
	re  *regexp.Regexp
	val string
}

const (
	xmlMaxNestedTags    = 100
	xmlMaxTotalExpand   = 1000
	xmlMaxExpandedLen   = 100000
	xmlMaxEntitySize    = 10000
	xmlMaxEntityCount   = 1000
	xmlTextNodeName     = "#text"
	xmlAttributePrefix  = "@_"
	xmlStandardEntities = 4
)

var standardEntities = []struct {
	re  *regexp.Regexp
	val string
}{
	{regexp.MustCompile(`&(apos|#39|#x27);`), "'"},
	{regexp.MustCompile(`&(gt|#62|#x3E);`), ">"},
	{regexp.MustCompile(`&(lt|#60|#x3C);`), "<"},
	{regexp.MustCompile(`&(quot|#34|#x22);`), "\""},
}

var ampEntity = regexp.MustCompile(`&(amp|#38|#x26);`)

func (p *xmlParser) replaceEntities(val string) string {
	if !strings.Contains(val, "&") {
		return val
	}
	for _, e := range p.docTypeEntities {
		matches := e.re.FindAllStringIndex(val, -1)
		if len(matches) > 0 {
			p.expansionCount += len(matches)
			if p.expansionCount > xmlMaxTotalExpand {
				xfail("Entity expansion limit exceeded: %d > %d", p.expansionCount, xmlMaxTotalExpand)
			}
			before := len([]rune(val))
			val = e.re.ReplaceAllLiteralString(val, e.val)
			p.expandedLength += len([]rune(val)) - before
			if p.expandedLength > xmlMaxExpandedLen {
				xfail("Total expanded content size exceeded: %d > %d", p.expandedLength, xmlMaxExpandedLen)
			}
		}
	}
	if !strings.Contains(val, "&") {
		return val
	}
	for _, e := range standardEntities {
		matches := e.re.FindAllStringIndex(val, -1)
		if len(matches) > 0 {
			p.expansionCount += len(matches)
			if p.expansionCount > xmlMaxTotalExpand {
				xfail("Entity expansion limit exceeded: %d > %d", p.expansionCount, xmlMaxTotalExpand)
			}
		}
		val = e.re.ReplaceAllLiteralString(val, e.val)
	}
	if !strings.Contains(val, "&") {
		return val
	}
	return ampEntity.ReplaceAllLiteralString(val, "&")
}

// parseTextData: trim, entities, then parseValue; ok=false is JS undefined (an empty value).
func (p *xmlParser) parseTextData(val string, dontTrim, escapeEntities bool) (any, bool) {
	if !dontTrim {
		val = xmlTrim(val)
	}
	if len(val) == 0 {
		return nil, false
	}
	if !escapeEntities {
		val = p.replaceEntities(val)
	}
	return parseXMLValue(val), true
}

func (p *xmlParser) saveText(textData string, parent *xnode, isLeaf *bool) string {
	if textData != "" {
		if parent == nil {
			xfail("Cannot read properties of undefined (reading 'child')")
		}
		v, ok := p.parseTextData(textData, false, false)
		if ok {
			if s, isStr := v.(string); !(isStr && s == "") {
				parent.add(xmlTextNodeName, v)
			}
		}
		textData = ""
	}
	return textData
}

type tagExpResult struct {
	tagName, tagExp, rawTagName string
	closeIndex                  int
	attrExpPresent              bool
}

func tagExpWithClosingIndex(x []rune, i int, closing string) (string, int, bool) {
	var attrBoundary rune
	var b []rune
	cr := []rune(closing)
	for index := i; index < len(x); index++ {
		ch := x[index]
		if attrBoundary != 0 {
			if ch == attrBoundary {
				attrBoundary = 0
			}
		} else if ch == '"' || ch == '\'' {
			attrBoundary = ch
		} else if ch == cr[0] {
			if len(cr) > 1 {
				if index+1 < len(x) && x[index+1] == cr[1] {
					return string(b), index, true
				}
			} else {
				return string(b), index, true
			}
		} else if ch == '\t' {
			ch = ' '
		}
		b = append(b, ch)
	}
	return "", 0, false
}

func readTagExp(x []rune, i int, closing string) (tagExpResult, bool) {
	data, closeIndex, ok := tagExpWithClosingIndex(x, i+1, closing)
	if !ok {
		return tagExpResult{}, false
	}
	tagExp := []rune(data)
	sep := -1
	for k, r := range tagExp {
		if isJSSpace(r) {
			sep = k
			break
		}
	}
	tagName := string(tagExp)
	if sep != -1 {
		tagName = string(tagExp[:sep])
		tagExp = jsTrimStartR(tagExp[sep+1:])
	}
	return tagExpResult{tagName: tagName, tagExp: string(tagExp), closeIndex: closeIndex, attrExpPresent: true, rawTagName: tagName}, true
}

// findClosingIndex is indexOf(str, from) + len(str) - 1, or the failure message.
func findClosingIndex(x []rune, str string, from int, errMsg string) int {
	sr := []rune(str)
	for i := from; i+len(sr) <= len(x); i++ {
		match := true
		for k := range sr {
			if x[i+k] != sr[k] {
				match = false
				break
			}
		}
		if match {
			return i + len(sr) - 1
		}
	}
	xfail("%s", errMsg)
	return 0
}

func hasPrefixAt(x []rune, i int, s string) bool {
	sr := []rune(s)
	if i < 0 || i+len(sr) > len(x) {
		return false
	}
	for k := range sr {
		if x[i+k] != sr[k] {
			return false
		}
	}
	return true
}

// attrMatch is one match of /([^\s=]+)\s*(=\s*(['"])([\s\S]*?)\3)?/gm over an attribute string.
type attrMatch struct {
	name   string
	value  string
	hasVal bool
}

func scanAttributes(s []rune) []attrMatch {
	var out []attrMatch
	i := 0
	for i < len(s) {
		if isJSSpace(s[i]) || s[i] == '=' {
			i++
			continue
		}
		j := i
		for j < len(s) && !isJSSpace(s[j]) && s[j] != '=' {
			j++
		}
		m := attrMatch{name: string(s[i:j])}
		// optional group: \s*=\s*(['"])([\s\S]*?)\3
		k := j
		for k < len(s) && isJSSpace(s[k]) {
			k++
		}
		if k < len(s) && s[k] == '=' {
			k++
			for k < len(s) && isJSSpace(s[k]) {
				k++
			}
			if k < len(s) && (s[k] == '"' || s[k] == '\'') {
				q := s[k]
				e := k + 1
				for e < len(s) && s[e] != q {
					e++
				}
				if e < len(s) {
					m.value = string(s[k+1 : e])
					m.hasVal = true
					j = e + 1
				}
			}
		}
		out = append(out, m)
		i = j
	}
	return out
}

func (p *xmlParser) buildAttributes(attrStr string) *ojson.Obj {
	attrs := ojson.NewObj()
	for _, m := range scanAttributes([]rune(attrStr)) {
		if len(m.name) == 0 {
			continue
		}
		aName := xmlAttributePrefix + m.name
		if m.hasVal {
			v := xmlTrim(m.value)
			v = p.replaceEntities(v)
			attrs.Set(aName, v)
		}
		// allowBooleanAttributes is false: a name without a quoted value is dropped
	}
	if len(attrs.Keys) == 0 {
		return nil
	}
	return attrs
}

func (p *xmlParser) parse(xmlData string) (items []xitem, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(xmlError); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	xmlData = strings.ReplaceAll(strings.ReplaceAll(xmlData, "\r\n", "\n"), "\r", "\n")
	x := []rune(xmlData)
	root := &xnode{tagname: "!xml"}
	current := root
	var stack []*xnode
	textData := ""
	p.expansionCount, p.expandedLength = 0, 0

	addChild := func(parent, child *xnode) {
		if parent == nil {
			xfail("Cannot read properties of undefined (reading 'addChild')")
		}
		parent.addChild(child)
	}

	for i := 0; i < len(x); i++ {
		ch := x[i]
		if ch != '<' {
			textData += string(ch)
			continue
		}
		next := rune(0)
		if i+1 < len(x) {
			next = x[i+1]
		}
		switch {
		case next == '/':
			closeIndex := findClosingIndex(x, ">", i, "Closing Tag is not closed.")
			if current != nil {
				textData = p.saveText(textData, current, nil)
			}
			if len(stack) > 0 {
				current = stack[len(stack)-1]
				stack = stack[:len(stack)-1]
			} else {
				current = nil
			}
			textData = ""
			i = closeIndex
		case next == '?':
			tag, ok := readTagExp(x, i, "?>")
			if !ok {
				xfail("Pi Tag is not closed.")
			}
			textData = p.saveText(textData, current, nil)
			child := &xnode{tagname: tag.tagName}
			child.add(xmlTextNodeName, "")
			if tag.tagName != tag.tagExp && tag.attrExpPresent {
				child.attrs = p.buildAttributes(tag.tagExp)
			}
			addChild(current, child)
			i = tag.closeIndex + 1
		case hasPrefixAt(x, i+1, "!--"):
			endIndex := findClosingIndex(x, "-->", i+4, "Comment is not closed.")
			i = endIndex
		case hasPrefixAt(x, i+1, "!D"):
			ents, ni := p.readDocType(x, i)
			p.docTypeEntities = ents
			i = ni
		case hasPrefixAt(x, i+1, "!["):
			closeIndex := findClosingIndex(x, "]]>", i, "CDATA is not closed.") - 2
			tagExp := ""
			if i+9 <= closeIndex {
				tagExp = string(x[i+9 : closeIndex])
			}
			textData = p.saveText(textData, current, nil)
			var val any = ""
			if v, ok := p.parseTextData(tagExp, true, true); ok {
				val = v
			}
			if current == nil {
				xfail("Cannot read properties of undefined (reading 'add')")
			}
			current.add(xmlTextNodeName, val)
			i = closeIndex + 2
		default:
			res, ok := readTagExp(x, i, ">")
			if !ok {
				xfail("Cannot read properties of undefined (reading 'tagName')")
			}
			tagName, tagExp := res.tagName, res.tagExp
			if tagName == xmlTextNodeName {
				xfail("Invalid tag name: %s", tagName)
			}
			if current != nil && textData != "" {
				if current.tagname != "!xml" {
					textData = p.saveText(textData, current, nil)
				}
			}
			if tagName != root.tagname {
				// jPath bookkeeping only feeds options this parser leaves at their defaults
			}
			if len(tagExp) > 0 && strings.HasSuffix(tagExp, "/") {
				if strings.HasSuffix(tagName, "/") {
					tagName = tagName[:len(tagName)-1]
					tagExp = tagName
				} else {
					tagExp = tagExp[:len(tagExp)-1]
				}
				child := &xnode{tagname: tagName}
				if tagName != tagExp && res.attrExpPresent {
					child.attrs = p.buildAttributes(tagExp)
				}
				addChild(current, child)
			} else {
				child := &xnode{tagname: tagName}
				if len(stack) > xmlMaxNestedTags {
					xfail("Maximum nested tags exceeded")
				}
				stack = append(stack, current)
				if tagName != tagExp && res.attrExpPresent {
					child.attrs = p.buildAttributes(tagExp)
				}
				addChild(current, child)
				current = child
			}
			textData = ""
			i = res.closeIndex
		}
	}
	return root.child, nil
}

// ---- DOCTYPE ----

func skipWS(x []rune, i int) int {
	for i < len(x) && isJSSpace(x[i]) {
		i++
	}
	return i
}

func hasSeq(x []rune, seq string, i int) bool {
	sr := []rune(seq)
	for j := range sr {
		k := i + j + 1
		if k >= len(x) || x[k] != sr[j] {
			return false
		}
	}
	return true
}

var xmlNameRe = regexp.MustCompile(`^[:A-Za-z_\x{00C0}-\x{00D6}\x{00D8}-\x{00F6}\x{00F8}-\x{02FF}\x{0370}-\x{037D}\x{037F}-\x{1FFF}\x{200C}-\x{200D}\x{2070}-\x{218F}\x{2C00}-\x{2FEF}\x{3001}-\x{D7FF}\x{F900}-\x{FDCF}\x{FDF0}-\x{FFFD}][:A-Za-z_\x{00C0}-\x{00D6}\x{00D8}-\x{00F6}\x{00F8}-\x{02FF}\x{0370}-\x{037D}\x{037F}-\x{1FFF}\x{200C}-\x{200D}\x{2070}-\x{218F}\x{2C00}-\x{2FEF}\x{3001}-\x{D7FF}\x{F900}-\x{FDCF}\x{FDF0}-\x{FFFD}\-.0-9\x{00B7}\x{0300}-\x{036F}\x{203F}-\x{2040}]*$`)

func validateEntityName(name string) {
	if !xmlNameRe.MatchString(name) {
		xfail("Invalid entity name %s", name)
	}
}

func readIdentifierVal(x []rune, i int, typ string) (int, string) {
	var b []rune
	if i >= len(x) || (x[i] != '"' && x[i] != '\'') {
		start := "undefined"
		if i < len(x) {
			start = string(x[i])
		}
		xfail("Expected quoted string, found \"%s\"", start)
	}
	q := x[i]
	i++
	for i < len(x) && x[i] != q {
		b = append(b, x[i])
		i++
	}
	if i >= len(x) || x[i] != q {
		xfail("Unterminated %s value", typ)
	}
	i++
	return i, string(b)
}

func readEntityExp(x []rune, i int) (string, string, int) {
	i = skipWS(x, i)
	var name []rune
	for i < len(x) && !isJSSpace(x[i]) && x[i] != '"' && x[i] != '\'' {
		name = append(name, x[i])
		i++
	}
	validateEntityName(string(name))
	i = skipWS(x, i)
	end := i + 6
	if end > len(x) {
		end = len(x)
	}
	if i <= len(x) && strings.ToUpper(string(x[minInt(i, len(x)):end])) == "SYSTEM" {
		xfail("External entities are not supported")
	} else if i < len(x) && x[i] == '%' {
		xfail("Parameter entities are not supported")
	}
	var val string
	i, val = readIdentifierVal(x, i, "entity")
	if len([]rune(val)) > xmlMaxEntitySize {
		xfail("Entity \"%s\" size (%d) exceeds maximum allowed size (%d)", string(name), len([]rune(val)), xmlMaxEntitySize)
	}
	i--
	return string(name), val, i
}

func readElementExp(x []rune, i int) int {
	i = skipWS(x, i)
	var name []rune
	for i < len(x) && !isJSSpace(x[i]) {
		name = append(name, x[i])
		i++
	}
	if !xmlNameRe.MatchString(string(name)) {
		xfail("Invalid element name: \"%s\"", string(name))
	}
	i = skipWS(x, i)
	switch {
	case i < len(x) && x[i] == 'E' && hasSeq(x, "MPTY", i):
		i += 4
	case i < len(x) && x[i] == 'A' && hasSeq(x, "NY", i):
		i += 2
	case i < len(x) && x[i] == '(':
		i++
		for i < len(x) && x[i] != ')' {
			i++
		}
		if i >= len(x) || x[i] != ')' {
			xfail("Unterminated content model")
		}
	default:
		found := "undefined"
		if i < len(x) {
			found = string(x[i])
		}
		xfail("Invalid Element Expression, found \"%s\"", found)
	}
	return i
}

func readNotationExp(x []rune, i int) int {
	i = skipWS(x, i)
	var name []rune
	for i < len(x) && !isJSSpace(x[i]) {
		name = append(name, x[i])
		i++
	}
	validateEntityName(string(name))
	i = skipWS(x, i)
	end := i + 6
	if end > len(x) {
		end = len(x)
	}
	idType := strings.ToUpper(string(x[minInt(i, len(x)):end]))
	if idType != "SYSTEM" && idType != "PUBLIC" {
		xfail("Expected SYSTEM or PUBLIC, found \"%s\"", idType)
	}
	i += len([]rune(idType))
	i = skipWS(x, i)
	if idType == "PUBLIC" {
		i, _ = readIdentifierVal(x, i, "publicIdentifier")
		i = skipWS(x, i)
		if i < len(x) && (x[i] == '"' || x[i] == '\'') {
			i, _ = readIdentifierVal(x, i, "systemIdentifier")
		}
	} else {
		var sys string
		i, sys = readIdentifierVal(x, i, "systemIdentifier")
		if sys == "" {
			xfail("Missing mandatory system identifier for SYSTEM notation")
		}
	}
	i--
	return i
}

func (p *xmlParser) readDocType(x []rune, i int) ([]docEntity, int) {
	var entities []docEntity
	byName := map[string]int{}
	count := 0
	if !(hasPrefixAt(x, i+3, "OCTYPE")) {
		xfail("Invalid Tag instead of DOCTYPE")
	}
	i += 9
	angle := 1
	hasBody, comment := false, false
	for ; i < len(x); i++ {
		switch {
		case x[i] == '<' && !comment:
			switch {
			case hasBody && hasSeq(x, "!ENTITY", i):
				i += 7
				var name, val string
				name, val, i = readEntityExp(x, i+1)
				if !strings.Contains(val, "&") {
					if count >= xmlMaxEntityCount {
						xfail("Entity count (%d) exceeds maximum allowed (%d)", count+1, xmlMaxEntityCount)
					}
					re := regexp.MustCompile("&" + regexp.QuoteMeta(name) + ";")
					if idx, dup := byName[name]; dup {
						entities[idx] = docEntity{re: re, val: val}
					} else {
						byName[name] = len(entities)
						entities = append(entities, docEntity{re: re, val: val})
					}
					count++
				}
			case hasBody && hasSeq(x, "!ELEMENT", i):
				i += 8
				i = readElementExp(x, i+1)
			case hasBody && hasSeq(x, "!ATTLIST", i):
				i += 8
			case hasBody && hasSeq(x, "!NOTATION", i):
				i += 9
				i = readNotationExp(x, i+1)
			case hasSeq(x, "!--", i):
				comment = true
			default:
				xfail("Invalid DOCTYPE")
			}
			angle++
		case x[i] == '>':
			if comment {
				if i >= 2 && x[i-1] == '-' && x[i-2] == '-' {
					comment = false
					angle--
				}
			} else {
				angle--
			}
			if angle == 0 {
				return entities, i
			}
		case x[i] == '[':
			hasBody = true
		}
	}
	if angle != 0 {
		xfail("Unclosed DOCTYPE")
	}
	return entities, i
}

// ---- compress (node2json.prettify) ----

func compressItems(items []xitem) *ojson.Obj {
	obj := ojson.NewObj()
	var text any
	haveText := false
	for _, it := range items {
		if !it.isTag {
			if it.key == xmlTextNodeName {
				if !haveText {
					text, haveText = it.text, true
				} else {
					text = jsToStr(text) + "" + jsToStr(it.text)
				}
				continue
			}
			continue
		}
		val := any(compressItems(it.tag.child))
		vo := val.(*ojson.Obj)
		if it.attrs != nil {
			for _, k := range it.attrs.Keys {
				vo.Set(k, it.attrs.Vals[k])
			}
		} else if len(vo.Keys) == 1 && vo.Keys[0] == xmlTextNodeName {
			val = vo.Vals[xmlTextNodeName]
		} else if len(vo.Keys) == 0 {
			val = ""
		}
		if existing, ok := obj.Vals[it.key]; ok {
			if arr, isArr := existing.([]any); isArr {
				obj.Vals[it.key] = append(arr, val)
			} else {
				obj.Vals[it.key] = []any{existing, val}
			}
		} else {
			obj.Set(it.key, val)
		}
	}
	if haveText {
		if s, ok := text.(string); ok {
			if len(s) > 0 {
				obj.Set(xmlTextNodeName, text)
			}
		} else {
			obj.Set(xmlTextNodeName, text)
		}
	}
	return obj
}

func jsToStr(v any) string { return jsString(v) }

// ParseXML is XMLParser.parse; an error carries the library's message.
func ParseXML(s string) (any, error) {
	p := &xmlParser{}
	items, err := p.parse(s)
	if err != nil {
		return nil, err
	}
	return compressItems(items), nil
}
