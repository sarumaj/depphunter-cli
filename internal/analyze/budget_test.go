package analyze

import (
	"context"
	"fmt"
	"reflect"
	"runtime/debug"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sarumaj/depphunter-cli/internal/cache"
	"github.com/sarumaj/depphunter-cli/internal/graph"
	"github.com/sarumaj/depphunter-cli/internal/guard"
	"github.com/sarumaj/depphunter-cli/internal/lang"
	"github.com/sarumaj/depphunter-cli/internal/lang/golang"
	"github.com/sarumaj/depphunter-cli/internal/lang/python"
	"github.com/sarumaj/depphunter-cli/internal/scan"
)

// manyGoFiles is a module of n Go files in n/10 packages, each declaring symbols
// functions: every file is parsed, and every function is a symbol.
func manyGoFiles(n, symbols int) map[string]string {
	files := map[string]string{"go.mod": "module example.com/m\n\ngo 1.22\n"}
	for i := range n {
		var b strings.Builder
		fmt.Fprintf(&b, "package p%d\n\n", i/10)
		for j := range symbols {
			fmt.Fprintf(&b, "func F%d_%d() {}\n", i, j)
		}
		files[fmt.Sprintf("p%d/f%d.go", i/10, i)] = b.String()
	}
	return files
}

// count is how many of g's nodes are of kind.
func count(g *graph.Graph, kind graph.NodeKind) int {
	n := 0
	for range g.Of(kind) {
		n++
	}
	return n
}

// warned reports whether g is partial with a warning containing text.
func warned(g *graph.Graph, text string) bool {
	if g.Partial == nil {
		return false
	}
	for _, w := range g.Partial.Warnings {
		if strings.Contains(w, text) {
			return true
		}
	}
	return false
}

// symbolsOf counts the symbols on g by the file they are in.
func symbolsOf(g *graph.Graph) map[string]int {
	out := map[string]int{}
	for n := range g.Of(graph.KindSymbol) {
		out[graph.FileOf(n.Parent)]++
	}
	return out
}

// The symbol budget is shared over the files, whichever plugin claims them: the
// last plugin's files get as much as the first's.
//
// Verifies: REQ-LANG-035, REQ-LANG-036
func TestSymbolBudget(t *testing.T) {
	root := t.TempDir()
	files := manyGoFiles(2, 4)
	files["py/a.py"] = "def a1(): pass\ndef a2(): pass\ndef a3(): pass\ndef a4(): pass\n"
	files["py/b.py"] = "def b1(): pass\ndef b2(): pass\ndef b3(): pass\ndef b4(): pass\n"
	writeProject(t, root, files)
	plugins := []lang.Plugin{golang.Plugin{}, python.Plugin{}}
	g, _, err := Run(context.Background(), root, Options{Plugins: plugins, MaxSymbols: 8})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]int{"p0/f0.go": 2, "p0/f1.go": 2, "py/a.py": 2, "py/b.py": 2}
	if got := symbolsOf(g); !reflect.DeepEqual(got, want) {
		t.Errorf("symbols by file %v, want %v", got, want)
	}
	if g.Partial == nil || g.Partial.Symbols != 8 || !warned(g, "--max-symbols") {
		t.Errorf("partial %+v, want 8 symbols left out and a warning", g.Partial)
	}

	g, _, err = Run(context.Background(), root, Options{Plugins: plugins, MaxSymbols: 16})
	if err != nil {
		t.Fatal(err)
	}
	if g.Partial != nil {
		t.Errorf("a budget not reached made the graph partial: %+v", g.Partial)
	}
}

