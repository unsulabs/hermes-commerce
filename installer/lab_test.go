package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestDesktopAndLabStaySeparate(t *testing.T) {
	base, err := os.MkdirTemp("/tmp", "hc-mode-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(base)
	cfg := settings{Root: filepath.Join(base, "hc-desktop"), Profile: "comercio", Mode: "native", Port: 4013, Version: "1.0.0"}
	store, err := newLab(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if store.purpose() != "production" || store.validVersion("1.0.0-lab.1") {
		t.Fatal("Desktop accepted a lab version")
	}
	lock, err := store.lock(true)
	if err != nil {
		t.Fatal(err)
	}
	lock.Close()
	cmd, err := store.node(t.Context(), "hc_runtime")
	if err != nil {
		t.Fatal(err)
	}
	for _, needed := range []string{"HC_DESKTOP=1", "APP_ENV=production", "HC_PURPOSE=production", "DATABASE_PURPOSE=production"} {
		if !slices.Contains(cmd.Env, needed) {
			t.Fatal("missing option", needed)
		}
	}
	if err := os.WriteFile(store.path("desktop-production.id"), []byte(marker), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := newLab(cfg); err == nil {
		t.Fatal("Desktop accepted a lab marker")
	}
	cfg.Root = filepath.Join(base, "hc-lab-local")
	if _, err := newLab(cfg); err == nil {
		t.Fatal("lab accepted a Desktop version")
	}
}

func TestExclusiveResume(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "hc-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(root)
	cfg := settings{Root: filepath.Join(root, "hc-lab-café"), Profile: "comercio", Mode: "native", Port: 4013, Version: "0.1.0-lab.1"}
	l, err := newLab(cfg)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := l.lock(true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = l.lock(true); err == nil {
		t.Fatal("second coordinator acquired the lock")
	}
	if err = l.begin(); err != nil {
		t.Fatal(err)
	}
	id := l.State.ID
	lock.Close()
	second, err := newLab(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err = second.begin(); err != nil || second.State.ID != id {
		t.Fatal("unstable identity", err)
	}
	second.Profile = "otro"
	if err = second.begin(); err == nil {
		t.Fatal("profile replaced")
	}
	cfg.Root = filepath.Join(root, "hc-lab-ajeno")
	os.Mkdir(cfg.Root, 0700)
	if _, err = newLab(cfg); err == nil {
		t.Fatal("adopted an unrelated directory")
	}
}
