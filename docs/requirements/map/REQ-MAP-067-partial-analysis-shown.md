---
id: REQ-MAP-067
title: What a budget left out is shown on the map
scope: map
type: functional
priority: must
status: implemented
source:
  - README.md Large trees
verification:
  - ui
---

## Statement

When the graph is partial (REQ-LANG-036), the map **shall** show a dismissible
banner over the map with each warning as a sentence, and a directory's side
panel **shall** show the number of its files not analyzed and of its
subdirectories not entered, when either is not zero. Neither number **shall**
be counted among the directory's files.

## Rationale

Nothing else on the map would show that part of the tree is missing.

## Acceptance criteria

1. The banner's sentences are the warnings, capitalized and with a full stop,
   and there is none for a whole graph.
2. A directory with omitted files and directories shows both counts beside
   its files, lines and sub-directories.
