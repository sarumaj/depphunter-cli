# Changelog

All notable changes to this project are documented in this file. The release bot
writes each version's section from the commits (Conventional Commits) and the hand-written
Unreleased section.

<!-- markdownlint-disable MD013 -->

## 3.7.0 - 2026-12-28

### Added

- a progress line and color on an interactive terminal, the plain log elsewhere
- the sea reflects the city in walk mode
- walk mode's sky painted once, walls lit in two bands and a sun-warmed haze
- an optional finishing pass that makes light glow, and speed lines in flight
- glide the camera, draw arcs as flowing ribbons and ink the selection

### Fixed

- paint walk mode's sky a strip a frame, smaller on a software GPU

### Dependencies

- update module github.com/emicklei/dot to v1.11.2

## 3.6.0 - 2026-12-21

### Added

- hold the analysis to budgets and a memory limit instead of crashing on huge trees

### Fixed

- read the int64 flags with GetInt64, so --max-memory survives 32-bit builds
- bound --watch's edit rule, detect edits by mtime, test the stop causes (review 5)
- stream the encoding after the analysis and let edits through --watch (review 4)
- address review 3 of the large-tree guard (#45)
- address review 2 of the large-tree guard (#44)
- address review 1 of the large-tree guard

### Dependencies

- update all non-major dependencies

## 3.5.5 - 2026-12-14

### Fixed

- **treesitter:** scale parse timeout under Go race detector

### Dependencies

- update dependency bpy to v5.3.1

## 3.5.4 - 2026-12-07

### Dependencies

- update module github.com/sourcegraph/jsonrpc2 to v0.2.5
- update all non-major dependencies

## 3.5.3 - 2026-11-23

### Dependencies

- update dependency numpy to v2.5.5

## 3.5.2 - 2026-11-16

### Dependencies

- update module github.com/tidwall/jsonc to v0.3.4
- update all non-major dependencies (#28)
