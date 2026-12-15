// Package scan enumerates the files of a project and measures them.
package scan

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"

	"golang.org/x/sync/errgroup"

	"github.com/sarumaj/depphunter-cli/internal/gitlocal"
)

// File is a project file with paths relative to the project root, always slash-separated.
//
// Implements: REQ-LANG-020
type File struct {
	Path         string
	AbsolutePath string
	Language     string
	LOC          int
	Binary       bool
	// Size is the file's size in bytes when it was measured, so that a file too
	// large to be worth reading can be passed over without being read.
	Size int64
	// TooLarge says the file is over Options.MaxFileSize, which promises it is not
	// read: not measured here, and not parsed by any plugin.
	TooLarge bool
	// Interpreter is the program a script's "#!" line runs ("bash", "python3"), read
	// through /usr/bin/env; "" when the file has no such line.
	Interpreter string
	// measured is set once measure has run on the file.
	measured bool
}

type Options struct {
	Exclude     []string // glob patterns matched against the relative path and each of its segments
	MaxFileSize int64    // files larger than this are listed but not read
	// The scan's budgets, each 0 for none. Once one is reached the scan takes no more
	// files and enters no more directories; what it leaves out is counted in
	// Result.Omitted and Result.OmittedDirectories.
	//
	// Implements: REQ-LANG-035
	MaxFiles       int   // files listed
	MaxDirectories int   // directories entered (walking) or holding a listed file (git)
	MaxBytes       int64 // bytes of the listed files that are to be read (MaxFileSize or under)
	// Home is the user's home directory, whose homeIgnore directories a walk skips
	// when it reaches them; "" skips none.
	Home string
}

// Result is what one scan found, what it passed over by rule, and what it left out to
// stay within its budgets.
type Result struct {
	Files   []*File
	Skipped Skipped
	// Omitted counts, by directory, the files a budget left out; OmittedDirectories the
	// subdirectories it kept the scan from entering, whose contents are not counted.
	// A directory is a key only if it is on the map: what was left out of a directory
	// that is not is counted on the nearest one that is, at worst the root (".").
	Omitted            map[string]int
	OmittedDirectories map[string]int
	// Limits names the budgets that were reached, in the order they were: "files",
	// "directories", "bytes".
	Limits []string
}

// Skipped counts what the walk passed over by its own rules rather than by a budget.
// git lists neither a link's target nor anything but files, so a scan through git
// counts the symbolic links it lists and nothing else.
//
// Implements: REQ-LANG-034
type Skipped struct {
	Ignored    int // directories on the built-in ignore list, or generated beside a manifest
	Links      int // symbolic links, which are never followed
	Special    int // sockets, named pipes and devices, which are never opened
	Mounts     int // directories on another file system than the root, which are not entered
	Unreadable int // directories that could not be read
}

// Total is everything Skipped counts.
func (s Skipped) Total() int { return s.Ignored + s.Links + s.Special + s.Mounts + s.Unreadable }

// defaultIgnore applies when git is unavailable, so a plain walk does not descend into
// dependency caches and build output.
//
// Implements: REQ-LANG-018
var defaultIgnore = map[string]bool{
	".git": true, ".hg": true, ".svn": true, "node_modules": true, "vendor": true,
	"dist": true, "build": true, "target": true, "bin": true, "obj": true,
	".venv": true, "venv": true, "__pycache__": true, ".idea": true, ".vscode": true,
	".next": true, ".cache": true, ".gradle": true, ".tox": true, ".mypy_cache": true,
	".build": true, ".dart_tool": true, "_build": true, "dist-newstyle": true, ".stack-work": true,
	".terraform": true, ".terragrunt-cache": true, "lua_modules": true, "_opam": true,
	".zig-cache": true, "zig-cache": true, "zig-out": true, "zig-pkg": true,
	".cpcache": true, ".shadow-cljs": true, "elm-stuff": true, ".spago": true, "bower_components": true,
	".crystal": true, ".fake": true, ".dub": true, ".haxelib": true, "compiled": true, ".qlot": true,
	"nimbledeps": true, "nimcache": true,
}

