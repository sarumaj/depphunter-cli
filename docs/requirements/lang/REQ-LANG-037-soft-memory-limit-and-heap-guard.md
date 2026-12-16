---
id: REQ-LANG-037
title: Soft memory limit and heap guard
scope: lang
type: functional
priority: must
status: implemented
source:
  - README.md Large trees
verification:
  - unit
  - integration
---

## Statement

The system **shall** set the Go runtime's soft memory limit to, in order of
precedence: `--max-memory` in bytes; `GOMEMLIMIT` when set; three quarters of
the smaller of the tightest memory limit of the process's cgroup and its
ancestors (cgroup v2 `memory.max`, v1 `memory.limit_in_bytes`) and the machine's
memory; or 4 GiB where none is known. `--max-memory -1` **shall** set no limit.
While an analysis runs, the system **shall** watch the live heap and, when it
has grown past what was live when the analysis started (after a garbage
collection) by more than half of what was then left under the limit - for a
`--watch` re-analysis, by more than the first analysis was allowed - or has
reached 90 % of the limit, whichever comes first, **shall** stop the analysis
and return what it
has as a partial result (REQ-LANG-036), with a warning naming the limit and
where it came from. The symbols held back until every plugin has run **shall**
be counted as the graph nodes they will become (360 bytes each plus the file's
path) when the guard is read between plugins, and the guard **shall** be read
while they are placed. The warning **shall** say whether the allowance, the
ceiling or the symbols still to be placed stopped the analysis. The JSON export
and the served map **shall** be encoded as a stream, never built whole in
memory, and the served map **shall** be kept gzipped only.
Parallel work **shall** stay bounded: no stage runs more
workers than there are CPUs (or a fixed number for network requests), and a
directory is read in batches.

## Rationale

The Go runtime does not know a cgroup's limit; without a soft limit it lets the
heap grow until the kernel kills the process, with nothing written and nothing
said. With one it collects harder as the limit nears, and the guard turns the
remaining risk into a partial map. Half is left for what follows the analysis
with the graph still held - encoding the JSON, compressing it and serving it -
which measured about as much again as the graph. Under `--watch` the map being
replaced is still live while the next analysis runs; measured from zero it
would stop the re-analysis early, and measured from what is left beside it,
every re-analysis would get less room than the first and stop on a worse cut.

## Acceptance criteria

1. The flag, `GOMEMLIMIT`, a scope's limit inside a tighter slice, a cgroup v1
   limit, a cgroup larger than the machine, and nothing at all each give the
   limit stated.
2. The guard does not stop the analysis at half the limit, and stops it just
   over half, between stages and by itself while one runs; with 400 of 1000
   live at the start it stops past 700, not before.
3. `Apply` hands the limit to the runtime, except one from `GOMEMLIMIT` and
   none.
4. An analysis whose heap grows over its share stops before parsing and gives
   a partial graph with every scanned file on it; one whose heap was that size
   before it started is not stopped.
5. The baseline is read after a garbage collection; a threshold allowed past
   90 % of the limit stops at 90 %.
6. One plugin's 100 symbols, 40 000 bytes as nodes, stop the analysis before
   the next plugin under an allowance of 30 000 bytes; placing symbols stops
   when the guard says so, and counts what it did not place.
7. On a 100 000-file tree of 1.37 million symbols under a 900 MB cgroup, the
   analysis stops for memory and the JSON export is written; so it is with
   `GOMEMLIMIT=860MiB` on a 100 000-file Go tree of 1.4 million symbols.
8. The streamed export and the served map are byte for byte what
   `json.Marshal` makes of the graph; a client that does not take gzip is
   served it decompressed.

## Notes

Measured on a 96 587-file synthetic tree under a 1.5 GB cgroup: without the
budgets the process was killed; with them it completed at 0.84 GB. Under a
600 MB cgroup (a 450 MiB limit) the guard stopped the analysis with 9 963 files
parsed and the run completed at 0.45 GB.
