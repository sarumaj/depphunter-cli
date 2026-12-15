---
id: REQ-EXT-039
title: The server's warnings are shown
scope: ext
type: functional
priority: must
status: implemented
source:
  - README.md Large trees
verification:
  - extension
---

## Statement

The extension **shall** collect the lines of the server's output that start a
warning (`warning:`) before the server says where it is serving, and once the
map is open **shall** show them in one warning notification naming the folder,
with a button that opens the log. After that, the extension **shall** show a
notification for each `warning: map not updated:` line, and for no other; the
server logs such a line only when its reason changes.

## Rationale

A budget reached or a home directory opened leaves part of the tree off the
map; in the editor the log is out of sight.

## Acceptance criteria

1. A server that warns that a budget was reached before it serves leads to a
   warning notification carrying that text and the folder's name.
2. Once it serves, a warning that the map was not updated leads to a
   notification, and another warning does not.
