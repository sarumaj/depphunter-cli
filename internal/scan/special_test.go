//go:build unix

package scan

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
)

// A walk follows no symbolic link - not a loop back up the tree, not one out to / -
// and opens nothing but directories and regular files: a named pipe would block the
// read, and a socket cannot be read at all.
//
// Verifies: REQ-LANG-034
func TestWalkSkipsLinksAndSpecialFiles(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"src/a.go": "package a\n"})
	for name, target := range map[string]string{"src/loop": "..", "out": "/", "self": root, "link.go": "src/a.go"} {
		if err := os.Symlink(target, filepath.Join(root, filepath.FromSlash(name))); err != nil {
			t.Skip("symlinks unavailable:", err)
		}
	}
	special := 0
	if err := syscall.Mkfifo(filepath.Join(root, "pipe.go"), 0o644); err == nil {
		special++
	}
	// A socket's path is short in a temporary directory of its own.
	if l, err := net.Listen("unix", filepath.Join(root, "s")); err == nil {
		defer l.Close()
		special++
	}

	r, err := Run(context.Background(), root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got := paths(r.Files); !reflect.DeepEqual(got, []string{"src/a.go"}) {
		t.Errorf("files %v, want [src/a.go]", got)
	}
	if r.Skipped.Links != 4 || r.Skipped.Special != special {
		t.Errorf("skipped %+v, want 4 links and %d special files", r.Skipped, special)
	}
}
