package bundle

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestURL(t *testing.T) {
	dir, pub := fixture(t)
	tmp := t.TempDir()
	key := filepath.Join(tmp, "editor.pub")
	if err := WritePrivate(key, pub, 0600); err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(http.FileServer(http.Dir(dir)))
	defer s.Close()
	for _, name := range []string{"sesion-nueva", "chat-abierto"} {
		dst := filepath.Join(tmp, name)
		if err := Fetch(s.URL, s.URL, "1.0.0-lab.1", key, dst); err != nil {
			t.Fatal(err)
		}
		for _, p := range []string{"INSTALAR.md", ".hermes.md"} {
			if _, err := os.Stat(filepath.Join(dst, p)); err != nil {
				t.Fatal(err)
			}
		}
	}
	redirect := httptest.NewServer(http.RedirectHandler(s.URL, 302))
	defer redirect.Close()
	for _, pair := range [][2]string{{s.URL, redirect.URL}, {redirect.URL, redirect.URL}, {"https://example.invalid", "https://example.invalid"}} {
		if err := Fetch(pair[0], pair[1], "1.0.0-lab.1", key, filepath.Join(tmp, "bloqueada")); err == nil {
			t.Fatal("unauthorized origin")
		}
	}
}
