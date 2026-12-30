package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestRecoveryKit(t *testing.T) {
	cfg := kitSettings(t, filepath.Join(os.Getenv("HC_TEST_KIT"), "hc-lab-recovery"))
	l, e := newLab(cfg)
	if e != nil {
		t.Fatal(e)
	}
	defer func() {
		if l.read() == nil {
			if err := l.stop(); err != nil {
				t.Error(err)
			}
		}
	}()
	run := func(action string) {
		t.Helper()
		if err := l.run(action); err != nil {
			t.Fatal(action, err)
		}
	}
	run("install")
	l.Instance = l.State.ID
	old, err := l.credential("device")
	if err != nil {
		t.Fatal(err)
	}
	admin, err := l.sql("negocio", "SELECT user_id FROM memberships WHERE role='admin';")
	if err != nil {
		t.Fatal(err)
	}
	run("maintenance")
	if l.control("ping") || l.run("start") == nil {
		t.Fatal("active writer during maintenance")
	}
	config := map[string]any{"root": l.Root, "instance": l.Instance}
	command := func(action string) map[string]any {
		t.Helper()
		file := l.path("review.json")
		if err := write(file, config); err != nil {
			t.Fatal(err)
		}
		cmd := l.command(context.Background(), "node", "--require", "./scripts/offline.cjs", "apps/api/dist/commerce-recovery.js", action, file)
		cmd.Dir = l.engineDir(l.State.Version)
		cmd.Env = append(cmd.Env, "HC_PG_BIN="+os.Getenv("HC_PG_BIN"))
		out, e := cmd.Output()
		if e != nil {
			if exit, ok := e.(*exec.ExitError); ok {
				t.Log(string(exit.Stderr))
			}
			t.Fatal(action, e)
		}
		var result map[string]any
		if e = json.Unmarshal(out, &result); e != nil {
			t.Fatal(action, e)
		}
		return result
	}
	restore := func() string {
		cut := command("snapshot")
		config["id"] = cut["id"]
		config["expectedDigest"] = cut["expectedDigest"]
		config["incident"] = "Synthetic trial"
		dest := command("restore")
		config["name"] = dest["name"]
		config["generation"] = dest["generation"]
		config["adminId"] = admin
		config["reference"] = "Synthetic record"
		config["prepareActivation"] = true
		command("acknowledge")
		return dest["name"].(string)
	}
	name := restore()
	file := l.path("recovered-target.json")
	if err := os.Chmod(file, 0644); err != nil {
		t.Fatal(err)
	}
	if l.run("activate-recovery") == nil || l.control("ping") {
		t.Fatal("accepted a public descriptor")
	}
	if err := os.Chmod(file, 0600); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var target map[string]string
	if err = json.Unmarshal(data, &target); err != nil {
		t.Fatal(err)
	}
	target["generation"] = "00000000-0000-0000-0000-000000000000"
	if err = write(file, target); err != nil {
		t.Fatal(err)
	}
	if l.run("activate-recovery") == nil || l.control("ping") {
		t.Fatal("accepted a different generation")
	}
	if err = os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	// Simulate an abrupt loss of the coordinator after persisting the destination.
	interrupted := false
	func() {
		defer func() {
			if p := recover(); p != "cutover" {
				panic(p)
			}
			interrupted = true
		}()
		l.onPhase = func(p string) {
			if p == "cutover" {
				panic(p)
			}
		}
		run("activate-recovery")
	}()
	if !interrupted {
		t.Fatal("expected an interruption")
	}
	l, err = newLab(cfg)
	if err != nil {
		t.Fatal(err)
	}
	l.Instance = config["instance"].(string)
	run("resume-service")
	if l.databaseName() != name || l.probe("/v1/hc/state", old) {
		t.Fatal("accepted old identity")
	}
	if _, e := l.sql("negocio", "SELECT 1"); e == nil {
		t.Fatal("source accessible")
	}
	run("stop")
	run("start")
	run("session-check")
	config["activeName"] = name
	command("snapshot")
	run("maintenance")
	run("rollback-recovery")
	if l.databaseName() != "negocio" || !l.probe("/v1/hc/state", old) {
		t.Fatal("source was not restored")
	}
	if _, e := l.sql(name, "SELECT 1"); e == nil {
		t.Fatal("target accessible after rollback")
	}
	if e = os.Rename(file, file+".previous"); e != nil {
		t.Fatal(e)
	}
	run("maintenance")
	config = map[string]any{"root": l.Root, "instance": l.Instance}
	name = restore()
	run("activate-recovery")
	if _, e = l.sql(name, "UPDATE hc_profiles SET revision=revision+1;"); e != nil {
		t.Fatal(e)
	}
	run("maintenance")
	if err = l.run("rollback-recovery"); err == nil || l.control("ping") {
		t.Fatal("lost a change")
	}
	run("resume-service")
	if l.databaseName() != name {
		t.Fatal("did not preserve modified backup")
	}
	run("doctor")
}
