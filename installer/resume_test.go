package main

import (
	"bytes"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestMain(m *testing.M) {
	// The installer's supervisor re-executes the current executable.
	if len(os.Args) > 1 && os.Args[1] == "supervise" {
		main()
	}
	os.Exit(m.Run())
}

func kitSettings(t *testing.T, root string) settings {
	t.Helper()
	assets := os.Getenv("HC_TEST_KIT")
	if assets == "" {
		t.Skip("requiere kit privado de laboratorio")
	}
	return settings{Root: root, Engine: filepath.Join(assets, "engine"), Bundle: filepath.Join(assets, "release"),
		Key: filepath.Join(assets, "editor/editor.pub"), Version: "0.1.0-lab.1", Mode: "native", Profile: "comercio"}
}

func TestBreakAtPhase(t *testing.T) {
	phase := os.Getenv("HC_TEST_PHASE")
	if phase == "" {
		t.Skip("proceso auxiliar")
	}
	l, err := newLab(kitSettings(t, os.Getenv("HC_TEST_ROOT")))
	if err != nil {
		t.Fatal(err)
	}
	l.onPhase = func(p string) {
		if p == phase {
			os.Exit(93)
		}
	}
	t.Fatal("phase not reached", phase, l.run("install"))
}

func TestResume(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "hc-break-")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if !exists(filepath.Join(root, "hc-lab-café", "pgdata/postmaster.pid")) && !exists(filepath.Join(root, "hc-lab-café", "socket/api.ctl")) {
			os.RemoveAll(root)
		}
	}()
	cfg := kitSettings(t, filepath.Join(root, "hc-lab-café"))
	l, err := newLab(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if l.read() == nil {
			if err := l.stop(); err != nil {
				t.Error(err)
			}
		}
	}()
	if err = l.plan(); err != nil || exists(l.Root) || l.Result.Checks["persistence"] != "temporary_lab" {
		t.Fatal("diagnostics", err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	l.Port = listener.Addr().(*net.TCPAddr).Port
	if l.plan() == nil {
		t.Fatal("port in use")
	}
	listener.Close()
	if err = os.Chmod(root, 0500); err != nil {
		t.Fatal(err)
	}
	if l.plan() == nil || exists(l.Root) {
		t.Fatal("path not writable")
	}
	if err = os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	var id string
	for _, phase := range []string{"staged", "created", "captured", "database", "migrated", "running", "profile"} {
		c := exec.Command(os.Args[0], "-test.run=^TestBreakAtPhase$")
		c.Env = append(os.Environ(), "HC_TEST_ROOT="+cfg.Root, "HC_TEST_PHASE="+phase)
		out, err := c.CombinedOutput()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 93 {
			t.Fatalf("%s: %v %s", phase, err, out)
		}
		t.Log("interruption after", phase)
		if phase == "staged" {
			continue
		}
		if err = l.read(); err != nil {
			t.Fatal(err)
		}
		if id == "" {
			id = l.State.ID
		}
		if l.State.ID != id {
			t.Fatal("duplicate identity")
		}
	}
	for range 2 {
		l, err = newLab(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if err = l.run("install"); err != nil {
			t.Fatal(err)
		}
		if l.State.ID != id || l.State.Phase != "running" || l.Result.Checks["plugin"] != "comercio_resumen" {
			t.Fatal("inconsistent retry")
		}
	}
	if out, err := l.sql("negocio", "SELECT count(*) FROM businesses"); err != nil || out != "1" {
		t.Fatal("duplicate business", err)
	}
	profiles, err := os.ReadDir(filepath.Join(l.home(), "profiles"))
	if err != nil || len(profiles) != 1 || profiles[0].Name() != cfg.Profile {
		t.Fatal("duplicate profile", err)
	}
	log, err := os.ReadFile(l.Result.Log)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"hc_admin", "hc_runtime", "hc_owner", "device"} {
		secret, err := os.ReadFile(l.path(name + ".secret"))
		if err != nil || bytes.Contains(log, secret) {
			t.Fatal("secret in log", err)
		}
	}
}

func TestForeignProfile(t *testing.T) {
	l := testLab(t)
	if err := os.MkdirAll(l.profile(), 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(l.profile(), "preferencias")
	if err := os.WriteFile(marker, []byte("conservar"), 0600); err != nil {
		t.Fatal(err)
	}
	if l.checkProfile() == nil {
		t.Fatal("accepted an unrelated profile")
	}
	if b, err := os.ReadFile(marker); err != nil || string(b) != "conservar" {
		t.Fatal("unrelated profile modified")
	}
}