// A budget the whole project fits in cuts nothing, however unevenly its symbols are
// spread; one it does not fit in cuts the largest file and leaves the small ones
// whole, and the warning counts what is on the map.
//
// Verifies: REQ-LANG-035
func TestSymbolBudgetCutsTheLargestFiles(t *testing.T) {
	root := t.TempDir()
	files := manyGoFiles(10, 1)
	var big strings.Builder
	big.WriteString("package p0\n\n")
	for j := range 90 {
		fmt.Fprintf(&big, "func Big%d() {}\n", j)
	}
	files["p0/f0.go"] = big.String()
	writeProject(t, root, files)
	plugins := []lang.Plugin{golang.Plugin{}}

	g, _, err := Run(context.Background(), root, Options{Plugins: plugins, MaxSymbols: 200})
	if err != nil {
		t.Fatal(err)
	}
	if n := count(g, graph.KindSymbol); n != 99 || g.Partial != nil {
		t.Errorf("%d symbols, partial %+v: want all 99 and nothing partial", n, g.Partial)
	}

	g, _, err = Run(context.Background(), root, Options{Plugins: plugins, MaxSymbols: 50})
	if err != nil {
		t.Fatal(err)
	}
	got := symbolsOf(g)
	if got["p0/f0.go"] != 41 || len(got) != 10 {
		t.Errorf("symbols by file %v: want the big file cut to 41 and the nine others whole", got)
	}
	for f, n := range got {
		if f != "p0/f0.go" && n != 1 {
			t.Errorf("%s kept %d symbols, want its one", f, n)
		}
	}
	if !warned(g, "50 symbols are on the map") || g.Partial.Symbols != 49 {
		t.Errorf("partial %+v: want 50 on the map and 49 more counted", g.Partial)
	}
}

// A project larger than the scan's budgets is analyzed as far as they go: the graph
// is whole for what it holds, and each directory carries the count of what was left
// out of it.
//
// Verifies: REQ-LANG-035, REQ-LANG-036
func TestFileBudgetLeavesAPartialGraph(t *testing.T) {
	root := t.TempDir()
	writeProject(t, root, manyGoFiles(30, 1))
	g, stats, err := Run(context.Background(), root, Options{
		Plugins: []lang.Plugin{golang.Plugin{}},
		Scan:    scan.Options{MaxFiles: 11}, // go.mod and the 10 files of p0
	})
	if err != nil {
		t.Fatal(err)
	}
	if stats.Files != 11 || count(g, graph.KindFile) != 11 {
		t.Errorf("%d files analyzed, %d on the graph, want 11", stats.Files, count(g, graph.KindFile))
	}
	// p1 is read and its ten files counted; p2 is never entered.
	if g.Partial == nil || g.Partial.Files != 10 || g.Partial.Directories != 1 || !warned(g, "--max-files") {
		t.Fatalf("partial %+v, want 10 files and 1 directory left out, and a warning", g.Partial)
	}
	files, directories := 0, 0
	for n := range g.Of(graph.KindDirectory) {
		files, directories = files+n.Omitted, directories+n.OmittedDirectories
	}
	if files != 10 || directories != 1 {
		t.Errorf("the directories carry %d files and %d directories left out, want 10 and 1", files, directories)
	}
	// Every edge still ends at a node: nothing points into what was left out.
	ids := map[string]bool{}
	for _, n := range g.Nodes {
		ids[n.ID] = true
	}
	for _, e := range g.Edges {
		if !ids[e.From] || !ids[e.To] {
			t.Errorf("edge %s -> %s leaves the graph", e.From, e.To)
		}
	}
}

// The memory guard stops an analysis whose heap grows past its share of what was
// left under the limit when it started; what was scanned is on the graph, nothing
// was parsed, and the run is not an error. The guard is read only between stages
// here - the watch while a stage runs is set to an hour - so that a slow scan on a
// loaded machine cannot be stopped part way and change what is on the graph.
//
// Verifies: REQ-LANG-036, REQ-LANG-037
func TestMemoryGuardStopsTheAnalysis(t *testing.T) {
	root := t.TempDir()
	writeProject(t, root, manyGoFiles(20, 1))
	live, every := heapLive, watchEvery
	t.Cleanup(func() { heapLive, watchEvery = live, every })
	watchEvery = time.Hour
	// 100 live when the run starts, then 600: over 100 + half of the 900 left.
	var reads atomic.Int64
	heapLive = func() uint64 {
		if reads.Add(1) == 1 {
			return 100
		}
		return 600
	}

	g, stats, err := Run(context.Background(), root, Options{Plugins: []lang.Plugin{golang.Plugin{}}, MemoryLimit: 1000})
	if err != nil {
		t.Fatalf("the memory guard failed the run: %v", err)
	}
	if g.Partial == nil || g.Partial.Stopped != "memory" || !warned(g, "--max-memory") {
		t.Fatalf("partial %+v, want stopped for memory with a warning", g.Partial)
	}
	if stats.Parsed != 0 || count(g, graph.KindFile) != 21 {
		t.Errorf("parsed %d, %d files on the graph; want 0 and 21", stats.Parsed, count(g, graph.KindFile))
	}
	if g.Partial.Unread != 20 || !warned(g, "20 files were not parsed") {
		t.Errorf("partial %+v, want the 20 Go files counted as not parsed", g.Partial)
	}

	// What was live before the run - the map a --watch re-analysis replaces - is not
	// the run's: 600 live from the start, and the run adds nothing to it.
	heapLive = func() uint64 { return 600 }
	if g, _, _ = Run(context.Background(), root, Options{Plugins: []lang.Plugin{golang.Plugin{}}, MemoryLimit: 1000}); g.Partial != nil {
		t.Errorf("stopped for what was live before the run: %+v", g.Partial)
	}
}

