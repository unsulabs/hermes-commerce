package main

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func (l *lab) command(ctx context.Context, name string, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, name, args...)
	c.Dir = l.Root
	c.Env = []string{"HOME=" + l.path("home"), "HERMES_HOME=" + l.home(), "HERMES_RUNTIME_DIR=" + l.path("runtime"), "HERMES_INSTALL_STATE_DIR=" + l.path("state"),
		"PATH=" + os.Getenv("HC_PG_BIN") + ":" + os.Getenv("PATH"), "LANG=en_US.UTF-8", "USER=hc_lab", "GIT_TERMINAL_PROMPT=0", "PYTHONDONTWRITEBYTECODE=1",
		"HERMES_DISABLE_LAZY_INSTALLS=1", "GIT_ALLOW_PROTOCOL=file", "PIP_NO_INDEX=1", "UV_OFFLINE=1"}
	if l.desktop() {
		c.Env = append(c.Env, "HC_DESKTOP=1")
	}
	return c
}

// Lab probes run with synthetic state and no external Python sockets.
const offlinePython = `
import sys
def guard(event,args):
    if event in ("subprocess.Popen","os.system","os.posix_spawn","os.exec","os.fork"):
        raise PermissionError("Hermes subprocesses disabled in the lab")
    if event in ("socket.connect","socket.getaddrinfo","socket.sendto"):
        target=args[0] if event=="socket.getaddrinfo" else args[1]
        host=target[0] if isinstance(target,tuple) else target
        if host not in ("127.0.0.1","::1","localhost"):
            raise PermissionError("loopback only")
sys.addaudithook(guard)
`

func (l *lab) hermes(ctx context.Context, args ...string) *exec.Cmd {
	src, py := os.Getenv("HC_HERMES_SRC"), os.Getenv("HC_HERMES_PY")
	// An isolated venv with Hermes' own dependencies, no user site or real PM state.
	command := []string{"-IB", "-c", offlinePython + "sys.path.insert(0,sys.argv.pop(1));import hermes_bootstrap;from hermes_cli.main import main;sys.exit(main())", src}
	command = append(command, args...)
	return l.command(ctx, py, command...)
}

func (l *lab) checkProfile() error {
	if l.Profile != l.State.Profile {
		return errors.New("existing instance has a different profile")
	}
	if exists(l.profile()) {
		owner, e := os.ReadFile(l.path("profile.owner"))
		if e != nil || string(owner) != l.State.ID {
			return errors.New("another identity owns this profile")
		}
	}
	return nil
}

func (l *lab) plan() error {
	checks := l.Result.Checks
	checks["host"] = runtime.GOOS + "-" + runtime.GOARCH
	if checks["host"] != "darwin-arm64" && checks["host"] != "linux-amd64" {
		return errors.New("unsupported trial platform")
	}
	if os.Geteuid() == 0 {
		return errors.New("use an unprivileged account")
	}
	dir := l.Root
	if !exists(dir) {
		dir = filepath.Dir(dir)
	}
	if err := syscall.Access(dir, 3); err != nil {
		return errors.New("destination lacks write or access permission")
	}
	checks["write"] = "ok"
	checks["persistence"] = "confirm_with_operator"
	for _, parent := range []string{"/tmp/", "/private/tmp/", "/var/tmp/", "/dev/shm/", "/run/"} {
		if strings.HasPrefix(l.Root, parent) {
			if l.desktop() {
				return errors.New("the store requires persistent storage outside temporary folders")
			}
			checks["persistence"] = "temporary_lab"
			break
		}
	}
	checks["activation"] = "explicit_start"
	checks["purpose"] = l.purpose()
	var disk syscall.Statfs_t
	if err := syscall.Statfs(filepath.Dir(l.Root), &disk); err != nil || uint64(disk.Bavail)*uint64(disk.Bsize) < 512<<20 {
		return errors.New("insufficient space")
	}
	checks["space"] = ">=512MiB"
	if !filepath.IsAbs(l.Engine) || !exists(filepath.Join(l.Engine, "apps/api/dist/comercio.js")) || !exists(filepath.Join(l.Engine, "scripts/offline.cjs")) {
		return errors.New("compiled isolated local engine missing")
	}
	if !filepath.IsAbs(os.Getenv("HC_PG_BIN")) || !filepath.IsAbs(os.Getenv("HC_HERMES_SRC")) || !filepath.IsAbs(os.Getenv("HC_HERMES_PY")) {
		return errors.New("set HC_PG_BIN, HC_HERMES_SRC and HC_HERMES_PY to absolute paths")
	}
	for _, name := range []string{"pg_ctl", "pg_dump", "pg_restore", "initdb", "psql", "postgres"} {
		if !exists(filepath.Join(os.Getenv("HC_PG_BIN"), name)) {
			return errors.New("missing PostgreSQL tool " + name)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	// Read-only with respect to the destination: Hermes probes have a throwaway home.
	tmp, err := os.MkdirTemp("", "hc-diagnostico-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	check := *l
	check.Root = tmp
	probes := []struct {
		key  string
		cmd  *exec.Cmd
		need string
	}{
		{"postgres", check.command(ctx, filepath.Join(os.Getenv("HC_PG_BIN"), "postgres"), "--version"), "PostgreSQL) 18."},
		{"node", check.command(ctx, "node", "--version"), "v26."},
		{"hermes", check.hermes(ctx, "--version"), "Hermes Agent v1."},
		{"distribution", check.hermes(ctx, "profile", "install", "--help"), "--name"},
	}
	for _, p := range probes {
		b, err := p.cmd.Output()
		if err != nil || !strings.Contains(string(b), p.need) {
			return errors.New("missing compatible capability: " + p.key)
		}
		checks[p.key] = strings.Split(string(b), "\n")[0]
	}
	if !l.desktop() {
		checks["mobile"] = "pending"
	}
	checks["desktop"] = "pending"
	checks["ocr"] = "pending"
	if _, err := exec.LookPath("tesseract"); err == nil {
		checks["ocr"] = "binary_found"
	}
	if exists(l.path("state.json")) {
		if err := l.read(); err != nil {
			return err
		}
		checks["phase"] = l.State.Phase
		if err := l.checkProfile(); err != nil {
			return err
		}
		checks["profile_name"] = l.State.Profile
	} else {
		if exists(filepath.Join(l.home(), "profiles", l.Profile)) {
			return errors.New("profile in use")
		}
		addr, err := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(l.Port))
		if err != nil {
			return errors.New("port in use")
		}
		l.Port = addr.Addr().(*net.TCPAddr).Port
		addr.Close()
		checks["profile_name"] = l.Profile
		checks["port"] = "available"
	}
	return nil
}
