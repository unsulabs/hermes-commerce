package main

import (
	"context"
	"errors"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// Run in the foreground so a user service manager can request a clean stop.
// The lifecycle lock is only held during transitions.
func (l *lab) serve() error {
	if err := l.read(); err != nil {
		return err
	}
	if l.State.Phase != "stopped" && l.State.Phase != "running" {
		return errPending
	}
	guard, err := os.Open(l.path("state"))
	if err != nil {
		return err
	}
	defer guard.Close()
	if err = syscall.Flock(int(guard.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.New("user service running")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err = l.run("start"); err != nil {
		return err
	}
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			if err = l.read(); err != nil {
				return err
			}
			if l.State.Phase != "running" {
				return nil
			}
			return l.run("stop")
		case <-ticker.C:
			if err = l.read(); err != nil {
				return err
			}
			switch l.State.Phase {
			case "stopped", "retiring", "retired":
				return nil
			case "running":
				if err = l.diagnose(); err != nil {
					return err
				}
			}
		}
	}
}

func (l *lab) session(check bool) error {
	if err := l.read(); err != nil {
		return err
	}
	if l.State.Phase != "running" {
		return errors.New("start the service first")
	}
	if err := l.diagnose(); err != nil {
		return err
	}
	if err := l.checkCustomizations(); err != nil {
		return err
	}
	if err := l.verifyTool(); err != nil {
		return err
	}
	if check {
		return nil
	}
	if l.desktop() {
		return errors.New("open your store from the private menu to choose whether to authorize external chat")
	}
	cmd := l.hermes(context.Background())
	cmd.Dir = l.profile()
	cmd.Env = append(cmd.Env, "HERMES_HOME="+l.profile())
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	return cmd.Run()
}