// homeIgnore are the directories of a home directory a walk skips besides
// defaultIgnore, relative to it: what package managers, language toolchains, editors
// and desktops keep there. They hold other people's code and data, on a home
// directory most of the files there are, and the names mean something else inside a
// project (a repository's .cargo/config.toml, a Swift package's Library/), so they
// are skipped only where the home directory is.
//
// Implements: REQ-LANG-034
var homeIgnore = []string{
	".npm", ".pnpm-store", ".yarn", ".bun", ".deno", ".m2", ".ivy2", ".sbt", ".konan",
	".cargo", ".rustup", ".nuget", ".dotnet", ".gem", ".bundle", ".cpan", ".cpanm", ".opam",
	".ghcup", ".cabal", ".stack", ".elan", ".julia", ".nimble", ".pub-cache", ".swiftpm",
	".pyenv", ".nvm", ".rbenv", ".sdkman", ".conda", "miniconda3", "anaconda3", ".virtualenvs",
	".local", ".config", ".mozilla", ".thunderbird", ".vscode-server", ".vscode-oss", ".cursor",
	".docker", ".kube", ".minikube", ".vagrant.d", ".android", ".AndroidStudio", ".java",
	".Trash", "Library", "snap", ".var", "go/pkg",
}

// entry is a file a lister found, with the size it measured when it had to.
type entry struct {
	path string
	size int64
}

// Scan lists and measures root's files; see Run.
func Scan(ctx context.Context, root string, options Options) ([]*File, error) {
	r, err := Run(ctx, root, options)
	return r.Files, err
}

// Run lists root's files through git, or by walking the tree when git cannot, within
// the budgets of options, and measures every file it keeps.
//
// When ctx is canceled Run stops and returns ctx's error with a Result that is still
// whole: every file in it was measured, and what was not reached by then is counted
// as omitted. The caller tells a budget's cancellation from the user's.
//
// Implements: REQ-LANG-035, REQ-LANG-036
func Run(ctx context.Context, root string, options Options) (*Result, error) {
	r := &Result{Omitted: map[string]int{}, OmittedDirectories: map[string]int{}}
	b := &budget{options: options, result: r}
	entries, err := gitFiles(ctx, root, options.Exclude, &r.Skipped)
	switch {
	case err == nil:
		entries = b.choose(entries)
	case ctx.Err() != nil:
		return r, ctx.Err()
	default:
		r.Skipped = Skipped{}
		if entries, err = walkFiles(ctx, root, options, b); err != nil && ctx.Err() == nil {
			return r, err
		}
	}

	files := make([]*File, 0, len(entries))
	for _, e := range entries {
		files = append(files, &File{Path: e.path, AbsolutePath: filepath.Join(root, filepath.FromSlash(e.path)), Language: Language(e.path)})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })

	r.Files = measureAll(ctx, files, options.MaxFileSize, b)
	return r, ctx.Err()
}

// measureAll measures files, in parallel, and returns them. Stopped part way, it
// returns the ones it measured and counts the rest as omitted: a file nobody measured
// has no size, lines or language worth showing.
//
// Implements: REQ-DIST-016, REQ-LANG-036
func measureAll(ctx context.Context, files []*File, maxFileSize int64, b *budget) []*File {
	var g errgroup.Group
	g.SetLimit(runtime.NumCPU())
	for _, f := range files {
		if ctx.Err() != nil {
			break
		}
		g.Go(func() error { measure(f, maxFileSize); f.measured = true; return nil })
	}
	g.Wait()
	if ctx.Err() == nil {
		return files
	}
	kept := files[:0]
	for _, f := range files {
		if f.measured {
			kept = append(kept, f)
		} else {
			b.result.Omitted[b.onMap(path.Dir(f.Path))]++
		}
	}
	return kept
}

// budget is what a scan has taken so far against its Options' budgets.
type budget struct {
	options     Options
	result      *Result
	files       int
	directories int
	bytes       int64
	// full is set once any budget is reached: nothing more is taken.
	full bool
	// listed is every directory holding a file taken, with its ancestors.
	listed map[string]bool
}

// reach records that the budget named was reached.
func (b *budget) reach(name string) {
	b.full = true
	if !slices.Contains(b.result.Limits, name) {
		b.result.Limits = append(b.result.Limits, name)
	}
}

// file takes a file of size bytes in directory, or counts it as omitted once a budget
// is reached; size only matters with MaxBytes.
func (b *budget) file(directory string, size int64) bool {
	o := b.options
	switch {
	case b.full:
	case o.MaxFiles > 0 && b.files >= o.MaxFiles:
		b.reach("files")
	case o.MaxBytes > 0 && (o.MaxFileSize <= 0 || size <= o.MaxFileSize) && b.bytes+size > o.MaxBytes:
		b.reach("bytes")
	default:
		b.files++
		if o.MaxFileSize <= 0 || size <= o.MaxFileSize {
			b.bytes += size
		}
		b.list(directory)
		return true
	}
	b.result.Omitted[b.onMap(directory)]++
	return false
}

