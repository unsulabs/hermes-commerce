package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"hermes-comercio/internal/bundle"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// These snapshots remain private to the lab. The signed profile release never
// includes inherited application code or an npm cache.
func (l *lab) engineDir(version string) string { return l.path("engines", version) }
func (l *lab) capture(version string) error {
	if !l.validVersion(version) {
		return errors.New("unauthorized version")
	}
	if exists(l.engineDir(version)) {
		return nil
	}
	base := l.path("engines")
	if err := os.MkdirAll(base, 0700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(base, ".engine-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for _, rel := range bundle.EngineTrees {
		if err = os.CopyFS(filepath.Join(tmp, rel), os.DirFS(filepath.Join(l.Engine, rel))); err != nil {
			return err
		}
	}
	for _, rel := range bundle.EngineFiles {
		b, err := os.ReadFile(filepath.Join(l.Engine, rel))
		if err != nil {
			return err
		}
		out := filepath.Join(tmp, rel)
		if err = os.MkdirAll(filepath.Dir(out), 0700); err != nil {
			return err
		}
		if err = bundle.WritePrivate(out, b, 0600); err != nil {
			return err
		}
	}
	// npm packages belong to the authorized development copy. Never consult
	// NODE_PATH, a global installation, the registry or another version's lock.
	modules := filepath.Join(tmp, "node_modules")
	if err = os.MkdirAll(filepath.Join(modules, "@carniceria"), 0700); err != nil {
		return err
	}
	for _, name := range []string{"contracts", "domain"} {
		if err = os.Symlink("../../packages/"+name, filepath.Join(modules, "@carniceria", name)); err != nil {
			return err
		}
	}
	entries, err := os.ReadDir(filepath.Join(l.Engine, "node_modules"))
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.Name() == "@carniceria" || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		if !e.IsDir() {
			return errors.New("irregular dependency")
		}
		src := filepath.Join(l.Engine, "node_modules", e.Name())
		if err = os.CopyFS(filepath.Join(modules, e.Name()), os.DirFS(src)); err != nil {
			return err
		}
	}
	if err = l.verifyEngine(version, tmp); err != nil {
		return err
	}
	return os.Rename(tmp, l.engineDir(version))
}

func (l *lab) verifyEngine(version, base string) error {
	if !exists(l.path("editor.pub")) {
		return errors.New("engine lacks a lab publisher")
	}
	return bundle.CheckEngine(l.path("versions", version), l.path("editor.pub"), version, base)
}

func compatibility(base string) (string, error) {
	var b bytes.Buffer
	for _, rel := range []string{"package-lock.json", "db"} {
		err := filepath.WalkDir(filepath.Join(base, rel), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				return nil
			}
			content, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			fmt.Fprintln(&b, filepath.Base(p), bundle.Digest(content))
			return nil
		})
		if err != nil {
			return "", err
		}
	}
	return bundle.Digest(b.Bytes()), nil
}

func (l *lab) backup() error {
	dir, err := os.MkdirTemp(l.path("backups"), "pre-"+l.State.Version+"-")
	if err != nil {
		return err
	}
	dump := filepath.Join(dir, "database.dump")
	pw, err := l.credential("hc_admin")
	if err != nil {
		return err
	}
	c := l.pg("pg_dump", "-h", l.path("socket"), "-U", "hc_admin", "-w", "-Fc", "-f", dump, l.databaseName())
	c.Env = append(c.Env, "PGPASSWORD="+pw)
	if err = c.Run(); err != nil {
		return errors.New("backup failed")
	}
	if err = l.pg("pg_restore", "--list", dump).Run(); err != nil {
		return errors.New("unreadable backup catalog")
	}
	if err = os.CopyFS(filepath.Join(dir, "media"), os.DirFS(l.media())); err != nil {
		return err
	}
	if err = write(filepath.Join(dir, "checkpoint.json"), l.State); err != nil {
		return err
	}
	l.Result.Checks["backup"] = "pg_dump+media"
	return nil
}
func (l *lab) checkCustomizations() error {
	b, err := os.ReadFile(l.path("versions", l.State.Version, "release.json"))
	if err != nil {
		return err
	}
	var m bundle.Manifest
	if err = json.Unmarshal(b, &m); err != nil {
		return err
	}
	for _, e := range m.Files {
		if !strings.HasPrefix(e.Path, "perfil/") || e.Path == "perfil/distribution.yaml" || e.Path == "perfil/config.yaml" {
			continue
		}
		path := filepath.Join(l.profile(), strings.TrimPrefix(e.Path, "perfil/"))
		b, err := os.ReadFile(path)
		if err != nil || bundle.Digest(b) != e.Digest {
			return errors.New("local changes in " + e.Path)
		}
	}
	return nil
}

func (l *lab) switchVersion(target string) error {
	l.Engine = l.engineDir(target)
	if err := l.verifyEngine(target, l.Engine); err != nil {
		return err
	}
	if err := l.startAPI(); err != nil {
		return err
	}
	if err := l.activate(target); err != nil {
		return err
	}
	return l.diagnose()
}

func (l *lab) change(rollback bool) error {
	if l.State.Phase != "running" {
		return errors.New("instance must be running")
	}
	if err := l.checkCustomizations(); err != nil {
		return err
	}
	if rollback {
		l.Version = l.State.Previous
		if l.Version == "" {
			return errors.New("no previous version")
		}
	} else {
		if err := l.stage(); err != nil {
			return err
		}
		if err := l.capture(l.Version); err != nil {
			return err
		}
	}
	old := l.State.Version
	if l.Version == old {
		return l.diagnose()
	}
	before, err := compatibility(l.engineDir(old))
	if err != nil {
		return err
	}
	after, err := compatibility(l.engineDir(l.Version))
	if err != nil {
		return err
	}
	if err = l.verifyEngine(old, l.engineDir(old)); err != nil {
		return err
	}
	if err = l.verifyEngine(l.Version, l.engineDir(l.Version)); err != nil {
		return err
	}
	if before != after {
		if rollback || l.Fallback == "" {
			return errors.New("dependency or schema changes require a tested migration and signed fallback")
		}
		if err = l.prepareArchiveUpgrade(); err != nil {
			return err
		}
		l.State.PendingFallback = l.FallbackVersion
	}
	if err = l.checkpoint("switching"); err != nil {
		return err
	}
	if err = l.stopAPI(); err != nil {
		return err
	}
	err = l.backup()
	if err == nil && l.State.PendingFallback != "" {
		l.Engine = l.engineDir(l.Version)
		err = l.migrate()
		if err == nil {
			err = l.requireArchiveSchema(true)
		}
		if err == nil {
			err = l.record("schema-021")
		}
	}
	if err == nil {
		err = l.switchVersion(l.Version)
	}
	if err != nil {
		if l.resumeSwitch() != nil {
			return errRecovery
		}
		return fmt.Errorf("previous version restored: %w", err)
	}
	if l.State.PendingFallback != "" {
		old = l.State.PendingFallback
		l.State.PendingFallback = ""
		l.Result.Checks["schema"] = "021"
	}
	l.State.Previous = old
	l.State.Version = l.Version
	l.Result.Checks["version"] = l.Version
	l.Result.Checks["previous"] = old
	if err = l.checkpoint("running"); err != nil {
		return errRecovery
	}
	return nil
}
