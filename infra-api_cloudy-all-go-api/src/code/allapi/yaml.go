package allapi

import (
	"regexp"
	"strings"

	"cloudyallapi/internal/ojson"
)

// This file is yaml 2.8.3 `stringify(value, {strict: false})` for the values an OpenAPI document holds: maps, sequences,
// strings, numbers, booleans and null. It follows the library's own rules: block collections with indented sequences,
// two-space steps, plain scalars unless the text needs quoting (a plain scalar that would read back as another type is
// quoted; the library's default for quoting is double quotes), and lines folded at 80 columns by foldFlowLines. Strings are
// indexed by rune: every character the document holds is in the Basic Multilingual Plane, where a rune is one UTF-16 unit.

type yctx struct {
	indent        string
	indentAtStart int // -1 = unset
	implicitKey   bool
}

const (
	yamlLineWidth       = 80
	yamlMinContentWidth = 20
	yamlIndentStep      = "  "
)

// MarshalYAML renders v the way `yaml.stringify` does, ending with one newline.
func MarshalYAML(v any) string {
	c := yctx{indentAtStart: -1}
	return yamlNode(v, c) + "\n"
}

func yamlNode(v any, c yctx) string {
	switch t := v.(type) {
	case *ojson.Obj:
		return yamlMap(t, c)
	case []any:
		return yamlSeq(t, c)
	case string:
		return yamlString(t, c)
	case nil:
		return "null"
	case bool:
		if t {
			return "true"
		}
		return "false"
	case ojson.Num:
		return ojson.FormatNumber(float64(t))
	case float64:
		return ojson.FormatNumber(t)
	case int:
		return ojson.FormatNumber(float64(t))
	}
	return "null"
}

func yamlMap(o *ojson.Obj, c yctx) string {
	var keys []string
	for _, k := range o.Keys {
		if _, u := o.Vals[k].(ojson.Undefined); u {
			continue
		}
		keys = append(keys, k)
	}
	if len(keys) == 0 {
		return "{}"
	}
	itemCtx := c
	itemCtx.indentAtStart = -1
	var lines []string
	for _, k := range keys {
		lines = append(lines, yamlPair(k, o.Vals[k], itemCtx))
	}
	return joinBlock(lines, c.indent)
}

func yamlSeq(a []any, c yctx) string {
	if len(a) == 0 {
		return "[]"
	}
	itemCtx := c
	itemCtx.indent = c.indent + "  "
	itemCtx.indentAtStart = -1
	var lines []string
	for _, e := range a {
		lines = append(lines, "- "+yamlNode(e, itemCtx))
	}
	return joinBlock(lines, c.indent)
}

func joinBlock(lines []string, indent string) string {
	s := lines[0]
	for _, l := range lines[1:] {
		if l != "" {
			s += "\n" + indent + l
		} else {
			s += "\n"
		}
	}
	return s
}

func yamlPair(key string, value any, c yctx) string {
	indent := c.indent
	vctx := c
	vctx.indent = indent + yamlIndentStep
	vctx.implicitKey = true
	kctx := vctx
	kctx.indentAtStart = -1
	str := yamlString(key, kctx) + ":"
	vctx.implicitKey = false
	if _, isScalarStr := value.(string); isScalarStr || isYAMLScalar(value) {
		vctx.indentAtStart = len([]rune(str)) + 1
	}
	valueStr := yamlNode(value, vctx)
	ws := " "
	switch value.(type) {
	case *ojson.Obj, []any:
		// a non-empty block collection starts on the next line; an empty one stays flow (`{}` / `[]`) after the key
		if valueStr != "{}" && valueStr != "[]" {
			ws = "\n" + vctx.indent
		}
	default:
		if valueStr == "" || valueStr[0] == '\n' {
			ws = ""
		}
	}
	return str + ws + valueStr
}

func isYAMLScalar(v any) bool {
	switch v.(type) {
	case *ojson.Obj, []any:
		return false
	}
	return true
}

// ---- strings ----