// list records directory and its ancestors as holding a file taken.
func (b *budget) list(directory string) {
	if b.listed == nil {
		b.listed = map[string]bool{}
	}
	for d := directory; !b.listed[d]; d = path.Dir(d) {
		b.listed[d] = true
		if d == "." {
			break
		}
	}
}

// onMap is the nearest directory from directory up that holds a file taken, which is
// where what was left out of directory is counted.
func (b *budget) onMap(directory string) string {
	for d := directory; d != "."; d = path.Dir(d) {
		if b.listed[d] {
			return d
		}
	}
	return "."
}

// enter decides whether the walk enters a subdirectory of directory; one it does not
// enter is counted as omitted.
func (b *budget) enter(directory string) bool {
	o := b.options
	switch {
	case b.full:
	case o.MaxDirectories > 0 && b.directories >= o.MaxDirectories:
		b.reach("directories")
	default:
		b.directories++
		return true
	}
	b.result.OmittedDirectories[b.onMap(directory)]++
	return false
}

// choose takes git's listing within the budgets, shallowest files first, so that a
// budget reached keeps the top of the tree whole - what a walk breadth first takes.
// MaxDirectories counts the directories the files taken are in.
func (b *budget) choose(entries []entry) []entry {
	o := b.options
	if o.MaxFiles <= 0 && o.MaxDirectories <= 0 && o.MaxBytes <= 0 {
		return entries
	}
	slices.SortFunc(entries, func(x, y entry) int {
		return cmp.Or(cmp.Compare(strings.Count(x.path, "/"), strings.Count(y.path, "/")), cmp.Compare(x.path, y.path))
	})
	kept := entries[:0]
	for _, e := range entries {
		directory := path.Dir(e.path)
		if !b.full && o.MaxDirectories > 0 && b.directories+b.unlisted(directory) > o.MaxDirectories {
			b.reach("directories")
		}
		if b.file(directory, e.size) {
			b.directories = len(b.listed) - 1 // the root is not counted
			kept = append(kept, e)
		}
	}
	return kept
}

// unlisted is how many directories taking a file in directory would add.
func (b *budget) unlisted(directory string) int {
	n := 0
	for d := directory; d != "." && !b.listed[d]; d = path.Dir(d) {
		n++
	}
	return n
}

