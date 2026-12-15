// Package guard keeps one run of depphunter within what the machine can hold: the
// soft memory limit the run keeps to (memory.go), the watch over the heap that stops
// an analysis nearing it (heap.go), and the warning for a root too broad to be one
// project (Broad). The budgets on files, directories, bytes, symbols and time are
// enforced where the work is done, in internal/scan and internal/analyze.
package guard

import (
	"errors"
	"fmt"
	"path/filepath"
)

// The causes an analysis is stopped early with. A run stopped by either returns what
// it had by then, marked partial, rather than an error.
var (
	// ErrTime is the analysis reaching its time limit (--max-time).
	ErrTime = errors.New("time limit reached")
	// ErrMemory is the heap reaching the share of the memory limit an analysis may
	// take (--max-memory).
	ErrMemory = errors.New("memory limit reached")
)

// Broad says why root is too broad to be one project - it is a home directory or the
// root of a file system - or "" when it is neither. home is the user's home
// directory, "" when unknown.
//
// Implements: REQ-CLI-012
func Broad(root, home string) string {
	root = filepath.Clean(root)
	if home != "" && sameDirectory(root, filepath.Clean(home)) {
		return "your home directory"
	}
	if filepath.Dir(root) == root {
		return "the root of a file system"
	}
	return ""
}

// sameDirectory compares two cleaned paths, the home directory's symbolic links
// resolved too: the root always arrives resolved (config.Load), and a home directory
// reached through a link (/home -> /srv/persist/home) should still be recognized.
func sameDirectory(a, b string) bool {
	if a == b {
		return true
	}
	if resolved, err := filepath.EvalSymlinks(b); err == nil {
		return a == resolved
	}
	return false
}

// Bytes writes a size for a person to read: 1.5 GiB, 512 MiB, 300 KiB, 12 bytes.
func Bytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d bytes", n)
	}
	value, suffix := float64(n), ""
	for _, s := range []string{"KiB", "MiB", "GiB", "TiB"} {
		value, suffix = value/unit, s
		if value < unit {
			break
		}
	}
	if value == float64(int64(value)) {
		return fmt.Sprintf("%d %s", int64(value), suffix)
	}
	return fmt.Sprintf("%.1f %s", value, suffix)
}
