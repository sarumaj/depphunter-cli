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
(REQ-LANG-037) stops it, the system **shall** complete with the graph of what it
had analyzed by then rather than fail. The graph **shall** carry a `partial`
member with one warning per budget reached and the numbers of files, directories
and symbols left out, and each directory node **shall** carry the number of its
files left out (`omitted`) and of its subdirectories not entered
(`omittedDirs`), counted on the nearest directory on the map. A file listed
before a stop but not measured **shall** stay on the graph with the size it was
listed with, and the files not measured or not parsed **shall** be counted
(`unread`); every edge **shall** end at a node on the graph. The warnings
**shall** be logged, each line starting with `warning:`, on every analysis, a
`--watch` re-analysis included. A run the scan's budgets or a stop cut short
**shall not** remove from the extraction cache the entries of the files it did
not reach; a run short only of symbols **shall** prune it as a whole run does.
Under `--watch`, a re-analysis the time limit or the memory guard stopped
**shall** replace the map shown only when it is missing no more of the project
(files left out, directories not entered, files not read); otherwise the system
**shall** keep the map, tell the browser why (REQ-MAP-067) and log it as
`warning: map not updated:`, and **shall** watch the directories the
re-analysis found. Cancellation of the run itself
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
3. A scan stopped part way keeps every file it listed, with its size, and
   counts the ones not measured.
4. Under `--watch`, a stopped re-analysis does not replace a whole map, and
   the server's status says the map was not updated; a whole one replaces it
   and clears the status. A stopped one replaces a stopped map it is no worse
   than, and not one it is worse than.
5. After a run cut short by the file budget that parsed a change, a whole run
   finds every file in the cache; after a run short only of symbols, an entry
   it did not use is gone.
6. A synthetic project well beyond the budgets, under a 256 MiB memory limit,
   gives a partial graph within its budgets and with warnings.
