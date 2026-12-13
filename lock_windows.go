//go:build windows

package main

import (
	"errors"
	"golang.org/x/sys/windows"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
)

func lockProfileWrite(_ string, profileDir string) (func(), error) {
	name, _ := windows.UTF16PtrFromString("Local\\MainlineNotebookWrite-" + sumText([]byte(strings.ToLower(profileDir))))
	lock, err := windows.CreateMutex(nil, false, name)
	if lock == 0 {
		return nil, err
	}
	if err != nil && err != windows.ERROR_ALREADY_EXISTS {
		windows.CloseHandle(lock)
		return nil, err
	}
	// Kernel mutex ownership is thread-affine.
	runtime.LockOSThread()
	wait, err := windows.WaitForSingleObject(lock, 10000)
	if err != nil {
		runtime.UnlockOSThread()
		windows.CloseHandle(lock)
		return nil, err
	}
	if wait != 0 && wait != 0x80 {
		runtime.UnlockOSThread()
		windows.CloseHandle(lock)
		return nil, errors.New("其他操作正在保存笔记")
	}
	return func() {
		windows.ReleaseMutex(lock)
		windows.CloseHandle(lock)
		runtime.UnlockOSThread()
	}, nil
}

func hideCmdWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

func defaultDeviceName() string {
	return "主线笔记登录测试版 Windows"
}
