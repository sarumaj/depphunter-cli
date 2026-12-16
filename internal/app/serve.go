package app

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/cli/browser"

	"github.com/sarumaj/depphunter-cli/internal/analyze"
	"github.com/sarumaj/depphunter-cli/internal/editor"
	"github.com/sarumaj/depphunter-cli/internal/findings"
	"github.com/sarumaj/depphunter-cli/internal/graph"
	"github.com/sarumaj/depphunter-cli/internal/history"
	"github.com/sarumaj/depphunter-cli/internal/server"
	"github.com/sarumaj/depphunter-cli/internal/watch"
	"github.com/sarumaj/depphunter-cli/web"
)

// listening is the map's server once it holds its listener: what serve still needs
// to log the address and to answer on it.
type listening struct {
	mapServer  *server.Server
	httpServer *http.Server
	listener   net.Listener
	url        string
}

// serve serves the map of g until ctx is canceled: the server first, then the
// background loaders, then (--watch) the watcher, and only then the log line with the
// address and the browser.
//
// Implements: REQ-SRV-001
func (a *app) serve(ctx context.Context, g *graph.Graph) error {
	if a.settings.Editor == "" {
		a.settings.Editor = editor.Detect(os.Getenv, exec.LookPath)
	}
	a.shown = g
	s, err := a.startServer(ctx, g)
	if err != nil {
		return err
	}
	l := a.startLoaders(ctx, s.mapServer, g)
	if a.settings.Watch {
		if err := a.startWatch(ctx, s.mapServer, g, l); err != nil {
			return err
		}
	}

	log.Printf("serving at %s (Ctrl+C to stop)", s.url)
	// Implements: REQ-CLI-001, REQ-DIST-016
	if a.settings.Open {
		if err := browser.OpenURL(s.url); err != nil {
			log.Printf("could not open browser: %v", err)
		}
	}
	if err := s.httpServer.Serve(s.listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// startServer builds the map's server over g and the first resolution report, and
// binds its listener. The server shuts down when ctx is canceled.
func (a *app) startServer(ctx context.Context, g *graph.Graph) (*listening, error) {
	mapServer, err := server.New(a.settings, g, web.Assets())
	if err != nil {
		return nil, err
	}
	mapServer.SetResolution(a.options.Trace)
	listener, url, err := mapServer.Listen(a.settings.Address)
	if err != nil {
		return nil, err
	}
	httpServer := &http.Server{Handler: mapServer.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		mapServer.Close()
		shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		httpServer.Shutdown(shutdown)
	}()
	return &listening{mapServer: mapServer, httpServer: httpServer, listener: listener, url: url}, nil
}

// startWatch watches the analyzed directories, the git directories and the scanner
// reports, and analyzes again after every change.
//
// Implements: REQ-WATCH-001, REQ-WATCH-003, REQ-WATCH-007, REQ-HIST-009, REQ-FND-023
func (a *app) startWatch(ctx context.Context, mapServer *server.Server, g *graph.Graph, l *loaders) error {
	w, err := watch.New()
	if err != nil {
		return fmt.Errorf("watch: %w", err)
	}
	gitDirectories := history.GitDirectories(ctx, a.settings.Root) // commits change only these
	// A scanner writing its report again is news too: the backpack in the UI marks a
	// caught finding fixed when it stops being reported, and that only works if the
	// report is re-read when it is written.
	reportDirectories, reportFiles := findings.Watched(a.settings.Root, a.settings.Findings)
	resync := func(g *graph.Graph) {
		w.Sync(append(append(watchDirectories(a.settings.Root, g), gitDirectories...), reportDirectories...), reportFiles)
	}
	resync(g)
	go w.Run(ctx, 300*time.Millisecond, func() { a.reanalyze(ctx, mapServer, resync, l) })
	return nil
}

// reanalyze runs one analysis after a change, with a resolution report of its own,
// re-syncs the watched set, and updates the map and the loaders.
//
// Implements: REQ-TRC-016
func (a *app) reanalyze(ctx context.Context, mapServer *server.Server, resync func(*graph.Graph), l *loaders) {
	start := time.Now()
	a.options.Trace = a.newReport()
	// The first analysis's room on the heap, not what is left beside the map this
	// one replaces (guard.NewHeap).
	options := a.options
	options.HeapAllowance = a.allowance
	g, stats, err := a.run(ctx, a.settings.Root, options)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("re-analysis failed: %v", err)
		}
		return
	}
	// New directories are watched whether or not this analysis is shown: the next
	// change in one of them is what may bring a better one.
	resync(g)
	a.warnPartial(g, stats, false)
	// Implements: REQ-LANG-036
	read := make(map[string]bool, len(stats.ReadFiles))
	for _, p := range stats.ReadFiles {
		read[p] = true
	}
	if reason := notBetter(a.shown, g, edited(a.shownStamps, stats.Stamps), read, stats.NoRoom); reason != "" {
		a.setStatus(mapServer, "map not updated: "+reason)
		return
	}
	a.setStatus(mapServer, "")
	mapServer.SetResolution(stats.Resolution)
	if err := a.cache.Save(); err != nil {
		log.Printf("cache not saved: %v", err)
	}
	a.shown, a.shownStamps = g, stats.Stamps
	changed, err := mapServer.Update(g, stats.ParsedFiles)
	if err != nil {
		log.Printf("update failed: %v", err)
	} else if changed {
		log.Printf("updated: %d files re-parsed in %s", stats.Parsed, time.Since(start).Round(time.Millisecond))
		// Only when the map moved. A report after every saved file would bury the one
		// that belongs to the change being looked at.
		explain(a.settings, stats.Resolution)
	}
	a.runLoaders(l, g, changed)
}

