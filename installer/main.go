package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "hermes-comercio plan --help")
		os.Exit(2)
	}
	flags := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	var c settings
	flags.StringVar(&c.Root, "root", "", "absolute private directory hc-desktop or hc-lab-…")
	flags.StringVar(&c.Engine, "engine", "", "trusted local development build")
	flags.StringVar(&c.Bundle, "bundle", "", "verified lab release")
	flags.StringVar(&c.Key, "pub", "", "independent public key file")
	flags.StringVar(&c.Version, "version", "", "X.Y.Z for Desktop or X.Y.Z-lab.N for a trial")
	flags.StringVar(&c.Fallback, "fallback", "", "signed fallback release for migration")
	flags.StringVar(&c.FallbackEngine, "fallback-engine", "", "compatible compiled engine")
	flags.StringVar(&c.FallbackVersion, "fallback-version", "", "signed compatible fallback version")
	flags.StringVar(&c.Instance, "instance", "", "target installation identifier")
	flags.StringVar(&c.Profile, "profile", "comercio", "isolated profile")
	flags.StringVar(&c.Mode, "mode", "native", "lab supports native only")
	flags.IntVar(&c.Port, "port", 0, "API port, 0 to assign automatically")
	flags.Bool("json", true, "JSON output")
	flags.Parse(os.Args[2:])
	l, err := newLab(c)
	if err != nil {
		l = &lab{Result: result{Checks: map[string]string{}}}
	} else {
		err = l.run(os.Args[1])
	}
	code := 0
	l.Result.Status = "ok"
	if err != nil {
		code = 3
		l.Result.Status = "blocked"
		l.Result.Next = err.Error()
		if errors.Is(err, errPending) {
			code = 2
			l.Result.Status = "pending"
		}
		if errors.Is(err, errRecovery) {
			code = 4
			l.Result.Status = "recovery"
		}
	}
	json.NewEncoder(os.Stdout).Encode(l.Result)
	os.Exit(code)
}

var errPending = errors.New("operator action required")
var errRecovery = errors.New("recovery required")

func (l *lab) run(action string) error {
	if action == "plan" {
		return l.plan()
	}
	if action == "supervise" {
		return l.supervise()
	}
	if action != "install" && !validID.MatchString(l.Instance) {
		return errors.New("especifique --instance")
	}
	switch action {
	case "serve":
		return l.serve()
	case "session", "session-check":
		return l.session(action == "session-check")
	}
	lock, err := l.lock(action == "install")
	if err != nil {
		return err
	}
	defer lock.Close()
	if action == "install" {
		if err := l.stage(); err != nil {
			return err
		}
		if err := l.record("staged"); err != nil {
			return err
		}
		if err := l.install(); err != nil {
			return err
		}
		if exists(l.profile() + "/comercio.json") {
			if err := l.checkCustomizations(); err != nil {
				return err
			}
			return l.verifyTool()
		}
		if err := l.activate(l.Version); err != nil {
			if l.stop() != nil {
				return errRecovery
			}
			return err
		}
		return l.record("profile")
	}
	if err = l.read(); err != nil {
		return err
	}
	if l.State.Phase == "switching" && action != "start" {
		return fmt.Errorf("%w: complete the transition with start", errPending)
	}
	if action == "maintenance" || action == "activate-recovery" || action == "rollback-recovery" || action == "resume-service" {
		return l.recoverService(action)
	}
	if l.State.Phase == "cutover" || l.State.Phase == "maintenance" {
		return fmt.Errorf("%w: complete recovery or use resume-service", errPending)
	}
	if action == "uninstall" {
		return l.retire()
	}
	if l.State.Phase == "retired" || l.State.Phase == "retiring" {
		return fmt.Errorf("%w: run install explicitly or complete removal", errPending)
	}
	switch action {
	case "validate-engine":
		return l.verifyEngine(l.State.Version, l.engineDir(l.State.Version))
	case "update", "rollback":
		return l.change(action == "rollback")
	case "doctor":
		return l.diagnose()
	case "stop":
		return l.stop()
	case "start":
		l.Version = l.State.Version
		l.Profile = l.State.Profile
		return l.install()
	}
	return fmt.Errorf("%w: operation unavailable", errPending)
}
