package guard

import (
	"bufio"
	"bytes"
	"math"
	"os"
	"path"
	"runtime/debug"
	"strconv"
	"strings"
)

// DefaultMemory is the soft memory limit where neither the flag, GOMEMLIMIT, a
// cgroup nor the operating system says how much memory there is (outside Linux).
const DefaultMemory = 4 << 30

// Memory is the soft memory limit a run keeps to, and where it came from.
type Memory struct {
	// Limit is in bytes; 0 when the run has no limit (--max-memory -1).
	Limit int64
	// Source says where Limit came from, for the warning that quotes it: "--max-memory",
	// "GOMEMLIMIT", "the cgroup's memory.max", "the system's memory" or "the default".
	Source string
}

// Machine is what MemoryLimit reads to size the limit; tests give it a made-up one.
type Machine struct {
	Getenv   func(string) string
	ReadFile func(string) ([]byte, error)
	// Current is the limit the Go runtime already holds, which is GOMEMLIMIT's
	// value when that is set.
	Current func() int64
}

// System is this machine.
func System() Machine {
	return Machine{Getenv: os.Getenv, ReadFile: os.ReadFile, Current: func() int64 { return debug.SetMemoryLimit(-1) }}
}

// MemoryLimit decides the soft memory limit from the --max-memory flag (bytes; 0
// derives one, -1 sets none), else GOMEMLIMIT, else three quarters of the smaller of
// the cgroup's limit and the machine's memory, else DefaultMemory. The three quarters
// leave room for what is not Go heap - the binary, goroutine stacks, the page cache
// the files are read through - and for the other processes the machine is running.
//
// Implements: REQ-LANG-037
func MemoryLimit(flag int64, m Machine) Memory {
	switch {
	case flag > 0:
		return Memory{Limit: flag, Source: "--max-memory"}
	case flag < 0:
		return Memory{}
	}
	if v := strings.TrimSpace(m.Getenv("GOMEMLIMIT")); v != "" && v != "off" {
		if current := m.Current(); current > 0 && current < math.MaxInt64 {
			return Memory{Limit: current, Source: "GOMEMLIMIT"}
		}
	}
	group := cgroupLimit(m.ReadFile)
	system := systemMemory(m.ReadFile)
	switch {
	case group > 0 && (system == 0 || group <= system):
		return Memory{Limit: group / 4 * 3, Source: "the cgroup's memory.max"}
	case system > 0:
		return Memory{Limit: system / 4 * 3, Source: "the system's memory"}
	}
	return Memory{Limit: DefaultMemory, Source: "the default"}
}

// Apply hands the limit to the Go runtime, which then collects garbage harder as the
// heap approaches it rather than letting it grow past it. GOMEMLIMIT is the runtime's
// already, and no limit leaves the runtime as it is.
func (m Memory) Apply() {
	if m.Limit > 0 && m.Source != "GOMEMLIMIT" {
		setMemoryLimit(m.Limit)
	}
}

// setMemoryLimit is the runtime's, which tests replace.
var setMemoryLimit = debug.SetMemoryLimit

// cgroupLimit is the tightest memory limit of this process's cgroup and the groups
// above it (cgroup v2's memory.max, or v1's memory.limit_in_bytes); 0 for none. A
// scope inside a slice is held to the slice's limit too, so every level counts.
func cgroupLimit(readFile func(string) ([]byte, error)) int64 {
	data, err := readFile("/proc/self/cgroup")
	if err != nil {
		return 0
	}
	var limit int64
	tighter := func(v int64) {
		if v > 0 && (limit == 0 || v < limit) {
			limit = v
		}
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		// hierarchy-ID:controllers:path; v2 is "0::/path", v1's memory controller
		// "N:memory:/path".
		fields := strings.SplitN(scanner.Text(), ":", 3)
		if len(fields) != 3 {
			continue
		}
		var base, file string
		switch {
		case fields[0] == "0" && fields[1] == "":
			base, file = "/sys/fs/cgroup", "memory.max"
		case strings.Contains(","+fields[1]+",", ",memory,"):
			base, file = "/sys/fs/cgroup/memory", "memory.limit_in_bytes"
		default:
			continue
		}
		for p := path.Clean("/" + fields[2]); ; p = path.Dir(p) {
			tighter(readLimit(readFile, path.Join(base, p, file)))
			if p == "/" {
				break
			}
		}
	}
	return limit
}

// readLimit reads one cgroup limit file: a number of bytes, or "max" for none. v1
// writes "none" as a number near the largest there is, which is treated as none too.
func readLimit(readFile func(string) ([]byte, error), name string) int64 {
	data, err := readFile(name)
	if err != nil {
		return 0
	}
	v, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64)
	if err != nil || v <= 0 || v >= math.MaxInt64/2 {
		return 0
	}
	return v
}

// systemMemory is the machine's memory as /proc/meminfo states it; 0 where there is
// no such file.
func systemMemory(readFile func(string) ([]byte, error)) int64 {
	data, err := readFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) >= 2 && fields[0] == "MemTotal:" {
			kilobytes, err := strconv.ParseInt(fields[1], 10, 64)
			if err == nil {
				return kilobytes << 10
			}
		}
	}
	return 0
}
