package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestQRTransport(t *testing.T) {
	status := "waiting"
	complete := true
	n := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n++
		var req struct {
			Action  string
			Payload map[string]string
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		var value any
		switch req.Action {
		case "login.qr.create":
			value = map[string]any{"sessionId": "S", "pollToken": "private", "loginUrl": "https://mock.invalid/qr", "expiresAt": time.Now().Add(time.Minute).UTC().Format(time.RFC3339)}
		case "login.qr.poll":
			if req.Payload["pollToken"] != "private" || req.Payload["sessionId"] != "S" {
				t.Error("session credentials were lost")
			}
			id := "workspace"
			if !complete {
				id = ""
			}
			value = map[string]any{"status": status, "userId": "server-stable-id", "workspaceId": id, "deviceId": "device", "token": "test-credential"}
		case "pair.exchange":
			if req.Payload["pairCode"] != "123456" {
				t.Error("bad pairing code")
			}
			value = map[string]any{"token": "test", "userId": "uid", "deviceId": "pc", "workspaceId": "workspace"}
		case "login.qr.cancel":
			value = map[string]bool{"cancelled": true}
		default:
			t.Errorf("unexpected %s", req.Action)
		}
		json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"ok": true, "data": value}})
	}))
	defer server.Close()
	input := qrRequest{Endpoint: server.URL, DeviceName: "test"}
	if reply := qrExchange(server.Client(), "begin", input); reply.Error != "" {
		t.Fatal(reply)
	}
	input.SessionID = "S"
	input.PollToken = "private"
	for _, tc := range []struct{ status, code string }{{"waiting", "LOGIN_WAITING"}, {"expired", "LOGIN_EXPIRED"}, {"used", "LOGIN_USED"}} {
		status = tc.status
		if got := qrExchange(server.Client(), "exchange", input); got.Code != tc.code {
			t.Fatal(got)
		}
	}
	status = "authorized"
	complete = false
	if got := qrExchange(server.Client(), "exchange", input); got.Code != "INVALID_IDENTITY" {
		t.Fatal(got)
	}
	complete = true
	got := qrExchange(server.Client(), "exchange", input)
	session, ok := got.Value.(verifiedSession)
	if !ok || session.UserID != "server-stable-id" || session.Endpoint != server.URL {
		t.Fatal("incorrect verified identity")
	}
	if reply := qrExchange(server.Client(), "cancel", input); reply.Error != "" {
		t.Fatal(reply)
	}
	input.PairCode = "123456"
	if reply := qrExchange(server.Client(), "pair", input); reply.Error != "" {
		t.Fatal(reply)
	}
	if n != 8 {
		t.Fatal(n)
	}
}

func TestProviderIndependentProfiles(t *testing.T) {
	root := t.TempDir()
	register := func(user, space string, methods []loginMethod) map[string]any {
		b, _ := json.Marshal(profile{User: user, Workspace: space, Name: "同名用户", LoginMethods: methods})
		v, err := profileOp(root, "registerProfile", b)
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[string]any)
	}
	w := register("uid-A", "shared", nil)
	legacyKey := fmt.Sprintf("%x", sha256.Sum256([]byte("uid-A\nshared")))[:24]
	if w["profileKey"] != legacyKey {
		t.Fatal("legacy directory changed")
	}
	sentinel := filepath.Join(w["dataDir"].(string), "existing")
	os.WriteFile(sentinel, []byte("A"), 0600)
	e := register("uid-A", "shared", []loginMethod{email})
	if e["dataDir"] != w["dataDir"] || len(e["loginMethods"].([]loginMethod)) != 2 {
		t.Fatal("linked identity did not reuse the existing profile")
	}
	for _, p := range []map[string]any{register("uid-B", "shared", []loginMethod{email}), register("uid-A", "separate", nil)} {
		if p["dataDir"] == w["dataDir"] {
			t.Fatal("unrelated workspaces share a directory")
		}
		if _, err := os.Stat(filepath.Join(p["dataDir"].(string), "existing")); !os.IsNotExist(err) {
			t.Fatal("workspace leaked")
		}
	}
}
