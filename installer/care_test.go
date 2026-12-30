package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDesktopPrivateAlerts(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	l := &lab{settings: settings{Root: filepath.Join(base, "hc-desktop")}, State: state{ID: secret(16), Profile: "comercio", Phase: "running"}}
	token := secret(32)
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(401)
			return
		}
		calls.Add(1)
		switch r.URL.Path {
		case "/v1/hc/state":
			fmt.Fprint(w, `{"role":"admin","diagnostics":{"purpose":"production"},"businessId":"00000000-0000-0000-0000-000000000001","userId":"00000000-0000-0000-0000-000000000002","generation":"00000000-0000-0000-0000-000000000003","profile":{}}`)
		case "/v1/hc/inbox":
			fmt.Fprint(w, `{"routines":{"settings":{"enabled":true},"day":"2027-01-01","due":true},"reports":[{"day":"2027-01-01","summary":{"openDays":1,"pendingOrders":2,"unverified":3,"restock":4,"lastClose":null}}]}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer api.Close()
	addr, _ := url.Parse(api.URL)
	l.State.Port, _ = strconv.Atoi(addr.Port())
	put := func(path, value string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put(filepath.Join(base, "work.id"), "hermes-comercio-desktop-work-v1")
	put(filepath.Join(base, "desktop-instance.id"), l.State.ID)
	put(l.path("desktop-production.id"), "hermes-comercio-desktop-v1")
	put(l.path("profile.owner"), l.State.ID)
	put(l.path("device.secret"), token)
	if err := write(l.path("state.json"), l.State); err != nil {
		t.Fatal(err)
	}
	login := fmt.Sprintf(`{"url":"%s","token":"%s"}`, api.URL, token)
	put(filepath.Join(l.profile(), "comercio.json"), login)
	put(filepath.Join(l.profile(), "scripts", "hc-pendientes.py"), alertScript)
	put(filepath.Join(l.profile(), "cron", "jobs.json"), `{"jobs":[{"id":"local","name":"Comercio · pendientes locales","enabled":true,"state":"scheduled","script":"hc-pendientes.py","no_agent":true,"deliver":"local","failure_deliver":"local","attach_to_session":false,"schedule":{"kind":"interval","minutes":15}}]}`)
	if err := os.Mkdir(l.path("runtime"), 0700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	ctx := context.Background()
	l.checkDesktopAlerts(ctx, now)
	if calls.Load() != 0 {
		t.Fatal("unauthorized check")
	}
	consent, _ := json.Marshal(map[string]string{"job": "local", "instance": l.State.ID, "login": fmt.Sprintf("%x", sha256.Sum256([]byte(login)))})
	put(l.path("desktop-alerts.json"), string(consent))
	l.checkDesktopAlerts(ctx, now)
	content, err := os.ReadFile(filepath.Join(l.profile(), "hc-pendientes.json"))
	if err != nil || !strings.Contains(string(content), "Pending orders · 2") || !exists(l.path("runtime", "alerts-ok")) {
		t.Fatal("missing private summary", err)
	}
	l.checkDesktopAlerts(ctx, now.Add(time.Minute))
	if calls.Load() != 2 {
		t.Fatal("duplicate check")
	}
	put(filepath.Join(l.profile(), "scripts", "hc-pendientes.py"), "print('cambio')")
	l.checkDesktopAlerts(ctx, now.Add(16*time.Minute))
	if calls.Load() != 2 || !exists(l.path("runtime", "alerts-error")) {
		t.Fatal("accepted a modified routine")
	}
}
