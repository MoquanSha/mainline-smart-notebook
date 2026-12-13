package main

import (
	"errors"
	"golang.org/x/sys/windows"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unsafe"
)

func credentialDataRoot() string {
	if r := os.Getenv("MAINLINE_MULTI_USER_DATA_ROOT"); r != "" {
		return r
	}
	if r := os.Getenv("MAINLINE_GO_DATA"); r != "" {
		return r
	}
	return filepath.Join(os.Getenv("APPDATA"), "mainline-smart-notebook-go")
}

// This build uses its own profile directory and DPAPI for credentials.
func transformSecret(mode string, data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("凭据为空")
	}
	src := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var dst windows.DataBlob
	var err error
	switch mode {
	case "protect":
		err = windows.CryptProtectData(&src, nil, nil, 0, nil, 1, &dst)
	case "unprotect":
		err = windows.CryptUnprotectData(&src, nil, nil, 0, nil, 1, &dst)
	default:
		return nil, errors.New("未知凭据操作")
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(dst.Data)))
	return append([]byte(nil), unsafe.Slice(dst.Data, dst.Size)...), nil
}
func runSecret(mode string) error {
	b, err := io.ReadAll(io.LimitReader(os.Stdin, 1024*1024))
	if err != nil {
		return err
	}
	out, err := transformSecret(mode, b)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(out)
	return err
}

func readStoredProviderAPIKey() (string, string) {
	enc, err := os.ReadFile(storedAPIKeyPath())
	if err != nil || len(enc) == 0 {
		return "", "none"
	}
	dec, err := transformSecret("unprotect", enc)
	if err != nil {
		return "", "none"
	}
	return strings.TrimSpace(string(dec)), "dpapi"
}

func writeStoredProviderAPIKey(key string) error {
	root := credentialDataRoot()
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	enc, err := transformSecret("protect", []byte(key))
	if err != nil {
		return err
	}
	return os.WriteFile(storedAPIKeyPath(), enc, 0600)
}

func clearStoredProviderAPIKey() error {
	if err := os.Remove(storedAPIKeyPath()); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
