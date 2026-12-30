package bundle

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Fetch uses only a literal loopback address. The installer is a private
// laboratory build and never consults system proxies, credentials or redirects.
func Fetch(source, expected, version, key, dest string) error {
	u, e := url.Parse(source)
	if e != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.RawPath != "" || strings.Contains(u.Path, "..") || source != expected {
		return errors.New("unauthorized lab origin")
	}
	pub, e := os.ReadFile(key)
	if e != nil {
		return e
	}
	client := http.Client{Transport: &http.Transport{DisableCompression: true, DisableKeepAlives: true}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return Materialize(dest, pub, version, func(p string, limit int) ([]byte, error) {
		res, e := client.Get(u.JoinPath(p).String())
		if e != nil {
			return nil, e
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return nil, errors.New("unexpected lab response")
		}
		b, e := io.ReadAll(io.LimitReader(res.Body, int64(limit+1)))
		if len(b) > limit {
			return nil, errors.New("size limit exceeded")
		}
		return b, e
	})
}
