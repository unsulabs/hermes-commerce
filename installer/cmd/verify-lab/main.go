// Build and obtain this verifier independently of the package under test.
package main

import (
	"flag"
	"fmt"
	"hermes-comercio/internal/bundle"
	"os"
)

func main() {
	source := flag.String("url", "", "local release URL")
	expected := flag.String("origin", "", "expected URL obtained independently")
	version := flag.String("version", "", "exact trial version")
	key := flag.String("pub", "", "known public key")
	out := flag.String("out", "", "new directory")
	flag.Parse()
	if err := bundle.Fetch(*source, *expected, *version, *key, *out); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(3)
	}
	fmt.Println("Release verified. Read INSTALAR.md in the verified directory.")
}
