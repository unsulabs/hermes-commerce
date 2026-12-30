// Package bundle signs an explicit, flat laboratory distribution. It never
// traverses the working tree and never extracts archives or follows links.
package bundle

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
)

const Channel = "hermes-comercio-lab-v1"

// Local envelope, distinct from a publisher signature over a downloadable package.
const DesktopChannel = "hermes-comercio-desktop-v1"
const MaxFile = 32 << 20
const MaxTotal = 96 << 20

type Entry struct {
	Path   string `json:"path"`
	Size   int    `json:"size"`
	Digest string `json:"sha256"`
}
type Manifest struct {
	Channel  string            `json:"channel"`
	Version  string            `json:"version"`
	Platform string            `json:"platform"`
	Files    []Entry           `json:"files"`
	Engine   map[string]string `json:"private_engine_sha256,omitempty"`
}

func Platform() string { return runtime.GOOS + "-" + runtime.GOARCH }

var versionRE = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+-lab\.[0-9]+$`)
var desktopVersion = regexp.MustCompile(`^[1-9][0-9]*\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

func VersionChannel(version string) string {
	if desktopVersion.MatchString(version) {
		return DesktopChannel
	}
	if versionRE.MatchString(version) {
		return Channel
	}
	return ""
}

var allowed = regexp.MustCompile(`^(README\.md|\.hermes\.md|INSTALAR\.md|hermes-comercio|perfil/(distribution\.yaml|config\.yaml|SOUL\.md|skills/[a-z0-9-]+/SKILL\.md|plugins/hermes-comercio/(plugin\.yaml|(__init__|client|catalog_import|contract|quote|gateway_mobile|mobile)\.py|mobile_view\.js|desktop/plugin\.js|dashboard/(plugin_api\.py|manifest\.json))))$`)
var denied = regexp.MustCompile(`(?i)(-----BEGIN [ A-Z]*PRIVATE KEY|\.web\.app|\.neon\.tech|\.googleapis\.com|\.googleusercontent\.com|opencode\.ai|[/]Volumes[/]|[/]Users[/]|\.carniceria|bearer [a-z0-9_-]{20,}|[a-z0-9._+-]+@[a-z0-9_]+\.[a-z]{2,})`)

func Digest(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }
func check(m Manifest, version string) error {
	if m.Channel == "" || m.Channel != VersionChannel(version) || m.Platform != Platform() || m.Version != version || len(m.Files) > 128 {
		return errors.New("incompatible version, channel or platform")
	}
	seen := map[string]bool{}
	total := 0
	for _, e := range m.Files {
		if !allowed.MatchString(e.Path) || seen[e.Path] || e.Size < 1 || e.Size > MaxFile || len(e.Digest) != 64 {
			return errors.New("forbidden or duplicate entry")
		}
		seen[e.Path] = true
		total += e.Size
	}
	for _, name := range []string{"README.md", ".hermes.md", "INSTALAR.md", "hermes-comercio"} {
		if !seen[name] {
			return errors.New("required entry missing")
		}
	}
	if total > MaxTotal {
		return errors.New("package too large")
	}
	return nil
}

func WritePrivate(path string, b []byte, mode fs.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err = f.Write(b); err != nil {
		return err
	}
	return f.Sync()
}

func Keypair(dir string) error {
	pub, sec, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	if err = os.Mkdir(dir, 0700); err != nil {
		return err
	}
	if err = WritePrivate(filepath.Join(dir, "firmante.key"), sec, 0600); err != nil {
		return err
	}
	return WritePrivate(filepath.Join(dir, "editor.pub"), pub, 0600)
}

func Sign(src, engine, dest, key, version string, files map[string]string) error {
	sec, err := os.ReadFile(key)
	if err != nil || len(sec) != ed25519.PrivateKeySize {
		return errors.New("invalid lab key")
	}
	m := Manifest{Channel: VersionChannel(version), Version: version, Platform: Platform()}
	if _, ok := files["perfil/distribution.yaml"]; ok {
		m.Engine, err = EngineHashes(engine)
		if err != nil {
			return err
		}
	}
	paths := make([]string, 0, len(files))
	for path := range files {
		paths = append(paths, path)
	}
	slices.Sort(paths)
	for _, p := range paths {
		if !allowed.MatchString(p) || !fs.ValidPath(files[p]) {
			return errors.New("path outside the allowlist")
		}
		name := filepath.Join(src, files[p])
		resolved, err := filepath.EvalSymlinks(name)
		if err != nil || resolved != name {
			return fmt.Errorf("missing entry or symlink %s", p)
		}
		info, err := os.Stat(name)
		if err != nil || !info.Mode().IsRegular() || info.Size() > MaxFile {
			return fmt.Errorf("unsupported type or size %s", p)
		}
		b, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		if p != "hermes-comercio" && (bytes.IndexByte(b, 0) >= 0 || denied.Match(b)) {
			return fmt.Errorf("excluded content %s", p)
		}
		m.Files = append(m.Files, Entry{p, len(b), Digest(b)})
	}
	if err := check(m, version); err != nil {
		return err
	}
	body, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	sig := ed25519.Sign(sec, body)
	pub := ed25519.PrivateKey(sec).Public().(ed25519.PublicKey)
	return Materialize(dest, pub, version, func(p string, _ int) ([]byte, error) {
		switch p {
		case "release.json":
			return body, nil
		case "release.json.sig":
			return []byte(hex.EncodeToString(sig)), nil
		}
		return os.ReadFile(filepath.Join(src, files[p]))
	})
}

type Read func(string, int) ([]byte, error)

func Materialize(dest string, pub []byte, version string, get Read) error {
	body, err := get("release.json", 65536)
	if err != nil {
		return err
	}
	signature, err := get("release.json.sig", 128)
	if err != nil {
		return err
	}
	sig, err := hex.DecodeString(string(signature))
	if err != nil || len(pub) != ed25519.PublicKeySize || !ed25519.Verify(pub, body, sig) {
		return errors.New("invalid local signature")
	}
	var m Manifest
	if err = json.Unmarshal(body, &m); err != nil {
		return err
	}
	if err = check(m, version); err != nil {
		return err
	}
	if _, err = os.Lstat(dest); !os.IsNotExist(err) {
		return errors.New("destination must be new")
	}
	tmp, err := os.MkdirTemp(filepath.Dir(dest), ".verificar-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for _, e := range m.Files {
		b, err := get(e.Path, e.Size)
		if err != nil || len(b) != e.Size || Digest(b) != e.Digest {
			return fmt.Errorf("integrity mismatch %s", e.Path)
		}
		path := filepath.Join(tmp, e.Path)
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		mode := fs.FileMode(0600)
		if e.Path == "hermes-comercio" {
			mode = 0700
		}
		if err = WritePrivate(path, b, mode); err != nil {
			return err
		}
	}
	if err = WritePrivate(filepath.Join(tmp, "release.json"), body, 0600); err != nil {
		return err
	}
	if err = WritePrivate(filepath.Join(tmp, "release.json.sig"), signature, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, dest)
}
