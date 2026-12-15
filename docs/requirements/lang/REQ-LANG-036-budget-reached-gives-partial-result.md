---
id: REQ-LANG-036
title: A budget reached gives a partial result, not a failure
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

When an analysis reaches a budget (REQ-LANG-035) or the memory guard
(REQ-LANG-037) stops it, the system **shall** complete with the graph of what
it had analyzed by then rather than fail. The graph **shall** carry a
`partial` member with one warning per budget reached and the numbers of files,
directories and symbols left out, and each directory node **shall** carry the
number of its files left out (`omitted`) and of its subdirectories not entered
(`omittedDirs`), counted on the nearest directory on the map. Every file on
the graph **shall** be fully measured, and every edge **shall** end at a node
on the graph. The warnings **shall** be logged, each line starting with
`warning:`. A run so cut short **shall not** remove from the extraction cache
the entries of the files it did not reach. Cancellation of the run itself
(Ctrl+C) **shall** remain an error.

## Rationale

A map of part of a large tree, saying which part, is worth more than an error
after minutes of work, and much more than a process killed for its memory with
nothing to show. Counting what was left out on the directories keeps the map
honest about where the missing files are.

## Acceptance criteria

1. A project over `--max-files` gives a graph of the files within the budget,
   with `partial.files` and the directories' `omitted` counts adding up to what
   was left out, and no edge to a missing node.
2. `--max-time` reached gives a graph with `partial.stopped` `time`; a
   canceled context gives an error.
3. A scan stopped part way keeps only measured files and counts the rest as
   omitted.
4. After a run cut short by a budget, a whole run finds every unchanged file in
   the cache.
5. A synthetic project well beyond the budgets, under a 256 MiB memory limit,
   gives a partial graph within its budgets and with warnings.
