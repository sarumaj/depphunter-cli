// Package app is what the depphunter command runs once its flags are parsed: it wires
// the cache, the plugins, the credentials, the private scope, the index discovery and
// the index client into one analysis, and then either writes the export or serves the
// map (serve.go), with the background loaders (loaders.go) and, with --watch, the
// re-analysis after every change.
package app

import (
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sarumaj/depphunter-cli/internal/analyze"
	"github.com/sarumaj/depphunter-cli/internal/auth"
	"github.com/sarumaj/depphunter-cli/internal/cache"
	"github.com/sarumaj/depphunter-cli/internal/config"
	"github.com/sarumaj/depphunter-cli/internal/console"
	"github.com/sarumaj/depphunter-cli/internal/graph"
	"github.com/sarumaj/depphunter-cli/internal/guard"
	"github.com/sarumaj/depphunter-cli/internal/index"
	"github.com/sarumaj/depphunter-cli/internal/lang/all"
	"github.com/sarumaj/depphunter-cli/internal/scan"
	"github.com/sarumaj/depphunter-cli/internal/scope"
	"github.com/sarumaj/depphunter-cli/internal/trace"
	"github.com/sarumaj/depphunter-cli/internal/userconf"
)

// How long an index's answer stays usable, and how long one request may take.
const (
	// Implements: REQ-SUP-032
	indexCacheTTL = 24 * time.Hour
	indexTimeout  = 30 * time.Second
	// FindingsCacheTTL is how long the OSV database's answers are kept. Advisories are
	// published against versions that are already released, so what the database said
	// yesterday is almost always still true - but not for long enough to keep for a
	// week.
	FindingsCacheTTL = 6 * time.Hour
	// LinkCacheTTL is how long a link's answer is kept. Link rot is slow, and asking a
	// hundred hosts on every run is the kind of thing that gets a tool blocked: a
	// link's answer is kept for a day.
	//
	// Implements: REQ-MD-014
	LinkCacheTTL = 24 * time.Hour
)

// app is one run of the command: the settings, and what is built from them once and
// shared by the first analysis, the export or the served map, and every re-analysis.
type app struct {
	settings config.Config
	// cache is the extraction cache; nil with --no-cache.
	cache *cache.Cache
	// cacheDirectory also holds git histories, references and index answers; ""
	// disables caching.
	cacheDirectory string
	options        analyze.Options
	credentials    *auth.Store
	private        *scope.Private
	// memory is the soft memory limit the run keeps to, and where it came from.
	memory guard.Memory
	// shown is the graph the served map shows, which --watch replaces, and
	// shownStamps its files' sizes and modification times (analyze.Stats.Stamps).
	shown       *graph.Graph
	shownStamps map[string]analyze.Stamp
	// allowance is what the memory guard let the first analysis add to the heap,
	// which every re-analysis is given too.
	allowance uint64
	// status is what the map's banner says of the map shown (setStatus).
	status string
	// run is analyze.Run; tests stand in an analysis of their own.
	run func(context.Context, string, analyze.Options) (*graph.Graph, analyze.Stats, error)
}

// Tracker shows how far the first analysis has got while it runs (console.Console):
// Track is handed what to say and returns what takes it off the screen again.
type Tracker interface {
	Track(describe func() string) (stop func())
}

// Run analyzes settings.Root once, and then writes the export --export asked for, or
// serves the map until ctx is canceled. The log's output is the caller's to choose
// before calling Run, and so is tracker, which shows the first analysis's progress;
// nil shows none.
func Run(ctx context.Context, settings config.Config, tracker Tracker) error {
	a := newApp(settings)
	warnBroad(settings.Root)
	a.wireIndexes()
	a.options.Trace = a.newReport()
	g, err := a.tracked(ctx, tracker)
	if err != nil {
		return err
	}
	if settings.Export != "" {
		return a.export(ctx, g)
	}
	return a.serve(ctx, g)
}