var (
	docMarkerRe   = regexp.MustCompile(`(?m)^(%|---|\.\.\.)`)
	plainForbidRe = regexp.MustCompile(`^[\n\t ,\[\]{}#&*!|>'"%@` + "`" + `]|^[?-]$|^[?-][ \t]|[\n:][ \t]|[ \t]\n|[\n\t ]#|[\n\t :]$`)
	controlRe     = regexp.MustCompile("[\x00-\x08\x0b-\x1f\x7f-\u009f]")
	// the default (core) schema's non-string scalar tests: a plain string matching one would read back as another type
	coreTagRes = []*regexp.Regexp{
		regexp.MustCompile(`^(?:~|[Nn]ull|NULL)?$`),
		regexp.MustCompile(`^(?:[Tt]rue|TRUE|[Ff]alse|FALSE)$`),
		regexp.MustCompile(`^0o[0-7]+$`),
		regexp.MustCompile(`^[-+]?[0-9]+$`),
		regexp.MustCompile(`^0x[0-9a-fA-F]+$`),
		regexp.MustCompile(`^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$`),
		regexp.MustCompile(`^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+$`),
		regexp.MustCompile(`^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)$`),
	}
)

func yamlString(value string, c yctx) string {
	typ := "plain"
	if controlRe.MatchString(value) {
		typ = "double"
	}
	if typ == "double" {
		return doubleQuoted(value, c)
	}
	return plainString(value, c)
}

func plainString(value string, c yctx) string {
	if c.implicitKey && strings.Contains(value, "\n") {
		return quotedString(value, c)
	}
	if plainForbidRe.MatchString(value) {
		if c.implicitKey || !strings.Contains(value, "\n") {
			return quotedString(value, c)
		}
		return quotedString(value, c) // block scalars are not needed by an OpenAPI document; multi-line text is quoted
	}
	if !c.implicitKey && strings.Contains(value, "\n") {
		return quotedString(value, c)
	}
	if docMarkerRe.MatchString(value) {
		if c.indent == "" || (c.implicitKey && c.indent == yamlIndentStep) {
			return quotedString(value, c)
		}
	}
	str := value
	for _, re := range coreTagRes {
		if re.MatchString(str) {
			return quotedString(value, c)
		}
	}
	if c.implicitKey {
		return str
	}
	return foldFlowLines(str, c.indent, "flow", c.indentAtStart)
}

// quotedString: the library's default (singleQuote null) picks single quotes only for a value holding a double quote and no
// single quote; every other value gets double quotes.
func quotedString(value string, c yctx) string {
	hasDouble, hasSingle := strings.Contains(value, `"`), strings.Contains(value, "'")
	if hasDouble && !hasSingle {
		return singleQuoted(value, c)
	}
	return doubleQuoted(value, c)
}

var wsNLRe = regexp.MustCompile(`[ \t]\n|\n[ \t]`)

func singleQuoted(value string, c yctx) string {
	if (c.implicitKey && strings.Contains(value, "\n")) || wsNLRe.MatchString(value) {
		return doubleQuoted(value, c)
	}
	indent := c.indent
	res := "'" + strings.ReplaceAll(value, "'", "''") + "'"
	if strings.Contains(res, "\n") {
		res = regexp.MustCompile(`\n+`).ReplaceAllStringFunc(res, func(m string) string { return m + "\n" + indent })
	}
	if c.implicitKey {
		return res
	}
	return foldFlowLines(res, indent, "flow", c.indentAtStart)
}

