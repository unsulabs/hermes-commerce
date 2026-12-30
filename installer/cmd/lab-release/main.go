// Command lab-release deliberately cannot publish or sign a production release.
package main

import (
	"flag"
	"fmt"
	"hermes-comercio/internal/bundle"
	"os"
	"path/filepath"
	"strings"
)

func main() {
	keys := flag.String("generate", "", "new external private directory")
	root := flag.String("root", "..", "project root")
	engine := flag.String("engine", "", "private engine prepared with engine.py")
	key := flag.String("key", "", "test key")
	version := flag.String("version", "", "X.Y.Z-lab.N")
	out := flag.String("out", "", "new directory")
	flag.Parse()
	var err error
	if *keys != "" {
		err = bundle.Keypair(*keys)
	} else {
		base, e := filepath.EvalSymlinks(*root)
		if e != nil {
			panic(e)
		}
		base, e = filepath.Abs(base)
		if e != nil {
			panic(e)
		}
		files := map[string]string{"hermes-comercio": "installer/build/hermes-comercio"}
		for _, name := range []string{"README.md", "INSTALAR.md", ".hermes.md"} {
			files[name] = "release/lab/" + name
		}
		paths := flag.Args()
		if len(paths) == 0 {
			paths = []string{"perfil/SOUL.md", "perfil/config.yaml", "perfil/distribution.yaml"}
			for _, skill := range strings.Fields("alta apertura catalogo cierre informes inventario pedidos produccion recepcion recuperacion venta verificacion") {
				paths = append(paths, "perfil/skills/comercio-"+skill+"/SKILL.md")
			}
			for _, file := range strings.Fields("__init__.py client.py catalog_import.py contract.py quote.py gateway_mobile.py mobile.py mobile_view.js plugin.yaml dashboard/plugin_api.py dashboard/manifest.json desktop/plugin.js") {
				paths = append(paths, "plugins/hermes-comercio/"+file)
			}
		}
		for _, p := range paths {
			target := p
			if strings.HasPrefix(p, "plugins/hermes-comercio/") {
				target = "perfil/" + p
			} else if !strings.HasPrefix(p, "perfil/") {
				fmt.Fprintln(os.Stderr, "outside the profile")
				os.Exit(1)
			}
			if _, ok := files[target]; ok {
				fmt.Fprintln(os.Stderr, "duplicado")
				os.Exit(1)
			}
			files[target] = p
		}
		if *engine == "" {
			*engine = base
		}
		err = bundle.Sign(base, *engine, *out, *key, *version, files)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