// gitFiles lists tracked and untracked-but-not-ignored files, which honors every
// .gitignore, .git/info/exclude and the global excludes file for free; files the
// exclude globs match are left out here, before any budget counts them.
//
// Duplicates - a file with merge conflicts is listed once per stage - are dropped
// here rather than with --deduplicate, which needs git 2.31; an older git refuses
// the option, and the walk it would fall back to knows none of the ignore files.
//
// Implements: REQ-LANG-017, REQ-LANG-031, REQ-LANG-034
func gitFiles(ctx context.Context, root string, exclude []string, skipped *Skipped) ([]entry, error) {
	command := gitlocal.Command(ctx, root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	out, err := command.Output()
	if err != nil {
		return nil, err
	}
	var entries []entry
	seen := map[string]bool{}
	for _, p := range bytes.Split(out, []byte{0}) {
		if len(p) == 0 || seen[string(p)] {
			continue
		}
		seen[string(p)] = true
		if excluded(string(p), exclude) {
			continue
		}
		// Deleted-but-tracked files and submodule entries are listed but are not regular
		// files. Nor is a symbolic link, deliberately (Lstat): a committed link may point
		// anywhere on this machine, and a file node's content is served by /api/file and
		// written into the HTML export. walkFiles skips links too.
		fileInfo, err := os.Lstat(filepath.Join(root, string(p)))
		switch {
		case err != nil:
		case fileInfo.Mode().IsRegular():
			entries = append(entries, entry{path: string(p), size: fileInfo.Size()})
		case fileInfo.Mode()&fs.ModeSymlink != 0:
			skipped.Links++
		}
	}
	return entries, nil
}

// walkBatch is how many entries of one directory are read at a time, so that a
// directory of a million files is never held whole.
const walkBatch = 4096

// walkFiles lists root's files breadth first, so that a budget reached keeps the top
// of the tree whole. It never follows a symbolic link, opens nothing but directories
// and regular files, and stays on root's file system: a link back up the tree, a
// named pipe that would block a read, /proc under a root of / and a network share
// mounted in a home directory are all passed over and counted in Skipped.
//
// It stops when ctx is canceled, with what it listed so far and ctx's error.
//
// Implements: REQ-LANG-018, REQ-LANG-031, REQ-LANG-034, REQ-LANG-035
func walkFiles(ctx context.Context, root string, options Options, b *budget) ([]entry, error) {
	rootInfo, err := os.Stat(root)
	if err != nil {
		return nil, err
	}
	exclude, home := options.Exclude, homeDirectories(root, options.Home)
	rootDevice, deviceKnown := device(rootInfo)
	skipped := &b.result.Skipped
	sizes := b.options.MaxBytes > 0
	var entries []entry
	queue := []string{"."}
	for i := 0; i < len(queue); i++ {
		directory := queue[i]
		if b.full || ctx.Err() != nil {
			// What is still queued is not entered after all.
			for _, rest := range queue[i:] {
				b.result.OmittedDirectories[b.onMap(path.Dir(rest))]++
			}
			break
		}
		absolute := filepath.Join(root, filepath.FromSlash(directory))
		opened, err := os.Open(absolute)
		if err != nil {
			if directory == "." {
				return nil, err
			}
			// One directory that cannot be read - a volume owned by another user, say -
			// is left out rather than failing the scan of everything else.
			skipped.Unreadable++
			continue
		}
		for {
			batch, err := opened.ReadDir(walkBatch)
			slices.SortFunc(batch, func(x, y fs.DirEntry) int { return cmp.Compare(x.Name(), y.Name()) })
			for _, d := range batch {
				name := d.Name()
				relative := path.Join(directory, name)
				switch t := d.Type(); {
				case t&fs.ModeSymlink != 0:
					skipped.Links++
				case t.IsDir():
					switch {
					case defaultIgnore[name] || home[relative] || besideManifest(name, absolute):
						skipped.Ignored++
					case excludedName(name, exclude):
					case deviceKnown && otherDevice(d, rootDevice):
						skipped.Mounts++
					case b.enter(directory):
						queue = append(queue, relative)
					}
				case t.IsRegular():
					if excluded(relative, exclude) {
						continue
					}
					var size int64
					if sizes {
						if info, err := d.Info(); err == nil {
							size = info.Size()
						}
					}
					if b.file(directory, size) {
						entries = append(entries, entry{path: relative, size: size})
					}
				default:
					skipped.Special++
				}
			}
			if err != nil || len(batch) == 0 {
				break
			}
		}
		opened.Close()
	}
	return entries, ctx.Err()
}

// homeDirectories are homeIgnore's directories as paths relative to root, when home
// is root or inside it; nil otherwise.
func homeDirectories(root, home string) map[string]bool {
	if home == "" {
		return nil
	}
	if resolved, err := filepath.EvalSymlinks(home); err == nil {
		home = resolved // root arrives resolved (config.Load)
	}
	relative, err := filepath.Rel(root, home)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return nil
	}
	directories := map[string]bool{}
	for _, d := range homeIgnore {
		directories[path.Join(filepath.ToSlash(relative), d)] = true
	}
	return directories
}

// otherDevice reports whether the directory d is on another device than root's.
func otherDevice(d fs.DirEntry, root uint64) bool {
	info, err := d.Info()
	if err != nil {
		return false
	}
	id, ok := device(info)
	return ok && id != root
}

// hardhatConfigs are the names a Hardhat project's config goes by.
var hardhatConfigs = []string{"hardhat.config.js", "hardhat.config.ts", "hardhat.config.cjs", "hardhat.config.mjs", "hardhat.config.cts", "hardhat.config.mts"}