// setStatus publishes why the map is not the latest analysis ("" when it is), and
// logs it when it changes: the VS Code extension shows every such line, and one per
// save would be a notification per save.
func (a *app) setStatus(mapServer *server.Server, message string) {
	if message != "" && message != a.status {
		log.Printf("warning: %s", message)
	}
	a.status = message
	mapServer.SetStatus(message)
}

// editCoverage is the share of the coverage of the map shown that a stopped
// re-analysis must keep to replace it on the strength of the edits it read. Without a
// floor, a re-analysis given the room left beside a large map - which reads little -
// replaced it on every save, and the next, beside a small one, read much: the map
// lost and regained the imports of ten thousand files a save.
const editCoverage = 0.9

// notBetter says why next, an analysis the time limit or the memory guard stopped,
// should not replace shown, or "" when it should. It should when it was not stopped -
// what the budgets leave out is the project's to change - when the project's files
// changed, since a map of files that are gone is worse than any cut of the ones that
// are there, when it covers at least as much of the project as shown does, or when it
// read every file edited since shown (edited; read: the files it parsed or took from
// the cache) and covers at least editCoverage of what shown does. noRoom says the
// re-analysis had no room at all beside the map shown. The reason is worded the same
// each time, so that it is told once, not on every save.
//
// Implements: REQ-LANG-036
func notBetter(shown, next *graph.Graph, edited []string, read map[string]bool, noRoom bool) string {
	if next.Partial == nil || next.Partial.Stopped == "" || shown == nil {
		return ""
	}
	if filesChanged(shown, next) || coverage(next) >= coverage(shown) {
		return ""
	}
	if allRead(edited, read) && coverage(next) >= editCoverage*coverage(shown) {
		return ""
	}
	if noRoom {
		return "the map shown leaves no room under the memory limit for a re-analysis"
	}
	return fmt.Sprintf("the re-analysis stopped at its %s limit and covers less of the project than the map shown", next.Partial.Stopped)
}

// edited are the files whose size or modification time differ between two
// analyses' stamps; files only one of them lists are filesChanged's.
func edited(before, after map[string]analyze.Stamp) []string {
	var out []string
	for p, stamp := range after {
		if old, ok := before[p]; ok && (old.Size != stamp.Size || !old.Modified.Equal(stamp.Modified)) {
			out = append(out, p)
		}
	}
	return out
}

// allRead reports whether there are edits and every one of them was read.
func allRead(edited []string, read map[string]bool) bool {
	for _, p := range edited {
		if !read[p] {
			return false
		}
	}
	return len(edited) > 0
}

// coverage is the share of the project g has read: the files on it that were read
// (measured and parsed), of the files on it and the files a budget left out.
// Directories a budget did not enter are not counted, since their files are not.
func coverage(g *graph.Graph) float64 {
	files := 0
	for range g.Of(graph.KindFile) {
		files++
	}
	if g.Partial == nil {
		return 1
	}
	total := files + g.Partial.Files
	if total == 0 {
		return 1
	}
	return float64(files-g.Partial.Unread) / float64(total)
}

// filesChanged reports whether next holds a file shown does not, or shown one that
// next does not - unless next missed directories, where a file it lacks may only be
// one it did not reach.
func filesChanged(shown, next *graph.Graph) bool {
	paths := map[string]bool{}
	for n := range shown.Of(graph.KindFile) {
		paths[n.Path] = true
	}
	found := 0
	for n := range next.Of(graph.KindFile) {
		if !paths[n.Path] {
			return true
		}
		found++
	}
	return found < len(paths) && (next.Partial == nil || next.Partial.Directories == 0)
}

// watchDirectories lists the directories holding analyzed files: ignored trees are not watched.
//
// Implements: REQ-WATCH-001
func watchDirectories(root string, g *graph.Graph) []string {
	var directories []string
	for n := range g.Of(graph.KindDirectory) {
		directories = append(directories, filepath.Join(root, filepath.FromSlash(n.Path)))
	}
	return directories
}
