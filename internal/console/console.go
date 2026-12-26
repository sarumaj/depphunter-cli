// Package console makes depphunter's log easier to read on an interactive terminal:
// one status line that redraws itself while the analysis runs, and the log lines in
// a few colors - the prefix, a warning, the analysis done, the address to open.
//
// Everything else gets the log exactly as it is written: a pipe, a file, CI, the VS
// Code extension (which reads it through a pipe), NO_COLOR, TERM=dumb, and an export
// written to standard output. Interactive says which it is; a caller that gets false
// leaves the log alone and does not make a Console at all, so that what is written
// there is byte for byte what it always was.
//
// Implements: REQ-CLI-013
package console

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/term"
)

// Interactive reports whether the log written to out may be dressed up for a person
// reading it: out is a terminal, and neither NO_COLOR (with any value, even empty),
// TERM=dumb nor CI asks for plain text. lookup is os.LookupEnv; isTerminal tells a
// terminal from anything else (IsTerminal).
func Interactive(out *os.File, lookup func(string) (string, bool), isTerminal func(*os.File) bool) bool {
	if _, set := lookup("NO_COLOR"); set {
		return false
	}
	if _, set := lookup("CI"); set {
		return false
	}
	if t, _ := lookup("TERM"); t == "dumb" {
		return false
	}
	return out != nil && isTerminal(out)
}

// IsTerminal reports whether f is a terminal that takes escape sequences: on Windows
// that is a console once its escape handling is on (enableColor).
func IsTerminal(f *os.File) bool { return term.IsTerminal(int(f.Fd())) && enableColor(f) }

// The status line is redrawn this often, and a spinner frame is shown for each.
const tick = 100 * time.Millisecond

var spinner = []rune("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏")

// The narrowest terminal a status line is drawn in, in columns. Every rune of one is a
// column wide: the spinner, digits, thin spaces and words.
const minWidth = 20

// SGR sequences: the only control codes written besides the status line's carriage
// return and erase, and the hyperlink around the address.
const (
	reset     = "\x1b[0m"
	bold      = "\x1b[1m"
	dim       = "\x1b[2m"
	underline = "\x1b[4m"
	green     = "\x1b[32m"
	yellow    = "\x1b[33m"
	cyan      = "\x1b[36m"
	eraseLine = "\r\x1b[2K"
)

// Console is the log's writer on an interactive terminal (log.SetOutput) and the
// status line beside it. The status line goes to status, which may be nil: then
// there is none, and the log is still colored.
type Console struct {
	mu     sync.Mutex
	log    io.Writer
	status io.Writer
	width  func() int // the terminal's width in columns, 0 unknown
	prefix string     // the log's prefix, painted (log.Prefix)
	line   string     // the status line on screen, "" for none
	want   string     // the status line asked for, shown whenever the log allows
	open   bool       // a log line is part written: no status line until it ends
}

// New writes the log to log and the status line to status (nil for none). prefix is
// the log's own prefix ("depphunter: "). width reports the status terminal's width,
// so a line never wraps, which would leave a carriage return unable to take it back.
func New(log, status io.Writer, prefix string, width func() int) *Console {
	return &Console{log: log, status: status, prefix: prefix, width: width}
}

// Width is the width of the terminal f, or 0.
func Width(f *os.File) func() int {
	return func() int {
		w, _, err := term.GetSize(int(f.Fd()))
		if err != nil {
			return 0
		}
		return w
	}
}

// Write writes one log line (or a report, from explain) to the log, painted: the
// status line is taken off the screen first and put back after.
//
// A write that ends partway through a line leaves the status line off the screen
// until a later write ends that line: drawn after half a line, it would erase it.
// The log package writes whole lines; the resolution report may not.
func (c *Console) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.erase()
	text := string(p)
	if c.open {
		// The rest of a line begun by an earlier write: passed on as it is, since the
		// prefix it would be painted by was in that write.
		rest, after, ended := strings.Cut(text, "\n")
		if _, err := io.WriteString(c.log, rest); err != nil {
			return len(p), err
		}
		if !ended {
			return len(p), nil
		}
		io.WriteString(c.log, "\n")
		text = after
	}
	_, err := io.WriteString(c.log, c.paint(text))
	c.open = text != "" && !strings.HasSuffix(text, "\n")
	if !c.open {
		c.draw(c.want)
	}
	return len(p), err
}

