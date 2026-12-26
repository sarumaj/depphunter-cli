package app

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sarumaj/depphunter-cli/internal/analyze"
	"github.com/sarumaj/depphunter-cli/internal/config"
	"github.com/sarumaj/depphunter-cli/internal/graph"
	"github.com/sarumaj/depphunter-cli/internal/lang"
	"github.com/sarumaj/depphunter-cli/internal/lang/golang"
	"github.com/sarumaj/depphunter-cli/internal/server"
	"github.com/sarumaj/depphunter-cli/web"
)

// mapOf is a graph of the files paths, missing what is said: files left out,
// directories not entered and files not read, stopped as said ("" for not stopped,
// and nothing missing for a whole graph).
func mapOf(paths []string, stopped string, left, directories, unread int) *graph.Graph {
	g := &graph.Graph{}
	for _, p := range paths {
		g.Nodes = append(g.Nodes, &graph.Node{ID: graph.FileID(p), Kind: graph.KindFile, Path: p})
	}
	if stopped != "" || left+directories+unread > 0 {
		g.Partial = &graph.PartialAnalysis{Warnings: []string{"w"}, Files: left, Directories: directories, Unread: unread, Stopped: stopped}
	}
	return g
}

// Verifies: REQ-LANG-036
func TestNotBetter(t *testing.T) {
	ten := []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j"}
	more := append(append([]string{}, ten...), "k", "l")
	for _, c := range []struct {
		name        string
		shown, next *graph.Graph
		keep        bool
	}{
		{"a whole map replaces anything", mapOf(ten, "time", 0, 0, 5), mapOf(ten, "", 0, 0, 0), false},
		{"a stop does not replace a whole map of the same files", mapOf(ten, "", 0, 0, 0), mapOf(ten, "memory", 0, 0, 1), true},
		{"a stop replaces a stopped map it covers as much as", mapOf(ten, "memory", 0, 0, 5), mapOf(ten, "memory", 0, 0, 5), false},
		{"a stop does not replace a stopped map it covers less than", mapOf(ten, "memory", 0, 0, 5), mapOf(ten, "time", 0, 0, 6), true},
		// The project grew: more is missing in all, yet the share read is no worse - and
		// a map without the new files is stale whatever it covers.
		{"a stop replaces a map without the files added since", mapOf(ten, "memory", 0, 0, 5), mapOf(more, "memory", 0, 0, 9), false},
		{"a stop replaces a whole map without the files added since", mapOf(ten, "", 0, 0, 0), mapOf(more, "memory", 0, 0, 9), false},
		{"a stop replaces a map with files deleted since", mapOf(more, "memory", 0, 0, 2), mapOf(ten, "memory", 0, 0, 5), false},
		{"a file missing from a stop that missed directories is no change", mapOf(more, "memory", 0, 0, 2), mapOf(ten, "memory", 0, 1, 5), true},
		{"the budgets' own cut replaces anything", mapOf(ten, "", 0, 0, 0), mapOf(ten, "", 1000, 0, 0), false},
		// The files a budget left out count against what was read: 10 of 20 on the
		// map shown, 6 of 10 on the next.
		{"a stop replaces a map that read a smaller share once left-out files count", mapOf(ten, "memory", 10, 0, 0), mapOf(ten, "memory", 0, 0, 4), false},
	} {
		if got := notBetter(c.shown, c.next, nil, nil, false) != ""; got != c.keep {
			t.Errorf("%s: kept %v, want %v", c.name, got, c.keep)
		}
	}
}

// reanalyzing serves a small project with --watch's re-analysis, the way serve wires
// it, without a listener or a browser.
type reanalyzing struct {
	a       *app
	server  *server.Server
	first   *graph.Graph
	resyncs []*graph.Graph
}

