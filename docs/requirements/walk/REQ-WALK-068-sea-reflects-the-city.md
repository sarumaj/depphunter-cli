---
id: REQ-WALK-068
title: The sea reflects the city
scope: walk
type: functional
priority: may
status: implemented
verification:
  - unit
  - ui
  - manual
---

## Statement

In walk mode in the city style, the sea **shall** show the city mirrored in it:
the world drawn from the eye mirrored in the plane of the water under the
walker, at half the frame's width and height, with nothing below the water
drawn, shown by the water where each of its points sees its reflection, shaken
by the water's swell and chop and stronger the flatter the water is looked
across. It **shall not** be drawn on the isometric map, in the circuit and
galaxy styles, without WebGL, with the Glow setting off, nor - for the rest of
a walk - once the dynamic resolution (REQ-PERF-011) has drawn walk mode smaller
during it.

## Rationale

A bay that mirrors the towers along it reads as water; a flat blue does not.
The reflection costs a second pass over the world, which on a large map is the
heaviest thing walk mode could add, so it gives way for good the moment frames
fall behind rather than coming and going with the frame rate.

## Acceptance criteria

1. Walking along the bay by day, the buildings across it appear upside down in
   the water, rippling.
2. Looking straight down, the water shows little reflection; looking across it,
   much.
3. With Glow off, or in the galaxy style, the water is drawn as before.
4. Once walk mode has dropped its resolution, the reflection stays off until
   the street is entered again.