// paint colors the lines of s that start with the log's prefix; any other text,
// such as the resolution report, passes as it is.
func (c *Console) paint(s string) string {
	var b strings.Builder
	for _, line := range strings.SplitAfter(s, "\n") {
		body, ok := strings.CutPrefix(line, c.prefix)
		if !ok {
			b.WriteString(line)
			continue
		}
		newline := strings.HasSuffix(body, "\n")
		body = strings.TrimSuffix(body, "\n")
		b.WriteString(bold + cyan + strings.TrimRight(c.prefix, " ") + reset + c.prefix[len(strings.TrimRight(c.prefix, " ")):])
		b.WriteString(paintBody(body))
		if newline {
			b.WriteByte('\n')
		}
	}
	return b.String()
}

// paintBody colors what a log line says, its words unchanged.
func paintBody(body string) string {
	for _, word := range []string{"warning:", "cache not saved:"} {
		if rest, ok := strings.CutPrefix(body, word); ok {
			return bold + yellow + word + reset + yellow + rest + reset
		}
	}
	if rest, ok := strings.CutPrefix(body, "analyzed "); ok {
		return bold + green + "analyzed" + reset + " " + rest
	}
	if rest, ok := strings.CutPrefix(body, "skipped: "); ok {
		return dim + "skipped: " + rest + reset
	}
	if rest, ok := strings.CutPrefix(body, "serving at "); ok {
		address, after, _ := strings.Cut(rest, " ")
		// OSC 8: the address is a link the terminal opens, where it knows how; the
		// others show the underlined text.
		link := "\x1b]8;;" + address + "\x1b\\" + underline + address + reset + "\x1b]8;;\x1b\\"
		if after != "" {
			after = " " + after
		}
		return "serving at " + link + after
	}
	return body
}

// Show puts line on the status line, in place of what was there.
func (c *Console) Show(line string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.status == nil {
		return
	}
	c.want = line
	if !c.open {
		c.draw(line) // over the line shown: draw erases it first
	}
}

// erase takes the status line off the screen; the caller holds mu.
func (c *Console) erase() {
	if c.line == "" || c.status == nil {
		return
	}
	io.WriteString(c.status, eraseLine)
	c.line = ""
}

// draw writes line as the status line, cut to the terminal's width; the caller
// holds mu.
func (c *Console) draw(line string) {
	if c.status == nil || line == "" {
		return
	}
	// A line that wraps cannot be taken back with a carriage return: where the width
	// is unknown or too narrow for anything worth reading, there is no status line.
	w := c.width()
	if w < minWidth {
		return
	}
	if utf8.RuneCountInString(line) > w-1 {
		line = string([]rune(line)[:w-1])
	}
	io.WriteString(c.status, eraseLine+line)
	c.line = line
}

// Track shows what describe says on the status line, with a spinner and the time
// since it started, ten times a second until the returned stop is called, which
// takes the line off the screen. Without a status line it does nothing.
func (c *Console) Track(describe func() string) (stop func()) {
	if c.status == nil {
		return func() {}
	}
	done := make(chan struct{})
	finished := make(chan struct{})
	started := time.Now()
	go func() {
		defer close(finished)
		ticker := time.NewTicker(tick)
		defer ticker.Stop()
		for frame := 0; ; frame++ {
			elapsed := time.Since(started)
			// Plain text: cut to the terminal's width by its runes, which a color code
			// in the middle would throw out.
			c.Show(fmt.Sprintf("%s %c %s  %d:%02d", strings.TrimRight(c.prefix, ": "),
				spinner[frame%len(spinner)], describe(), int(elapsed.Minutes()), int(elapsed.Seconds())%60))
			select {
			case <-done:
				return
			case <-ticker.C:
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(done)
			<-finished
			c.mu.Lock()
			c.want = ""
			c.erase()
			c.mu.Unlock()
		})
	}
}

// Count writes n with a thin space between thousands, as a status line reads best.
func Count(n int64) string {
	s := fmt.Sprint(n)
	if len(s) <= 4 {
		return s
	}
	var b bytes.Buffer
	for i, r := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteRune(' ')
		}
		b.WriteRune(r)
	}
	return b.String()
}
