package main

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestInterruptedStoreMustNotReinitialize(t *testing.T) {
	l := testLab(t)
	l.State.Phase = "running"
	if err := l.database(); !errors.Is(err, errRecovery) || exists(l.path("pgdata")) || exists(l.path("hc_admin.secret")) {
		t.Fatal("attempt to create a new store without the original data", err)
	}
}

func TestMissingStoreDatabase(t *testing.T) {
	if os.Getenv("HC_PG_BIN") == "" {
		t.Skip("requires explicit PostgreSQL 18 bin path")
	}
	l := testLab(t)
	t.Cleanup(func() {
		if err := l.stopDatabase(); err != nil {
			t.Error(err)
		}
	})
	if err := l.database(); err != nil {
		t.Fatal(err)
	}
	l.State.Phase = "database"
	if err := l.database(); err != nil {
		t.Fatal("could not resume installation", err)
	}
	if _, err := l.sql("negocio", "CREATE TABLE hc_profiles(instance text); INSERT INTO hc_profiles VALUES ('"+l.State.ID+"');"); err != nil {
		t.Fatal(err)
	}
	l.State.Phase = "running"
	if err := l.stopDatabase(); err != nil {
		t.Fatal(err)
	}
	if err := l.database(); err != nil {
		t.Fatal("could not reopen the same store", err)
	}
	if _, err := l.sql("postgres", "ALTER DATABASE negocio RENAME TO apartada;"); err != nil {
		t.Fatal(err)
	}
	if err := l.database(); !errors.Is(err, errRecovery) {
		t.Fatal("missing database went undetected", err)
	}
	if n, err := l.sql("postgres", "SELECT count(*) FROM pg_database WHERE datname='negocio';"); err != nil || n != "0" {
		t.Fatal("recreated an empty database", err)
	}
}

func TestOrphanControlAfterRestart(t *testing.T) {
	l := testLab(t)
	if err := os.Mkdir(l.path("socket"), 0700); err != nil {
		t.Fatal(err)
	}
	path := l.path("socket", "api.ctl")
	blocked := func() {
		t.Helper()
		if err := l.clearOrphanControl(); !errors.Is(err, errRecovery) || !exists(path) {
			t.Fatal("unverified control removed", err)
		}
	}
	if err := os.WriteFile(path, []byte("conservar"), 0600); err != nil {
		t.Fatal(err)
	}
	blocked()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	unix, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close()
	unix.SetUnlinkOnClose(false)
	blocked()
	unix.Close()
	tcp, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tcp.Close()
	l.State.Port = tcp.Addr().(*net.TCPAddr).Port
	blocked()
	tcp.Close()
	if err := l.stopAPI(); err != nil || exists(path) || l.Result.Checks["control"] != "orphan_removed" {
		t.Fatal("failed to recover orphaned control", err)
	}
}

func testLab(t *testing.T) *lab {
	t.Helper()
	d, err := os.MkdirTemp("/tmp", "hc-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	cfg := settings{Root: filepath.Join(d, "hc-lab-café 1"), Profile: "comercio", Mode: "native", Port: 4096, Version: "0.1.0-lab.1"}
	l, err := newLab(cfg)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := l.lock(true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { lock.Close() })
	if err = l.begin(); err != nil {
		t.Fatal(err)
	}
	return l
}
func TestPrivateDatabase(t *testing.T) {
	if os.Getenv("HC_PG_BIN") == "" {
		t.Skip("requires explicit PostgreSQL 18 bin path")
	}
	l := testLab(t)
	t.Cleanup(func() {
		if err := l.stopDatabase(); err != nil {
			t.Error(err)
		}
	})
	for range 2 {
		if err := l.database(); err != nil {
			t.Fatal(err)
		}
		got, err := l.sql("negocio", "SELECT current_setting('listen_addresses')='' AND current_database()='negocio';")
		if err != nil || got != "t" {
			t.Fatal(got, err)
		}
		if err = l.stopDatabase(); err != nil {
			t.Fatal(err)
		}
	}
}
