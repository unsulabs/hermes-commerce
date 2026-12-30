package main

import (
	"errors"
	"hermes-comercio/internal/bundle"
	"os"
	"path/filepath"
	"regexp"
)

// Removal is reversible. Keep the profile, transaction history, photos,
// installation-specific database roles and a backup. Never purge the agent.
func (l *lab) retire() error {
	if l.State.Phase == "retired" {
		return nil
	}
	if l.State.Phase != "retiring" {
		if exists(l.profile()) {
			if err := l.checkCustomizations(); err != nil {
				return err
			}
		}
		if err := l.checkpoint("retiring"); err != nil {
			return err
		}
	}
	if err := l.stopAPI(); err != nil {
		return err
	}
	if err := l.database(); err != nil {
		return err
	}
	rev := l.path("revoked.sha")
	if !exists(rev) {
		b, err := os.ReadFile(l.path(l.device() + ".secret"))
		if err != nil {
			return err
		}
		if err = bundle.WritePrivate(rev, []byte(bundle.Digest(b)), 0600); err != nil {
			return err
		}
	}
	hash, err := readRevocation(rev)
	if err != nil {
		return err
	}
	if _, err = l.sql(l.databaseName(), "UPDATE hc_devices SET revoked_at=coalesce(revoked_at,now()) WHERE token_hash='"+hash+"';"); err != nil {
		return err
	}
	if err = l.backup(); err != nil {
		return err
	}
	if err = l.stopDatabase(); err != nil {
		return err
	}
	for _, file := range []string{l.path(l.device() + ".secret"), filepath.Join(l.profile(), "comercio.json")} {
		if exists(file) {
			if err = os.Remove(file); err != nil {
				return err
			}
		}
	}
	plugin := filepath.Join(l.profile(), "plugins", "hermes-comercio")
	if exists(plugin) {
		if err = os.Rename(plugin, l.path("retired-plugin-"+secret(8))); err != nil {
			return err
		}
	}
	l.Result.Checks["access"] = "revoked"
	l.Result.Checks["data"] = "preserved"
	return l.checkpoint("retired")
}
func readRevocation(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil || !regexp.MustCompile("^[a-f0-9]{64}$").Match(b) {
		return "", errors.New("invalid removal record")
	}
	return string(b), nil
}

func (l *lab) renew() error {
	rev := l.path("revoked.sha")
	if !exists(rev) {
		return nil
	}
	old, err := readRevocation(rev)
	if err != nil {
		return err
	}
	token, err := l.credential(l.device())
	if err != nil {
		return err
	}
	next := bundle.Digest([]byte(token))
	if old == next {
		return errRecovery
	}
	// Restrict renewal to the same profile, actor and recovery generation.
	out, err := l.sql(l.databaseName(),
		"INSERT INTO hc_devices(token_hash,business_id,user_id,generation) "+
			"SELECT '"+next+"',d.business_id,d.user_id,d.generation FROM hc_devices d "+
			"JOIN hc_profiles p USING(business_id) JOIN businesses b ON b.id=d.business_id "+
			"WHERE d.token_hash='"+old+"' AND d.revoked_at IS NOT NULL AND p.instance='"+l.State.ID+"' "+
			"AND d.generation=b.recovery_generation AND b.recovery_state='ready' ON CONFLICT DO NOTHING; "+
			"SELECT count(*) FROM hc_devices WHERE token_hash='"+next+"' AND revoked_at IS NULL;")
	if err != nil || out != "1" {
		return errRecovery
	}
	return os.Remove(rev)
}
