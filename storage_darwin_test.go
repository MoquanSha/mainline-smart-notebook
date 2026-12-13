//go:build darwin && !js

package main

import (
	"bytes"
	"testing"
)

func TestMacCredentialProtectUnprotect(t *testing.T) {
	t.Setenv("MAINLINE_MULTI_USER_DATA_ROOT", t.TempDir())
	if _, err := transformSecret("protect", nil); err == nil {
		t.Fatal("expected error for empty credential")
	}
	secret := []byte("cloud-sync-session-token-测试凭据-12345")
	enc, err := transformSecret("protect", secret)
	if err != nil {
		t.Fatalf("protect failed: %v", err)
	}
	if bytes.Equal(enc, secret) {
		t.Fatal("ciphertext matched plaintext")
	}
	dec, err := transformSecret("unprotect", enc)
	if err != nil {
		t.Fatalf("unprotect failed: %v", err)
	}
	if !bytes.Equal(dec, secret) {
		t.Fatalf("decrypted mismatch: got %q want %q", dec, secret)
	}
	enc[len(enc)-1] ^= 0xff
	if _, err := transformSecret("unprotect", enc); err == nil {
		t.Fatal("expected tampered ciphertext to fail authentication")
	}
}

func TestAPIKeyStorageAndMasking(t *testing.T) {
	t.Setenv("MAINLINE_MULTI_USER_DATA_ROOT", t.TempDir())
	t.Setenv("DEEPSEEK_API_KEY", "")
	if st := apiKeyStatus(); st["configured"] != false {
		t.Fatalf("expected unconfigured status, got %#v", st)
	}
	if err := writeStoredProviderAPIKey("sk-live-secret-key-9876"); err != nil {
		t.Fatalf("writeStoredProviderAPIKey: %v", err)
	}
	if got := resolveProviderAPIKey(); got != "sk-live-secret-key-9876" {
		t.Fatalf("resolveProviderAPIKey mismatch: %q", got)
	}
	st := apiKeyStatus()
	if st["configured"] != true || st["masked"] != "sk-••••9876" {
		t.Fatalf("unexpected masked status: %#v", st)
	}
	if err := clearStoredProviderAPIKey(); err != nil {
		t.Fatalf("clearStoredProviderAPIKey: %v", err)
	}
	if resolveProviderAPIKey() != "" {
		t.Fatal("expected cleared API key to be empty")
	}
}