// Verifies: REQ-LANG-035, REQ-LANG-036
func TestTimeLimitStopsTheAnalysis(t *testing.T) {
	root := t.TempDir()
	writeProject(t, root, manyGoFiles(20, 1))
	g, _, err := Run(context.Background(), root, Options{Plugins: []lang.Plugin{golang.Plugin{}}, MaxTime: time.Nanosecond})
	if err != nil {
		t.Fatalf("the time limit failed the run: %v", err)
	}
	if g.Partial == nil || g.Partial.Stopped != "time" || !warned(g, "--max-time") {
		t.Fatalf("partial %+v, want stopped for time with a warning", g.Partial)
	}
	// The run's own cancellation is still an error.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := Run(ctx, root, Options{Plugins: []lang.Plugin{golang.Plugin{}}, MaxTime: time.Hour}); err == nil {
		t.Error("a canceled run reported no error")
	}
}

// A run a budget cut short keeps the cache entries of what it did not reach: the
// next whole run parses nothing that has not changed.
//
// Verifies: REQ-LANG-036
func TestPartialRunKeepsTheCache(t *testing.T) {
	root, directory := t.TempDir(), t.TempDir()
	writeProject(t, root, manyGoFiles(20, 1))
	run := func(options Options) Stats {
		t.Helper()
		c := cache.Open(directory, root)
		options.Plugins, options.Cache = []lang.Plugin{golang.Plugin{}}, c
		_, stats, err := Run(context.Background(), root, options)
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Save(); err != nil {
			t.Fatal(err)
		}
		return stats
	}
	run(Options{})
	// A change the partial run parses, so that it has something to save: what it
	// saves must still hold the files it did not reach.
	writeProject(t, root, map[string]string{"p0/f0.go": "package p0\n\nfunc Changed() {}\n"})
	run(Options{Scan: scan.Options{MaxFiles: 5}})
	if stats := run(Options{}); stats.Parsed != 0 || stats.Cached != 20 {
		t.Errorf("after a partial run: parsed %d, cached %d; want 0 and 20", stats.Parsed, stats.Cached)
	}
	// A run short of symbols only parsed everything, and prunes what it did not use.
	writeProject(t, root, map[string]string{"p0/f0.go": "package p0\n\nfunc ChangedAgain() {}\n"})
	run(Options{MaxSymbols: 1})
	writeProject(t, root, map[string]string{"p0/f0.go": "package p0\n\nfunc Changed() {}\n"})
	if stats := run(Options{}); stats.Parsed != 1 {
		t.Errorf("parsed %d after a symbol-short run, want 1: its unused entries were kept", stats.Parsed)
	}
}

// A synthetic project well beyond the budgets, analyzed under a small memory limit
// with the real heap guard, ends in a partial graph with warnings, within its
// budgets - not in a crash, and not in an error.
//
// Verifies: REQ-LANG-035, REQ-LANG-036, REQ-LANG-037
func TestBeyondTheBudgetsUnderAMemoryLimit(t *testing.T) {
	if testing.Short() {
		t.Skip("writes and parses 3 000 files")
	}
	root := t.TempDir()
	writeProject(t, root, manyGoFiles(3000, 40))
	const limit = 256 << 20
	previous := debug.SetMemoryLimit(limit)
	t.Cleanup(func() { debug.SetMemoryLimit(previous) })

	g, _, err := Run(context.Background(), root, Options{
		Plugins:     []lang.Plugin{golang.Plugin{}},
		Scan:        scan.Options{MaxFiles: 1000, MaxDirectories: 500, MaxBytes: 64 << 20},
		MaxSymbols:  10_000,
		MaxTime:     time.Minute,
		MemoryLimit: limit,
	})
	if err != nil {
		t.Fatal(err)
	}
	if g.Partial == nil || !warned(g, "--max-files") || !warned(g, "--max-symbols") {
		t.Fatalf("partial %+v, want the file and symbol budgets reported", g.Partial)
	}
	if files, symbols := count(g, graph.KindFile), count(g, graph.KindSymbol); files > 1000 || symbols > 10_000 {
		t.Errorf("%d files and %d symbols on the graph, over their budgets", files, symbols)
	}
	if live := guard.LiveHeap(); live > limit {
		t.Errorf("live heap %d over the limit %d", live, limit)
	}
}

