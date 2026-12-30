package main

import (
	"context"
	_ "embed"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Only the local no-agent Commerce script may run automatically. The trusted
// copy ships in the binary. Do not execute arbitrary files under profile/scripts.
//
//go:embed rutina.py
var alertScript string

func (l *lab) checkDesktopAlerts(ctx context.Context, now time.Time) {
	if !l.desktop() || !exists(l.path("desktop-alerts.json")) {
		return
	}
	last := l.path("runtime", "alerts-ok")
	fail := l.path("runtime", "alerts-error")
	if s, err := os.Lstat(last); err == nil && now.Sub(s.ModTime()) >= 0 && now.Sub(s.ModTime()) < 15*time.Minute {
		return
	}
	child, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	cmd := l.command(child, "python3", "-IB", "-c", offlinePython+`
from pathlib import Path
source = sys.stdin.buffer.read()
script = Path(sys.argv[1])
if script.is_symlink() or script.read_bytes() != source:
    sys.exit(1)
exec(compile(source, str(script), 'exec'), {'__file__':str(script),'__name__':'__main__'})
`, filepath.Join(l.profile(), "scripts", "hc-pendientes.py"))
	cmd.Stdin = strings.NewReader(alertScript)
	cmd.Env = append(cmd.Env, "HERMES_HOME="+l.profile())
	err := cmd.Run()
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		_ = os.WriteFile(fail, []byte(now.UTC().Format(time.RFC3339)), 0600)
		return
	}
	_ = os.Remove(fail)
	_ = os.WriteFile(last, []byte(now.UTC().Format(time.RFC3339)), 0600)
}

// The API supervisor owns this loop. Check for opt-in even after startup.
// The database advisory lock and automatic.json govern cadence across restarts.
func (l *lab) watchDesktopCare() func() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(30 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-tick.C:
				l.checkDesktopAlerts(ctx, now)
				path := l.path("desktop-backup.json")
				if !l.desktop() || !exists(path) {
					continue
				}
				cmd := l.command(ctx, "node", "--require", "./scripts/offline.cjs",
					"apps/api/dist/commerce-recovery.js", "auto", path)
				cmd.Dir = l.Engine
				cmd.Env = append(cmd.Env, "HC_PG_BIN="+os.Getenv("HC_PG_BIN"))
				if err := cmd.Run(); err != nil && ctx.Err() == nil {
					_ = os.WriteFile(l.path("runtime", "backup-error"), []byte(time.Now().UTC().Format(time.RFC3339)), 0600)
				} else if err == nil {
					_ = os.Remove(l.path("runtime", "backup-error"))
				}
			}
		}
	}()
	return func() { cancel(); <-done }
}
