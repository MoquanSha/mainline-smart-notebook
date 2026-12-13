package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func (n *noteChange) provider() error {
	settings := obj(n.state["settings"])
	params := n.body
	timeout := time.Duration(max(10, min(600, minutesOr(settings["timeoutSeconds"], 120)))) * time.Second
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	text, e := providerResult(ctx, settings, params)
	if ctx.Err() == context.DeadlineExceeded {
		return errors.New(first(params["timeoutMessage"], "整理超时，已保留原文"))
	}
	if e != nil {
		return e
	}
	n.value = text
	n.state = nil
	return nil
}
func providerResult(ctx context.Context, settings, p row) (string, error) {
	if p["provider"] == "codex" {
		bin := first(p["bin"])
		if bin == "" {
			return "", errors.New("没有找到可用的 Codex")
		}
		root := os.Getenv("SMART_NOTEBOOK_DATA_DIR")
		if root == "" || !filepath.IsAbs(root) {
			return "", errors.New("当前账号的笔记目录无效")
		}
		cwd := filepath.Join(root, "ai-workspace")
		if err := os.MkdirAll(cwd, 0700); err != nil {
			return "", err
		}
		f, err := os.CreateTemp(root, "ai-result-*.tmp")
		if err != nil {
			return "", err
		}
		path := f.Name()
		f.Close()
		defer os.Remove(path)
		args := []string{"exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--model", first(settings["aiModel"], "gpt-5.6-luna"), "--config", "model_reasoning_effort=\"low\""}
		if schema := first(p["schema"]); schema != "" {
			args = append(args, "--output-schema", schema)
		}
		args = append(args, "--output-last-message", path, "--cd", cwd, "-")
		cmd := exec.CommandContext(ctx, bin, args...)
		hideCmdWindow(cmd)
		cmd.Dir = cwd
		cmd.Stdin = strings.NewReader(first(p["prompt"]))
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if e := cmd.Run(); e != nil {
			return "", errors.New(first(clean(stderr.String(), 800), e.Error()))
		}
		raw, e := os.ReadFile(path)
		if e != nil || len(raw) == 0 {
			return "", errors.New(first(p["missingMessage"], "Codex 没有返回整理结果"))
		}
		return string(raw), nil
	}
	key := resolveProviderAPIKey()
	if key == "" {
		return "", errors.New("尚未配置 API 密钥，请在「设置 → 整理引擎」中填写并保存")
	}
	base := strings.TrimRight(first(settings["providerApiBase"], "https://api.deepseek.com"), "/")
	model := first(settings["deepseekModel"], "deepseek-chat")
	if base == "https://api.deepseek.com" {
		switch model {
		case "deepseek-v4-flash":
			model = "deepseek-chat"
		case "deepseek-v4-pro":
			model = "deepseek-reasoner"
		}
	}
	params := row{"model": model, "messages": []row{{"role": "system", "content": p["system"]}, {"role": "user", "content": p["prompt"]}}, "stream": false}
	tokens := max(256, min(32000, minutesOr(settings["maxTokens"], 4000)))
	if p["json"] == true {
		params["response_format"] = row{"type": "json_object"}
		temp := .2
		if settings["temperature"] != nil {
			temp = min(2, max(0, number(settings["temperature"])))
		}
		params["temperature"] = temp
		params["max_tokens"] = tokens
	} else {
		params["temperature"] = .1
		params["max_tokens"] = min(tokens, 1600)
	}
	endpointURL := base
	if !strings.HasSuffix(endpointURL, "/chat/completions") {
		endpointURL += "/chat/completions"
	}
	req, e := http.NewRequestWithContext(ctx, "POST", endpointURL, bytes.NewReader(wire(params)))
	if e != nil {
		return "", e
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, e := privateHTTP(0).Do(req)
	if e != nil {
		return "", e
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 3200))
		return "", fmt.Errorf("DeepSeek %s失败（%d）：%s", first(p["failureLabel"], "请求"), resp.StatusCode, clean(strings.ReplaceAll(string(b), key, "[已遮盖]"), 800))
	}
	var env struct {
		Choices []struct{ Message struct{ Content string } }
	}
	if e = json.NewDecoder(resp.Body).Decode(&env); e != nil {
		return "", e
	}
	if len(env.Choices) == 0 {
		return "", nil
	}
	return env.Choices[0].Message.Content, nil
}
