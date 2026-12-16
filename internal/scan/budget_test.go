package scan

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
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
	writeTree(t, root, map[string]string{"w/v/u.go": "package v\n", "z.go": "package a\n"})
	if out, err := exec.Command("git", "-C", root, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	for _, c := range []struct {
		options Options
		files   []string
		limits  []string
	}{
		// z.go sorts after w/v/u.go by path, and before it by depth.
		{Options{MaxFiles: 3}, []string{"a.go", "b.go", "z.go"}, []string{"files"}},
		{Options{MaxDirectories: 1}, []string{"a.go", "b.go", "x/c.go", "x/d.go", "z.go"}, []string{"directories"}},
		{Options{}, []string{"a.go", "b.go", "w/v/u.go", "x/c.go", "x/d.go", "x/y/e.go", "x/y/f.go", "z.go"}, nil},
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

// A scan stopped part way keeps every file it listed: the ones it did not measure
// carry the size they were listed with, and are counted as unmeasured. A map of the
// files that were walked is worth more than an empty one.
//
// Verifies: REQ-LANG-036
func TestMeasureStoppedKeepsTheListedFiles(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, tiered)
	r, err := Run(context.Background(), root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range r.Files {
		f.measured, f.LOC = false, 0
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if n := measureAll(ctx, r.Files, 0); n != len(tiered) {
		t.Errorf("%d unmeasured, want %d", n, len(tiered))
	}
	for _, f := range r.Files {
		if f.Size == 0 {
			t.Errorf("%s kept without the size it was listed with", f.Path)
		}
	}
}

// Reaching the directory budget stops only new directories from being entered: the
// ones already counted are read, and their files taken, all the same.
//
// Verifies: REQ-LANG-035
func TestDirectoryBudgetReadsWhatItCounted(t *testing.T) {
	root := t.TempDir()
	files := map[string]string{"z.go": "package z\n"}
	for _, d := range []string{"a", "b", "c", "d", "e"} {
		files[d+"/f.go"] = "package " + d + "\n"
		files[d+"/s/g.go"] = "package s\n"
	}
	writeTree(t, root, files)
	r, err := Run(context.Background(), root, Options{MaxDirectories: 5})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"a/f.go", "b/f.go", "c/f.go", "d/f.go", "e/f.go", "z.go"}
	if got := paths(r.Files); !reflect.DeepEqual(got, want) {
		t.Errorf("files %v, want %v", got, want)
	}
	if want := map[string]int{"a": 1, "b": 1, "c": 1, "d": 1, "e": 1}; !reflect.DeepEqual(r.OmittedDirectories, want) {
		t.Errorf("omitted directories %v, want %v", r.OmittedDirectories, want)
	}
}

// The byte budget is a ceiling, not a limit to stay under: files that add up to it
// exactly are all taken.
//
// Verifies: REQ-LANG-035
func TestByteBudgetTakesWhatAddsUpToIt(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a.txt": "0123456789", "b.txt": "0123456789", "c.txt": "0123456789"})
	r, err := Run(context.Background(), root, Options{MaxBytes: 30})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Files) != 3 || len(r.Limits) != 0 {
		t.Errorf("files %v, limits %v: want all three and no limit", paths(r.Files), r.Limits)
	}
}

// A home directory reached through a symbolic link is still recognized: the root
// arrives resolved, the home directory need not.
//
// Verifies: REQ-LANG-034
func TestHomeBehindALink(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"me/src/a.go": "package a\n", "me/.npm/x.js": "x\n"})
	link := filepath.Join(t.TempDir(), "home")
	if err := os.Symlink(filepath.Join(root, "me"), link); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	resolved, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	r, err := Run(context.Background(), resolved, Options{Home: link})
	if err != nil {
		t.Fatal(err)
	}
	if got := paths(r.Files); !reflect.DeepEqual(got, []string{"me/src/a.go"}) {
		t.Errorf("files %v, want [me/src/a.go]", got)
	}
}