// newApp opens the extraction cache (unless --no-cache) and assembles the analysis
// options that depend on nothing but the settings.
func newApp(settings config.Config) *app {
	a := &app{settings: settings, run: analyze.Run}
	// The memory limit first: decoding a large cache is the first big allocation of
	// the run, and the runtime should know the limit by then. What the cache holds is
	// then in the analysis's baseline (guard.NewHeap).
	// Implements: REQ-LANG-037
	memory := guard.MemoryLimit(settings.MaxMemory, guard.System())
	memory.Apply()
	if settings.Cache {
		if d, err := os.UserCacheDir(); err == nil {
			a.cacheDirectory = filepath.Join(d, "depphunter")
			a.cache = cache.Open(a.cacheDirectory, settings.Root)
		}
	}
	home, _ := os.UserHomeDir()
	a.options = analyze.Options{
		Scan: scan.Options{
			Exclude: settings.Exclude, MaxFileSize: settings.MaxFileSize, Home: home,
			MaxFiles: settings.MaxFiles, MaxDirectories: settings.MaxDirectories, MaxBytes: settings.MaxBytes,
		},
		Plugins:      all.Plugins(all.Options{Python: settings.Python, Getenv: os.Getenv}),
		Cache:        a.cache,
		ResolveDepth: settings.ResolveDepth,
		MaxSymbols:   settings.MaxSymbols,
		MaxTime:      settings.MaxTime,
		MemoryLimit:  memory.Limit,
	}
	a.memory = memory
	return a
}

// wireIndexes reads the machine's credentials, settles the private scope, and hands
// both to the index discovery and, with --online, to the index client. The order is
// the point: the private scope is owned by the discovery's configuration before any
// index is discovered, and the client is built over that same configuration.
func (a *app) wireIndexes() {
	settings := a.settings
	home, _ := os.UserHomeDir()
	// What this machine already holds for its registries and indexes. Read once: the
	// index client, the container registries and the link check all send from it, and
	// each credential goes only to the host it was written for. The files Yarn and
	// NuGet read in the directories above a project are this machine's above the
	// analyzed checkout.
	a.credentials = auth.ReadFor(home, settings.Root, os.Getenv)
	// What this organization owns: what was declared, plus what the machine already
	// says about private Go modules (internal/scope), in the environment or in the
	// file `go env -w` writes, as the go command reads them.
	// Implements: REQ-SUP-036
	a.private = scope.New(append(append([]string{}, settings.Private...), scope.FromGoEnvironment(userconf.New(home, os.Getenv).GoEnvironment)...))
	if !a.private.Empty() {
		log.Printf("private: %s", strings.Join(a.private.Patterns(), ", "))
	}
	a.options.Private = a.private.Match
	indexes := index.NewDiscoverer(os.Getenv, home)
	indexes.Root(settings.Root)
	indexes.Config().Credentials(a.credentials)
	indexes.Config().Trust(settings.TrustIndexes)
	indexes.Config().Private(a.private.Match)
	a.options.Indexes = func(files []*scan.File) analyze.Indexes { return indexes.Discover(files) }
	// Implements: REQ-DIST-003, REQ-SUP-010, REQ-SUP-020
	if !settings.Online {
		return
	}
	// The configuration is filled while the scan runs; the client only reads it
	// afterwards, when the walk starts asking about packages. Without a cache
	// directory (--no-cache) the answers are kept for this run only, rather than
	// written to a relative path inside the analyzed project.
	a.options.Registry = index.NewClient(indexes.Config(), a.subdirectory("index"), indexCacheTTL, indexTimeout, a.credentials)
}

// subdirectory is name inside the cache directory, or "" when there is none
// (--no-cache): the stores that take it then keep their answers for this run only.
func (a *app) subdirectory(name string) string {
	if a.cacheDirectory == "" {
		return ""
	}
	return filepath.Join(a.cacheDirectory, name)
}

// newReport starts the resolution report of one analysis. One report per analysis:
// --watch analyzes again on every change, and a report that accumulated over a
// morning's editing describes no run in particular.
//
// Implements: REQ-TRC-001, REQ-TRC-016
func (a *app) newReport() *trace.Report {
	return trace.New(a.settings.ResolveDepth, a.options.Registry != nil, a.private.Patterns(), a.settings.TrustIndexes)
}

