package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"hermes-comercio/internal/bundle"
)

type settings struct {
	Root, Engine, Bundle, Key, Version, Instance, Profile, Mode string
	Fallback, FallbackVersion, FallbackEngine                   string
	Port                                                        int
}
type state struct {
	ID, Profile, Phase, Version, Previous string
	Port                                  int
	Recovery                              *recoveryTarget `json:",omitempty"`
	Inactive                              string          `json:",omitempty"`
	PendingFallback                       string          `json:",omitempty"`
}
type result struct {
	Status string            `json:"status"`
	ID     string            `json:"instance_id"`
	Checks map[string]string `json:"checks"`
	Next   string            `json:"next_action"`
	Log    string            `json:"log_path"`
}
type lab struct {
	settings
	State  state
	Result result
	// Optional observer after a durable transition. Never receives credentials.
	onPhase func(string)
}

func secret(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func (l *lab) path(parts ...string) string { return filepath.Join(l.Root, filepath.Join(parts...)) }
func (l *lab) home() string                { return l.path("home", ".hermes") }
func (l *lab) profile() string             { return filepath.Join(l.home(), "profiles", l.State.Profile) }
func exists(p string) bool                 { _, err := os.Lstat(p); return err == nil }
func write(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".write-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if _, err = tmp.Write(b); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

var validProfile = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,31}$`)
var validID = regexp.MustCompile(`^[a-f0-9]{32}$`)

const marker = bundle.Channel

func (l *lab) desktop() bool { return filepath.Base(l.Root) == "hc-desktop" }

func (l *lab) purpose() string {
	if l.desktop() {
		return "production"
	}
	return "test"
}

func (l *lab) identity() (string, string) {
	if l.desktop() {
		return "desktop-production.id", bundle.DesktopChannel
	}
	return "lab.id", marker
}

func (l *lab) validVersion(version string) bool {
	_, channel := l.identity()
	return bundle.VersionChannel(version) == channel
}

func (l *lab) read() error {
	b, err := os.ReadFile(l.path("state.json"))
	if err != nil {
		return err
	}
	var s state
	if json.Unmarshal(b, &s) != nil || !validID.MatchString(s.ID) || !validProfile.MatchString(s.Profile) || !l.validVersion(s.Version) || (s.Previous != "" && !l.validVersion(s.Previous)) || s.Port < 1024 || s.Port > 65535 {
		return errors.New("unreadable installation state")
	}
	if s.Recovery != nil && (!restoreDB.MatchString(s.Recovery.Name) || !hexDigest.MatchString(s.Recovery.Baseline) || s.Inactive != "negocio") ||
		s.Recovery == nil && s.Inactive != "" && !restoreDB.MatchString(s.Inactive) {
		return errors.New("invalid recovery selection")
	}
	if s.PendingFallback != "" && (s.Phase != "switching" || !l.validVersion(s.PendingFallback) || s.PendingFallback == s.Version) {
		return errors.New("invalid migration fallback")
	}
	if l.Instance != "" && l.Instance != s.ID {
		return errors.New("different instance")
	}
	l.State = s
	l.Result.ID = s.ID
	return nil
}
func (l *lab) checkpoint(phase string) error {
	l.State.Phase = phase
	if err := write(l.path("state.json"), l.State); err != nil {
		return err
	}
	return l.record(phase)
}

func (l *lab) record(phase string) error {
	log, err := os.OpenFile(l.Result.Log, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer log.Close()
	version := l.State.Version
	if version == "" {
		version = l.Version
	}
	if _, err = fmt.Fprintln(log, time.Now().UTC().Format(time.RFC3339), phase, version); err != nil {
		return err
	}
	if err = log.Sync(); err != nil {
		return err
	}
	if l.onPhase != nil {
		l.onPhase(phase)
	}
	return nil
}
func newLab(c settings) (*lab, error) {
	if !filepath.IsAbs(c.Root) || filepath.Clean(c.Root) != c.Root || (filepath.Base(c.Root) != "hc-desktop" && !strings.HasPrefix(filepath.Base(c.Root), "hc-lab-")) || len(c.Root) > 76 || strings.ContainsAny(c.Root, "'\n\r\\,") {
		return nil, errors.New("use an absolute path ending in hc-desktop or hc-lab-… with at most 76 characters")
	}
	if !validProfile.MatchString(c.Profile) || c.Profile == "default" || c.Mode != "native" {
		return nil, errors.New("profile or mode incompatible with the lab")
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(c.Root))
	if err != nil {
		return nil, err
	}
	c.Root = filepath.Join(parent, filepath.Base(c.Root))
	if len(c.Root) > 76 || strings.ContainsAny(c.Root, "'\n\r\\,") {
		return nil, errors.New("resolved path cannot host private sockets or contains reserved characters")
	}
	l := &lab{settings: c, Result: result{Checks: map[string]string{}, Log: filepath.Join(c.Root, "events.log")}}
	if l.Version != "" && !l.validVersion(l.Version) {
		return nil, errors.New("version does not match this mode")
	}
	if exists(c.Root) {
		info, err := os.Lstat(c.Root)
		if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
			return nil, errors.New("destination is not private or belongs to someone else")
		}
		if meta, ok := info.Sys().(*syscall.Stat_t); !ok || int(meta.Uid) != os.Geteuid() {
			return nil, errors.New("destination belongs to another user")
		}
		name, value := l.identity()
		b, err := os.ReadFile(l.path(name))
		if err != nil || string(b) != value || !privateTarget(l.path(name), false) {
			return nil, errors.New("destination has no valid private identifier")
		}
	}
	return l, nil
}
func (l *lab) lock(create bool) (io.Closer, error) {
	if create && !exists(l.Root) {
		if err := os.Mkdir(l.Root, 0700); err != nil {
			return nil, err
		}
		name, value := l.identity()
		if err := bundle.WritePrivate(l.path(name), []byte(value), 0600); err != nil {
			return nil, err
		}
	}
	f, err := os.Open(l.Root)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, errors.New("another installation is running")
	}
	return f, nil
}
func (l *lab) begin() error {
	if exists(l.path("state.json")) {
		if err := l.read(); err != nil {
			return err
		}
		if l.State.Profile != l.Profile || l.State.Version != l.Version {
			return errors.New("different instance already installed, use update or a separate root")
		}
		return nil
	}
	if !l.validVersion(l.Version) || l.Port < 1024 || l.Port > 65535 {
		return errors.New("invalid version or port")
	}
	l.State = state{ID: secret(16), Profile: l.Profile, Port: l.Port, Version: l.Version}
	if exists(l.profile()) {
		return errors.New("profile in use")
	}
	l.Result.ID = l.State.ID
	return l.checkpoint("created")
}
