package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

func (l *lab) address() string { return fmt.Sprintf("http://127.0.0.1:%d", l.State.Port) }
func (l *lab) probe(path, token string) bool {
	request, err := http.NewRequest("GET", l.address()+path, nil)
	if err != nil {
		return false
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	cli := http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := cli.Do(request)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return false
	}
	var data struct {
		OK          bool
		BusinessID  string
		Diagnostics struct{ Purpose string }
	}
	if json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&data) != nil {
		return false
	}
	if path == "/health/live" {
		return data.OK
	}
	return data.BusinessID != "" && (!l.desktop() || data.Diagnostics.Purpose == "production")
}
func (l *lab) diagnose() error {
	checks := l.Result.Checks
	checks["purpose"] = l.purpose()
	if !l.desktop() {
		checks["mobile"] = "pending"
	}
	checks["desktop"] = "pending"
	if data, err := os.ReadFile(l.path("desktop-check")); err == nil && string(data) == l.State.ID+" "+l.State.Version {
		checks["desktop"] = "local_test_passed"
	}
	checks["profile"] = "pending"
	checks["ocr"] = "pending"
	if exists(l.profile() + "/comercio.json") {
		checks["profile"] = "configured"
	}
	if _, err := exec.LookPath("tesseract"); err == nil {
		checks["ocr"] = "binary_found"
	}
	if !l.pgRunning() {
		return errors.New("PostgreSQL stopped")
	}
	if l.State.Inactive != "" {
		if err := l.checkSelection(); err != nil {
			return err
		}
		checks["active_database"] = l.databaseName()
	}
	checks["database"] = "ok"
	if !l.control("ping") || !l.probe("/health/live", "") {
		return errors.New("API stopped")
	}
	checks["api"] = "ok"
	token, err := os.ReadFile(l.path(l.device() + ".secret"))
	// Older engines have no dedicated authenticated health endpoint.
	path := "/v1/hc/ready"
	if !l.desktop() || l.State.Version == "1.0.0" || l.State.Version == "1.0.1" || l.State.Version == "1.0.2" {
		path = "/v1/hc/state"
	}
	if err != nil || !l.probe(path, string(token)) {
		return errors.New("authenticated status unavailable")
	}
	checks["identity"] = "ok"
	return nil
}

// Stop the exact API child through a private socket. Never signal a PID
// recovered from an old file, as the OS may have reassigned it.
func (l *lab) control(action string) bool {
	c, err := net.DialTimeout("unix", l.path("socket", "api.ctl"), time.Second)
	if err != nil {
		return false
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(time.Second))
	fmt.Fprintln(c, action)
	var id string
	fmt.Fscanln(c, &id)
	return id == l.State.ID
}
func (l *lab) supervise() error {
	if err := l.read(); err != nil {
		return err
	}
	version := filepath.Base(l.Engine)
	if !validID.MatchString(l.Instance) || !l.validVersion(version) || l.engineDir(version) != l.Engine ||
		(l.State.Phase != "switching" && ((l.State.Phase != "migrated" && l.State.Phase != "cutover") || version != l.State.Version)) {
		return errors.New("supervision outside authorized startup")
	}
	if err := l.verifyEngine(version, l.Engine); err != nil {
		return err
	}
	listener, err := net.Listen("unix", l.path("socket", "api.ctl"))
	if err != nil {
		return err
	}
	defer listener.Close()
	c, err := l.node(context.Background(), "hc_runtime")
	if err != nil {
		return err
	}
	if err = c.Start(); err != nil {
		return err
	}
	if l.desktop() {
		defer l.watchDesktopCare()()
	}
	done := make(chan error, 1)
	go func() { done <- c.Wait() }()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, os.Interrupt)
	defer signal.Stop(stop)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			conn.SetDeadline(time.Now().Add(time.Second))
			var op string
			fmt.Fscanln(conn, &op)
			fmt.Fprintln(conn, l.State.ID)
			conn.Close()
			if op == "stop" {
				stop <- os.Interrupt
				return
			}
		}
	}()
	select {
	case err := <-done:
		return err
	case <-stop:
		c.Process.Signal(syscall.SIGTERM)
		select {
		case <-done:
			return nil
		case <-time.After(12 * time.Second):
			c.Process.Kill()
			<-done
			return nil
		}
	}
}

