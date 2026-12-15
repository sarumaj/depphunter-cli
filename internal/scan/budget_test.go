package scan

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

// writeTree writes each path with content, creating its directories.
func writeTree(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for p, content := range files {
		absolute := filepath.Join(root, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(absolute), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(absolute, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// paths are the files' paths, in their order.
func paths(files []*File) []string {
	var out []string
	for _, f := range files {
		out = append(out, f.Path)
	}
	return out
}

// tiered is a tree three levels deep, two files a level, so that which files a
// budget keeps says whether the walk went breadth first.
var tiered = map[string]string{
	"a.go": "package a\n", "b.go": "package a\n",
	"x/c.go": "package x\n", "x/d.go": "package x\n",
	"x/y/e.go": "package y\n", "x/y/f.go": "package y\n",
}

// A budget on files keeps the shallowest ones and counts the rest where they are,
// on the nearest directory the map holds.
//
// Verifies: REQ-LANG-035, REQ-LANG-036
func TestWalkFileBudgetKeepsTheTop(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, tiered)
	r, err := Run(context.Background(), root, Options{MaxFiles: 3})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := paths(r.Files), []string{"a.go", "b.go", "x/c.go"}; !reflect.DeepEqual(got, want) {
		t.Errorf("files %v, want %v", got, want)
	}
	if want := map[string]int{"x": 1}; !reflect.DeepEqual(r.Omitted, want) {
		t.Errorf("omitted %v, want %v", r.Omitted, want)
	}
	// x/y was queued but never entered: its files are not counted, it is.
	if want := map[string]int{"x": 1}; !reflect.DeepEqual(r.OmittedDirectories, want) {
		t.Errorf("omitted directories %v, want %v", r.OmittedDirectories, want)
	}
	if !reflect.DeepEqual(r.Limits, []string{"files"}) {
		t.Errorf("limits %v, want [files]", r.Limits)
	}
}

// Verifies: REQ-LANG-035
func TestWalkDirectoryBudget(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, tiered)
	r, err := Run(context.Background(), root, Options{MaxDirectories: 1})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := paths(r.Files), []string{"a.go", "b.go", "x/c.go", "x/d.go"}; !reflect.DeepEqual(got, want) {
		t.Errorf("files %v, want %v", got, want)
	}
	if want := map[string]int{"x": 1}; !reflect.DeepEqual(r.OmittedDirectories, want) {
		t.Errorf("omitted directories %v, want %v", r.OmittedDirectories, want)
	}
	if !reflect.DeepEqual(r.Limits, []string{"directories"}) {
		t.Errorf("limits %v, want [directories]", r.Limits)
	}
}

// The byte budget counts what is to be read: a file over --max-file-size is listed
// without being read, and costs nothing.
//
// Verifies: REQ-LANG-035
func TestWalkByteBudget(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"a.txt":     "0123456789",
		"b.bin":     string(make([]byte, 100)), // over MaxFileSize: never read
		"c.txt":     "0123456789",
		"sub/d.txt": "0123456789",
	})
	r, err := Run(context.Background(), root, Options{MaxFileSize: 50, MaxBytes: 25})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := paths(r.Files), []string{"a.txt", "b.bin", "c.txt"}; !reflect.DeepEqual(got, want) {
		t.Errorf("files %v, want %v", got, want)
	}
	if !reflect.DeepEqual(r.Limits, []string{"bytes"}) {
		t.Errorf("limits %v, want [bytes]", r.Limits)
	}
	if r.Omitted["."] != 1 {
		t.Errorf("omitted %v, want sub/d.txt counted on the root", r.Omitted)
	}
}

