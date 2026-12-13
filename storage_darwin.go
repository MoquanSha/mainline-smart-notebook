//go:build darwin && !js

package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const (
	macKeychainService       = "com.shamoquan.mainline-smart-notebook-go"
	macKeychainAccount       = "credential-master-key"
	macKeychainAPIKeyAccount = "provider-api-key"
)

func credentialDataRoot() string {
	if r := os.Getenv("MAINLINE_MULTI_USER_DATA_ROOT"); r != "" {
		return r
	}
	if r := os.Getenv("MAINLINE_GO_DATA"); r != "" {
		return r
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return os.TempDir()
	}
	return filepath.Join(home, "Library", "Application Support", "mainline-smart-notebook-go")
}

func preferFileCredentialKey(root string) bool {
	if os.Getenv("MAINLINE_FIXTURE_PROXY") != "" || os.Getenv("MAINLINE_CREDENTIAL_MODE") == "file" {
		return true
	}
	clean := filepath.Clean(root)
	tmp := filepath.Clean(os.TempDir())
	return strings.HasPrefix(clean, tmp+string(os.PathSeparator)) ||
		strings.HasPrefix(clean, "/var/folders/") ||
		strings.HasPrefix(clean, "/private/var/folders/") ||
		strings.HasPrefix(clean, "/tmp/") ||
		strings.HasPrefix(clean, "/private/tmp/")
}

func loadOrCreateKeychainKey(create bool) ([]byte, error) {
	out, err := exec.Command("/usr/bin/security", "find-generic-password", "-s", macKeychainService, "-a", macKeychainAccount, "-w").Output()
	if err == nil {
		raw, decErr := hex.DecodeString(strings.TrimSpace(string(out)))
		if decErr == nil && len(raw) == 32 {
			return raw, nil
		}
	}
	if !create {
		return nil, errors.New("无法从 macOS 钥匙串读取凭据密钥")
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	encoded := hex.EncodeToString(key)
	if err := exec.Command("/usr/bin/security", "add-generic-password", "-U", "-s", macKeychainService, "-a", macKeychainAccount, "-w", encoded).Run(); err != nil {
		return nil, err
	}
	return key, nil
}

func loadOrCreateFileKey(root string, create bool) ([]byte, error) {
	keyFile := filepath.Join(root, ".credential-key")
	if rawHex, err := os.ReadFile(keyFile); err == nil {
		raw, decErr := hex.DecodeString(strings.TrimSpace(string(rawHex)))
		if decErr == nil && len(raw) == 32 {
			return raw, nil
		}
	}
	if !create {
		return nil, errors.New("无法读取本地凭据密钥")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(root, ".credential-key-*.tmp")
	if err != nil {
		return nil, err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if _, err := tmp.WriteString(hex.EncodeToString(key)); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpName, keyFile); err != nil {
		return nil, err
	}
	return key, nil
}

// transformSecret encrypts and decrypts credentials using AES-256-GCM backed by
// macOS Login Keychain (or an isolated 0600 key file in temporary test stores).
func transformSecret(mode string, data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("凭据为空")
	}
	root := credentialDataRoot()
	switch mode {
	case "protect":
		var key []byte
		var err error
		source := byte('K')
		if preferFileCredentialKey(root) {
			source = 'F'
			key, err = loadOrCreateFileKey(root, true)
		} else {
			key, err = loadOrCreateKeychainKey(true)
			if err != nil {
				source = 'F'
				key, err = loadOrCreateFileKey(root, true)
			}
		}
		if err != nil {
			return nil, err
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		gcm, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		nonce := make([]byte, gcm.NonceSize())
		if _, err := rand.Read(nonce); err != nil {
			return nil, err
		}
		out := make([]byte, 0, 5+len(nonce)+len(data)+gcm.Overhead())
		out = append(out, 'M', 'L', 'G', '1', source)
		out = append(out, nonce...)
		out = gcm.Seal(out, nonce, data, []byte{'M', 'L', 'G', '1', source})
		return out, nil
	case "unprotect":
		if len(data) < 5+12+16 || !bytes.Equal(data[:4], []byte("MLG1")) {
			return nil, errors.New("凭据格式无效或不属于当前系统")
		}
		source := data[4]
		var key []byte
		var err error
		switch source {
		case 'K':
			key, err = loadOrCreateKeychainKey(false)
		case 'F':
			key, err = loadOrCreateFileKey(root, false)
		default:
			return nil, errors.New("未知凭据密钥来源")
		}
		if err != nil {
			return nil, err
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		gcm, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		ns := gcm.NonceSize()
		nonce := data[5 : 5+ns]
		ciphertext := data[5+ns:]
		plain, err := gcm.Open(nil, nonce, ciphertext, data[:5])
		if err != nil {
			return nil, errors.New("凭据解密失败")
		}
		return plain, nil
	default:
		return nil, errors.New("未知凭据操作")
	}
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
	root := credentialDataRoot()
	if !preferFileCredentialKey(root) {
		out, err := exec.Command("/usr/bin/security", "find-generic-password", "-s", macKeychainService, "-a", macKeychainAPIKeyAccount, "-w").Output()
		if err == nil {
			if k := strings.TrimSpace(string(out)); k != "" {
				return k, "keychain"
			}
		}
	}
	enc, err := os.ReadFile(storedAPIKeyPath())
	if err != nil || len(enc) == 0 {
		return "", "none"
	}
	dec, err := transformSecret("unprotect", enc)
	if err != nil {
		return "", "none"
	}
	return strings.TrimSpace(string(dec)), "file"
}

func writeStoredProviderAPIKey(key string) error {
	root := credentialDataRoot()
	if !preferFileCredentialKey(root) {
		if err := exec.Command("/usr/bin/security", "add-generic-password", "-U", "-s", macKeychainService, "-a", macKeychainAPIKeyAccount, "-w", key).Run(); err == nil {
			_ = os.Remove(storedAPIKeyPath())
			return nil
		}
	}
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
	root := credentialDataRoot()
	if !preferFileCredentialKey(root) {
		_ = exec.Command("/usr/bin/security", "delete-generic-password", "-s", macKeychainService, "-a", macKeychainAPIKeyAccount).Run()
	}
	if err := os.Remove(storedAPIKeyPath()); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
