package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"syscall"

	"hermes-comercio/internal/bundle"
)

var restoreDB = regexp.MustCompile("^carniceria_restore_[a-f0-9]{32}$")
var hexDigest = regexp.MustCompile("^[a-f0-9]{64}$")
var uuidValue = regexp.MustCompile("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
var credentialFolder = regexp.MustCompile("^credentials-[a-zA-Z0-9]{6}$")
var invalidTarget = errors.New("invalid or unreviewed recovery target")

type recoveryTarget struct{ Name, Baseline string }

func (l *lab) databaseName() string {
	if r := l.State.Recovery; r != nil {
		return r.Name
	}
	return "negocio"
}
func (l *lab) media() string {
	if r := l.State.Recovery; r != nil {
		return l.path("restored", r.Name)
	}
	return l.path("media")
}
func (l *lab) device() string {
	if r := l.State.Recovery; r != nil {
		return "device-" + r.Name
	}
	return "device"
}

func privateTarget(path string, directory bool) bool {
	s, err := os.Lstat(path)
	if err != nil || s.Mode().Perm()&0077 != 0 || s.IsDir() != directory || (!directory && (!s.Mode().IsRegular() || s.Size() > 8192)) {
		return false
	}
	m, ok := s.Sys().(*syscall.Stat_t)
	real, e := filepath.EvalSymlinks(path)
	return ok && int(m.Uid) == os.Geteuid() && e == nil && real == path
}

// Validate against the ready database and its current administrator. The descriptor
// is a request to switch, never authority to choose arbitrary files or SQL names.
func (l *lab) candidate() (*recoveryTarget, error) {
	file := l.path("recovered-target.json")
	if !privateTarget(file, false) {
		return nil, invalidTarget
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var d struct{ Name, Media, Credentials, UserID, Generation, Instance, AdoptBusiness string }
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if dec.Decode(&d) != nil || dec.Decode(new(any)) != io.EOF || d.Instance != l.State.ID || !restoreDB.MatchString(d.Name) ||
		!uuidValue.MatchString(d.UserID) || !uuidValue.MatchString(d.Generation) ||
		d.Media != l.path("restored", d.Name) || filepath.Dir(d.Credentials) != l.path("restored") ||
		!credentialFolder.MatchString(filepath.Base(d.Credentials)) || !privateTarget(l.path("restored"), true) ||
		!privateTarget(d.Media, true) || !privateTarget(d.Credentials, true) {
		return nil, invalidTarget
	}
	key := filepath.Join(d.Credentials, d.UserID+".secret")
	if !privateTarget(key, false) {
		return nil, invalidTarget
	}
	token, err := os.ReadFile(key)
	if err != nil || !hexDigest.Match(token) {
		return nil, invalidTarget
	}
	business, err := l.sql("negocio", "SELECT business_id FROM hc_profiles WHERE instance='"+d.Instance+"';")
	if err != nil || !uuidValue.MatchString(business) {
		return nil, invalidTarget
	}
	// A replacement machine starts with a different empty business. Even if the
	// descriptor is forged, never allow adoption over a store containing work.
	if d.AdoptBusiness != "" {
		if !l.desktop() || l.State.Phase != "maintenance" || l.State.Inactive != "" || !uuidValue.MatchString(d.AdoptBusiness) {
			return nil, invalidTarget
		}
		empty := "SELECT count(*) FROM hc_profiles WHERE revision=1 AND profile->>'onboarded'='false' " +
			"AND (SELECT purpose FROM database_identity WHERE singleton)='production' " +
			"AND NOT EXISTS (SELECT FROM operations) AND NOT EXISTS (SELECT FROM documents) " +
			"AND NOT EXISTS (SELECT FROM products) AND NOT EXISTS (SELECT FROM hc_customers) " +
			"AND NOT EXISTS (SELECT FROM suppliers) AND NOT EXISTS (SELECT FROM register_days) " +
			"AND NOT EXISTS (SELECT FROM hc_drafts) AND NOT EXISTS (SELECT FROM import_batches) " +
			"AND (SELECT count(*) FROM memberships)=1;"
		if n, e := l.sql("negocio", empty); e != nil || n != "1" {
			return nil, invalidTarget
		}
		business = d.AdoptBusiness
	}
	if l.desktop() {
		if p, e := l.sql(d.Name, "SELECT purpose FROM database_identity WHERE singleton;"); e != nil || p != "production" {
			return nil, invalidTarget
		}
	}
	q := "SELECT count(*) FROM hc_devices d JOIN hc_profiles p USING(business_id) JOIN memberships m USING(business_id,user_id) " +
		"JOIN businesses b ON b.id=d.business_id JOIN users u ON u.id=d.user_id " +
		"WHERE d.token_hash='" + bundle.Digest(token) + "' AND d.revoked_at IS NULL AND p.instance='" + d.Instance + "' " +
		"AND m.role='admin' AND m.active AND u.active AND d.user_id='" + d.UserID + "' AND d.business_id='" + business + "' " +
		"AND b.recovery_generation=d.generation AND d.generation='" + d.Generation + "' AND b.recovery_state='ready' " +
		"AND EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba='hc_owner'::regrole);"
	if got, e := l.sql(d.Name, q); e != nil || got != "1" {
		return nil, invalidTarget
	}
	dest := l.path("device-" + d.Name + ".secret")
	if !exists(dest) {
		if err = bundle.WritePrivate(dest, token, 0600); err != nil {
			return nil, err
		}
	} else if !privateTarget(dest, false) {
		return nil, invalidTarget
	}
	if got, e := os.ReadFile(dest); e != nil || !bytes.Equal(got, token) {
		return nil, invalidTarget
	}
	hash, err := l.fingerprint(d.Name, d.Media)
	if err != nil {
		return nil, err
	}
	return &recoveryTarget{d.Name, hash}, nil
}

// PostgreSQL 18 randomizes the psql restriction marker. Use the same marker
// for both hashes. This stream goes only to SHA-256 and is never executed.
func (l *lab) fingerprint(db, media string) (string, error) {
	pw, err := l.credential("hc_admin")
	if err != nil {
		return "", err
	}
	c := l.pg("pg_dump", "-h", l.path("socket"), "-U", "hc_admin", "-w", "--data-only", "--restrict-key="+l.State.ID, db)
	c.Env = append(c.Env, "PGPASSWORD="+pw)
	h := sha256.New()
	c.Stdout = h
	if err = c.Run(); err != nil {
		return "", errors.New("recovery data verification failed")
	}
	err = filepath.WalkDir(media, func(path string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if e.IsDir() {
			return nil
		}
		if !e.Type().IsRegular() {
			return invalidTarget
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		sum := sha256.New()
		if _, err = io.Copy(sum, f); err != nil {
			return err
		}
		fmt.Fprintf(h, "%q %x\n", path[len(media):], sum.Sum(nil))
		return nil
	})
	return fmt.Sprintf("%x", h.Sum(nil)), err
}

func (l *lab) checkSelection() error {
	q := "SELECT count(*) FROM pg_database WHERE datdba='hc_owner'::regrole AND ((datname='" + l.databaseName() + "' AND datallowconn) OR " +
		"(datname='" + l.State.Inactive + "' AND NOT datallowconn));"
	if n, e := l.sql("postgres", q); e != nil || n != "2" || !privateTarget(l.media(), true) {
		return errRecovery
	}
	return nil
}

func (l *lab) recoverService(action string) error {
	phase := l.State.Phase
	if phase != "running" && phase != "maintenance" && phase != "cutover" {
		return errPending
	}
	if action == "maintenance" && phase != "cutover" {
		if err := l.checkpoint("maintenance"); err != nil {
			return err
		}
		if err := l.stopAPI(); err != nil {
			return err
		}
		return l.database()
	}
	if phase == "running" {
		return errors.New("run maintenance to stop the writer")
	}
	if phase == "cutover" && action != "resume-service" {
		return errors.New("complete the pending switch with resume-service")
	}
	l.Engine = l.engineDir(l.State.Version)
	l.Profile = l.State.Profile
	if err := l.checkProfile(); err != nil {
		return err
	}
	if err := l.checkCustomizations(); err != nil {
		return err
	}
	if err := l.verifyEngine(l.State.Version, l.Engine); err != nil {
		return err
	}
	if err := l.stopAPI(); err != nil {
		return err
	}
	if err := l.database(); err != nil {
		return err
	}
	if action != "resume-service" {
		if err := l.backup(); err != nil {
			return err
		}
		if action == "activate-recovery" {
			if l.State.Recovery != nil {
				return errors.New("a restored target is already active")
			}
			target, e := l.candidate()
			if e != nil {
				return e
			}
			l.State.Inactive = "negocio"
			l.State.Recovery = target
		} else {
			current := l.State.Recovery
			if current == nil || !privateTarget(l.path("device.secret"), false) {
				return invalidTarget
			}
			// Block new connections from the non-superuser roles before taking
			// the final hash. Only the private administrative pg_dump can connect.
			if _, e := l.sql("postgres", "ALTER DATABASE "+current.Name+" CONNECTION LIMIT 0;"); e != nil {
				return errRecovery
			}
			if n, e := l.sql("postgres", "SELECT count(*) FROM pg_stat_activity WHERE datname='"+current.Name+"';"); e != nil || n != "0" {
				return errors.New("close maintenance connections and retry")
			}
			hash, e := l.fingerprint(current.Name, l.media())
			if e != nil {
				return e
			}
			if hash != current.Baseline {
				return errors.New("restored data changed, preserve the target with resume-service")
			}
			l.State.Inactive = current.Name
			l.State.Recovery = nil
		}
	}
	if err := l.checkpoint("cutover"); err != nil {
		return err
	}
	if l.State.Inactive != "" {
		// Close the old database before accepting writes on the new one.
		if _, e := l.sql("postgres", "ALTER DATABASE "+l.State.Inactive+" ALLOW_CONNECTIONS false;"); e != nil {
			return errRecovery
		}
		if n, e := l.sql("postgres", "SELECT count(*) FROM pg_stat_activity WHERE datname='"+l.State.Inactive+"';"); e != nil || n != "0" {
			return errRecovery
		}
		if _, e := l.sql("postgres", "ALTER DATABASE "+l.databaseName()+" ALLOW_CONNECTIONS true CONNECTION LIMIT -1;"); e != nil {
			return errRecovery
		}
		if err := l.checkSelection(); err != nil {
			return err
		}
	}
	if err := l.startAPI(); err != nil {
		return err
	}
	if err := l.configureProfile(); err != nil {
		if l.stopAPI() != nil {
			return errRecovery
		}
		return err
	}
	l.Result.Checks["active_database"] = l.databaseName()
	return l.checkpoint("running")
}
