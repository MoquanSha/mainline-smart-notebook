package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Every write from the notes engine carries the hash of its input snapshot.
// The old snapshot remains in place on a failed validation, stale write or crash.
func saveNotebook(root, profileDir, expected string, raw []byte) (string, error) {
	base := filepath.Base(profileDir)
	if root == "" || !filepath.IsAbs(root) || !strings.EqualFold(filepath.Clean(profileDir), filepath.Join(root, "profiles", base)) {
		return "", errors.New("笔记路径不属于当前资料目录")
	}
	decoded, err := hex.DecodeString(base)
	if err != nil || len(decoded) != 12 {
		return "", errors.New("账号标识无效")
	}
	var state struct {
		Tasks json.RawMessage
		Days  json.RawMessage
	}
	if json.Unmarshal(raw, &state) != nil || !bytes.HasPrefix(state.Tasks, []byte("[")) || !bytes.HasPrefix(state.Days, []byte("[")) {
		return "", errors.New("笔记快照无效")
	}
	unlock, err := lockProfileWrite(root, profileDir)
	if err != nil {
		return "", err
	}
	defer unlock()
	var owners registry
	config, err := os.ReadFile(filepath.Join(root, "profiles.json"))
	if err != nil {
		return "", err
	}
	if json.Unmarshal(config, &owners) != nil || owners.Active != base {
		return "", errors.New("当前账号已切换，已放弃过期保存")
	}
	verified := false
	for _, p := range owners.Profiles {
		if p.normalize() && p.Key == base {
			verified = true
			break
		}
	}
	if !verified {
		return "", errors.New("笔记所属账号不存在")
	}
	dir := filepath.Join(profileDir, "data")
	target := filepath.Join(dir, "notebook.json")
	prior, err := os.ReadFile(target)
	revision := "missing"
	if err == nil {
		revision = sumText(prior)
	} else if !os.IsNotExist(err) {
		return "", err
	}
	if expected != revision {
		return "", errors.New("笔记在保存期间已改变，请刷新后重试")
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	temp, err := os.CreateTemp(dir, "notebook-*.tmp")
	if err != nil {
		return "", err
	}
	defer os.Remove(temp.Name())
	_, err = temp.Write(raw)
	if err == nil {
		err = temp.Sync()
	}
	ce := temp.Close()
	if err != nil {
		return "", err
	}
	if ce != nil {
		return "", ce
	}
	if err = os.Rename(temp.Name(), target); err != nil {
		return "", err
	}
	return sumText(raw), nil
}
func runSave(revision string) error {
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		return err
	}
	sum, err := saveNotebook(os.Getenv("MAINLINE_MULTI_USER_DATA_ROOT"), os.Getenv("SMART_NOTEBOOK_USER_DATA"), revision, raw)
	if err != nil {
		return err
	}
	_, err = io.WriteString(os.Stdout, sum)
	return err
}
