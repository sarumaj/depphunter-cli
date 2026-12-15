---
id: REQ-LANG-035
title: Analysis budgets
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

The system **shall** hold every analysis to the following budgets, each
settable by flag, environment variable and the user's configuration file, and
each disabled by `0`:

| Budget                                | Flag            | Default  |
|---------------------------------------|-----------------|----------|
| files listed                          | `--max-files`   | `100000` |
| directories entered                   | `--max-dirs`    | `50000`  |
| bytes of the files to be read, in all | `--max-bytes`   | `1 GiB`  |
| symbols put on the graph              | `--max-symbols` | `200000` |
| wall time of the analysis             | `--max-time`    | `5m`     |

Files **shall** be taken shallowest first, so that a budget reached keeps the
top of the tree whole: a walk **shall** go breadth first, and git's listing
**shall** be taken in order of depth. Once a budget on files, directories or
bytes is reached, the scan **shall** take no more files and enter no more
directories. A file over `--max-file-size`, which is not read, **shall not**
count against the byte budget. Files and directories an `--exclude` glob
matches **shall not** count against any budget. A project configuration file
**shall not** set a budget.

## Rationale

Analysis memory grows with what is listed and found: measured on synthetic
home-directory trees with a cold cache, 20 000 files took 0.6 GB and 50 000
files 1.1 GB, and a tree of 100 000 files was killed at a 1.5 GB cap - with
about 15 nodes per file, nearly all of them symbols, and the JSON document
growing to 120 MB for 50 000 files. A home directory holds millions of files.
The defaults keep an analysis under about 1 GB and the document the browser
parses within what a tab can hold, while leaving every project of up to ten
times the reference project (REQ-LANG-029) untouched.

## Acceptance criteria

1. With `--max-files 3`, a walk of a tree two files a level, three levels deep,
   keeps the two files at the top and one of the next level, and counts the rest.
2. The directory, byte and symbol budgets each stop at their value, and a
   file over `--max-file-size` costs no bytes.
3. git's listing is cut the same way as a walk.
4. A directory an exclude glob names is not entered and costs nothing.
5. The defaults hold, flags, environment and the user file set the budgets,
   and a project file cannot.

## Notes

What a budget leaves out is shown, not dropped silently: see REQ-LANG-036. The
memory guard (REQ-LANG-037) bounds what the budgets cannot foresee.
