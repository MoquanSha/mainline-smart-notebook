package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var attachmentID = regexp.MustCompile(`(?i)^todo-image-\d+-[a-z0-9]+$`)
var controlName = regexp.MustCompile(`[\x00-\x1f\x7f]`)

func imageDirectory() (string, error) {
	d := os.Getenv("SMART_NOTEBOOK_DATA_DIR")
	if !filepath.IsAbs(d) {
		return "", errors.New("当前账号的图片目录无效")
	}
	return d, nil
}
func attachmentFormat(buf []byte) (string, string) {
	switch {
	case bytes.HasPrefix(buf, []byte{137, 80, 78, 71, 13, 10, 26, 10}):
		return ".png", "image/png"
	case bytes.HasPrefix(buf, []byte{255, 216, 255}):
		return ".jpg", "image/jpeg"
	case len(buf) >= 12 && string(buf[:4]) == "RIFF" && string(buf[8:12]) == "WEBP":
		return ".webp", "image/webp"
	}
	return "", ""
}
func attachmentName(s, ext string) string {
	if v, e := url.PathUnescape(s); e == nil {
		s = v
	}
	parts := strings.Split(strings.ReplaceAll(s, "\\", "/"), "/")
	return first(clean(controlName.ReplaceAllString(parts[len(parts)-1], ""), 180), "评论图片"+ext)
}
func (n *noteChange) stageImage() error {
	mime := first(n.body["mimeType"])
	if !oneOf(mime, "image/jpeg", "image/png", "image/webp") {
		return errors.New("只支持 JPG、PNG 或 WebP 图片")
	}
	buf, e := base64.StdEncoding.DecodeString(first(n.body["data"]))
	if e != nil || len(buf) == 0 {
		return errors.New("没有收到图片内容")
	}
	if len(buf) > imageLimit {
		return errors.New("单张图片不能超过 10 MB")
	}
	ext, actual := attachmentFormat(buf)
	if actual != mime {
		return errors.New("图片内容与文件格式不一致")
	}
	root, e := imageDirectory()
	if e != nil {
		return e
	}
	dir := filepath.Join(root, "comment-images-pending")
	if e = os.MkdirAll(dir, 0700); e != nil {
		return e
	}
	id := makeID("todo-image")
	name := id + ext
	r := row{"id": id, "fileName": attachmentName(first(n.body["fileName"]), ext), "createdAt": n.now, "mimeType": actual, "relativePath": name, "size": len(buf)}
	if e = writeAtomic(filepath.Join(dir, id+".json"), wire(r)); e != nil {
		return e
	}
	if e = writeAtomic(filepath.Join(dir, name), buf); e != nil {
		os.Remove(filepath.Join(dir, id+".json"))
		return e
	}
	n.state = nil
	n.value = r
	return nil
}
func finalizeImages(ids []string) ([]row, error) {
	unique := []string{}
	for _, id := range ids {
		if !attachmentID.MatchString(id) {
			return nil, errors.New("图片附件标识无效")
		}
		unique = addUnique(unique, id)
	}
	result := []row{}
	if len(unique) == 0 {
		return result, nil
	}
	if len(unique) > 6 {
		return nil, errors.New("每条评论最多添加 6 张图片")
	}
	root, e := imageDirectory()
	if e != nil {
		return nil, e
	}
	pending, final := filepath.Join(root, "comment-images-pending"), filepath.Join(root, "comment-images")
	if e = os.MkdirAll(final, 0700); e != nil {
		return nil, e
	}
	// Validate the entire selection before promoting files. Preserve metadata in the
	// final directory so a retry after a process crash returns the original receipt.
	for _, id := range unique {
		if !attachmentID.MatchString(id) {
			return nil, errors.New("图片附件标识无效")
		}
		var r row
		for _, dir := range []string{final, pending} {
			for _, ext := range []string{".jpg", ".png", ".webp"} {
				name := id + ext
				path := filepath.Join(dir, name)
				info, e := os.Lstat(path)
				if os.IsNotExist(e) {
					continue
				}
				if e != nil {
					return nil, e
				}
				if !info.Mode().IsRegular() || info.Size() > imageLimit {
					return nil, errors.New("图片格式无法识别")
				}
				buf, e := os.ReadFile(path)
				if e != nil {
					return nil, e
				}
				detected, mime := attachmentFormat(buf)
				if detected != ext {
					return nil, errors.New("图片格式无法识别")
				}
				var metadata row
				for _, md := range []string{final, pending} {
					if raw, e := os.ReadFile(filepath.Join(md, id+".json")); e == nil && json.Unmarshal(raw, &metadata) == nil {
						break
					}
				}
				r = row{"id": id, "relativePath": name, "mimeType": mime, "size": info.Size(), "fileName": attachmentName(first(metadata["fileName"]), ext), "createdAt": first(metadata["createdAt"], isoNow())}
				break
			}
			if r != nil {
				break
			}
		}
		if r == nil {
			return nil, errors.New("图片附件已失效，请重新选择")
		}
		result = append(result, r)
	}
	for _, r := range result {
		id, name := rowID(r), first(r["relativePath"])
		target := filepath.Join(final, name)
		if e := writeAtomic(filepath.Join(final, id+".json"), wire(r)); e != nil {
			return nil, e
		}
		if _, e := os.Stat(target); os.IsNotExist(e) {
			if e = os.Rename(filepath.Join(pending, name), target); e != nil {
				return nil, fmt.Errorf("图片保存失败: %w", e)
			}
		} else if e != nil {
			return nil, e
		}
		_ = os.Remove(filepath.Join(pending, id+".json"))
	}
	return result, nil
}
