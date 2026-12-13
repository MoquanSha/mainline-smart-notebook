package main

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode/utf16"
)

var collectionFields = map[string]string{"tasks": "tasks", "daily_tasks": "dailyTasks", "captures": "captures", "day_records": "days"}

func manualInputs(local, remote []row) []row {
	inputs := []row{}
	for _, list := range [][]row{remote, local} {
		for _, raw := range list {
			s := truncate(trim(raw["content"]), 6000)
			if s == "" {
				continue
			}
			at := truncate(textOf(raw["createdAt"]), 40)
			id := truncate(first(raw["id"], "diary-input-"+sumText([]byte(at + "|" + s))[:24]), 160)
			inputs = append(inputs, row{"id": id, "content": s, "createdAt": at, "source": enum(textOf(raw["source"]), "desktop", "wechat", "mobile")})
		}
	}
	return sortedTail(orderedMerge(inputs, rowID, func(a, b row) row {
		if textOf(b["createdAt"]) >= textOf(a["createdAt"]) {
			return b
		}
		return a
	}), 100)
}
func supplements(lists ...[]row) []row {
	items := []row{}
	for group, list := range lists {
		for i, r := range list {
			s := trim(r["content"])
			if s == "" {
				continue
			}
			items = append(items, row{"id": truncate(first(r["id"], fmt.Sprintf("supplement-%d-%d", group+1, i+1)), 160), "kind": enum(textOf(r["kind"]), "note", "evaluation"), "content": s, "createdAt": truncate(textOf(r["createdAt"]), 40), "source": enum(textOf(r["source"]), "desktop", "codex", "deepseek", "rules", "wechat"), "organizationStatus": enum(textOf(r["organizationStatus"]), "fallback", "organized")})
		}
	}
	return sortedTail(orderedMerge(items, rowID, func(a, b row) row { return b }), 60)
}
func annotations(r row) []row {
	rs := []row{}
	for i, a := range rows(r["annotations"]) {
		v := copyRow(a)
		v["id"] = first(a["id"], fmt.Sprintf("annotation-%d", i+1))
		v["source"] = a["organizedBy"]
		rs = append(rs, v)
	}
	return rs
}
func journalForDesktop(r, local row) row {
	v := copyRow(r)
	ss := supplements(rows(local["journalSupplements"]), annotations(local), rows(r["journalSupplements"]))
	v["journalSupplements"] = ss
	as := []row{}
	for _, s := range ss {
		a := copyRow(s)
		a["organizedBy"] = a["source"]
		delete(a, "source")
		as = append(as, a)
	}
	v["annotations"] = as
	v["entryKind"] = "journal_entry"
	return v
}
func projectJournal(r row) row {
	v := row{}
	fields := "id entryKind source kind intent status occurredAt createdAt updatedAt version cloudVersion deletedAt journalTitle journalSummary journalType markdown organizedContent organizationSummary organizationStatus checklistItems journalSupplements journalDate journalArchived archivedAt favoritedAt hiddenAt trashedAt purgeAt trashOrigin"
	if oneOf(strings.ToLower(textOf(r["source"])), "manual", "wechat", "mobile", "home") {
		fields += " rawContent content"
	}
	for _, k := range strings.Fields(fields) {
		if x, ok := r[k]; ok {
			v[k] = x
		}
	}
	v["id"] = first(r["id"], r["_id"])
	v["entryKind"] = "journal_entry"
	v["journalDate"] = truncate(first(r["journalDate"], r["occurredAt"], r["createdAt"]), 10)
	v["journalSupplements"] = supplements(rows(r["journalSupplements"]), annotations(r))
	return v
}
func projectTodo(r row) row {
	v := copyRow(r)
	cs := []row{}
	for _, c := range rows(r["comments"]) {
		cc := copyRow(c)
		as := []row{}
		for _, a := range rows(c["attachments"]) {
			if first(a["fileID"], a["deletedAt"]) == "" {
				continue
			}
			aa := copyRow(a)
			remove(aa, "previewUrl", "previewUrlFetchedAt", "relativePath")
			as = append(as, aa)
		}
		cc["attachments"] = as
		cs = append(cs, cc)
	}
	v["comments"] = cs
	return v
}
func stringList(v any) []string {
	out := []string{}
	for _, item := range stringsOf(v) {
		if s := truncate(trim(item), 300); s != "" {
			out = append(out, s)
			if len(out) == 20 {
				break
			}
		}
	}
	return out
}
func projectDay(d row) row {
	date := textOf(d["date"])
	summary := trim(d["summary"])
	if date == "" || summary == "" {
		return nil
	}
	v := row{"id": first(d["id"], "day_records_"+date), "date": truncate(date, 10), "headline": truncate(first(d["headline"], "今日小记"), 120), "summary": truncate(summary, 2000), "synthesisSource": enum(textOf(d["synthesisSource"]), "rules", "llm"), "synthesisUpdatedAt": truncate(first(d["synthesisUpdatedAt"], d["updatedAt"]), 40), "manualInputs": manualInputs(rows(d["manualInputs"]), nil), "updatedAt": truncate(first(d["updatedAt"], d["synthesisUpdatedAt"]), 40)}
	if oneOf(textOf(d["organizedBy"]), "deepseek", "codex", "rules") {
		v["organizedBy"] = d["organizedBy"]
	}
	if d["organizationStatus"] == "organized" {
		v["organizationStatus"] = "organized"
	}
	periods := []row{}
	for i, p := range rows(d["periods"]) {
		if i >= 24 {
			break
		}
		if trim(p["title"]) == "" && trim(p["summary"]) == "" {
			continue
		}
		periods = append(periods, row{"id": truncate(first(p["id"], fmt.Sprintf("period-%d", i+1)), 160), "date": truncate(first(p["date"], date), 10), "startTime": truncate(textOf(p["startTime"]), 5), "endTime": truncate(textOf(p["endTime"]), 5), "title": truncate(trim(p["title"]), 160), "summary": truncate(trim(p["summary"]), 1200), "status": enum(textOf(p["status"]), "completed", "in_progress", "blocked"), "outcomes": stringList(p["outcomes"]), "remaining": stringList(p["remaining"])})
	}
	v["periods"] = periods
	return v
}

var dayPattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func dailyRecords(rs []row) []row {
	groups := map[string][]row{}
	dates := []string{}
	for _, r := range rs {
		d := truncate(textOf(r["date"]), 10)
		if !dayPattern.MatchString(d) {
			continue
		}
		if len(groups[d]) == 0 {
			dates = append(dates, d)
		}
		groups[d] = append(groups[d], r)
	}
	out := []row{}
	for _, d := range dates {
		var selected row
		var best string
		all := []row{}
		for _, r := range groups[d] {
			id := first(r["id"], r["_id"])
			rank := fmt.Sprintf("%t\x00%t\x00%s\x00%s\x00%s", trim(r["summary"]) != "", id == "day_records_"+d, textOf(r["synthesisUpdatedAt"]), first(r["updatedAt"], r["createdAt"]), id)
			if selected == nil || rank > best {
				best = rank
				selected = r
			}
			all = append(all, rows(r["manualInputs"])...)
		}
		v := copyRow(selected)
		v["manualInputs"] = manualInputs(all, nil)
		out = append(out, v)
	}
	return out
}
func project(collection string, r row) row {
	switch collection {
	case "daily_tasks":
		return projectTodo(r)
	case "captures":
		return projectJournal(r)
	case "day_records":
		return projectDay(r)
	}
	return copyRow(r)
}

// The original hash includes two explicitly undefined properties on some day records.
// Preserve this distinction to avoid uploading unchanged diaries after upgrading.
type undefined struct{}

func stableJSON(v any) string {
	switch x := v.(type) {
	case undefined:
		return "undefined"
	case row:
		ks := make([]string, 0, len(x))
		for k := range x {
			ks = append(ks, k)
		}
		sort.Slice(ks, func(i, j int) bool {
			a, b := utf16.Encode([]rune(ks[i])), utf16.Encode([]rune(ks[j]))
			for k := 0; k < len(a) && k < len(b); k++ {
				if a[k] != b[k] {
					return a[k] < b[k]
				}
			}
			return len(a) < len(b)
		})
		ss := make([]string, len(ks))
		for i, k := range ks {
			ss[i] = stableJSON(k) + ":" + stableJSON(x[k])
		}
		return "{" + strings.Join(ss, ",") + "}"
	case []row:
		ss := make([]string, len(x))
		for i, r := range x {
			ss[i] = stableJSON(r)
		}
		return "[" + strings.Join(ss, ",") + "]"
	case []any:
		ss := make([]string, len(x))
		for i, r := range x {
			ss[i] = stableJSON(r)
		}
		return "[" + strings.Join(ss, ",") + "]"
	case []string:
		ss := make([]string, len(x))
		for i, r := range x {
			ss[i] = stableJSON(r)
		}
		return "[" + strings.Join(ss, ",") + "]"
	case string: // JSON.stringify writes U+2028 and U+2029 literally.
		var b strings.Builder
		b.WriteByte('"')
		for _, r := range x {
			switch r {
			case '\u2028', '\u2029':
				b.WriteRune(r)
			default:
				if r >= 32 && r != '"' && r != '\\' {
					b.WriteRune(r)
				} else {
					q := wire(string(r))
					b.Write(q[1 : len(q)-1])
				}
			}
		}
		b.WriteByte('"')
		return b.String()
	default:
		return string(wire(v))
	}
}
func operationHash(c, id string, v row) string {
	x := copyRow(v)
	remove(x, "cloudVersion", "version", "updatedAt")
	if c == "day_records" {
		for _, k := range []string{"organizedBy", "organizationStatus"} {
			if _, ok := x[k]; !ok {
				x[k] = undefined{}
			}
		}
	}
	return sumText([]byte("user-content-v6:" + stableJSON(row{"collection": c, "id": id, "data": x})))
}
func opKey(r row) string { return textOf(r["collection"]) + ":" + textOf(r["id"]) }
func operations(state, hashes row) []row {
	out := []row{}
	for _, c := range []string{"tasks", "daily_tasks", "captures", "day_records"} {
		rs := rows(state[collectionFields[c]])
		if c == "day_records" {
			rs = dailyRecords(rs)
		}
		for _, r := range rs {
			if c == "captures" && (rowID(r) == "" || r["entryKind"] != "journal_entry") || c == "daily_tasks" && r["entryKind"] != "today_todo" {
				continue
			}
			v := project(c, r)
			if v == nil {
				continue
			}
			id := first(v["id"], c+"_"+first(v["date"], "undefined"))
			if c == "day_records" {
				id = "day_" + textOf(v["date"])
			}
			h := operationHash(c, id, v)
			if hashes[c+":"+id] == h {
				continue
			}
			delete(v, "_id")
			op := row{"collection": c, "id": id, "contentHash": h, "data": v}
			if base, ok := r["cloudVersion"]; ok {
				op["baseVersion"] = base
			}
			out = append(out, op)
		}
	}
	return out
}
