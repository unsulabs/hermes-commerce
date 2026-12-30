package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestArchiveHistory(t *testing.T) {
	source := "../db/migrations"
	if !exists(source) {
		source = "db/migrations"
	}
	root := t.TempDir()
	dest := filepath.Join(root, "db/migrations")
	if err := os.MkdirAll(dest, 0700); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(source)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range files {
		if entry.Name() > archiveFile {
			continue
		}
		b, e := os.ReadFile(filepath.Join(source, entry.Name()))
		if e != nil {
			t.Fatal(e)
		}
		dst := filepath.Join(dest, entry.Name())
		if entry.Name() == archiveFile && checkMigrationFiles(root, false) != nil {
			t.Fatal("020 mismatch")
		}
		if err = os.WriteFile(dst, b, 0600); err != nil {
			t.Fatal(err)
		}
		if checkMigrationFiles(root, true) == nil && entry.Name() != archiveFile {
			t.Fatal("incomplete history")
		}
	}
	if checkMigrationFiles(root, true) != nil {
		t.Fatal("021 mismatch")
	}
	for _, entry := range files {
		if entry.Name() > archiveFile {
			continue
		}
		path := filepath.Join(dest, entry.Name())
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, append(b, ' '), 0600); err != nil {
			t.Fatal(err)
		}
		if checkMigrationFiles(root, true) == nil {
			t.Fatal("file changed", entry.Name())
		}
		if err = os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
}
