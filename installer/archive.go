package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"hermes-comercio/internal/bundle"
)

// The only reviewed additive transition. Pin the entire 001–020 history as
// ordered lines of filename:sha256, and pin the reviewed 021 separately.
const history020 = "ea5a757d5891480244d6b17fa546da169de1fff7b07ef517957be2cdc05e87ee"
const archiveFile = "021_ticket_archive.sql"
const archiveSHA = "6a2c64990ebafaf6c57f3593dc3489c5e9cd6f72da9c18c13d85b798ee517933"

var errArchive = errors.New("only the reviewed 020 to 021 migration with a signed compatible fallback is supported")

func validHistory(history string, archive bool) bool {
	if archive {
		var ok bool
		history, ok = strings.CutSuffix(history, archiveFile+":"+archiveSHA+"\n")
		if !ok {
			return false
		}
	}
	return bundle.Digest([]byte(history)) == history020
}

func checkMigrationFiles(engine string, archive bool) error {
	dir := filepath.Join(engine, "db", "migrations")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var history bytes.Buffer
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			return errArchive
		}
		contents, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return err
		}
		fmt.Fprintf(&history, "%s:%s\n", entry.Name(), bundle.Digest(contents))
	}
	if !validHistory(history.String(), archive) {
		return errArchive
	}
	return nil
}

func (l *lab) requireArchiveSchema(archive bool) error {
	rows, err := l.sql(l.databaseName(), "SELECT name||':'||checksum FROM schema_migrations ORDER BY name;")
	if err != nil || !validHistory(rows+"\n", archive) {
		return errArchive
	}
	return nil
}

// Compare all files in the independently signed compatibility build. The
// previous engine's media and register checks must be replaced at build time
// with the reviewed release's access controls for archived documents.
func fallbackInputs(engine string) (map[string]string, error) {
	input, err := bundle.EngineHashes(engine)
	if err != nil {
		return nil, err
	}
	delete(input, "apps/api/dist")
	dir := filepath.Join(engine, "apps/api/dist")
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, e error) error {
		if e != nil || d.IsDir() {
			return e
		}
		rel, err := filepath.Rel(engine, path)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		input[rel] = bundle.Digest(data)
		return nil
	})
	return input, err
}

func (l *lab) profileHashes(version string) (map[string]string, error) {
	data, err := os.ReadFile(l.path("versions", version, "release.json"))
	if err != nil {
		return nil, err
	}
	var m bundle.Manifest
	if err = json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	result := map[string]string{}
	for _, f := range m.Files {
		if strings.HasPrefix(f.Path, "perfil/") {
			result[f.Path] = f.Digest
		}
	}
	return result, nil
}

func (l *lab) prepareArchiveUpgrade() error {
	if !l.validVersion(l.FallbackVersion) || !filepath.IsAbs(l.FallbackEngine) || l.FallbackVersion == l.Version || l.FallbackVersion == l.State.Version {
		return errArchive
	}
	old, next := l.engineDir(l.State.Version), l.engineDir(l.Version)
	if checkMigrationFiles(old, false) != nil || checkMigrationFiles(next, true) != nil || l.requireArchiveSchema(false) != nil {
		return errArchive
	}
	fallback := *l
	fallback.Engine, fallback.Bundle, fallback.Version = l.FallbackEngine, l.Fallback, l.FallbackVersion
	if err := fallback.stage(); err != nil {
		return err
	}
	if err := fallback.capture(fallback.Version); err != nil {
		return err
	}
	safe := l.engineDir(fallback.Version)
	if err := l.verifyEngine(fallback.Version, safe); err != nil {
		return err
	}
	if checkMigrationFiles(safe, true) != nil {
		return errArchive
	}
	original, err := fallbackInputs(old)
	if err != nil {
		return err
	}
	target, err := fallbackInputs(next)
	if err != nil {
		return err
	}
	candidate, err := fallbackInputs(safe)
	if err != nil {
		return err
	}
	for _, file := range []string{"package-lock.json", "db/runtime-grants.sql", "db/hermes-grants.sql"} {
		if original[file] != target[file] {
			return errArchive
		}
	}
	original["db/migrations"] = target["db/migrations"]
	for _, base := range []string{"commerce-media", "commerce-service", "register"} {
		for _, ext := range []string{".js", ".js.map", ".d.ts"} {
			file := "apps/api/dist/" + base + ext
			if target[file] == "" {
				return errArchive
			}
			original[file] = target[file]
		}
	}
	if !maps.Equal(original, candidate) {
		return errArchive
	}
	a, err := l.profileHashes(l.State.Version)
	if err != nil {
		return err
	}
	b, err := l.profileHashes(fallback.Version)
	if err != nil || !maps.Equal(a, b) {
		return errArchive
	}
	return nil
}

// SELECT the committed migration history after a crash or failure. Never undo
// an accepted transaction by replacing the business with its pre-update dump.
func (l *lab) resumeSwitch() error {
	if l.stopAPI() != nil {
		return errRecovery
	}
	if !l.pgRunning() && (!exists(l.path("pgdata", "PG_VERSION")) || l.database() != nil) {
		return errRecovery
	}
	version := l.State.Version
	if l.State.PendingFallback != "" {
		if l.requireArchiveSchema(true) == nil {
			version = l.State.PendingFallback
		} else if l.requireArchiveSchema(false) != nil {
			return errRecovery
		}
	}
	if err := l.switchVersion(version); err != nil {
		return fmt.Errorf("%w: %v", errRecovery, err)
	}
	if version != l.State.Version {
		l.State.Version = version
		l.State.Previous = ""
	}
	l.State.PendingFallback = ""
	return l.checkpoint("running")
}