// onDevice makes every directory named name, and what is in it, a file system of
// its own for the length of the test.
func onDevice(t *testing.T, name string) {
	t.Helper()
	real := deviceOf
	t.Cleanup(func() { deviceOf = real })
	deviceOf = func(info fs.FileInfo) (uint64, bool) {
		id, ok := real(info)
		if info.Name() == name || strings.Contains(info.Name(), "mounted") {
			return id + 1, ok
		}
		return id, ok
	}
}

// A directory on another file system is not entered: /proc under /, a network share
// in a home directory.
//
// Verifies: REQ-LANG-034
func TestWalkStaysOnTheRootsFileSystem(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a.go": "package a\n", "share/b.go": "package b\n"})
	if _, ok := device(mustStat(t, root)); !ok {
		t.Skip("file systems cannot be told apart here")
	}
	onDevice(t, "share")
	r, err := Run(context.Background(), root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got := paths(r.Files); !reflect.DeepEqual(got, []string{"a.go"}) || r.Skipped.Mounts != 1 {
		t.Errorf("files %v, skipped %+v: want a.go alone and one other file system", got, r.Skipped)
	}
}

func mustStat(t *testing.T, p string) fs.FileInfo {
	t.Helper()
	info, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

// git's listing is held to the walk's rules: what a home directory keeps and other
// file systems. The built-in ignore list is not: under git, .gitignore says what is
// generated, so an untracked node_modules nothing ignores is listed, and a tracked
// vendor/ is kept.
//
// Verifies: REQ-LANG-034
func TestGitListingKeepsTheWalksRules(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"src/a.go":             "package a\n",
		"vendor/v/v.go":        "package v\n",
		".npm/_cacache/index":  "{}\n",
		"node_modules/x/i.js":  "x\n",
		".local/share/y.py":    "y = 1\n",
		"src/mounted-file.go":  "package a\n",
		"go/pkg/mod/m@v1/m.go": "package m\n",
		"go/src/mine/mine.go":  "package mine\n",
	})
	git := func(arguments ...string) {
		t.Helper()
		base := []string{"-C", root, "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"}
		if out, err := exec.Command("git", append(base, arguments...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", arguments, err, out)
		}
	}
	git("init", "-q")
	git("add", "src/a.go", "vendor")
	git("commit", "-q", "-m", "x")
	if _, ok := device(mustStat(t, root)); ok {
		onDevice(t, "")
	}
	resolved, _ := filepath.EvalSymlinks(root)
	r, err := Run(context.Background(), resolved, Options{Home: resolved})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"go/src/mine/mine.go", "node_modules/x/i.js", "src/a.go", "vendor/v/v.go"}
	if _, ok := device(mustStat(t, root)); !ok {
		want = []string{"go/src/mine/mine.go", "node_modules/x/i.js", "src/a.go", "src/mounted-file.go", "vendor/v/v.go"}
	}
	if got := paths(r.Files); !reflect.DeepEqual(got, want) {
		t.Errorf("files %v, want %v", got, want)
	}
	// .npm, .local and go/pkg.
	if r.Skipped.Ignored != 3 {
		t.Errorf("skipped %+v, want 3 ignored directories", r.Skipped)
	}
}