// git's listing is cut the same way: the shallowest files first, the directories
// counted as the files taken bring them in.
//
// Verifies: REQ-LANG-035
func TestGitBudgets(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	root := t.TempDir()
	writeTree(t, root, tiered)
	if out, err := exec.Command("git", "-C", root, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	for _, c := range []struct {
		options Options
		files   []string
		limits  []string
	}{
		{Options{MaxFiles: 3}, []string{"a.go", "b.go", "x/c.go"}, []string{"files"}},
		{Options{MaxDirectories: 1}, []string{"a.go", "b.go", "x/c.go", "x/d.go"}, []string{"directories"}},
		{Options{}, []string{"a.go", "b.go", "x/c.go", "x/d.go", "x/y/e.go", "x/y/f.go"}, nil},
	} {
		r, err := Run(context.Background(), root, c.options)
		if err != nil {
			t.Fatal(err)
		}
		if got := paths(r.Files); !reflect.DeepEqual(got, c.files) {
			t.Errorf("%+v: files %v, want %v", c.options, got, c.files)
		}
		if !reflect.DeepEqual(r.Limits, c.limits) {
			t.Errorf("%+v: limits %v, want %v", c.options, r.Limits, c.limits)
		}
	}
}

// What a home directory holds besides a project's own code is no project's: a walk
// that reaches the home directory skips its package caches and toolchains, and the
// same names elsewhere are kept.
//
// Verifies: REQ-LANG-034
func TestWalkSkipsWhatAHomeDirectoryKeeps(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"home/me/src/app/main.go":                        "package main\n",
		"home/me/.local/share/app/x.py":                  "x = 1\n",
		"home/me/.npm/_cacache/index":                    "{}\n",
		"home/me/go/pkg/mod/github.com/a/b@v1/b.go":      "package b\n",
		"home/me/go/src/mine/mine.go":                    "package mine\n",
		"home/me/.cargo/registry/src/x/lib.rs":           "fn x() {}\n",
		"home/me/src/app/.cargo/config.toml":             "[build]\n",
		"home/me/src/app/Library/Sources/lib.swift":      "let x = 1\n",
		"home/me/src/app/node_modules/left-pad/index.js": "module.exports = 1\n",
	})
	r, err := Run(context.Background(), root, Options{Home: filepath.Join(root, "home", "me")})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"home/me/go/src/mine/mine.go",
		"home/me/src/app/.cargo/config.toml",
		"home/me/src/app/Library/Sources/lib.swift",
		"home/me/src/app/main.go",
	}
	if got := paths(r.Files); !reflect.DeepEqual(got, want) {
		t.Errorf("files %v, want %v", got, want)
	}
	// .local, .npm, go/pkg, .cargo and node_modules.
	if r.Skipped.Ignored != 5 {
		t.Errorf("skipped %+v, want 5 ignored directories", r.Skipped)
	}
}

// An exclude glob that names a directory keeps the walk out of it, rather than
// listing everything below to throw it away.
//
// Verifies: REQ-LANG-019
func TestWalkDoesNotEnterExcludedDirectories(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a.go": "package a\n", "big/x/b.go": "package b\n", "big/c.go": "package b\n"})
	r, err := Run(context.Background(), root, Options{Exclude: []string{"big"}, MaxDirectories: 1})
	if err != nil {
		t.Fatal(err)
	}
	if got := paths(r.Files); !reflect.DeepEqual(got, []string{"a.go"}) {
		t.Errorf("files %v, want [a.go]", got)
	}
	if len(r.Limits) != 0 {
		t.Errorf("limits %v: an excluded directory counted against the budget", r.Limits)
	}
}

// A scan stopped part way returns what it measured and counts the rest as omitted:
// no file on the result is missing its measurements.
//
// Verifies: REQ-LANG-036
func TestMeasureStoppedKeepsOnlyMeasuredFiles(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, tiered)
	r, err := Run(context.Background(), root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range r.Files {
		f.measured = false
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	b := &budget{result: &Result{Omitted: map[string]int{}}}
	b.list("x/y")
	if kept := measureAll(ctx, r.Files, 0, b); len(kept) != 0 {
		t.Errorf("kept %v unmeasured", paths(kept))
	}
	if want := map[string]int{".": 2, "x": 2, "x/y": 2}; !reflect.DeepEqual(b.result.Omitted, want) {
		t.Errorf("omitted %v, want %v", b.result.Omitted, want)
	}
}
