---
id: REQ-CLI-013
title: Progress and color on a terminal, the plain log everywhere else
scope: cli
type: interface
priority: should
status: implemented
verification:
  - unit
  - manual
---

## Statement

Where the log goes to standard output (REQ-CLI-009) and that is a terminal, and
none of `NO_COLOR` (with any value, even empty), `CI` or `TERM=dumb` is set, the
command **shall** color the log's prefix, warnings, the analysis summary and the
address served (the address also as an OSC 8 link), with the words unchanged, and,
where standard error is a terminal too, **shall** show the first analysis's
progress on one status line there, redrawn at most ten times a second and taken
off the screen before every log line and when the analysis ends. In every other
case - a pipe, a file, CI, `NO_COLOR`, `TERM=dumb`, an export written to
standard output (REQ-CLI-010) - the log **shall** be byte for byte what it is
without this requirement, with no control sequence and no status line.

## Rationale

A person waiting for a large tree at a terminal wants to see that something is
happening; a pipe, a CI log and the VS Code extension, which reads the log
through a pipe, want the lines they always got, and grep for them.

## Acceptance criteria

1. `depphunter | cat`, `CI=1 depphunter`, `NO_COLOR= depphunter` and
   `TERM=dumb depphunter` on a terminal write the same bytes as a run into a
   pipe, apart from the time the analysis took.
2. On a terminal the same lines come in color, and stripped of their control
   sequences they are the plain lines.
3. `depphunter --export json` on a terminal writes a document without control
   sequences to stdout and the plain log to stderr.
4. On a terminal a status line counts the files read while the analysis runs and
   is gone when the first log line after it is written.