// analyze runs the first analysis, logs it and the resolution report, and saves the
// extraction cache.
func (a *app) analyze(ctx context.Context) (*graph.Graph, error) {
	start := time.Now()
	g, stats, err := a.run(ctx, a.settings.Root, a.options)
	if err != nil {
		return nil, err
	}
	log.Printf("analyzed %s: %d files (%d parsed, %d cached), %d nodes, %d edges in %s",
		a.settings.Root, stats.Files, stats.Parsed, stats.Cached, len(g.Nodes), len(g.Edges), time.Since(start).Round(time.Millisecond))
	a.allowance, a.shownStamps = stats.HeapAllowance, stats.Stamps
	a.warnPartial(g, stats, true)
	explain(a.settings, stats.Resolution)
	if err := a.cache.Save(); err != nil {
		log.Printf("cache not saved: %v", err)
	}
	return g, nil
}

// tracked is analyze, with tracker showing how far it has got while it runs.
//
// Implements: REQ-CLI-013
func (a *app) tracked(ctx context.Context, tracker Tracker) (*graph.Graph, error) {
	if tracker == nil {
		return a.analyze(ctx)
	}
	progress := &analyze.Progress{}
	a.options.Progress = progress
	// The analysis alone is tracked: the status line is gone before its summary is
	// logged. A --watch re-analysis runs with the same options and is not shown.
	run := a.run
	a.run = func(ctx context.Context, root string, options analyze.Options) (*graph.Graph, analyze.Stats, error) {
		stop := tracker.Track(func() string { return describe(progress) })
		defer stop()
		return run(ctx, root, options)
	}
	defer func() { a.run, a.options.Progress = run, nil }()
	return a.analyze(ctx)
}

// describe says how far a run has got, for the status line.
func describe(p *analyze.Progress) string {
	switch p.Phase() {
	case analyze.Reading:
		read, claimed := p.Files()
		return fmt.Sprintf("reading %s of %s files", console.Count(read), console.Count(claimed))
	case analyze.Linking:
		return "linking the graph"
	default:
		return "listing files"
	}
}

// warnBroad warns when root is a home directory or a file system's root: depphunter
// maps one project, and such a root holds many, with everything else besides. The
// run goes on, held to its budgets.
//
// Implements: REQ-CLI-012
func warnBroad(root string) {
	home, _ := os.UserHomeDir()
	if what := guard.Broad(root, home); what != "" {
		log.Printf("warning: %s is %s, not a project: the analysis is held to its budgets (--max-files and the others), "+
			"and the map shows what they left out", root, what)
	}
}

// warnPartial logs a warning for every budget the analysis reached and, with
// skipped (the first analysis; a --watch re-analysis would only repeat it), what the
// listing passed over by its own rules. "warning: " starts each such line, which is what
// the VS Code extension shows the user.
//
// Implements: REQ-LANG-034, REQ-LANG-036
func (a *app) warnPartial(g *graph.Graph, stats analyze.Stats, skipped bool) {
	if s := stats.Skipped; skipped && s.Total() > 0 {
		log.Printf("skipped: %d ignored directories, %d symbolic links, %d special files, %d other file systems, %d unreadable directories",
			s.Ignored, s.Links, s.Special, s.Mounts, s.Unreadable)
	}
	if g.Partial == nil {
		return
	}
	for _, w := range g.Partial.Warnings {
		log.Printf("warning: %s", w)
	}
	if g.Partial.Stopped == "memory" {
		log.Printf("warning: the memory limit of %s came from %s", guard.Bytes(a.memory.Limit), a.memory.Source)
	}
}

// explain writes the resolution report when --explain asked for it, wherever the log
// goes - which is where the VS Code extension reads it from too.
//
// Implements: REQ-TRC-010, REQ-TRC-013
func explain(settings config.Config, r *trace.Report) {
	if !settings.Explain || r == nil {
		return
	}
	w := log.Writer()
	fmt.Fprintln(w)
	if err := r.Text(w); err != nil {
		log.Printf("resolution report: %v", err)
	}
	fmt.Fprintln(w)
}
