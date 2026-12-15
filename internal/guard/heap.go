package guard

import (
	"context"
	"runtime/metrics"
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

// Heap watches the live heap of an analysis against its memory limit. A nil *Heap
// watches nothing, which is what a run without a limit gets.
type Heap struct {
	threshold uint64
	read      func() uint64
}

// NewHeap watches the live heap against limit, reading it with read (LiveHeap where
// nil): what is live now is the baseline, and the analysis may add HeapShare of what
// is left between it and limit. nil when limit is 0.
//
// Implements: REQ-LANG-037
func NewHeap(limit int64, read func() uint64) *Heap {
	if limit <= 0 {
		return nil
	}
	if read == nil {
		read = LiveHeap
	}
	baseline := read()
	headroom := uint64(0)
	if uint64(limit) > baseline {
		headroom = uint64(limit) - baseline
	}
	return &Heap{threshold: baseline + uint64(float64(headroom)*HeapShare), read: read}
}

// Check stops the analysis with ErrMemory when the live heap has passed the
// threshold, and reports whether it did.
func (h *Heap) Check(stop context.CancelCauseFunc) bool {
	if h == nil || h.read() <= h.threshold {
		return false
	}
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
