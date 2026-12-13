package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Providers authenticate a person remotely. Only their server-issued userId and
// workspaceId select a notebook. A future email provider can return the same
// verified session after binding, without a profile-directory migration.
type verifiedSession struct {
	LoginMethods []loginMethod `json:"loginMethods,omitempty"`
	UserID       string        `json:"userId"`
	WorkspaceID  string        `json:"workspaceId"`
	DeviceID     string        `json:"deviceId"`
	Token        string        `json:"token"`
	DisplayName  string        `json:"displayName,omitempty"`
	Endpoint     string        `json:"endpoint"`
	PairedAt     string        `json:"pairedAt,omitempty"`
}
type qrRequest struct {
	PairCode   string `json:"pairCode"`
	Endpoint   string `json:"endpoint"`
	DeviceName string `json:"deviceName"`
	SessionID  string `json:"sessionId"`
	PollToken  string `json:"pollToken"`
}
type loginReply struct {
	Value any    `json:"value,omitempty"`
	Code  string `json:"code,omitempty"`
	Error string `json:"error,omitempty"`
}

func loginFailure(code, message string) loginReply { return loginReply{Code: code, Error: message} }
func qrExchange(client *http.Client, operation string, input qrRequest) loginReply {
	endpoint := strings.TrimRight(strings.TrimSpace(input.Endpoint), "/")
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return loginFailure("INVALID_ENDPOINT", "请输入 HTTPS 同步地址")
	}
	var action string
	payload := map[string]string{}
	switch operation {
	case "pair":
		if len(input.PairCode) != 6 || strings.Trim(input.PairCode, "0123456789") != "" {
			return loginFailure("INVALID_CODE", "请输入六位配对码")
		}
		action = "pair.exchange"
		payload["pairCode"] = input.PairCode
		payload["deviceName"] = defaultDeviceName()
	case "begin":
		action = "login.qr.create"
		device := short(input.DeviceName, 80)
		if device == "" {
			device = defaultDeviceName()
		}
		payload["deviceName"] = device
	case "exchange", "cancel":
		if input.SessionID == "" || input.PollToken == "" {
			return loginFailure("INVALID_SESSION", "扫码会话不完整")
		}
		action = "login.qr.poll"
		if operation == "cancel" {
			action = "login.qr.cancel"
		}
		payload["sessionId"] = input.SessionID
		payload["pollToken"] = input.PollToken
	default:
		return loginFailure("INVALID_OPERATION", "未知登录操作")
	}
	body, _ := json.Marshal(map[string]any{"action": action, "payload": payload})
	response, err := client.Post(endpoint, "application/json", bytes.NewReader(body))
	if err != nil {
		return loginFailure("NETWORK", "登录服务暂时无法连接")
	}
	defer response.Body.Close()
	var envelope struct {
		OK     *bool                          `json:"ok"`
		Data   json.RawMessage                `json:"data"`
		Result json.RawMessage                `json:"result"`
		Error  struct{ Code, Message string } `json:"error"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 4<<20)).Decode(&envelope) != nil {
		return loginFailure("INVALID_RESPONSE", "登录服务返回了无效数据")
	}
	if envelope.OK == nil && len(envelope.Result) > 0 {
		if json.Unmarshal(envelope.Result, &envelope) != nil {
			return loginFailure("INVALID_RESPONSE", "登录响应格式错误")
		}
	}
	if response.StatusCode/100 != 2 || envelope.OK == nil || !*envelope.OK {
		code := envelope.Error.Code
		if code == "" {
			code = fmt.Sprintf("HTTP_%d", response.StatusCode)
		}
		msg := envelope.Error.Message
		if msg == "" {
			msg = "登录服务未确认此次请求"
		}
		return loginFailure(code, msg)
	}
	var data map[string]any
	if json.Unmarshal(envelope.Data, &data) != nil || data == nil {
		return loginFailure("INVALID_RESPONSE", "登录信息不完整")
	}
	stringField := func(k string) string { s, _ := data[k].(string); return s }
	switch operation {
	case "begin":
		if stringField("pollToken") == "" || stringField("sessionId") == "" || stringField("expiresAt") == "" || (stringField("loginUrl") == "" && stringField("qrDataUrl") == "") {
			return loginFailure("INVALID_SESSION", "扫码会话不完整")
		}
		data["endpoint"] = endpoint
		return loginReply{Value: data}
	case "cancel":
		return loginReply{Value: data}
	}
	if operation != "pair" {
		switch stringField("status") {
		case "waiting":
			return loginFailure("LOGIN_WAITING", "等待手机确认")
		case "expired":
			return loginFailure("LOGIN_EXPIRED", "二维码已过期，请重新生成")
		case "authorized":
		default:
			return loginFailure("LOGIN_USED", "扫码登录会话已失效")
		}
	}
	var session verifiedSession
	if json.Unmarshal(envelope.Data, &session) != nil {
		return loginFailure("INVALID_IDENTITY", "云端没有返回完整的用户与工作区身份")
	}
	session, err = confirmedLogin(wechat, endpoint, session)
	if err != nil {
		return loginFailure("INVALID_IDENTITY", err.Error())
	}
	return loginReply{Value: session}
}
func runQR(operation string) error {
	var input qrRequest
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 1<<20)).Decode(&input); err != nil {
		return err
	}
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error { return errors.New("登录地址不能重定向") }}
	return json.NewEncoder(os.Stdout).Encode(qrExchange(client, operation, input))
}