// generatedBeside names directories that hold what a tool wrote only when its
// manifest sits next to them: the PureScript compiler's output/ beside a
// spago.yaml or spago.dhall, the shards shards installs into lib/ beside a
// shard.yml, Paket's packages/ and paket-files/ beside a paket.dependencies,
// Alire's alire/ beside an alire.toml, ocicl's systems/ beside an
// ocicl.csv, Foundry's lib/, dependencies/ (Soldeer's), out/ and cache/
// beside a foundry.toml, and Hardhat's artifacts/, cache/ and
// typechain-types/ beside a hardhat.config.*, and the packages Atlas clones
// into deps/ beside a .nimble file or an Atlas configuration (a marker with
// a wildcard is a glob), and CUE's dependency trees pkg/, gen/ and usr/ in a
// cue.mod directory (beside its module.cue), and the Puppet modules r10k
// installs into modules/ beside a Puppetfile and the spec helper into a
// module's spec/fixtures/modules.
// Elsewhere an output/, lib/ or packages/ directory may well be source.
var generatedBeside = map[string][]string{
	"output": {"spago.yaml", "spago.dhall"},
	"lib":    {"shard.yml", "foundry.toml"},
	// Paket installs packages into packages/ and fetches remote files into
	// paket-files/ beside paket.dependencies.
	"packages":    {"paket.dependencies"},
	"paket-files": {"paket.dependencies"},
	// Alire keeps its lock file, build cache and the crates it fetches in
	// alire/ beside alire.toml.
	"alire": {"alire.toml"},
	// ocicl downloads the systems it installs into systems/ beside ocicl.csv.
	"systems": {"ocicl.csv"},
	// Foundry installs libraries into lib/ (git submodules) and Soldeer its
	// dependencies into dependencies/; forge builds into out/ and cache/.
	// Hardhat compiles into artifacts/ and cache/ and TypeChain writes
	// typechain-types/.
	"dependencies":    {"foundry.toml"},
	"out":             {"foundry.toml"},
	"cache":           append([]string{"foundry.toml"}, hardhatConfigs...),
	"artifacts":       hardhatConfigs,
	"typechain-types": hardhatConfigs,
	// Atlas clones a Nim project's dependencies into deps/ (its atlas.config
	// in the project or in deps/).
	"deps": {"*.nimble", "atlas.config", "atlas.workspace", "deps/atlas.config"},
	// CUE vendors modules into cue.mod/pkg, `cue get go` generates into
	// cue.mod/gen, and cue.mod/usr holds what augments them.
	"pkg": {"module.cue"},
	"gen": {"module.cue"},
	"usr": {"module.cue"},
	// r10k (and Code Manager, g10k) install a control repository's modules
	// into modules/ beside its Puppetfile; puppetlabs_spec_helper installs a
	// module's test fixtures into spec/fixtures/modules.
	"modules": {"Puppetfile", "../../.fixtures.yml"},
}

// besideManifest reports whether the directory name in directory is such a directory.
//
// Implements: REQ-LANG-018
func besideManifest(name, directory string) bool {
	for _, m := range generatedBeside[name] {
		if strings.Contains(m, "*") {
			entries, _ := os.ReadDir(directory)
			for _, e := range entries {
				if ok, _ := path.Match(m, e.Name()); ok {
					return true
				}
			}
			continue
		}
		if _, err := os.Stat(filepath.Join(directory, m)); err == nil {
			return true
		}
	}
	return false
}

// Implements: REQ-LANG-019
func excluded(relative string, patterns []string) bool {
	for _, pattern := range patterns {
		if ok, _ := path.Match(pattern, relative); ok {
			return true
		}
		for _, segment := range strings.Split(relative, "/") {
			if ok, _ := path.Match(pattern, segment); ok {
				return true
			}
		}
	}
	return false
}

// excludedName reports whether an exclude glob matches the name of a directory, which
// then holds nothing that is not excluded: excluded matches every segment of a path.
func excludedName(name string, patterns []string) bool {
	for _, pattern := range patterns {
		if ok, _ := path.Match(pattern, name); ok {
			return true
		}
	}
	return false
}

// Implements: REQ-LANG-016, REQ-LANG-020, REQ-LANG-021, REQ-LANG-022
func measure(f *File, maxSize int64) {
	fileInfo, err := os.Stat(f.AbsolutePath)
	if err != nil {
		return
	}
	f.Size = fileInfo.Size()
	if maxSize > 0 && f.Size > maxSize {
		f.TooLarge = true
		return
	}
	opened, err := os.Open(f.AbsolutePath)
	if err != nil {
		return
	}
	defer opened.Close()

	r := bufio.NewReader(opened)
	head, _ := r.Peek(8000)
	if bytes.IndexByte(head, 0) >= 0 {
		f.Binary = true
		return
	}
	// Qt Linguist keeps its translations in .ts files too: XML, which the
	// TypeScript grammar can only fail on, slowly (REQ-LANG-011's bound each).
	if f.Language == "TypeScript" && strings.EqualFold(path.Ext(f.Path), ".ts") && xmlDocument(head) {
		f.Language = "XML"
	}
	f.Interpreter = interpreter(head)
	extension := strings.ToLower(path.Ext(f.Path))
	for _, rule := range disambiguations {
		if f.Language == rule.from && slices.Contains(rule.extensions, extension) && rule.when(f, head) {
			f.Language = rule.to(head)
			break
		}
	}
	// A script without a language is labeled by the shell or perl its "#!" line
	// runs.
	for _, s := range scripts {
		if f.Language == "" && s.runs(f.Interpreter) {
			f.Language = s.language
			break
		}
	}
	f.LOC = countLines(r)
}