// Called under the installation lock. An abrupt shutdown can leave a Unix
// socket without a listener. A timeout, a different supervisor, or an API
// still bound to the store's port must never be treated as an orphan.
func (l *lab) clearOrphanControl() error {
	path := l.path("socket", "api.ctl")
	unsafe := fmt.Errorf("%w: could not confirm API control is idle", errRecovery)
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSocket == 0 || !privateTarget(l.path("socket"), true) {
		return unsafe
	}
	owner, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(owner.Uid) != os.Geteuid() {
		return unsafe
	}
	conn, err := net.DialTimeout("unix", path, time.Second)
	if err == nil {
		conn.Close()
		return unsafe
	}
	if !errors.Is(err, syscall.ECONNREFUSED) {
		return unsafe
	}
	guard, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", l.State.Port))
	if err != nil {
		return unsafe
	}
	defer guard.Close()
	current, err := os.Lstat(path)
	if err != nil || !os.SameFile(info, current) {
		return unsafe
	}
	if err := os.Remove(path); err != nil {
		return err
	}
	l.Result.Checks["control"] = "orphan_removed"
	return nil
}

func (l *lab) startAPI() error {
	if l.control("ping") {
		return l.diagnose()
	}
	ctl := l.path("socket", "api.ctl")
	if exists(ctl) {
		if err := l.clearOrphanControl(); err != nil {
			return err
		}
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	c := l.command(context.Background(), exe, "supervise", "--root", l.Root, "--engine", l.Engine, "--instance", l.State.ID)
	c.Env = append(c.Env, "HC_PG_BIN="+os.Getenv("HC_PG_BIN"))
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err = c.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- c.Wait() }()
	for range 80 {
		select {
		case <-done:
			return errors.New("API process exited")
		case <-time.After(125 * time.Millisecond):
		}
		if l.control("ping") && l.probe("/health/live", "") {
			err = l.diagnose()
			if err == nil {
				return nil
			}
			break
		}
	}
	l.stopAPI()
	if err != nil {
		return err
	}
	return errors.New("API unresponsive")
}
func (l *lab) stopAPI() error {
	if !exists(l.path("socket", "api.ctl")) {
		return nil
	}
	if !l.control("stop") {
		return l.clearOrphanControl()
	}
	for range 150 {
		if !exists(l.path("socket", "api.ctl")) {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("API did not stop")
}
func (l *lab) install() error {
	if l.validVersion(l.Version) && exists(l.engineDir(l.Version)) {
		l.Engine = l.engineDir(l.Version)
	}
	if err := l.plan(); err != nil {
		return err
	}
	if err := l.begin(); err != nil {
		return err
	}
	if l.State.Phase == "retiring" || l.State.Phase == "cutover" || l.State.Phase == "maintenance" {
		return errRecovery
	}
	if l.State.Phase == "retired" && l.Bundle == "" && exists(l.path("profile.owner")) {
		return errors.New("signed release required to reinstall")
	}
	if err := l.capture(l.State.Version); err != nil {
		return err
	}
	l.Engine = l.engineDir(l.State.Version)
	if err := l.verifyEngine(l.State.Version, l.Engine); err != nil {
		return err
	}
	if l.State.Phase == "created" {
		if err := l.checkpoint("captured"); err != nil {
			return err
		}
	}
	if l.State.Phase == "switching" {
		return l.resumeSwitch()
	}
	if l.State.Phase == "running" && l.diagnose() == nil {
		return nil
	}
	if err := l.database(); err != nil {
		return err
	}
	if err := l.checkpoint("database"); err != nil {
		return err
	}
	if err := l.renew(); err != nil {
		return err
	}
	if err := l.migrate(); err != nil {
		return err
	}
	if err := l.checkpoint("migrated"); err != nil {
		return err
	}
	if err := l.startAPI(); err != nil {
		return err
	}
	return l.checkpoint("running")
}
func (l *lab) stop() error {
	if err := l.stopAPI(); err != nil {
		return err
	}
	if err := l.stopDatabase(); err != nil {
		return err
	}
	return l.checkpoint("stopped")
}
