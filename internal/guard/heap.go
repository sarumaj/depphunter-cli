package guard

import (
	"context"
	"runtime"
	"runtime/metrics"
	"sync"
	"time"
)

// HeapShare is the share of the memory left under the limit when an analysis starts
// that it may fill with live heap before it is stopped. The rest is for what follows
// it with the graph still held: encoding it as JSON, compressing that, and serving
// it, which together took about as much again as the graph itself in the
// measurements behind this guard. What was live before the analysis started - the
// map a --watch re-analysis is about to replace, its JSON, the cache - is not the
// analysis's to answer for, and is not counted against it.
const HeapShare = 0.5

// HeapCeiling is the share of the limit the live heap may never be let reach, however
// much a run was allowed: a --watch re-analysis, given the first analysis's
// allowance on top of the map it replaces, would otherwise be let grow past the limit
// itself, where the runtime only collects garbage harder and the cgroup kills.
const HeapCeiling = 0.9

// collect is the runtime's garbage collection, which tests replace.
var collect = runtime.GC

// Heap watches the live heap of an analysis against its memory limit. A nil *Heap
// watches nothing, which is what a run without a limit gets.
type Heap struct {
	threshold, allowance, baseline uint64
	// ceiling says the threshold is HeapCeiling of the limit, lower than the
	// baseline and the allowance would make it.
	ceiling bool
	read    func() uint64
	mu      sync.Mutex
	cause   string
}

// The reasons the guard stops an analysis for (Heap.Cause).
const (
	// CauseAllowance: the heap grew by the analysis's allowance.
	CauseAllowance = "allowance"
	// CauseCeiling: the heap reached HeapCeiling of the limit first.
	CauseCeiling = "ceiling"
	// CausePending: the heap had room, but not for what the analysis was still
	// committed to allocating (CheckWith's extra).
	CausePending = "pending"
)

// NewHeap watches the live heap against limit, reading it with read (LiveHeap where
// nil): what is live now is the baseline, and the analysis may add allowance to it -
// or, when allowance is 0, HeapShare of what is left between the baseline and limit.
// A garbage collection first makes the baseline what is live now rather than at the
// last collection. nil when limit is 0.
//
// A --watch re-analysis passes the first analysis's allowance: the map it replaces is
// in its baseline and is freed once it is replaced, and measured from what is left it
// would get less room than the analysis that made that map, and stop on a worse cut.
//
// Implements: REQ-LANG-037
func NewHeap(limit int64, allowance uint64, read func() uint64) *Heap {
	if limit <= 0 {
		return nil
	}
	if read == nil {
		read = LiveHeap
	}
	collect()
	baseline := read()
	if allowance == 0 {
		if uint64(limit) > baseline {
			allowance = uint64(float64(uint64(limit)-baseline) * HeapShare)
		}
	}
	ceiling := uint64(float64(limit) * HeapCeiling)
	return &Heap{
		threshold: min(baseline+allowance, ceiling), allowance: allowance, baseline: baseline,
		ceiling: baseline+allowance > ceiling, read: read,
	}
}

// NoRoom reports whether what was live when the analysis started is already at its
// threshold: a --watch re-analysis beside a map that size stops at once, whatever it
// is given.
func (h *Heap) NoRoom() bool { return h != nil && h.baseline >= h.threshold }

// Cause is why the guard stopped the analysis (CauseAllowance, CauseCeiling,
// CausePending), "" when it did not.
func (h *Heap) Cause() string {
	if h == nil {
		return ""
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cause
}

// Allowance is how much the analysis may add to the live heap; 0 for a nil Heap.
func (h *Heap) Allowance() uint64 {
	if h == nil {
		return 0
	}
	return h.allowance
}

// Check stops the analysis with ErrMemory when the live heap has passed the
// threshold, and reports whether it did.
func (h *Heap) Check(stop context.CancelCauseFunc) bool { return h.CheckWith(stop, 0) }

// CheckWith is Check with extra bytes the analysis is committed to allocating but has
// not yet - the graph nodes of the symbols it holds back until every plugin has run -
// counted as though they were live.
func (h *Heap) CheckWith(stop context.CancelCauseFunc, extra uint64) bool {
	if h == nil {
		return false
	}
	live := h.read()
	if live+extra <= h.threshold {
		return false
	}
	cause := CauseAllowance
	switch {
	case live <= h.threshold:
		cause = CausePending
	case h.ceiling:
		cause = CauseCeiling
	}
	h.mu.Lock()
	if h.cause == "" {
		h.cause = cause
	}
	h.mu.Unlock()
	stop(ErrMemory)
	return true
}

// Watch checks every period until ctx is done. The analysis also checks between its
// stages, which is what makes a small limit stop it deterministically; this is for a
// single stage that grows the heap by itself.
func (h *Heap) Watch(ctx context.Context, stop context.CancelCauseFunc, every time.Duration) {
	if h == nil {
		return
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if h.Check(stop) {
				return
			}
		}
	}
}

// LiveHeap is the heap the last garbage collection found reachable, which is what the
// program actually holds; the heap in use right now also counts garbage not yet
// collected, and with a memory limit set that alone approaches the limit.
func LiveHeap() uint64 {
	sample := []metrics.Sample{{Name: "/gc/heap/live:bytes"}}
	metrics.Read(sample)
	if sample[0].Value.Kind() != metrics.KindUint64 {
		return 0
	}
	return sample[0].Value.Uint64()
}