// git's listing is read as it is written and cut at gitListingFactor times the file
// budget, so a home directory under git is never held whole.
//
// Verifies: REQ-LANG-035
func TestGitListingIsCut(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	root := t.TempDir()
	files := map[string]string{}
	for i := range 20 {
		files[fmt.Sprintf("f%02d.txt", i)] = "x\n"
	}
	writeTree(t, root, files)
	if out, err := exec.Command("git", "-C", root, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	r, err := Run(context.Background(), root, Options{MaxFiles: 2})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(r.Limits, "listing") || r.Listed != 2*gitListingFactor || len(r.Files) != 2 {
		t.Errorf("limits %v, listed %d, %d files: want the listing cut at %d and 2 files", r.Limits, r.Listed, len(r.Files), 2*gitListingFactor)
	}
}

// A new, untracked file in a package that happens to be named build/, bin/ or
// target/ is source: under git, only .gitignore says otherwise.
//
// Verifies: REQ-LANG-017, REQ-LANG-034
func TestGitListsUntrackedSourceInBuiltInNames(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"internal/build/a.go": "package build\n", "cmd/bin/x.go": "package main\n",
		"internal/build/b.go": "package build\n", "cmd/bin/y.go": "package main\n",
		"internal/target/new.go": "package target\n", "out/gen.go": "package out\n",
		".gitignore": "out/\n",
	})
	git := func(arguments ...string) {
		t.Helper()
		base := []string{"-C", root, "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"}
		if out, err := exec.Command("git", append(base, arguments...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", arguments, err, out)
		}
	}
	git("init", "-q")
	git("add", "internal/build/a.go", "cmd/bin/x.go")
	git("commit", "-q", "-m", "x")
	r, err := Run(context.Background(), root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{".gitignore", "cmd/bin/x.go", "cmd/bin/y.go", "internal/build/a.go", "internal/build/b.go", "internal/target/new.go"}
	if got := paths(r.Files); !reflect.DeepEqual(got, want) {
		t.Errorf("files %v, want %v", got, want)
	}
}

// Only the untracked listing is cut: the index is read whole, so the budgets still
// choose the shallowest tracked files however many there are.
//
// Verifies: REQ-LANG-035
func TestGitCutsOnlyTheUntrackedListing(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	root := t.TempDir()
	files := map[string]string{"z.go": "package z\n"}
	for i := range 20 {
		files[fmt.Sprintf("a/f%02d.go", i)] = "package a\n"
	}
	writeTree(t, root, files)
	for _, arguments := range [][]string{{"init", "-q"}, {"add", "."}} {
		if out, err := exec.Command("git", append([]string{"-C", root}, arguments...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", arguments, err, out)
		}
	}
	r, err := Run(context.Background(), root, Options{MaxFiles: 2})
	if err != nil {
		t.Fatal(err)
	}
	// In git's path order z.go comes last, past the cut a cut of the index would make.
	if got := paths(r.Files); !reflect.DeepEqual(got, []string{"a/f00.go", "z.go"}) || slices.Contains(r.Limits, "listing") {
		t.Errorf("files %v, limits %v: want z.go first by depth and no listing cut", got, r.Limits)
	}
}

// git is told to leave the home directory's list out itself, as pathspecs, so that it
// does not list millions of cached files only for them to be thrown away here.
//
// Verifies: REQ-LANG-034
func TestGitIsToldWhatTheHomeDirectoryKeeps(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a.go": "package a\n"})
	real := listGit
	t.Cleanup(func() { listGit = real })
	var asked [][]string
	listGit = func(ctx context.Context, root string, arguments []string, each func(string) bool) error {
		asked = append(asked, arguments)
		return nil
	}
	if _, err := Run(context.Background(), root, Options{Home: root}); err != nil {
		t.Fatal(err)
	}
	if len(asked) != 2 {
		t.Fatalf("git asked %d times, want the index and the untracked files", len(asked))
	}
	for _, arguments := range asked {
		if !slices.Contains(arguments, ":(exclude,literal).npm") || !slices.Contains(arguments, ":(exclude,literal)go/pkg") {
			t.Errorf("git asked %v, without the home directory's list", arguments)
		}
	}
}

// Every file carries when it was last written, measured or only listed: with its
// size, that is how a --watch re-analysis tells an edit.
//
// Verifies: REQ-LANG-036
func TestFilesCarryTheirModificationTime(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, tiered)
	r, err := Run(context.Background(), root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range r.Files {
		info, err := os.Stat(f.AbsolutePath)
		if err != nil || !f.Modified.Equal(info.ModTime()) {
			t.Errorf("%s: modified %v, want %v", f.Path, f.Modified, info.ModTime())
		}
	}
}
