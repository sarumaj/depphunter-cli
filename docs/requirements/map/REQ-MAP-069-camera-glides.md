---
id: REQ-MAP-069
title: The camera glides to a new view
scope: map
type: functional
priority: should
status: implemented
verification:
  - ui
  - manual
---

## Statement

Fit, Reset, the quarter turns (buttons and keys) and bringing a selection made
from the panel, the search or the findings into view **shall** move the
isometric camera to its new view as a glide of at most 0.45 s (0.2 s on the map
without WebGL) that eases out, independent of the frame rate, instead of a jump.
A glide **shall** draw frames only while it is under way, **shall** end exactly
where the jump would have ended, and **shall** give way at once to a drag or a
wheel on the map. With `prefers-reduced-motion: reduce` the view **shall** jump
as before.

## Rationale

A jump loses the reader: after a rotation or a fit, nothing on screen can be
followed back to where it was. A short glide keeps the eye on the map, and an
easing that closes the same share of the way each second behaves the same on a
slow machine and a fast one.

## Acceptance criteria

1. Pressing `E` turns the map a quarter over a fraction of a second; `R` glides
   back to the opening view.
2. Dragging during a glide stops it where it is.
3. After a glide the map stops drawing (the `?stats` readout stops counting).
4. With reduced motion each of these moves is immediate.
