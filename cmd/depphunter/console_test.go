package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// logged runs the command with arguments, standard output and standard error each
// captured through a pipe, and returns what was written to each. terminal says which
// of the two ("stdout", "stderr") pass for a terminal; the environment is the test's,
// with NO_COLOR, CI and TERM unset unless env sets them.
func logged(t *testing.T, terminal map[string]bool, env map[string]string, arguments ...string) (stdout, stderr string) {
	t.Helper()
	for _, name := range []string{"NO_COLOR", "CI", "TERM"} {
		t.Setenv(name, "") // restored afterwards
		os.Unsetenv(name)
	}
	for name, value := range env {
		t.Setenv(name, value)
	}
	// As main sets the log up; restored for the tests after.
	flags, prefix, writer := log.Flags(), log.Prefix(), log.Writer()
	log.SetFlags(0)
	log.SetPrefix("depphunter: ")
	defer func() {
		log.SetFlags(flags)
		log.SetPrefix(prefix)
		log.SetOutput(writer)
	}()
	capture := func() (*os.File, chan []byte) {
		read, write, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan []byte)
		go func() {
			out, _ := io.ReadAll(read)
			read.Close()
			done <- out
		}()
		return write, done
	}
	outWrite, outDone := capture()
	errWrite, errDone := capture()
	realOut, realErr, realTerminal := os.Stdout, os.Stderr, isTerminal
	os.Stdout, os.Stderr = outWrite, errWrite
	isTerminal = func(f *os.File) bool {
		return f == outWrite && terminal["stdout"] || f == errWrite && terminal["stderr"]
	}
	_, runErr := execute(t, arguments...)
	os.Stdout, os.Stderr, isTerminal = realOut, realErr, realTerminal
	outWrite.Close()
	errWrite.Close()
	stdout, stderr = string(<-outDone), string(<-errDone)
	if runErr != nil {
		t.Fatal(runErr)
	}
	return stdout, stderr
}

// The time an analysis took, the one thing two runs of it never agree on.
var took = regexp.MustCompile(`in [0-9.]+(ns|µs|ms|s|m[0-9.]+s)`)

// Control sequences: SGR colors, OSC 8 links, the status line's carriage return.
var control = regexp.MustCompile("\x1b\\[[0-9;]*[A-Za-z]|\x1b\\]8;;[^\x1b]*\x1b\\\\|\r")

func smallProject(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "main.go"),
		[]byte("package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println() }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DEPPHUNTER_CACHE", "false")
	return root
}

// A pipe, CI, NO_COLOR and TERM=dumb get the log exactly as it is written: the
// lines the log always wrote, byte for byte, on stdout and nothing on stderr. Only a
// terminal with none of them set gets colors, with the same words, and a status line
// on stderr where that is a terminal too, gone by the time the run ends.
//
// Verifies: REQ-CLI-009, REQ-CLI-013
func TestLogIsPlainUnlessATerminalAsksForColor(t *testing.T) {
	root := smallProject(t)
	out := filepath.Join(t.TempDir(), "g.json")
	arguments := []string{"--no-history", "--explain", "--export", "json", "-o", out, root}
	plainOut, plainErr := logged(t, nil, nil, arguments...)
	piped := took.ReplaceAllString(plainOut, "in T")
	// The summary as main has always worded it (internal/app analyze).
	summary := fmt.Sprintf("depphunter: analyzed %s: 1 files (1 parsed, 0 cached), 5 nodes, 1 edges in T\n", root)
	if !strings.HasPrefix(piped, summary) || control.MatchString(piped) || plainErr != "" {
		t.Fatalf("the piped log is not the plain log:\n%q\nstderr %q", piped, plainErr)
	}
	both := map[string]bool{"stdout": true, "stderr": true}
	for name, env := range map[string]map[string]string{
		"NO_COLOR empty":   {"NO_COLOR": ""},
		"NO_COLOR=1":       {"NO_COLOR": "1"},
		"CI":               {"CI": "true"},
		"TERM=dumb":        {"TERM": "dumb"},
		"TERM=dumb and CI": {"TERM": "dumb", "CI": "1"},
	} {
		gotOut, gotErr := logged(t, both, env, arguments...)
		if got := took.ReplaceAllString(gotOut, "in T"); got != piped || gotErr != "" {
			t.Errorf("%s on a terminal changed the log:\n got %q\nwant %q\nstderr %q", name, got, piped, gotErr)
		}
	}
	// Standard output piped and standard error a terminal: still the plain log, and
	// no status line.
	if gotOut, gotErr := logged(t, map[string]bool{"stderr": true}, map[string]string{"TERM": "xterm"}, arguments...); took.ReplaceAllString(gotOut, "in T") != piped || gotErr != "" {
		t.Errorf("a piped stdout beside a terminal stderr changed: %q, stderr %q", gotOut, gotErr)
	}
	coloredOut, coloredErr := logged(t, both, map[string]string{"TERM": "xterm-256color"}, arguments...)
	colored := took.ReplaceAllString(coloredOut, "in T")
	if !strings.Contains(colored, "\x1b[") {
		t.Errorf("a terminal got no color:\n%q", colored)
	}
	if words := control.ReplaceAllString(colored, ""); words != piped {
		t.Errorf("color changed the words:\n got %q\nwant %q", words, piped)
	}
	// The run is too short to be sure of a frame of the status line, but whatever was
	// drawn was taken off again.
	if coloredErr != "" && !strings.HasSuffix(coloredErr, "\r\x1b[2K") {
		t.Errorf("the status line was left on the screen: %q", coloredErr)
	}
}

// An export written to standard output takes the log to standard error, and neither
// gets anything but what it always had, terminal or not.
//
// Verifies: REQ-CLI-010, REQ-CLI-013
func TestExportToStdoutStaysPlainOnATerminal(t *testing.T) {
	root := smallProject(t)
	out, errs := logged(t, map[string]bool{"stdout": true, "stderr": true}, map[string]string{"TERM": "xterm-256color"}, "--no-history", "--export", "json", root)
	if control.MatchString(out) || control.MatchString(errs) {
		t.Fatalf("control sequences in the export or its log:\n%q\n%q", out, errs)
	}
	var g struct{ Nodes []struct{ ID string } }
	if err := json.Unmarshal([]byte(out), &g); err != nil || len(g.Nodes) == 0 {
		t.Fatalf("stdout is not the export alone: %v\n%s", err, out)
	}
	if want := fmt.Sprintf("depphunter: analyzed %s: 1 files (1 parsed, 0 cached), 5 nodes, 1 edges in T\n", root); took.ReplaceAllString(errs, "in T") != want {
		t.Errorf("the log on stderr is %q, want %q", errs, want)
	}
}
