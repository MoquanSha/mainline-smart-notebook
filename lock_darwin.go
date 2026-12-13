//go:build darwin && !js

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func lockProfileWrite(root, profileDir string) (func(), error) {
	locksDir := filepath.Join(root, ".locks")
	if err := os.MkdirAll(locksDir, 0700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(locksDir, "write-"+sumText([]byte(strings.ToLower(profileDir)))+".lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				_ = f.Close()
			}, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			_ = f.Close()
			return nil, err
		}
		if time.Now().After(deadline) {
			_ = f.Close()
			return nil, errors.New("其他操作正在保存笔记")
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func acquireInstanceLock(data string) (*os.File, error) {
	lockPath := filepath.Join(data, ".instance.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

func hideCmdWindow(_ *exec.Cmd) {}

func defaultDeviceName() string {
	return "主线笔记 macOS"
}
