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

When it lists the project's files, by walking the directory tree or through git,
the system **shall not** follow symbolic links, **shall not** open sockets,
named pipes or devices, **shall not** enter a directory on another file system
than the root's, and **shall** skip an unreadable directory. Where the walk
reaches the user's home directory, it **shall** also skip the directories
package managers, toolchains, editors and desktops keep there (among them
`.local`, `.config`, `.npm`, `.cargo`, `.rustup`, `.m2`, `go/pkg`, `snap` and
`Library`); the same names elsewhere **shall** be kept. Through git, the
built-in ignore list (REQ-LANG-018) **shall not** apply: git's ignore files say
what is generated. The system **shall** count what it skipped by each of these
rules and **shall** log the counts when it skipped anything.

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
4. A directory on another file system is not entered, and a file git lists on
   one is left out.
5. Through git, with the home directory as the root, `.npm`, `.local` and
   `go/pkg` are left out, and a tracked `vendor` and an untracked
   `node_modules` nothing ignores are kept.
6. Through git, untracked files under `internal/build`, `cmd/bin` and
   `internal/target` are listed, and a directory `.gitignore` names is not.

## Notes

git lists neither a link's target nor anything but special files or
unreadable directories, so through git those are not counted. A different
file system is told by the device number, which is read on Unix only; btrfs
subvolumes and ZFS datasets have device numbers of their own and count as
other file systems.
