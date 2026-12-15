---
id: REQ-LANG-034
title: The walk stays inside the tree and skips what is not source
scope: lang
type: functional
priority: must
status: implemented
source:
  - README.md Large trees
verification:
  - unit
---

## Statement

When it walks the directory tree, the system **shall not** follow symbolic
links, **shall not** open sockets, named pipes or devices, **shall not** enter a
directory on another file system than the root's, and **shall** skip an
unreadable directory. Where the walk reaches the user's home directory, it
**shall** also skip the directories package managers, toolchains, editors and
desktops keep there (among them `.local`, `.config`, `.npm`, `.cargo`,
`.rustup`, `.m2`, `go/pkg`, `snap` and `Library`); the
same names elsewhere **shall** be kept. The system **shall** count what it
skipped by each of these rules and **shall** log the counts when it skipped a
link, a special file, another file system or an unreadable directory.

## Rationale

Run on a home directory or a file system's root, a walk that followed links
would loop (a link to `..` or to `/`), a named pipe would block the read for
ever, `/proc` and network mounts would be read as if they were source, and the
package caches of a home directory hold more files than any project. Inside a
project the same directory names can be source (a Swift package's `Library/`,
a repository's `.cargo/config.toml`), so the home directory's list applies
only to the home directory.

## Acceptance criteria

1. A link to `..`, a link to `/`, a link to the root and a link to a file are
   not followed and are counted as links; a named pipe and a socket are not
   opened and are counted as special files.
2. With the home directory inside the root, `.local`, `.npm`, `go/pkg` and
   `.cargo` directly in it are skipped and counted, while `go/src`, and a
   project's own `.cargo` and `Library` directories, are kept.
3. An unreadable directory is counted and does not fail the scan.

## Notes

git lists files rather than walking, and lists neither a link's target nor
anything but files; through git only symbolic links are counted. A different
file system is told by the device number, which the walk reads on Unix only.
