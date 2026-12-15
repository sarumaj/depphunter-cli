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

| Budget                                | Flag            | Default   |
|---------------------------------------|-----------------|-----------|
| files listed                          | `--max-files`   | `100000`  |
| directories entered                   | `--max-dirs`    | `50000`   |
| bytes of the files to be read, in all | `--max-bytes`   | `1 GiB`   |
| symbols put on the graph              | `--max-symbols` | `1000000` |
| wall time of the analysis             | `--max-time`    | `5m`      |

Files **shall** be taken shallowest first, so that a budget reached keeps the
top of the tree whole: a walk **shall** go breadth first, and git's listing
**shall** be taken in order of depth. Once a budget on files, directories or
bytes is reached, the scan **shall** take no more files and enter no more
directories; reaching the directory budget **shall** stop only new
directories from being entered, and the directories already counted **shall**
still be read. git's listing of untracked files **shall** be read as git writes
it and cut once four times `--max-files` files are held. The symbol budget
**shall** be applied once every file has been read: when the symbols fit, all
**shall** be kept, and when they do not, each file **shall** keep up to the same
number of its first symbols, the largest number that fits, whichever plugin
claims it. A file over
`--max-file-size`, which is not read, **shall not**
count against the byte budget. Files and directories an `--exclude` glob
matches **shall not** count against any budget. A project configuration file
**shall not** set a budget.

## Rationale

Analysis memory grows with what is listed and found: measured on synthetic
home-directory trees with a cold cache, 20 000 files took 0.6 GB and 50 000
files 1.1 GB, and a tree of 100 000 files was killed at a 1.5 GB cap - with
about 15 nodes per file, nearly all of them symbols, and the JSON document
growing to 120 MB for 50 000 files. A home directory holds millions of files.
The file budget keeps an analysis of up to ten times the reference project
(REQ-LANG-029) whole; the symbol budget is set above the reference project's
own symbols (about 440 000, some 44 a file) so that it is not partial by
default, and the memory guard (REQ-LANG-037) bounds what the two together still
allow on a small machine. Shared over the files, a symbol budget reached thins
every file's symbols rather than leaving the last plugin's files with none.

## Acceptance criteria

1. With `--max-files 3`, a walk of a tree two files a level, three levels deep,
   keeps the two files at the top and one of the next level, and counts the rest.
2. The directory, byte and symbol budgets each stop at their value; files that
   add up to the byte budget exactly are all taken, and a file over
   `--max-file-size` costs no bytes.
3. With `--max-dirs 5` and five subdirectories at the top, each holding a file
   and a subdirectory, all five are read.
4. A budget of 8 symbols over two Go and two Python files of four symbols
   each puts two on each file. A budget of 200 over one file of 90 symbols and
   nine of one keeps all 99; one of 50 cuts the large file to 41, keeps the
   nine whole, and says 50 are on the map.
5. git's untracked listing is cut at four times `--max-files`; the tracked
   files are read whole and taken by depth.
6. git's listing is cut the same way as a walk, shallowest first.
7. A directory an exclude glob names is not entered and costs nothing.
8. The defaults hold, flags, environment and the user file set the budgets,
   and a project file cannot.

## Notes

What a budget leaves out is shown, not dropped silently: see REQ-LANG-036. The
memory guard (REQ-LANG-037) bounds what the budgets cannot foresee.
