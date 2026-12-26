package analyze

import "sync/atomic"

// Phase is the part of a run under way.
type Phase int32

const (
	// Scanning lists the files, and reads nothing yet.
	Scanning Phase = iota
	// Reading parses the files the plugins claimed, or takes them from the cache.
	Reading
	// Linking makes the graph out of what was read.
	Linking
)

// Progress is how far a run has got, written by the run and read while it goes on:
// the terminal's status line (internal/console) reads it a few times a second. It
// counts what the run counts anyway, so keeping it costs an atomic add a file. A nil
// Progress records nothing.
//
// Implements: REQ-CLI-013
type Progress struct {
	phase         atomic.Int32
	claimed, read atomic.Int64
}

// Phase is the part of the run under way.
func (p *Progress) Phase() Phase {
	if p == nil {
		return Scanning
	}
	return Phase(p.phase.Load())
}

// Files is how many of the files the plugins claimed have been read, and of how many.
func (p *Progress) Files() (read, claimed int64) {
	if p == nil {
		return 0, 0
	}
	return p.read.Load(), p.claimed.Load()
}

func (p *Progress) enter(phase Phase, claimed int) {
	if p == nil {
		return
	}
	if phase == Reading {
		p.claimed.Store(int64(claimed))
	}
	p.phase.Store(int32(phase))
}

func (p *Progress) step() {
	if p != nil {
		p.read.Add(1)
	}
}
