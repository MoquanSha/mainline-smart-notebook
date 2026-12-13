package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

type row = map[string]any

func sumText(data []byte) string { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }

func obj(v any) row { r, _ := v.(map[string]any); return r }
func rows(v any) []row {
	switch a := v.(type) {
	case []row:
		return a
	case []any:
		r := make([]row, 0, len(a))
		for _, v := range a {
			if m := obj(v); m != nil {
				r = append(r, m)
			}
		}
		return r
	}
	return []row{}
}
func textOf(v any) string { s, _ := v.(string); return s }
func first(v ...any) string {
	for _, x := range v {
		if s := textOf(x); s != "" {
			return s
		}
	}
	return ""
}
func number(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case string:
		f, _ := strconv.ParseFloat(n, 64)
		return f
	}
	return 0
}
func copyRow(r row) row {
	out := row{}
	for k, v := range r {
		out[k] = v
	}
	return out
}
func overlay(left, right row) row {
	out := copyRow(left)
	for k, v := range right {
		out[k] = v
	}
	return out
}
func remove(r row, keys ...string) {
	for _, k := range keys {
		delete(r, k)
	}
}
func truncate(s string, n int) string {
	u := utf16.Encode([]rune(s))
	if len(u) > n {
		s = string(utf16.Decode(u[:n]))
	}
	return s
}
func oneOf(s string, opts ...string) bool {
	for _, v := range opts {
		if s == v {
			return true
		}
	}
	return false
}
func enum(s, def string, opts ...string) string {
	if oneOf(s, opts...) {
		return s
	}
	return def
}
func byID(items []row) map[string]row {
	m := map[string]row{}
	for _, r := range items {
		m[textOf(r["id"])] = r
	}
	return m
}
func orderedMerge(items []row, key func(row) string, combine func(row, row) row) []row {
	out := []row{}
	indexes := map[string]int{}
	for _, r := range items {
		k := key(r)
		if k == "" {
			continue
		}
		if n, ok := indexes[k]; ok {
			out[n] = combine(out[n], r)
		} else {
			indexes[k] = len(out)
			out = append(out, r)
		}
	}
	return out
}
func rowID(r row) string { return textOf(r["id"]) }
func sortedTail(rs []row, n int) []row {
	sort.SliceStable(rs, func(i, j int) bool { return textOf(rs[i]["createdAt"]) < textOf(rs[j]["createdAt"]) })
	if len(rs) > n {
		return rs[len(rs)-n:]
	}
	return rs
}
func wire(v any) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		panic(err)
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}
func isoNow() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }
func millis(v any) int64 {
	s := textOf(v)
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02"} {
		if t, e := time.Parse(layout, s); e == nil {
			return t.UnixMilli()
		}
	}
	return 0
}
func trim(v any) string { return strings.TrimSpace(textOf(v)) }
