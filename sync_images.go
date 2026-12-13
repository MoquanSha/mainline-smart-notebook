package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const imageLimit = 10 << 20

var imageName = regexp.MustCompile(`(?i)^todo-image-[0-9]+-[a-z0-9]+\.(jpg|png|webp)$`)

func (s *syncRun) imagePath(a row) string {
	name := textOf(a["relativePath"])
	if !imageName.MatchString(name) {
		return ""
	}
	return filepath.Join(s.dir, "data", "comment-images", name)
}
func (s *syncRun) hasImage(a row) bool {
	fi, e := os.Stat(s.imagePath(a))
	return e == nil && fi.Mode().IsRegular()
}
func imageType(b []byte) string {
	switch {
	case len(b) >= 12 && bytes.HasPrefix(b, []byte{137, 80, 78, 71}):
		return "png"
	case bytes.HasPrefix(b, []byte{255, 216, 255}):
		return "jpg"
	case len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
		return "webp"
	}
	return ""
}
func signedURL(v any) (string, error) {
	u, e := url.Parse(textOf(v))
	if e != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return "", errors.New("云存储地址无效")
	}
	return u.String(), nil
}
func (s *syncRun) upload(task, a row) (row, error) {
	f, e := os.Open(s.imagePath(a))
	if e != nil {
		return nil, e
	}
	defer f.Close()
	data, e := io.ReadAll(io.LimitReader(f, imageLimit+1))
	if e != nil || len(data) > imageLimit {
		return nil, errors.New("图片读取失败或超过 10 MB")
	}
	extension := strings.ToLower(strings.TrimPrefix(filepath.Ext(first(a["fileName"], a["relativePath"])), "."))
	if !oneOf(extension, "jpg", "jpeg", "png", "webp") {
		extension = enum(imageType(data), "jpg", "png", "webp")
	}
	info, e := s.cloud("attachment.uploadInfo", row{"todoId": task["id"], "attachmentId": a["id"], "extension": extension})
	if e != nil {
		return nil, e
	}
	if err := s.check(info); err != nil {
		return nil, err
	}
	dest, e := signedURL(info["uploadUrl"])
	if e != nil || textOf(info["fileID"]) == "" {
		return nil, errors.New("未收到图片上传地址")
	}
	req, e := http.NewRequest("PUT", dest, bytes.NewReader(data))
	if e != nil {
		return nil, e
	}
	for k, v := range obj(info["headers"]) {
		if x := textOf(v); x != "" {
			req.Header.Set(k, x)
		}
	}
	resp, e := s.client.Do(req)
	if e != nil {
		return nil, e
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("图片上传失败 %d", resp.StatusCode)
	}
	return info, nil
}
func (s *syncRun) download(id string, a row) (string, int, error) {
	src, e := signedURL(a["previewUrl"])
	if e != nil {
		return "", 0, e
	}
	resp, e := s.client.Get(src)
	if e != nil {
		return "", 0, e
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 || resp.ContentLength > imageLimit {
		return "", 0, errors.New("图片下载失败")
	}
	data, e := io.ReadAll(io.LimitReader(resp.Body, imageLimit+1))
	ext := imageType(data)
	if e != nil || ext == "" || len(data) > imageLimit {
		return "", 0, errors.New("图片无效")
	}
	name := "todo-image-0-" + sumText([]byte(id))[:20] + "." + ext
	dir := filepath.Join(s.dir, "data", "comment-images")
	if e = os.MkdirAll(dir, 0700); e != nil {
		return "", 0, e
	}
	f, e := os.CreateTemp(dir, "attachment-*.tmp")
	if e != nil {
		return "", 0, e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(data)
	ce := f.Close()
	if e == nil {
		e = ce
	}
	if e == nil {
		e = os.Rename(f.Name(), filepath.Join(dir, name))
	}
	return name, len(data), e
}

type attachmentRef struct{ task, image row }

func refs(state row) []attachmentRef {
	out := []attachmentRef{}
	for _, task := range rows(state["dailyTasks"]) {
		if task["entryKind"] != "today_todo" {
			continue
		}
		for _, c := range rows(task["comments"]) {
			for _, a := range rows(c["attachments"]) {
				if first(a["deletedAt"]) == "" {
					out = append(out, attachmentRef{task, a})
				}
			}
		}
	}
	return out
}
func (s *syncRun) pendingImages(state row) map[string]bool {
	pending := map[string]bool{}
	for _, ref := range refs(state) {
		if first(ref.image["fileID"]) == "" && s.hasImage(ref.image) {
			pending[rowID(ref.task)] = true
		}
	}
	return pending
}
func (s *syncRun) attachments(state row, upload bool) (row, row, error) {
	stats := row{"tempUrlCalls": 0, "tempUrlRequests": 0, "downloaded": 0, "bytes": 0, "failed": 0, "relinked": 0}
	changed := map[string]row{}
	flush := func() error {
		if len(changed) == 0 {
			return nil
		}
		items := []row{}
		for _, t := range rows(state["dailyTasks"]) {
			if v := changed[rowID(t)]; v != nil {
				items = append(items, v)
			}
		}
		next, e := s.merge(row{"dailyTasks": items})
		if e != nil {
			return e
		}
		state = next
		changed = map[string]row{}
		return nil
	}
	if upload {
		for _, ref := range refs(state) {
			a, t := ref.image, ref.task
			if textOf(a["fileID"]) != "" || s.imagePath(a) == "" {
				continue
			}
			info, e := s.upload(t, a)
			if e != nil {
				// Keep the cursor and confirmations at the last fully successful run.
				if err := flush(); err != nil {
					return nil, nil, err
				}
				return nil, nil, e
			}
			a["fileID"] = info["fileID"]
			if cp, ok := info["cloudPath"]; ok {
				a["cloudPath"] = cp
			}
			t["updatedAt"] = isoNow()
			changed[rowID(t)] = t
		}
		if e := flush(); e != nil {
			return nil, nil, e
		}
	}
	unique := []string{}
	seen := map[string]bool{}
	cutoff := time.Now().Add(-30 * time.Minute).UnixMilli()
	for _, ref := range refs(state) {
		a := ref.image
		id := textOf(a["fileID"])
		if id != "" && !seen[id] && !s.hasImage(a) && (textOf(a["previewUrl"]) == "" || millis(a["previewUrlFetchedAt"]) < cutoff) {
			unique = append(unique, id)
			seen[id] = true
		}
	}
	urls := map[string]string{}
	for i := 0; i < len(unique); i += 50 {
		list := unique[i:min(i+50, len(unique))]
		res, e := s.cloud("attachment.tempUrls", row{"fileIDs": list})
		if e != nil {
			return nil, nil, e
		}
		if err := s.check(res); err != nil {
			return nil, nil, err
		}
		for _, f := range rows(res["files"]) {
			if err := s.check(f); err != nil {
				return nil, nil, err
			}
			urls[textOf(f["fileID"])] = textOf(f["url"])
		}
	}
	stats["tempUrlCalls"] = (len(unique) + 49) / 50
	stats["tempUrlRequests"] = len(unique)
	at := isoNow()
	for _, r := range refs(state) {
		if u := urls[textOf(r.image["fileID"])]; u != "" {
			r.image["previewUrl"] = u
			r.image["previewUrlFetchedAt"] = at
			changed[rowID(r.task)] = r.task
		}
	}
	if e := flush(); e != nil {
		return nil, nil, e
	}
	local := map[string]string{}
	for _, r := range refs(state) {
		if id := textOf(r.image["fileID"]); id != "" && s.hasImage(r.image) {
			local[id] = textOf(r.image["relativePath"])
		}
	}
	downloaded, failed, size, relinked := 0, 0, 0, 0
	attempted := map[string]bool{}
	for _, r := range refs(state) {
		id := textOf(r.image["fileID"])
		if id == "" {
			continue
		}
		if local[id] == "" && !attempted[id] {
			attempted[id] = true
			name, n, e := s.download(id, r.image)
			if e != nil {
				failed++
				continue
			}
			local[id] = name
			downloaded++
			size += n
		}
		if p := local[id]; p != "" && p != r.image["relativePath"] {
			r.image["relativePath"] = p
			changed[rowID(r.task)] = r.task
			relinked++
		}
	}
	stats["downloaded"] = downloaded
	stats["bytes"] = size
	stats["failed"] = failed
	stats["relinked"] = relinked
	e := flush()
	return state, stats, e
}
