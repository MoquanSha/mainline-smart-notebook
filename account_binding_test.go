package main

import (
	"context"
	"testing"
	"time"
)

type verifiedTestProvider struct{ session verifiedSession }

func (p verifiedTestProvider) Method() loginMethod { return email }
func (p verifiedTestProvider) BeginBinding(context.Context, verifiedSession) (identityChallenge, error) {
	return identityChallenge{ID: "c", ExpiresAt: time.Now().Add(time.Hour).Format(time.RFC3339)}, nil
}
func (p verifiedTestProvider) VerifyBinding(context.Context, verifiedSession, identityChallenge, string) (verifiedSession, error) {
	return p.session, nil
}
func TestBindingRequiresSameVerifiedAccount(t *testing.T) {
	ctx := context.Background()
	current := verifiedSession{UserID: "A", WorkspaceID: "w", DeviceID: "pc", Endpoint: "https://account.invalid", Token: "mock", LoginMethods: []loginMethod{wechat}}
	verified := current
	verified.LoginMethods = []loginMethod{email}
	p := verifiedTestProvider{verified}
	ch, err := beginBinding(ctx, p, current)
	if err != nil {
		t.Fatal(err)
	}
	switched := current
	switched.UserID = "B"
	if _, e := confirmBinding(ctx, p, switched, ch, "verified"); e == nil {
		t.Fatal("switched session accepted previous binding challenge")
	}
	v, e := confirmBinding(ctx, p, current, ch, "verified")
	if e != nil || len(v.LoginMethods) != 2 {
		t.Fatal("linking same identity", e)
	}
	if _, err := confirmBinding(ctx, p, current, ch, ""); err == nil {
		t.Fatal("empty binding proof accepted")
	}
	expired := ch
	expired.ExpiresAt = time.Now().Add(-time.Second).Format(time.RFC3339)
	if _, err := confirmBinding(ctx, p, current, expired, "verified"); err == nil {
		t.Fatal("expired challenge accepted")
	}
	emailSession, err := confirmedLogin(email, current.Endpoint, verified)
	if err != nil || emailSession.UserID != current.UserID || emailSession.WorkspaceID != current.WorkspaceID || emailSession.LoginMethods[0] != email {
		t.Fatal("email sign-in must preserve canonical account")
	}
	for _, mutate := range []func(*verifiedSession){func(s *verifiedSession) { s.UserID = "B" }, func(s *verifiedSession) { s.WorkspaceID = "other" }, func(s *verifiedSession) { s.Endpoint = "https://other.invalid" }, func(s *verifiedSession) { s.LoginMethods = nil }} {
		wrong := verified
		mutate(&wrong)
		if _, err := confirmBinding(ctx, verifiedTestProvider{wrong}, current, ch, "test"); err == nil {
			t.Fatal("binding crossed an identity boundary")
		}
	}
}
