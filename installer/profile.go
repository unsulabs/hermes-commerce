package main

import (
	"bytes"
	"context"
	"errors"
	"hermes-comercio/internal/bundle"
	"os"
	"path/filepath"
	"time"
)

func (l *lab) stage() error {
	if !l.validVersion(l.Version) || !filepath.IsAbs(l.Bundle) || !filepath.IsAbs(l.Key) {
		return errors.New("missing version, release and external public key")
	}
	key, err := os.ReadFile(l.Key)
	if err != nil {
		return err
	}
	dir := l.path("versions")
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(dir, ".incoming-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	next := filepath.Join(tmp, "payload")
	err = bundle.Materialize(next, key, l.Version, func(p string, n int) ([]byte, error) {
		path := filepath.Join(l.Bundle, p)
		f, err := os.Lstat(path)
		if err != nil || !f.Mode().IsRegular() || f.Size() > int64(n) {
			return nil, errors.New("invalid entry")
		}
		return os.ReadFile(path)
	})
	if err != nil {
		return err
	}
	for _, p := range []string{"distribution.yaml", "config.yaml", "SOUL.md", "plugins/hermes-comercio/__init__.py", "plugins/hermes-comercio/plugin.yaml", "plugins/hermes-comercio/contract.py", "plugins/hermes-comercio/desktop/plugin.js"} {
		if !exists(filepath.Join(next, "perfil", p)) {
			return errors.New("release lacks a complete profile")
		}
	}
	pinned := l.path("editor.pub")
	if existing, err := os.ReadFile(pinned); err == nil {
		if !bytes.Equal(existing, key) {
			return errors.New("signed by another publisher")
		}
	} else if err = bundle.WritePrivate(pinned, key, 0600); err != nil {
		return err
	}
	dest := l.path("versions", l.Version)
	if exists(dest) {
		old, err := os.ReadFile(filepath.Join(dest, "release.json"))
		if err != nil {
			return err
		}
		current, err := os.ReadFile(filepath.Join(next, "release.json"))
		if err != nil {
			return err
		}
		if !bytes.Equal(old, current) {
			return errors.New("same version with different content")
		}
		return nil
	}
	return os.Rename(next, dest)
}

func (l *lab) replaceSource(version string) error {
	dir := l.path("versions", version)
	pub, err := os.ReadFile(l.path("editor.pub"))
	if err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(l.Root, ".source-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	copy := filepath.Join(tmp, "verified")
	if err = bundle.Materialize(copy, pub, version, func(p string, n int) ([]byte, error) {
		return os.ReadFile(filepath.Join(dir, p))
	}); err != nil {
		return err
	}
	prev := filepath.Join(tmp, "old")
	stable := l.path("source")
	if exists(stable) {
		if err = os.Rename(stable, prev); err != nil {
			return err
		}
	}
	if err = os.Rename(filepath.Join(copy, "perfil"), stable); err != nil {
		if exists(prev) {
			os.Rename(prev, stable)
		}
		return err
	}
	return nil
}

// Uses Hermes' real registry to read the synthetic business with no model.
const verifyTool = `
import sys, json
sys.path.insert(0,sys.argv[1])
import hermes_bootstrap
from hermes_cli.plugins import discover_plugins
from tools.registry import registry
discover_plugins()
value=registry.dispatch("comercio_resumen",{})
if isinstance(value,str): value=json.loads(value)
if not isinstance(value,dict) or not value.get("revision") or "negocio" not in value: raise SystemExit(5)
`

func (l *lab) verifyTool() error {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	c := l.command(ctx, os.Getenv("HC_HERMES_PY"), "-IB", "-c", offlinePython+verifyTool, os.Getenv("HC_HERMES_SRC"))
	c.Env = append(c.Env, "HERMES_HOME="+l.profile())
	if err := c.Run(); err != nil {
		return errors.New("Hermes tool could not access the business")
	}
	l.Result.Checks["plugin"] = "comercio_resumen"
	return nil
}

func (l *lab) activate(version string) error {
	if err := l.replaceSource(version); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	args := []string{"profile", "install", l.path("source"), "--name", l.State.Profile, "--yes"}
	id := l.path("profile.owner")
	if exists(l.profile()) {
		b, err := os.ReadFile(id)
		if err != nil || string(b) != l.State.ID {
			return errors.New("unrelated profile")
		}
		args = []string{"profile", "update", l.State.Profile, "--yes"}
	} else if !exists(id) {
		if err := bundle.WritePrivate(id, []byte(l.State.ID), 0600); err != nil {
			return err
		}
	}
	if err := l.hermes(ctx, args...).Run(); err != nil {
		return errors.New("Hermes rejected the distribution")
	}
	if err := l.hermes(ctx, "profile", "info", l.State.Profile).Run(); err != nil {
		return errors.New("unrecognized profile")
	}
	return l.configureProfile()
}
func (l *lab) configureProfile() error {
	token, err := l.credential(l.device())
	if err != nil {
		return err
	}
	if err = write(filepath.Join(l.profile(), "comercio.json"), map[string]string{"url": l.address(), "token": token}); err != nil {
		return err
	}
	l.Result.Checks["profile"] = "configured"
	return l.verifyTool()
}
