package guard

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// machine is a made-up Linux machine: files maps a path to its content, and the
// runtime holds current as its limit.
func machine(env map[string]string, current int64, files map[string]string) Machine {
	return Machine{
		Getenv: func(k string) string { return env[k] },
		ReadFile: func(name string) ([]byte, error) {
			if content, ok := files[name]; ok {
				return []byte(content), nil
			}
			return nil, fs.ErrNotExist
		},
		Current: func() int64 { return current },
	}
}

const meminfo = "MemTotal:        8388608 kB\nMemFree:         1024 kB\n" // 8 GiB

// Verifies: REQ-LANG-037
func TestMemoryLimit(t *testing.T) {
	for _, c := range []struct {
		name string
		flag int64
		m    Machine
		want Memory
	}{
		{"the flag wins", 1 << 30, machine(map[string]string{"GOMEMLIMIT": "2GiB"}, 2<<30, nil), Memory{1 << 30, "--max-memory"}},
		{"-1 sets none", -1, machine(nil, 0, map[string]string{"/proc/meminfo": meminfo}), Memory{}},
		{"GOMEMLIMIT", 0, machine(map[string]string{"GOMEMLIMIT": "2GiB"}, 2<<30, map[string]string{"/proc/meminfo": meminfo}), Memory{2 << 30, "GOMEMLIMIT"}},
		{"GOMEMLIMIT=off is no limit", 0, machine(map[string]string{"GOMEMLIMIT": "off"}, 1<<62, map[string]string{"/proc/meminfo": meminfo}), Memory{6 << 30, "the system's memory"}},
		{"the system", 0, machine(nil, 0, map[string]string{"/proc/meminfo": meminfo}), Memory{6 << 30, "the system's memory"}},
		{"a scope in a slice: the tighter of the two", 0, machine(nil, 0, map[string]string{
			"/proc/meminfo":     meminfo,
			"/proc/self/cgroup": "0::/user.slice/user-1001.slice/run-1.scope\n",
			"/sys/fs/cgroup/user.slice/user-1001.slice/run-1.scope/memory.max": "max\n",
			"/sys/fs/cgroup/user.slice/user-1001.slice/memory.max":             "2147483648\n",
			"/sys/fs/cgroup/user.slice/memory.max":                             "4294967296\n",
		}), Memory{3 << 29, "the cgroup's memory.max"}},
		{"cgroup v1, its none ignored", 0, machine(nil, 0, map[string]string{
			"/proc/meminfo":     meminfo,
			"/proc/self/cgroup": "12:cpu,cpuacct:/a\n4:memory:/docker/abc\n",
			"/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes": "1073741824\n",
			"/sys/fs/cgroup/memory/docker/memory.limit_in_bytes":     "9223372036854771712\n",
		}), Memory{3 << 28, "the cgroup's memory.max"}},
		// v1 writes "none" as a number near the largest there is; on the process's own
		// group it must not pass for a limit - with no other to compare it with.
		{"cgroup v1 none on the leaf", 0, machine(nil, 0, map[string]string{
			"/proc/self/cgroup": "4:memory:/user\n",
			"/sys/fs/cgroup/memory/user/memory.limit_in_bytes": "9223372036854771712\n",
		}), Memory{DefaultMemory, "the default"}},
		{"a cgroup larger than the machine", 0, machine(nil, 0, map[string]string{
			"/proc/meminfo":                 meminfo,
			"/proc/self/cgroup":             "0::/big\n",
			"/sys/fs/cgroup/big/memory.max": "68719476736\n",
		}), Memory{6 << 30, "the system's memory"}},
		{"nothing to go by", 0, machine(nil, 0, nil), Memory{DefaultMemory, "the default"}},
	} {
		if got := MemoryLimit(c.flag, c.m); got != c.want {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
}

// Verifies: REQ-LANG-037
func TestHeapStopsAtItsShareOfTheLimit(t *testing.T) {
	var live uint64
	h := NewHeap(1000, 0, func() uint64 { return live })
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(nil)

	live = 500
	if h.Check(stop) || ctx.Err() != nil {
		t.Fatal("stopped at exactly half the limit")
	}
	live = 501
	if !h.Check(stop) || !errors.Is(context.Cause(ctx), ErrMemory) {
		t.Fatalf("not stopped over half the limit: %v", context.Cause(ctx))
	}

	// Watch finds it by itself.
	ctx, stop = context.WithCancelCause(context.Background())
	defer stop(nil)
	go h.Watch(ctx, stop, time.Millisecond)
	select {
	case <-ctx.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("Watch never stopped the analysis")
	}

	// No limit, no guard.
	if NewHeap(0, 0, nil) != nil || (*Heap)(nil).Check(stop) {
		t.Error("a run without a memory limit is guarded")
	}
}

// What was live before the analysis started - the map a re-analysis replaces - is
// its baseline: the analysis may add half of what is left under the limit.
//
// Verifies: REQ-LANG-037
func TestHeapCountsFromItsBaseline(t *testing.T) {
	live := uint64(400)
	h := NewHeap(1000, 0, func() uint64 { return live })
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(nil)
	live = 700 // 400 + half of the 600 left
	if h.Check(stop) {
		t.Fatal("stopped at the baseline plus half the headroom")
	}
	live = 701
	if !h.Check(stop) || !errors.Is(context.Cause(ctx), ErrMemory) {
		t.Fatal("not stopped past the baseline plus half the headroom")
	}
}

// A re-analysis given the first analysis's allowance may add that much to whatever
// is live, the map it replaces included.
//
// Verifies: REQ-LANG-037
func TestHeapWithAnAllowance(t *testing.T) {
	live := uint64(600)
	h := NewHeap(1000, 300, func() uint64 { return live })
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(nil)
	if live = 900; h.Check(stop) {
		t.Fatal("stopped within the allowance")
	}
	if live = 901; !h.Check(stop) || ctx.Err() == nil {
		t.Fatal("not stopped past the allowance")
	}
	if h.Allowance() != 300 || NewHeap(1000, 0, func() uint64 { return 400 }).Allowance() != 300 {
		t.Error("allowance not kept, or not derived from the headroom")
	}
}

// The baseline is what is live after a garbage collection, not at the last one; and
// however much a run is allowed, it is stopped before HeapCeiling of the limit.
//
// Verifies: REQ-LANG-037
func TestHeapBaselineAndCeiling(t *testing.T) {
	real := collect
	t.Cleanup(func() { collect = real })
	collected := false
	collect = func() { collected = true }
	// 800 live before the collection, 100 after it.
	h := NewHeap(1000, 0, func() uint64 {
		if collected {
			return 100
		}
		return 800
	})
	if h.Allowance() != 450 {
		t.Errorf("allowance %d, want half of the 900 left after the collection", h.Allowance())
	}
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(nil)
	live := uint64(800)
	h = NewHeap(1000, 500, func() uint64 { return live }) // 800 + 500 is past the limit
	if live = 900; h.Check(stop) {
		t.Error("stopped at the ceiling of 900")
	}
	if live = 901; !h.Check(stop) || ctx.Err() == nil {
		t.Error("not stopped past the ceiling of 900, short of the 1300 allowed")
	}
}

// Verifies: REQ-LANG-037
func TestApplySetsTheRuntimeLimit(t *testing.T) {
	real := setMemoryLimit
	t.Cleanup(func() { setMemoryLimit = real })
	var set []int64
	setMemoryLimit = func(n int64) int64 { set = append(set, n); return 0 }
	Memory{Limit: 1 << 30, Source: "the system's memory"}.Apply()
	Memory{Limit: 2 << 30, Source: "GOMEMLIMIT"}.Apply() // the runtime's already
	Memory{}.Apply()                                     // none
	if len(set) != 1 || set[0] != 1<<30 {
		t.Errorf("set %v, want [%d]", set, 1<<30)
	}
}

// Verifies: REQ-CLI-012
func TestBroad(t *testing.T) {
	home := t.TempDir()
	project := filepath.Join(home, "src", "app")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "home")
	linked := os.Symlink(home, link) == nil
	for _, c := range []struct {
		root, home, want string
	}{
		{home, home, "your home directory"},
		{home + string(filepath.Separator), home, "your home directory"},
		{project, home, ""},
		{filepath.VolumeName(home) + string(filepath.Separator), home, "the root of a file system"},
		{project, "", ""},
		{filepath.Dir(home), home, "a directory holding your home directory"},
	} {
		if got := Broad(c.root, c.home); got != c.want {
			t.Errorf("Broad(%q, %q) = %q, want %q", c.root, c.home, got, c.want)
		}
	}
	// The root arrives with its links resolved; a home directory reached through one
	// is still recognized.
	if resolved, err := filepath.EvalSymlinks(home); linked && err == nil {
		if got := Broad(resolved, link); got != "your home directory" {
			t.Errorf("a home directory behind a link: %q", got)
		}
	}
}

func TestBytes(t *testing.T) {
	for n, want := range map[int64]string{12: "12 bytes", 1536: "1.5 KiB", 1 << 30: "1 GiB", 3 << 29: "1.5 GiB"} {
		if got := Bytes(n); got != want {
			t.Errorf("Bytes(%d) = %q, want %q", n, got, want)
		}
	}
}

// Which limit stopped the analysis: the allowance, the ceiling, or what it was still
// committed to - and the first reason found is the one kept. And a baseline already
// at the threshold leaves no room.
//
// Verifies: REQ-LANG-037
func TestHeapCause(t *testing.T) {
	for _, c := range []struct {
		name             string
		baseline, live   uint64
		allowance, extra uint64
		want             string
		noRoom           bool
	}{
		{"over the allowance", 100, 551, 0, 0, CauseAllowance, false},
		{"over the ceiling first", 800, 901, 500, 0, CauseCeiling, false},
		{"the heap fits, the pending does not", 100, 400, 0, 200, CausePending, false},
		{"no room from the start", 950, 951, 500, 0, CauseCeiling, true},
	} {
		live := c.baseline
		h := NewHeap(1000, c.allowance, func() uint64 { return live })
		if h.NoRoom() != c.noRoom {
			t.Errorf("%s: no room %v, want %v", c.name, h.NoRoom(), c.noRoom)
		}
		_, stop := context.WithCancelCause(context.Background())
		live = c.live
		if !h.CheckWith(stop, c.extra) || h.Cause() != c.want {
			t.Errorf("%s: cause %q, want %q", c.name, h.Cause(), c.want)
		}
		// A later check for another reason does not change the cause told.
		live = 1 << 40
		h.CheckWith(stop, 0)
		if h.Cause() != c.want {
			t.Errorf("%s: cause changed to %q", c.name, h.Cause())
		}
		stop(nil)
	}
}
