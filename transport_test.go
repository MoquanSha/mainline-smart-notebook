package main

import (
	"errors"
	"net/http"
	"net/url"
	"os"
	"testing"
)

// Test executable only. The Windows desktop and subprocess entry points run
// unchanged. All cloud requests terminate at the in-process test fixture.
type fixtureTransport struct{ target *url.URL }

func (t fixtureTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	switch r.URL.Hostname() {
	case "127.0.0.1":
		return (&http.Transport{Proxy: nil}).RoundTrip(r)
	case "mock.invalid":
		clone := r.Clone(r.Context())
		dest := *r.URL
		dest.Host = t.target.Host
		dest.Scheme = "http"
		clone.URL = &dest
		clone.Host = dest.Host
		return (&http.Transport{Proxy: nil}).RoundTrip(clone)
	default:
		return nil, errors.New("external network disabled in account integration test")
	}
}
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && oneOf(os.Args[1], "cloud", "qr", "profile", "protect", "unprotect", "apikey", "save", "note", "watch") {
		if dst := os.Getenv("MAINLINE_FIXTURE_PROXY"); dst != "" {
			u, e := url.Parse(dst)
			if e != nil || u.Hostname() != "127.0.0.1" {
				os.Exit(2)
			}
			http.DefaultTransport = fixtureTransport{u}
		}
		main()
		return
	}
	os.Exit(m.Run())
}
