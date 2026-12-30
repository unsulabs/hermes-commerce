package bundle

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"
)

// Private runtime only. These hashes bind the signed laboratory package to
// the operator's compiled engine without redistributing third-party binaries.
var EngineTrees = []string{"apps/api/dist", "packages/contracts/dist", "packages/domain/dist", "db/migrations"}
var EngineFiles = []string{
	"package-lock.json", "apps/api/package.json", "packages/contracts/package.json", "packages/domain/package.json",
	"db/runtime-grants.sql", "db/hermes-grants.sql", "scripts/offline.cjs", "scripts/desktop-import.mjs",
	 "scripts/field/local-ticket.mjs", "scripts/field/ticket.mjs",
}

func treeDigest(root string) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if entry.Name() == ".bin" {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return errors.New("irregular engine entry")
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		hash := sha256.New()
		_, err = io.Copy(hash, f)
		f.Close()
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "%q %x\n", rel, hash.Sum(nil))
		return nil
	})
	return fmt.Sprintf("%x", h.Sum(nil)), err
}
func EngineHashes(root string) (map[string]string, error) {
	result := map[string]string{}
	for _, parent := range []string{"apps", "apps/api", "packages", "packages/contracts", "packages/domain", "scripts", "scripts/field"} {
		if _, err := os.Lstat(filepath.Join(root, parent, "node_modules")); !os.IsNotExist(err) {
			return nil, errors.New("intermediate dependencies outside manifest")
		}
	}
	for _, rel := range append(append([]string{}, EngineTrees...), EngineFiles...) {
		hash, err := treeDigest(filepath.Join(root, rel))
		if err != nil {
			return nil, err
		}
		result[rel] = hash
	}
	// All installed npm roots are part of Node's search path, even when only
	// required transitively. Exclude workspace links, hashed from dist above.
	dirs, err := os.ReadDir(filepath.Join(root, "node_modules"))
	if err != nil {
		return nil, err
	}
	for _, d := range dirs {
		if strings.HasPrefix(d.Name(), ".") || d.Name() == "@carniceria" {
			continue
		}
		rel := "node_modules/" + d.Name()
		if !d.IsDir() {
			return nil, errors.New("irregular dependency")
		}
		digest, err := treeDigest(filepath.Join(root, rel))
		if err != nil {
			return nil, err
		}
		result[rel] = digest
	}
	for _, name := range []string{"contracts", "domain"} {
		path := filepath.Join(root, "node_modules", "@carniceria", name)
		if link, err := os.Readlink(path); err != nil || link != "../../packages/"+name {
			return nil, errors.New("unexpected private package link")
		}
	}
	return result, nil
}

func CheckEngine(dir, key, version, engine string) error {
	pub, err := os.ReadFile(key)
	if err != nil {
		return err
	}
	body, err := os.ReadFile(filepath.Join(dir, "release.json"))
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(filepath.Join(dir, "release.json.sig"))
	if err != nil {
		return err
	}
	sig, err := hex.DecodeString(string(bytes.TrimSpace(raw)))
	if err != nil || len(pub) != ed25519.PublicKeySize || !ed25519.Verify(pub, body, sig) {
		return errors.New("engine manifest lacks a valid signature")
	}
	var manifest Manifest
	if json.Unmarshal(body, &manifest) != nil || check(manifest, version) != nil {
		return errors.New("manifest belongs to another version")
	}
	hashes, err := EngineHashes(engine)
	if err != nil {
		return err
	}
	if !maps.Equal(hashes, manifest.Engine) {
		return errors.New("private engine or dependencies differ from the manifest")
	}
	return nil
}
