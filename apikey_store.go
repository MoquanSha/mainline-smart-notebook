//go:build !js

package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func maskAPIKey(key string) string {
	k := strings.TrimSpace(key)
	if k == "" {
		return ""
	}
	if len(k) <= 8 {
		return "••••••••"
	}
	return k[:3] + "••••" + k[len(k)-4:]
}

func storedAPIKeyPath() string {
	return filepath.Join(credentialDataRoot(), ".provider-api-key.enc")
}

func resolveProviderAPIKey() string {
	if envKey := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")); envKey != "" {
		return envKey
	}
	key, _ := readStoredProviderAPIKey()
	return strings.TrimSpace(key)
}

func apiKeyStatus() row {
	if envKey := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")); envKey != "" {
		return row{"configured": true, "source": "env", "masked": maskAPIKey(envKey)}
	}
	key, source := readStoredProviderAPIKey()
	key = strings.TrimSpace(key)
	if key != "" {
		return row{"configured": true, "source": source, "masked": maskAPIKey(key)}
	}
	return row{"configured": false, "source": "none", "masked": ""}
}

func runAPIKey(op string) error {
	switch op {
	case "status":
		return json.NewEncoder(os.Stdout).Encode(apiKeyStatus())
	case "get":
		_, err := io.WriteString(os.Stdout, resolveProviderAPIKey())
		return err
	case "set":
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, 16*1024))
		if err != nil {
			return err
		}
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "" {
			if err := clearStoredProviderAPIKey(); err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(apiKeyStatus())
		}
		if err := writeStoredProviderAPIKey(trimmed); err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(apiKeyStatus())
	case "clear":
		if err := clearStoredProviderAPIKey(); err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(apiKeyStatus())
	default:
		return errors.New("未知密钥操作")
	}
}