// What the max-min fair share leaves of the budget goes one symbol each to the cut
// files, in order: three files of five symbols in a budget of ten keep 4, 3 and 3.
//
// Verifies: REQ-LANG-035
func TestSymbolBudgetHandsOutWhatIsLeft(t *testing.T) {
	root := t.TempDir()
	writeProject(t, root, manyGoFiles(3, 5))
	g, _, err := Run(context.Background(), root, Options{Plugins: []lang.Plugin{golang.Plugin{}}, MaxSymbols: 10})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]int{"p0/f0.go": 4, "p0/f1.go": 3, "p0/f2.go": 3}
	if got := symbolsOf(g); !reflect.DeepEqual(got, want) {
		t.Errorf("symbols by file %v, want %v", got, want)
	}
}

// The symbols held back until every plugin has run are charged to the memory guard
// before the next plugin, as the nodes they will become: a heap that is fine by
// itself, with a plugin's symbols waiting, stops the analysis before the next.
//
// Verifies: REQ-LANG-037
func TestPendingSymbolsAreChargedToTheGuard(t *testing.T) {
	root := t.TempDir()
	files := manyGoFiles(10, 10) // 100 symbols: 40 000 bytes as nodes
	files["py/a.py"] = "def a(): pass\n"
	writeProject(t, root, files)
	live, every := heapLive, watchEvery
	t.Cleanup(func() { heapLive, watchEvery = live, every })
	watchEvery = time.Hour
	heapLive = func() uint64 { return 100 } // never grows by itself
	plugins := []lang.Plugin{golang.Plugin{}, python.Plugin{}}

	// An allowance of 30 000 bytes: the Go plugin's 100 symbols are over it.
	g, stats, err := Run(context.Background(), root, Options{Plugins: plugins, MemoryLimit: 60_100, MaxSymbols: 1000})
	if err != nil {
		t.Fatal(err)
	}
	if g.Partial == nil || g.Partial.Stopped != "memory" || stats.Parsed != 10 {
		t.Fatalf("partial %+v, parsed %d: want stopped for memory after the Go plugin's 10 files", g.Partial, stats.Parsed)
	}
	// And the warning says so: not the allowance, which the heap never reached.
	if !warned(g, "symbols still to be put on the map") {
		t.Errorf("warnings %v, want the pending symbols named", g.Partial.Warnings)
	}
	// With room for them, the same run goes through.
	if g, _, _ = Run(context.Background(), root, Options{Plugins: plugins, MemoryLimit: 200_100, MaxSymbols: 1000}); g.Partial != nil {
		t.Errorf("stopped with room for the symbols: %+v", g.Partial)
	}
}

// Placing the symbols reads the guard every few thousand nodes; once it says stop,
// the rest are not placed, and are counted.
//
// Verifies: REQ-LANG-037
func TestPlacingSymbolsStopsForMemory(t *testing.T) {
	b := &builder{g: &graph.Graph{}, nodes: map[string]*graph.Node{}, maxSymbols: 1 << 20}
	for i := range 4 {
		var symbols []lang.Symbol
		for j := range placeCheckEvery {
			symbols = append(symbols, lang.Symbol{Name: fmt.Sprintf("F%d_%d", i, j), Kind: "function"})
		}
		b.pending = append(b.pending, fileSymbols{fmt.Sprintf("f%d.go", i), symbols})
	}
	asked := 0
	b.placeSymbols(func() bool { asked++; return asked == 2 }) // fine after one file, not after two
	if b.symbols != 2*placeCheckEvery || b.unplacedSymbols != 2*placeCheckEvery || b.droppedSymbols != 2*placeCheckEvery {
		t.Errorf("placed %d, unplaced %d, dropped %d: want two files placed and two counted",
			b.symbols, b.unplacedSymbols, b.droppedSymbols)
	}
	if b.symbolsCut {
		t.Error("a stop counted as the symbol budget's cut")
	}
}