func doubleQuoted(value string, c yctx) string {
	j := string(ojson.Marshal(value))
	indent := c.indent
	const minMultiLineLength = 40
	rj := []rune(j)
	at := func(i int) rune {
		if i < len(rj) && i >= 0 {
			return rj[i]
		}
		return 0
	}
	var b strings.Builder
	start := 0
	for i := 0; i < len(rj); i++ {
		ch := rj[i]
		if ch == ' ' && at(i+1) == '\\' && at(i+2) == 'n' {
			b.WriteString(string(rj[start:i]) + "\\ ")
			i++
			start = i
			ch = '\\'
		}
		if ch == '\\' {
			switch at(i + 1) {
			case 'u':
				b.WriteString(string(rj[start:i]))
				code := string(rj[i+2 : minInt(i+6, len(rj))])
				switch code {
				case "0000":
					b.WriteString("\\0")
				case "0007":
					b.WriteString("\\a")
				case "000b":
					b.WriteString("\\v")
				case "001b":
					b.WriteString("\\e")
				case "0085":
					b.WriteString("\\N")
				case "00a0":
					b.WriteString("\\_")
				case "2028":
					b.WriteString("\\L")
				case "2029":
					b.WriteString("\\P")
				default:
					if strings.HasPrefix(code, "00") {
						b.WriteString("\\x" + code[2:])
					} else {
						b.WriteString(string(rj[i:minInt(i+6, len(rj))]))
					}
				}
				i += 5
				start = i + 1
			case 'n':
				if c.implicitKey || at(i+2) == '"' || len(rj) < minMultiLineLength {
					i++
				} else {
					b.WriteString(string(rj[start:i]) + "\n\n")
					for at(i+2) == '\\' && at(i+3) == 'n' && at(i+4) != '"' {
						b.WriteString("\n")
						i += 2
					}
					b.WriteString(indent)
					if at(i+2) == ' ' {
						b.WriteString("\\")
					}
					i++
					start = i + 1
				}
			default:
				i++
			}
		}
	}
	var str string
	if start != 0 {
		str = b.String() + string(rj[minInt(start, len(rj)):])
	} else {
		str = j
	}
	if c.implicitKey {
		return str
	}
	return foldFlowLines(str, indent, "quoted", c.indentAtStart)
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// foldFlowLines tries to keep text at up to 80 characters, splitting only on single spaces between non-space characters
// (in quoted mode also inside a word, with an escaped newline). indentAtStart < 0 means unset.
func foldFlowLines(text, indent, mode string, indentAtStart int) string {
	lineWidth, minContentWidth := yamlLineWidth, yamlMinContentWidth
	if lineWidth < minContentWidth {
		minContentWidth = 0
	}
	tr := []rune(text)
	endStep := maxInt(1+minContentWidth, 1+lineWidth-len([]rune(indent)))
	if len(tr) <= endStep {
		return text
	}
	var folds []int
	escapedFolds := map[int]bool{}
	end := lineWidth - len([]rune(indent))
	if indentAtStart >= 0 {
		if indentAtStart > lineWidth-maxInt(2, minContentWidth) {
			folds = append(folds, 0)
		} else {
			end = lineWidth - indentAtStart
		}
	}
	split := -1
	var prev rune
	havePrev := false
	i := -1
	escStart, escEnd := -1, -1
	at := func(k int) (rune, bool) {
		if k >= 0 && k < len(tr) {
			return tr[k], true
		}
		return 0, false
	}
	for {
		i++
		ch, ok := at(i)
		if !ok {
			break
		}
		if mode == "quoted" && ch == '\\' {
			escStart = i
			n, _ := at(i + 1)
			switch n {
			case 'x':
				i += 3
			case 'u':
				i += 5
			case 'U':
				i += 9
			default:
				i++
			}
			escEnd = i
		}
		if ch == '\n' {
			end = i + len([]rune(indent)) + endStep
			split = -1
		} else {
			if ch == ' ' && havePrev && prev != ' ' && prev != '\n' && prev != '\t' {
				if next, ok := at(i + 1); ok && next != ' ' && next != '\n' && next != '\t' {
					split = i
				}
			}
			if i >= end {
				if split > 0 {
					folds = append(folds, split)
					end = split + endStep
					split = -1
				} else if mode == "quoted" {
					for havePrev && (prev == ' ' || prev == '\t') {
						prev = ch
						var ok2 bool
						ch, ok2 = at(i + 1)
						i++
						if !ok2 {
							ch = 0
						}
					}
					var j int
					if i > escEnd+1 {
						j = i - 2
					} else {
						j = escStart - 1
					}
					if escapedFolds[j] {
						return text
					}
					folds = append(folds, j)
					escapedFolds[j] = true
					end = j + endStep
					split = -1
				}
			}
		}
		prev = ch
		havePrev = true
	}
	if len(folds) == 0 {
		return text
	}
	var res strings.Builder
	res.WriteString(string(tr[:minInt(folds[0], len(tr))]))
	for k := 0; k < len(folds); k++ {
		fold := folds[k]
		e := len(tr)
		if k+1 < len(folds) && folds[k+1] != 0 {
			e = folds[k+1]
		}
		if fold == 0 {
			res.Reset()
			res.WriteString("\n" + indent + string(tr[:minInt(e, len(tr))]))
		} else {
			if mode == "quoted" && escapedFolds[fold] {
				res.WriteString(string(tr[fold]) + "\\")
			}
			res.WriteString("\n" + indent + string(tr[minInt(fold+1, len(tr)):minInt(e, len(tr))]))
		}
	}
	return res.String()
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
