package console

import (
	"os"
	"strings"
	"testing"
	"time"
)

// Verifies: REQ-CLI-013
func TestInteractive(t *testing.T) {
	terminal := func(*os.File) bool { return true }
	pipe := func(*os.File) bool { return false }
	env := func(values map[string]string) func(string) (string, bool) {
		return func(name string) (string, bool) { v, ok := values[name]; return v, ok }
	}
	for _, c := range []struct {
		name     string
		env      map[string]string
		terminal func(*os.File) bool
		want     bool
	}{
		{"a terminal", map[string]string{"TERM": "xterm"}, terminal, true},
		{"a pipe", map[string]string{"TERM": "xterm"}, pipe, false},
		{"NO_COLOR set empty", map[string]string{"NO_COLOR": ""}, terminal, false},
		{"NO_COLOR", map[string]string{"NO_COLOR": "1"}, terminal, false},
		{"CI", map[string]string{"CI": "true"}, terminal, false},
		{"TERM=dumb", map[string]string{"TERM": "dumb"}, terminal, false},
	} {
		if got := Interactive(os.Stdout, env(c.env), c.terminal); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	if Interactive(nil, env(nil), terminal) {
		t.Error("no file is a terminal")
	}
}

// A painted line says what the plain line says, and only lines of the log are
// painted.
//
// Verifies: REQ-CLI-013
func TestPaintKeepsTheWords(t *testing.T) {
	var out strings.Builder
	c := New(&out, nil, "depphunter: ", func() int { return 80 })
	lines := []string{
		"depphunter: analyzed /src: 3 files (3 parsed, 0 cached), 9 nodes, 4 edges in 12ms\n",
		"depphunter: warning: 1200 files not analyzed (--max-files)\n",
		"depphunter: skipped: 1 ignored directories\n",
		"depphunter: serving at http://127.0.0.1:4000/?token=x (Ctrl+C to stop)\n",
		"resolution report\n  go: 3 packages\n",
	}
	for _, line := range lines {
		c.Write([]byte(line))
	}
	plain := strings.Join(lines, "")
	got := out.String()
	for _, sequence := range []string{reset, bold, dim, underline, green, yellow, cyan} {
		got = strings.ReplaceAll(got, sequence, "")
	}
	got = strings.ReplaceAll(strings.ReplaceAll(got, "\x1b]8;;http://127.0.0.1:4000/?token=x\x1b\\", ""), "\x1b]8;;\x1b\\", "")
	if got != plain {
		t.Errorf("painting changed the words:\n got %q\nwant %q", got, plain)
	}
	if !strings.Contains(out.String(), yellow+"warning:") || !strings.Contains(out.String(), "\x1b]8;;http://127.0.0.1:4000/?token=x\x1b\\") {
		t.Errorf("the warning or the address is not dressed:\n%q", out.String())
	}
	if strings.Contains(out.String(), "\x1b[1m\x1b[36mresolution") {
		t.Error("the report, which is not a log line, was painted")
	}
}

// The status line is taken off the screen for a log line and put back after it, cut
// to the terminal's width, and gone once the tracking stops.
//
// Verifies: REQ-CLI-013
func TestStatusLineMakesWayForTheLog(t *testing.T) {
	var log, status strings.Builder
	c := New(&log, &status, "depphunter: ", func() int { return 20 })
	c.Show("reading 10 of 20000 files and more")
	if want := eraseLine + "reading 10 of 20000"; status.String() != want {
		t.Errorf("status %q, want %q", status.String(), want)
	}
	status.Reset()
	c.Write([]byte("depphunter: warning: x\n"))
	if want := eraseLine + eraseLine + "reading 10 of 20000"; status.String() != want {
		t.Errorf("around a log line the status wrote %q, want %q", status.String(), want)
	}
	status.Reset()
	c = New(&log, &status, "depphunter: ", func() int { return 80 })
	stop := c.Track(func() string { return "linking" })
	time.Sleep(3 * tick / 2)
	stop()
	stop() // twice is once
	if !strings.Contains(status.String(), "depphunter ") || !strings.Contains(status.String(), "linking") {
		t.Errorf("tracking wrote %q", status.String())
	}
	if !strings.HasSuffix(status.String(), eraseLine) || c.line != "" {
		t.Errorf("the status line is left on the screen: %q", status.String())
	}
	// Without a status line there is nothing to track.
	New(&log, nil, "depphunter: ", func() int { return 0 }).Track(func() string { return "" })()
}

// On one terminal, as the log and the status line share it: the status line is
// erased before a log line and drawn again after it, never over half a line, and not
// at all where the terminal is too narrow or its width unknown.
//
// Verifies: REQ-CLI-013
func TestStatusLineOnOneTerminal(t *testing.T) {
	var screen strings.Builder
	c := New(&screen, &screen, "depphunter: ", func() int { return 80 })
	c.Show("reading 1 of 2 files")
	c.Write([]byte("depphunter: warn"))
	c.Show("reading 2 of 2 files") // not over the half-written line
	c.Write([]byte("ing: x\n"))
	want := eraseLine + "reading 1 of 2 files" + eraseLine +
		bold + cyan + "depphunter:" + reset + " " + "warn" + "ing: x\n" + eraseLine + "reading 2 of 2 files"
	if screen.String() != want {
		t.Errorf("the terminal shows\n%q\nwant\n%q", screen.String(), want)
	}
	for _, width := range []int{0, 1, minWidth - 1} {
		var narrow strings.Builder
		n := New(&narrow, &narrow, "depphunter: ", func() int { return width })
		n.Show("reading 1 of 2 files")
		if narrow.Len() != 0 {
			t.Errorf("a status line was drawn %d columns wide: %q", width, narrow.String())
		}
	}
	// Without a status line, nothing is asked what to say.
	New(&screen, nil, "depphunter: ", func() int { return 80 }).Track(func() string {
		t.Error("asked for a status line there is nowhere to show")
		return ""
	})()
}

func TestCount(t *testing.T) {
	for n, want := range map[int64]string{7: "7", 1234: "1234", 12345: "12 345", 1234567: "1 234 567"} {
		if got := Count(n); got != want {
			t.Errorf("Count(%d) = %q, want %q", n, got, want)
		}
	}
}