func newReanalyzing(t *testing.T) *reanalyzing {
	t.Helper()
	root := t.TempDir()
	for p, content := range map[string]string{
		"go.mod":  "module example.com/m\n\ngo 1.22\n",
		"main.go": "package main\n\nfunc main() {}\n",
		"a/a.go":  "package a\n\nfunc A() {}\n",
	} {
		absolute := filepath.Join(root, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(absolute), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(absolute, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	settings := config.Default()
	settings.Root, settings.Cache, settings.History = root, false, false
	settings.Links, settings.Vulnerabilities, settings.MaxMemory = false, false, -1
	a := newApp(settings)
	a.options.Plugins = []lang.Plugin{golang.Plugin{}}
	a.options.Trace = a.newReport()
	g, _, err := analyze.Run(context.Background(), root, a.options)
	if err != nil {
		t.Fatal(err)
	}
	s, err := server.New(settings, g, web.Assets())
	if err != nil {
		t.Fatal(err)
	}
	a.shown = g
	return &reanalyzing{a: a, server: s, first: g}
}

func (r *reanalyzing) run() {
	r.a.reanalyze(context.Background(), r.server, func(g *graph.Graph) { r.resyncs = append(r.resyncs, g) }, &loaders{})
}

// A re-analysis the time limit stopped does not replace the whole map: the map and
// the server keep it, the browser is told why, and the watcher still follows the
// directories the new analysis found. The next whole one replaces it, and clears
// the notice.
//
// Verifies: REQ-LANG-036, REQ-MAP-067
func TestReanalysisKeepsTheMapAStopWouldWorsen(t *testing.T) {
	r := newReanalyzing(t)
	stopped := func(ctx context.Context, root string, options analyze.Options) (*graph.Graph, analyze.Stats, error) {
		g, stats, err := analyze.Run(ctx, root, options)
		g.Partial = &graph.PartialAnalysis{Warnings: []string{"stopped"}, Stopped: "time", Unread: 2}
		return g, stats, err
	}
	r.a.run = stopped
	r.run()
	if r.a.shown != r.first {
		t.Fatal("a stopped re-analysis replaced the whole map")
	}
	if status := r.server.Status(); !strings.HasPrefix(status, "map not updated: the re-analysis stopped at its time limit") {
		t.Errorf("status %q, want the map-not-updated notice", status)
	}
	if len(r.resyncs) != 1 || r.resyncs[0] == r.first {
		t.Errorf("resynced %d times: the watcher must follow the new analysis even when it is not shown", len(r.resyncs))
	}

	r.a.run = analyze.Run
	r.run()
	if r.a.shown == r.first || r.a.shown.Partial != nil {
		t.Error("a whole re-analysis did not replace the map")
	}
	if status := r.server.Status(); status != "" {
		t.Errorf("status %q after the map was updated, want none", status)
	}
}

// A re-analysis is given the first analysis's heap allowance, which the first
// analysis keeps from its own stats.
//
// Verifies: REQ-LANG-037
func TestReanalysisGetsTheFirstAllowance(t *testing.T) {
	r := newReanalyzing(t)
	r.a.run = func(ctx context.Context, root string, options analyze.Options) (*graph.Graph, analyze.Stats, error) {
		g, stats, err := analyze.Run(ctx, root, options)
		stats.HeapAllowance = 12345
		return g, stats, err
	}
	if _, err := r.a.analyze(context.Background()); err != nil {
		t.Fatal(err)
	}
	if r.a.allowance != 12345 {
		t.Fatalf("allowance %d after the first analysis, want its 12345", r.a.allowance)
	}
	var given uint64
	r.a.run = func(ctx context.Context, root string, options analyze.Options) (*graph.Graph, analyze.Stats, error) {
		given = options.HeapAllowance
		return analyze.Run(ctx, root, options)
	}
	r.run()
	if given != 12345 {
		t.Errorf("re-analysis given %d, want the first analysis's 12345", given)
	}
}

// The same reason to keep the map is logged - and so shown by the editor - once,
// not on every save; a new one is logged again.
//
// Verifies: REQ-EXT-039
func TestMapNotUpdatedIsLoggedOnce(t *testing.T) {
	var out bytes.Buffer
	log.SetOutput(&out)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	r := newReanalyzing(t)
	r.a.run = func(ctx context.Context, root string, options analyze.Options) (*graph.Graph, analyze.Stats, error) {
		g, stats, err := analyze.Run(ctx, root, options)
		g.Partial = &graph.PartialAnalysis{Warnings: []string{"stopped"}, Stopped: "memory", Unread: 2}
		return g, stats, err
	}
	r.run()
	r.run()
	r.run()
	if n := strings.Count(out.String(), "warning: map not updated"); n != 1 {
		t.Errorf("logged %d times, want once:\n%s", n, out.String())
	}
}

// An edit the stopped re-analysis read replaces the map when it covers at least 0.9
// of what the map shown does, though less: the edit is what the reader is waiting
// for. Below that floor it does not - a smaller cut on every save made the map flap -
// nor when an edit was not read; and with no room at all beside the map shown, the
// reason says so.
//
// Verifies: REQ-LANG-036
func TestNotBetterTakesTheEditsItRead(t *testing.T) {
	var hundred []string
	for i := range 100 {
		hundred = append(hundred, fmt.Sprintf("f%02d", i))
	}
	shown := mapOf(hundred, "memory", 0, 0, 20) // 0.8 read
	for _, c := range []struct {
		name         string
		unread       int
		edited, read []string
		keep         bool
	}{
		{"an edit read, within the floor", 25, []string{"f01"}, []string{"f01"}, false},
		{"an edit read, below the floor", 40, []string{"f01"}, []string{"f01"}, true},
		{"one edit of two read", 25, []string{"f01", "f02"}, []string{"f01"}, true},
		{"no edit", 25, nil, []string{"f01"}, true},
	} {
		read := map[string]bool{}
		for _, p := range c.read {
			read[p] = true
		}
		if got := notBetter(shown, mapOf(hundred, "memory", 0, 0, c.unread), c.edited, read, false) != ""; got != c.keep {
			t.Errorf("%s: kept %v, want %v", c.name, got, c.keep)
		}
	}
	reason := notBetter(shown, mapOf(hundred, "memory", 0, 0, 40), nil, nil, true)
	if !strings.Contains(reason, "leaves no room") {
		t.Errorf("reason %q, want no room", reason)
	}
}

// An edit is a change of size or of modification time: a one-character change to an
// import path keeps the size.
//
// Verifies: REQ-LANG-036
func TestEditedBySizeOrTime(t *testing.T) {
	at := time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC)
	stamp := func(size int64, modified time.Time) analyze.Stamp {
		return analyze.Stamp{Size: size, Modified: modified}
	}
	before := map[string]analyze.Stamp{"a": stamp(10, at), "b": stamp(10, at), "c": stamp(10, at), "gone": stamp(1, at)}
	after := map[string]analyze.Stamp{"a": stamp(10, at), "b": stamp(11, at), "c": stamp(10, at.Add(time.Second)), "new": stamp(1, at)}
	got := edited(before, after)
	slices.Sort(got)
	if !slices.Equal(got, []string{"b", "c"}) {
		t.Errorf("edited %v, want [b c]", got)
	}
}

// tracking records what a Tracker is asked to do, and what the log says meanwhile.
type tracking struct {
	events *[]string
	log    *bytes.Buffer
}

func (k tracking) Track(describe func() string) func() {
	*k.events = append(*k.events, "track")
	return func() {
		if strings.Contains(k.log.String(), "analyzed ") {
			*k.events = append(*k.events, "summary before the stop")
		}
		*k.events = append(*k.events, "stop: "+describe())
	}
}

// The first analysis is tracked while it runs and no longer: the status line is gone
// before the summary is logged, it was told the files read, and a re-analysis is not
// tracked.
//
// Verifies: REQ-CLI-013
func TestFirstAnalysisTracked(t *testing.T) {
	r := newReanalyzing(t)
	var events []string
	var logged bytes.Buffer
	writer := log.Writer()
	log.SetOutput(&logged)
	defer log.SetOutput(writer)
	r.a.run = func(ctx context.Context, root string, options analyze.Options) (*graph.Graph, analyze.Stats, error) {
		if options.Progress == nil {
			t.Error("the first analysis was given no progress to keep")
		}
		return analyze.Run(ctx, root, options)
	}
	if _, err := r.a.tracked(context.Background(), tracking{events: &events, log: &logged}); err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 || events[0] != "track" || !strings.HasPrefix(events[1], "stop: linking") {
		t.Errorf("tracker events %q", events)
	}
	if !strings.Contains(logged.String(), "analyzed ") {
		t.Errorf("no summary logged: %q", logged.String())
	}
	r.a.run = func(ctx context.Context, root string, options analyze.Options) (*graph.Graph, analyze.Stats, error) {
		if options.Progress != nil {
			t.Error("a re-analysis keeps the first analysis's progress")
		}
		return analyze.Run(ctx, root, options)
	}
	r.run()
	if len(events) != 2 {
		t.Errorf("a re-analysis was tracked: %q", events)
	}
}
