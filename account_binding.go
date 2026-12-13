package main

import (
	"context"
	"errors"
	"slices"
	"strings"
)

// Implementations exchange a one-time challenge with the account service. The
// service resolves the login method to its canonical user and workspace.
type identityChallenge struct{ ID, ExpiresAt, VerificationURL string }

// A new provider implements login only when its server-side service is available.
type loginProvider interface {
	Method() loginMethod
	BeginLogin(context.Context, string) (identityChallenge, error)
	VerifyLogin(context.Context, identityChallenge, string) (verifiedSession, error)
}

func confirmedLogin(method loginMethod, endpoint string, session verifiedSession) (verifiedSession, error) {
	if !oneOf(string(method), "email", "wechat") || !validID(session.UserID) || !validID(session.WorkspaceID) || !validID(session.DeviceID) || strings.TrimSpace(session.Token) == "" {
		return verifiedSession{}, errors.New("云端没有返回完整的用户与工作区身份")
	}
	session.Endpoint = endpoint
	session.LoginMethods = mergeMethods([]loginMethod{method}, session.LoginMethods)
	return session, nil
}

type identityProvider interface {
	Method() loginMethod
	BeginBinding(context.Context, verifiedSession) (identityChallenge, error)
	VerifyBinding(context.Context, verifiedSession, identityChallenge, string) (verifiedSession, error)
}

type bindingScope struct {
	User, Workspace, Device, Endpoint string
	Method                            loginMethod
}

func bindingOwner(s verifiedSession, method loginMethod) bindingScope {
	return bindingScope{s.UserID, s.WorkspaceID, s.DeviceID, strings.TrimRight(s.Endpoint, "/"), method}
}

type pendingBinding struct {
	identityChallenge
	owner bindingScope
}

func beginBinding(ctx context.Context, p identityProvider, current verifiedSession) (pendingBinding, error) {
	method := p.Method()
	if _, err := confirmedLogin(method, current.Endpoint, current); err != nil {
		return pendingBinding{}, err
	}
	challenge, err := p.BeginBinding(ctx, current)
	if err != nil {
		return pendingBinding{}, err
	}
	if challenge.ID == "" || millis(challenge.ExpiresAt) <= millis(isoNow()) {
		return pendingBinding{}, errors.New("绑定会话已失效")
	}
	return pendingBinding{challenge, bindingOwner(current, method)}, nil
}
func confirmBinding(ctx context.Context, provider identityProvider, current verifiedSession, pending pendingBinding, proof string) (verifiedSession, error) {
	method := provider.Method()
	if strings.TrimSpace(proof) == "" || current.Token == "" || pending.owner != bindingOwner(current, method) || pending.ID == "" || millis(pending.ExpiresAt) <= millis(isoNow()) {
		return verifiedSession{}, errors.New("绑定会话已失效")
	}
	verified, err := provider.VerifyBinding(ctx, current, pending.identityChallenge, proof)
	if err != nil {
		return verifiedSession{}, err
	}
	if current.UserID != verified.UserID || current.WorkspaceID != verified.WorkspaceID || current.DeviceID != verified.DeviceID || strings.TrimRight(current.Endpoint, "/") != strings.TrimRight(verified.Endpoint, "/") || verified.Token == "" || !slices.Contains(verified.LoginMethods, method) {
		return verifiedSession{}, errors.New("绑定结果与当前登录账号不一致")
	}
	verified.LoginMethods = mergeMethods(current.LoginMethods, verified.LoginMethods)
	return verified, nil
}
