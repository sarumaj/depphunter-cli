---
id: REQ-CLI-012
title: Warning for a home directory or file system root
scope: cli
type: functional
priority: should
status: implemented
source:
  - README.md Large trees
verification:
  - unit
---

## Statement

When the analyzed directory is the user's home directory (also when reached
through a symbolic link), a directory holding it (`/home`, `/Users`) or the
root of a file system, the system **should**
log a `warning:` line saying so, and **shall** go on with the analysis held to
its budgets (REQ-LANG-035).

## Rationale

depphunter maps one project; a home directory holds many, with caches and
data besides. The budgets make such a run safe, so it is not refused; the
warning says why the map will be partial.

## Acceptance criteria

1. A home directory, the same with a trailing separator, and a home directory
   behind a link are recognized; a project inside it is not.
2. A file system root, and the directory holding the home directory, are
   recognized.
