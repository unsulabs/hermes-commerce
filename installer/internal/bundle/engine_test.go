package bundle

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateEngine(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	keys := filepath.Join(root, "editor")
	if err := Keypair(keys); err != nil {
		t.Fatal(err)
	}
	put := func(name, data string) {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, tree := range EngineTrees {
		put(tree+"/index.js", "lab")
	}
	for _, file := range EngineFiles {
		put(file, "lab")
	}
	dep := "node_modules/pg/index.js"
	put(dep, "lab")
	workspaces := filepath.Join(root, "node_modules", "@carniceria")
	if err := os.MkdirAll(workspaces, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"contracts", "domain"} {
		if err := os.Symlink("../../packages/"+name, filepath.Join(workspaces, name)); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]string{}
	for _, name := range []string{"hermes-comercio", "README.md", "INSTALAR.md", ".hermes.md", "perfil/distribution.yaml"} {
		put(name, "lab")
		files[name] = name
	}
	dir := filepath.Join(root, "export")
	version := "0.1.0-lab.1"
	if err := Sign(root, root, dir, filepath.Join(keys, "firmante.key"), version, files); err != nil {
		t.Fatal(err)
	}
	check := func() error { return CheckEngine(dir, filepath.Join(keys, "editor.pub"), version, root) }
	if err := check(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, dep)); !os.IsNotExist(err) {
		t.Fatal("third-party code distributed")
	}
	for _, name := range []string{dep, "apps/api/dist/index.js", "db/hermes-grants.sql", "package-lock.json"} {
		put(name, "alterado")
		if check() == nil {
			t.Fatal("accepted private modification to " + name)
		}
		put(name, "lab")
	}
	put("node_modules/nuevo/index.js", "extra")
	if check() == nil {
		t.Fatal("accepted added dependency")
	}
}
