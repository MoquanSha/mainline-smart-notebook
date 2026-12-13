package main

import (
	"bytes"
	"slices"
)

// Child IDs from the last acknowledged document distinguish a deletion from an
// independent offline addition. The per-account checkpoint contains no note text.
func childField(c string) string {
	switch c {
	case "daily_tasks":
		return "comments"
	case "captures":
		return "journalSupplements"
	case "day_records":
		return "manualInputs"
	}
	return ""
}
func childIDs(children []row) []string {
	ids := []string{}
	for _, v := range children {
		if id := rowID(v); id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}
func mergeSyncedChildren(local, remote []row, prior []string) []row {
	localIDs, remoteIDs := byID(local), byID(remote)
	deleted := map[string]bool{}
	for _, id := range prior {
		if localIDs[id] == nil || remoteIDs[id] == nil {
			deleted[id] = true
		}
	}
	merged := slices.DeleteFunc(mergeComments(local, remote), func(r row) bool { return deleted[rowID(r)] })
	for i, child := range merged {
		id := rowID(child)
		left, right := localIDs[id], remoteIDs[id]
		if left["attachments"] == nil || right["attachments"] == nil {
			continue
		}
		files := orderedMerge(append(append([]row{}, rows(right["attachments"])...), rows(left["attachments"])...), rowID, func(a, b row) row {
			out := overlay(a, b)
			for _, k := range []string{"fileID", "cloudPath"} {
				if first(out[k]) == "" && first(a[k]) != "" {
					out[k] = a[k]
				}
			}
			return out
		})
		merged[i] = overlay(child, row{"attachments": files})
	}
	return merged
}
func (s *syncRun) reconcileDocument(c, id string, local, remote row) row {
	field := childField(c)
	if field == "" || local == nil || remote == nil {
		return remote
	}
	// A receipt may omit a child collection entirely. An explicit empty array
	// represents an actual empty collection and participates in the merge.
	if _, ok := remote[field]; !ok {
		return remote
	}
	projected := project(c, local)
	if projected == nil {
		return remote
	}
	key := c + ":" + id
	hash := first(obj(s.cfg["pushHashes"])[key])
	if hash != "" && hash == operationHash(c, id, projected) {
		return remote
	}
	raw := rows(projected[field])
	if c == "daily_tasks" {
		raw = rows(local[field])
	}
	prior := stringsOf(obj(s.cfg["childBaselines"])[key])
	children := mergeSyncedChildren(raw, rows(remote[field]), prior)
	newer := millis(first(local["updatedAt"], local["occurredAt"])) > millis(first(remote["updatedAt"], remote["occurredAt"]))
	if !newer && bytes.Equal(wire(children), wire(remote[field])) {
		return remote
	}
	out := copyRow(remote)
	if newer {
		out = overlay(remote, local)
		for _, key := range []string{"version", "cloudVersion"} {
			if v, ok := remote[key]; ok {
				out[key] = v
			}
		}
	}
	out[field] = children
	return out
}
