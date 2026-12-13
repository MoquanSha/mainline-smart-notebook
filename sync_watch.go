package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"time"
)

// No timer runs while subscribed. A failed subscription is retried with
// backoff; one reconciliation is requested when the subscription is restored.
type watchEvent struct{ State, Code string }

func watchLoop(ctx context.Context, events <-chan watchEvent, emit func(string) error, wait func(context.Context, time.Duration) bool) error {
	delay := time.Second
	recovering := false
	for {
		if e := emit("subscribe"); e != nil {
			return e
		}
	subscription:
		for {
			select {
			case <-ctx.Done():
				return nil
			case ev, ok := <-events:
				if !ok {
					return nil
				}
				switch ev.State {
				case "ready":
					delay = time.Second
					if recovering {
						if e := emit("reconcile"); e != nil {
							return e
						}
						recovering = false
					}
				case "failed":
					if oneOf(ev.Code, "REALTIME_NOT_CONFIGURED", "SESSION_REVOKED", "UNPAIRED", "NEEDS_LOGIN") {
						return nil
					}
					recovering = true
					break subscription
				}
			}
		}
		if !wait(ctx, delay) {
			return nil
		}
		delay = min(120*time.Second, delay*2)
	}
}
func retryLoop(ctx context.Context, events <-chan watchEvent, emit func(string) error, wait func(context.Context, time.Duration) bool) error {
	delay := time.Second
	for wait(ctx, delay) {
		if err := emit("retry"); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case e, ok := <-events:
			if !ok || e.State != "failed" || !transientSyncCode(e.Code) {
				return nil
			}
		}
		delay = min(120*time.Second, 2*delay)
	}
	return nil
}
func transientSyncCode(code string) bool {
	return code == "NETWORK" || oneOf(code, "HTTP_408", "HTTP_429", "HTTP_500", "HTTP_502", "HTTP_503", "HTTP_504", "TIMEOUT", "NETWORK_ERROR")
}
func runWatch(in io.Reader, out io.Writer, retry bool) error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan watchEvent)
	go func() {
		defer cancel()
		d := json.NewDecoder(in)
		for {
			var e watchEvent
			if d.Decode(&e) != nil {
				return
			}
			select {
			case events <- e:
			case <-ctx.Done():
				return
			}
		}
	}()
	enc := json.NewEncoder(out)
	loop := watchLoop
	if retry {
		loop = retryLoop
	}
	return loop(ctx, events, func(s string) error { return enc.Encode(s) }, func(ctx context.Context, d time.Duration) bool {
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-timer.C:
			return true
		case <-ctx.Done():
			return false
		}
	})
}
func watchCommand() error {
	return runWatch(os.Stdin, os.Stdout, len(os.Args) > 2 && os.Args[2] == "retry")
}