// Run hands the memory guard to placeSymbols: a single plugin, so no check between
// plugins can stop it, and a heap that is only over the threshold once the symbols
// are being placed.
//
// Verifies: REQ-LANG-037
func TestRunGuardsThePlacingOfSymbols(t *testing.T) {
	root := t.TempDir()
	writeProject(t, root, manyGoFiles(60, 100)) // 6 000 symbols, over placeCheckEvery
	live, every := heapLive, watchEvery
	t.Cleanup(func() { heapLive, watchEvery = live, every })
	watchEvery = time.Hour
	var reads atomic.Int64
	heapLive = func() uint64 {
		if reads.Add(1) <= 2 { // the baseline, and the check before the only plugin
			return 100
		}
		return 1 << 40
	}
	g, _, err := Run(context.Background(), root, Options{Plugins: []lang.Plugin{golang.Plugin{}}, MemoryLimit: 1 << 30, MaxSymbols: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	if g.Partial == nil || g.Partial.Stopped != "memory" || !warned(g, "were not put on the map") {
		t.Fatalf("partial %+v, want a memory stop while placing", g.Partial)
	}
	if n := count(g, graph.KindSymbol); n == 0 || n >= 6000 {
		t.Errorf("%d symbols placed, want some and not all", n)
	}
	if warned(g, "--max-symbols") {
		t.Error("the memory stop was reported as the symbol budget's cut")
	}
}

// What the held-back symbols are charged is their cost as nodes, the path in every
// ID included, scaled down to the budget's share of them.
//
// Verifies: REQ-LANG-037
func TestPendingBytes(t *testing.T) {
	b := &builder{maxSymbols: 1000}
	b.fileResult("a/b.go", &lang.FileResult{Symbols: make([]lang.Symbol, 10)}, nil)
	if want := uint64(10 * (symbolNodeBytes + len("a/b.go"))); b.pendingBytes() != want {
		t.Errorf("pending %d bytes, want %d", b.pendingBytes(), want)
	}
	b.maxSymbols = 5
	if want := uint64(5 * (symbolNodeBytes + len("a/b.go"))); b.pendingBytes() != want {
		t.Errorf("pending %d bytes over a budget of 5, want %d", b.pendingBytes(), want)
	}
}

// The memory warning names what stopped the analysis, as the guard tells it.
//
// Verifies: REQ-LANG-037
func TestMemoryStopNamesItsCause(t *testing.T) {
	for cause, want := range map[string]string{
		guard.CauseAllowance: "had grown by its allowance of 300 bytes",
		guard.CauseCeiling:   "reached 90% of the",
		guard.CausePending:   "symbols still to be put on the map",
	} {
		root := t.TempDir()
		b := newBuilder(root, nil, Options{})
		b.heapAllowance, b.heapCause = 300, cause
		b.partial(&scan.Result{}, guard.ErrMemory, Options{MemoryLimit: 1000}, 1)
		if !warned(b.g, want) {
			t.Errorf("%s: warnings %v, want one saying %q", cause, b.g.Partial.Warnings, want)
		}
	}
}

// Run records why the guard stopped it, which is what the warning names.
//
// Verifies: REQ-LANG-037
func TestRunRecordsTheGuardsCause(t *testing.T) {
	root := t.TempDir()
	writeProject(t, root, manyGoFiles(20, 1))
	live, every := heapLive, watchEvery
	t.Cleanup(func() { heapLive, watchEvery = live, every })
	watchEvery = time.Hour
	var reads atomic.Int64
	heapLive = func() uint64 {
		if reads.Add(1) == 1 {
			return 100
		}
		return 600
	}
	g, _, err := Run(context.Background(), root, Options{Plugins: []lang.Plugin{golang.Plugin{}}, MemoryLimit: 1000})
	if err != nil {
		t.Fatal(err)
	}
	if !warned(g, "had grown by its allowance") {
		t.Errorf("warnings %v, want the allowance named", g.Partial.Warnings)
	}
}
