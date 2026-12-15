package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sarumaj/depphunter-cli/internal/analyze"
	"github.com/sarumaj/depphunter-cli/internal/config"
	"github.com/sarumaj/depphunter-cli/internal/graph"
	"github.com/sarumaj/depphunter-cli/internal/lang"
	"github.com/sarumaj/depphunter-cli/internal/lang/golang"
	"github.com/sarumaj/depphunter-cli/internal/server"
	"github.com/sarumaj/depphunter-cli/web"
)

// partial is a graph missing files left out and files not read, stopped as said
// ("" for not stopped).
func partial(stopped string, left, unread int) *graph.Graph {
	return &graph.Graph{Partial: &graph.PartialAnalysis{Warnings: []string{"w"}, Files: left, Unread: unread, Stopped: stopped}}
}

// Verifies: REQ-LANG-036
func TestNotBetter(t *testing.T) {
	whole := &graph.Graph{}
	for _, c := range []struct {
		name        string
		shown, next *graph.Graph
		keep        bool
	}{
		{"a whole map replaces anything", partial("time", 0, 50), whole, false},
		{"a stop never replaces a whole map", whole, partial("memory", 0, 1), true},
		{"a stop replaces a stopped map no better", partial("memory", 10, 20), partial("memory", 5, 25), false},
		{"a stop does not replace a stopped map with a worse one", partial("memory", 10, 20), partial("time", 10, 21), true},
		{"the budgets' own cut replaces anything", whole, partial("", 1000, 0), false},
	} {
		if got := notBetter(c.shown, c.next) != ""; got != c.keep {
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