// countLines counts r's lines, a last one without a newline included.
func countLines(r io.Reader) int {
	var lines, last int
	buffer := make([]byte, 32*1024)
	for {
		n, err := r.Read(buffer)
		lines += bytes.Count(buffer[:n], []byte{'\n'})
		if n > 0 {
			last = int(buffer[n-1])
		}
		if err != nil {
			break
		}
	}
	if last != 0 && last != '\n' {
		lines++ // final line without trailing newline
	}
	return lines
}

// A disambiguation relabels a file its extension gave the language `from` when the
// head of it says otherwise; the first that applies wins.
type disambiguation struct {
	extensions []string
	from       string
	when       func(f *File, head []byte) bool
	to         func(head []byte) string
}

func language(name string) func([]byte) string { return func([]byte) string { return name } }

// ".m" is MATLAB's and Mercury's too, and ".h" C's: Objective-C says which by its
// keywords and directives, within the head already read. ".pl" is Prolog's too, and
// ".t" is Perl's only by convention: Perl says which by its #! line and statements.
// ".fs" is F#'s, a GLSL fragment shader's and Forth's. ".d" is D's, a make dependency
// file's and a DTrace script's. ".f" and ".for" are fixed-form Fortran's and
// sometimes Forth's. ".scm" and ".ss" are Scheme's, and Racket's when a #lang line
// starts them. ".cl" is Common Lisp's and OpenCL's. ".vs", ".gs", ".mesh" and ".task"
// are GLSL's when a directive or declaration of GLSL starts a line.
var disambiguations = []disambiguation{
	{[]string{".m"}, "Objective-C", func(_ *File, h []byte) bool { return !objcMarker(h, true) }, notObjC},
	{[]string{".h"}, "C", func(_ *File, h []byte) bool { return objcMarker(h, false) }, language("Objective-C")},
	{[]string{".pl"}, "Perl", func(f *File, h []byte) bool {
		return !PerlInterpreter(f.Interpreter) && !perlMarker(h) && prologClause(h)
	}, language("Prolog")},
	{[]string{".t"}, "Perl", func(f *File, h []byte) bool { return !PerlInterpreter(f.Interpreter) && !perlMarker(h) }, language("")},
	{[]string{".fs"}, "F#", func(_ *File, h []byte) bool { return glslSource(h) }, language("GLSL")},
	{[]string{".fs"}, "F#", func(_ *File, h []byte) bool { return forthSource(h) }, language("Forth")},
	{[]string{".f", ".for"}, "Fortran", func(_ *File, h []byte) bool { return forthSource(h) }, language("Forth")},
	{[]string{".d"}, "D", func(_ *File, h []byte) bool { return dependencyFile(h) }, language("Make")},
	{[]string{".d"}, "D", func(f *File, h []byte) bool { return f.Interpreter == "dtrace" || dtraceSource(h) }, language("DTrace")},
	{[]string{".scm", ".ss"}, "Scheme", func(_ *File, h []byte) bool { return racketSource(h) }, language("Racket")},
	{[]string{".cl"}, "Common Lisp", func(_ *File, h []byte) bool { return openclSource(h) }, language("OpenCL")},
	{[]string{".vs", ".gs", ".mesh", ".task"}, "", func(_ *File, h []byte) bool { return glslSource(h) }, language("GLSL")},
}

// scripts label a file with no language by the program its #! line runs.
var scripts = []struct {
	runs     func(interpreter string) bool
	language string
}{
	{ShellInterpreter, "Shell"},
	{PerlInterpreter, "Perl"},
	{func(i string) bool { return i == "bb" }, "Clojure"}, // a babashka script
	{func(i string) bool { return i == "racket" }, "Racket"},
}
