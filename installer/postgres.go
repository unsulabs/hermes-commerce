package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"hermes-comercio/internal/bundle"
)

func (l *lab) pg(name string, args ...string) *exec.Cmd {
	return l.command(context.Background(), filepath.Join(os.Getenv("HC_PG_BIN"), name), args...)
}
func (l *lab) credential(role string) (string, error) {
	file := l.path(role + ".secret")
	b, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		v := secret(32)
		return v, bundle.WritePrivate(file, []byte(v), 0600)
	}
	if err != nil || !hexDigest.Match(b) {
		return "", errors.New("invalid lab credential")
	}
	return string(b), nil
}
func (l *lab) sql(db, statement string, args ...string) (string, error) {
	pw, err := l.credential("hc_admin")
	if err != nil {
		return "", err
	}
	flags := []string{"-X", "-w", "-h", l.path("socket"), "-p", "5432", "-U", "hc_admin", "-d", db, "-v", "ON_ERROR_STOP=1", "-qAt"}
	c := l.pg("psql", append(flags, args...)...)
	c.Env = append(c.Env, "PGPASSWORD="+pw)
	c.Stdin = strings.NewReader(statement)
	b, err := c.Output()
	if err != nil {
		return "", errors.New("PostgreSQL administrative operation failed")
	}
	return strings.TrimSpace(string(b)), nil
}
func (l *lab) database() error {
	// Only the initial installation can provision a blank store. A missing
	// mount after a reboot must not look like the first day of trading.
	fresh := l.State.Phase == "created" || l.State.Phase == "captured"
	if !fresh {
		if !privateTarget(l.path("pgdata"), true) || !privateTarget(l.path("pgdata", "PG_VERSION"), false) || !privateTarget(l.media(), true) {
			return fmt.Errorf("%w: private store data or files missing, check the volume before startup", errRecovery)
		}
		for _, role := range []string{"hc_admin", "hc_owner", "hc_runtime"} {
			if !privateTarget(l.path(role+".secret"), false) {
				return fmt.Errorf("%w: missing private PostgreSQL credential", errRecovery)
			}
		}
	}
	for _, name := range []string{"home", "socket", "media", "backups", "runtime", "state"} {
		if err := os.MkdirAll(l.path(name), 0700); err != nil {
			return err
		}
	}
	if _, err := l.credential("hc_admin"); err != nil {
		return err
	}
	data := l.path("pgdata")
	if !exists(data) {
		if !fresh {
			return errRecovery
		}
		tmp, err := os.MkdirTemp(l.Root, ".init-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(tmp)
		if err = l.pg("initdb", "-D", tmp, "-U", "hc_admin", "--pwfile="+l.path("hc_admin.secret"), "--auth-local=scram-sha-256", "--auth-host=reject", "--no-locale", "-E", "UTF8").Run(); err != nil {
			return errors.New("initdb failed")
		}
		// Never pass user paths to pg_ctl -o, which evaluates a shell fragment.
		cfg := "listen_addresses = ''\nunix_socket_directories = '" + l.path("socket") + "'\nunix_socket_permissions = 0700\nport = 5432\n"
		if err = os.WriteFile(filepath.Join(tmp, "postgresql.auto.conf"), []byte(cfg), 0600); err != nil {
			return err
		}
		if err = os.Rename(tmp, data); err != nil {
			return err
		}
	}
	if !l.pgRunning() {
		if err := l.pg("pg_ctl", "-D", data, "-l", l.path("postgres.log"), "-w", "-t", "20", "start").Run(); err != nil {
			return errors.New("PostgreSQL startup failed")
		}
	}
	if !fresh {
		if l.State.Phase == "cutover" {
			// The selected database may still be closed until resume-service.
			return nil
		}
		if l.State.Inactive != "" {
			if err := l.checkSelection(); err != nil {
				return err
			}
		}
		q := "SELECT count(*) FROM pg_database WHERE datname=current_database() AND datdba='hc_owner'::regrole;"
		if l.State.Phase != "database" {
			q = "SELECT count(*) FROM hc_profiles WHERE instance='" + l.State.ID + "';"
		}
		if n, err := l.sql(l.databaseName(), q); err != nil || n != "1" {
			return fmt.Errorf("%w: registered store missing, no new database will be created", errRecovery)
		}
		return nil
	}
	for _, role := range []string{"hc_owner", "hc_runtime"} {
		pw, err := l.credential(role)
		if err != nil {
			return err
		}
		// Role identifiers are constants. Passwords are generated hex and never enter argv.
		stmt := "SELECT 'CREATE ROLE " + role + " LOGIN PASSWORD ''" + pw + "''' WHERE NOT EXISTS(SELECT FROM pg_roles WHERE rolname='" + role + "') \\gexec\n"
		if _, err = l.sql("postgres", stmt); err != nil {
			return err
		}
	}
	_, err := l.sql("postgres", "SELECT 'CREATE DATABASE negocio OWNER hc_owner' WHERE NOT EXISTS(SELECT FROM pg_database WHERE datname='negocio') \\gexec\n")
	return err
}
func (l *lab) pgRunning() bool {
	return exists(l.path("pgdata", "PG_VERSION")) && l.pg("pg_ctl", "-D", l.path("pgdata"), "status").Run() == nil
}
func (l *lab) stopDatabase() error {
	if !l.pgRunning() {
		return nil
	}
	return l.pg("pg_ctl", "-D", l.path("pgdata"), "-m", "fast", "-w", "-t", "20", "stop").Run()
}
func (l *lab) node(ctx context.Context, role string, args ...string) (*exec.Cmd, error) {
	pw, err := l.credential(role)
	if err != nil {
		return nil, err
	}
	token, err := l.credential(l.device())
	if err != nil {
		return nil, err
	}
	db := "postgresql://" + role + ":" + pw + "@localhost:5432/" + l.databaseName() + "?host=" + strings.ReplaceAll(url.QueryEscape(l.path("socket")), "+", "%20")
	c := l.command(ctx, "node", append([]string{"--require", "./scripts/offline.cjs", "apps/api/dist/comercio.js"}, args...)...)
	c.Dir = l.Engine
	purpose := l.purpose()
	c.Env = append(c.Env, "APP_ENV="+purpose, "DATABASE_URL="+db, "DATABASE_PURPOSE="+purpose, "HC_PURPOSE="+purpose, "HC_TOKEN="+token, "HC_INSTANCE_ID="+l.State.ID, "API_HOST=127.0.0.1", "API_PORT="+strconv.Itoa(l.State.Port), "PRIVATE_MEDIA_ROOT="+l.media(), "PRIVATE_BACKUP_ROOT="+l.path("backups"))
	if ocr, err := exec.LookPath("tesseract"); err == nil {
		c.Env = append(c.Env, "CARNICERIA_TESSERACT="+ocr)
	}
	return c, nil
}
func (l *lab) migrate() error {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	c, err := l.node(ctx, "hc_owner", "migrate")
	if err != nil {
		return err
	}
	if err = c.Run(); err != nil {
		return errors.New("Commerce migration failed")
	}
	for _, file := range []string{"runtime-grants.sql", "hermes-grants.sql"} {
		if _, err = l.sql(l.databaseName(), "", "-v", "runtime_role=hc_runtime", "-f", filepath.Join(l.Engine, "db", file)); err != nil {
			return errors.New("permission setup failed " + file)
		}
	}
	value, err := l.sql(l.databaseName(), "SELECT NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT has_schema_privilege('hc_runtime','public','CREATE') FROM pg_roles WHERE rolname='hc_runtime';")
	if err != nil || value != "t" {
		return errors.New("operating role has excessive permissions")
	}
	return nil
}
