package bundle

import (
	"os"
	"path/filepath"
	"testing"
)

func fixture(t *testing.T) (string, []byte) {
	t.Helper()
	dir := t.TempDir()
	dir, _ = filepath.EvalSymlinks(dir)
	keys := filepath.Join(dir, "keys")
	if err := Keypair(keys); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, p := range []string{"README.md", "INSTALAR.md", ".hermes.md", "hermes-comercio"} {
		files[p] = p
		if err := os.WriteFile(filepath.Join(dir, p), []byte("lab "+p), 0600); err != nil {
			t.Fatal(err)
		}
	}
	out := filepath.Join(dir, "export")
	if err := Sign(dir, dir, out, filepath.Join(keys, "firmante.key"), "1.0.0-lab.1", files); err != nil {
		t.Fatal(err)
	}
	pub, err := os.ReadFile(filepath.Join(keys, "editor.pub"))
	if err != nil {
		t.Fatal(err)
	}
	return out, pub
}
func TestTampering(t *testing.T) {
	src, pub := fixture(t)
	for _, tamper := range []string{"release.json", "release.json.sig", "hermes-comercio", "README.md", "version", "key", "none"} {
		t.Run(tamper, func(t *testing.T) {
			dest := filepath.Join(t.TempDir(), "verified")
			key := pub
			version := "1.0.0-lab.1"
			if tamper == "version" {
				version = "1.0.0-lab.2"
			}
			if tamper == "key" {
				key = make([]byte, 32)
			}
			err := Materialize(dest, key, version, func(name string, n int) ([]byte, error) {
				b, err := os.ReadFile(filepath.Join(src, name))
				if name == tamper {
					b[0] ^= 1
				}
				return b, err
			})
			if tamper == "none" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			if _, stat := os.Stat(dest); err == nil || !os.IsNotExist(stat) {
				t.Fatal("published untrusted bytes")
			}
		})
	}
}
func TestExclusions(t *testing.T) {
	for _, p := range []string{"../x", "perfil/.env", "AGENTS.md", "perfil/plugins/hermes-comercio/token.key", "deploy/main.js", "output.jpg"} {
		if allowed.MatchString(p) {
			t.Fatal(p)
		}
	}
	for _, v := range []string{"private.web"+".app", "-----BEGIN "+"PRIVATE KEY", "db.neon"+".tech"} {
		if !denied.MatchString(v) {
			t.Fatal(v)
		}
	}
}
